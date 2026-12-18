-- ============================================================================
-- Visit Drakensberg — operators can hold an unpaid departure booking's seats
-- Run AFTER 20261218_departure_capacity_override.sql.
--
-- An unpaid checkout gives its seats back 30 minutes after it was made (2
-- hours while its payment page is open; 20261102_checkout_seat_cleanup.sql).
-- That is right for an abandoned cart, and wrong for a guest the operator
-- knows is paying — card declined, paying by EFT, waiting on a payday. The
-- operator had no way to say "keep their seat", so the guest lost it.
--
--   1. vd_expire_pending_bookings honours vd_bookings.hold_expires_at again.
--      20260902_stay_booking_requests.sql made a payment deadline the one
--      thing that decides when a pending booking lapses; 20261102 rewrote the
--      function and dropped that branch, so every stay whose dates the
--      property confirmed was cancelled by the next 5-minute sweep instead of
--      at its deadline. A booking with a deadline now lapses at the deadline,
--      and only then.
--   2. vd_hold_departure_booking() — the departure's operator (or someone
--      managing them, or ops) sets that deadline on an unpaid booking holding
--      seats on their departure. At most 7 days out, and never past the start
--      of the departure day. The guest is notified and pays from their
--      account as before.
--   3. vd_departure_bookings reports the deadline as the release time and
--      says whether the operator set it.
-- ============================================================================
-- @rollback: re-run 20261102_checkout_seat_cleanup.sql §2 and §5; drop function vd_hold_departure_booking(text, text, timestamptz)

-- ── 1. Expiry honours a payment deadline ───────────────────────────────────
create or replace function public.vd_expire_pending_bookings(p_older_than_minutes int default 30)
returns int language plpgsql security definer set search_path = public as $$
declare
  v_minutes int := greatest(coalesce(p_older_than_minutes, 30), 30);
  v_booking record;
  v_count   int := 0;
begin
  for v_booking in
    select id, created_at, hold_expires_at from vd_bookings
     where status = 'pending'
       and case when hold_expires_at is not null then hold_expires_at < now()
                else created_at < now() - (v_minutes || ' minutes')::interval end
     order by created_at
  loop
    -- No deadline: a payment page still open gets longer, so a guest typing
    -- their card details doesn't lose the seat mid-payment.
    if v_booking.hold_expires_at is null
       and vd_booking_payment_open(v_booking.id)
       and v_booking.created_at > now() - interval '2 hours' then
      continue;
    end if;
    if vd_cancel_pending_booking(v_booking.id) then v_count := v_count + 1; end if;
  end loop;
  return v_count;
end;
$$;
revoke all on function public.vd_expire_pending_bookings(int) from public, anon, authenticated;
grant execute on function public.vd_expire_pending_bookings(int) to service_role;

-- ── 2. The operator holds an unpaid booking's seats ─────────────────────────
create or replace function public.vd_hold_departure_booking(
  p_booking_id text, p_departure_id text, p_until timestamptz
) returns timestamptz language plpgsql security definer set search_path = public as $$
declare
  v_booking  record;
  v_date     text;
  v_starts   timestamptz;
  v_until    timestamptz;
  v_on_dep   boolean;
begin
  if auth.uid() is null then raise exception 'authentication required'; end if;
  if not coalesce(vd_may_manage_inventory(p_departure_id), false) then
    raise exception 'not allowed to manage bookings on this departure';
  end if;
  if p_until is null then raise exception 'choose how long to hold the seats'; end if;

  select * into v_booking from vd_bookings where id = p_booking_id for update;
  if not found then raise exception 'booking not found'; end if;
  if v_booking.status <> 'pending' then
    raise exception 'only an unpaid booking can be held (this one is %)', v_booking.status;
  end if;

  -- The booking must actually hold seats on this departure: a live hold, or
  -- (from before holds existed) the departure in its addons.
  v_on_dep := exists (select 1 from vd_inventory_holds h
                       where h.booking_id = p_booking_id and h.released_at is null
                         and h.kind = 'departure' and h.entity_id = p_departure_id)
           or (not exists (select 1 from vd_inventory_holds h where h.booking_id = p_booking_id)
               and exists (select 1 from jsonb_array_elements(coalesce(v_booking.value->'addons', '[]'::jsonb)) a
                            where a->>'id' = p_departure_id));
  if not v_on_dep then raise exception 'this booking holds no seats on this departure'; end if;

  -- Holding the booking keeps everything in it. An operator may only do that
  -- when it's all theirs; a booking with another operator's items, or a stay,
  -- is Visit Drakensberg's call (ops pass vd_may_manage_inventory for all).
  if not coalesce(is_ops(), false) then
    if coalesce(v_booking.value->'stay'->>'id', '') <> ''
       or exists (select 1 from vd_inventory_holds h
                   where h.booking_id = p_booking_id and h.released_at is null
                     and not coalesce(vd_may_manage_inventory(h.entity_id), false)) then
      raise exception 'this booking includes another operator''s items, so ask Visit Drakensberg to hold it';
    end if;
  end if;

  -- Never past the start of the departure day (South African time), and at
  -- most a week out.
  select value->>'date' into v_date from vd_entities where id = p_departure_id and kind = 'departure';
  if v_date ~ '^\d{4}-\d{2}-\d{2}$' then
    v_starts := (v_date::date)::timestamp at time zone 'Africa/Johannesburg';
  end if;
  v_until := least(p_until, now() + interval '7 days', coalesce(v_starts, 'infinity'::timestamptz));
  if v_until <= now() + interval '5 minutes' then
    raise exception 'this departure starts too soon to hold the seats any longer';
  end if;

  update vd_bookings
     set hold_expires_at = v_until,
         value = coalesce(value, '{}'::jsonb) || jsonb_build_object(
           'holdExpiresAt', to_char(v_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
           'holdSetBy', 'operator')
   where id = p_booking_id;

  if v_booking.user_id is not null then
    insert into vd_notifications (user_id, type, title, body, link) values (
      v_booking.user_id, 'approval',
      'Your seat is held — ' || v_booking.reference,
      'The operator is holding your seat until ' ||
        to_char(v_until at time zone 'Africa/Johannesburg', 'DD Mon HH24:MI') ||
        ' (SA time). Pay before then to confirm your booking.',
      '/checkout/success?id=' || p_booking_id
    );
  end if;

  perform vd_audit('booking.payment_hold_set', 'booking', p_booking_id,
                   jsonb_build_object('departureId', p_departure_id, 'until', v_until,
                                      'previous', v_booking.hold_expires_at));
  return v_until;
end;
$$;
revoke all on function public.vd_hold_departure_booking(text, text, timestamptz) from public, anon;
grant execute on function public.vd_hold_departure_booking(text, text, timestamptz) to authenticated;

-- ── 3. The supplier's list shows the deadline ───────────────────────────────
-- The return type changes (held_by_operator), so the function is recreated.
drop function if exists public.vd_departure_bookings(text);

create function public.vd_departure_bookings(p_departure_id text)
returns table (
  booking_id       text,
  reference        text,
  status           text,
  customer_name    text,
  customer_email   text,
  seats            int,
  package_id       text,
  rate_title       text,
  booked_at        timestamptz,
  payment_open     boolean,
  releases_at      timestamptz,
  held_by_operator boolean
) language plpgsql stable security definer set search_path = public as $$
#variable_conflict use_column
begin
  if auth.uid() is null then raise exception 'authentication required'; end if;
  if not vd_may_manage_inventory(p_departure_id) then raise exception 'not allowed'; end if;

  return query
  with held as (
    select h.booking_id as bid, sum(h.seats)::int as seats
      from vd_inventory_holds h
     where h.kind = 'departure' and h.entity_id = p_departure_id
       and h.booking_id is not null and h.released_at is null
     group by h.booking_id
  ),
  legacy as (
    select b.id as bid, sum(coalesce((a->>'guests')::int, 1))::int as seats
      from vd_bookings b, jsonb_array_elements(coalesce(b.value->'addons', '[]'::jsonb)) a
     where a->>'id' = p_departure_id
       and b.status in ('confirmed', 'pending')
       and not exists (select 1 from vd_inventory_holds h where h.booking_id = b.id)
     group by b.id
  ),
  seated as (select * from held union all select * from legacy)
  select b.id, b.reference, b.status,
         btrim(coalesce(b.value->>'customerName', '')),
         nullif(btrim(coalesce(b.value->>'customerEmail', '')), ''),
         s.seats,
         (select a->>'packageId' from jsonb_array_elements(coalesce(b.value->'addons', '[]'::jsonb)) a
           where a->>'id' = p_departure_id limit 1),
         (select a->>'title' from jsonb_array_elements(coalesce(b.value->'addons', '[]'::jsonb)) a
           where a->>'id' = p_departure_id limit 1),
         b.created_at,
         vd_booking_payment_open(b.id),
         case when b.status = 'pending' then
           coalesce(b.hold_expires_at,
                    b.created_at + case when vd_booking_payment_open(b.id)
                                        then interval '2 hours' else interval '30 minutes' end)
         end,
         b.status = 'pending' and b.hold_expires_at is not null
    from seated s join vd_bookings b on b.id = s.bid
   where b.status in ('confirmed', 'pending')
   order by b.created_at;
end;
$$;
revoke all on function public.vd_departure_bookings(text) from public, anon;
grant execute on function public.vd_departure_bookings(text) to authenticated;
