-- ============================================================================
-- Visit Drakensberg — capacity override for hand-added departure guests
--
-- An operator sometimes has to put a guest on a departure that is already
-- full: an extra seat in the vehicle, a guide's family member, a guest moved
-- from a cancelled date. vd_book_seats refused every such take with
-- "not enough seats available", so the only way through was to raise
-- maxSeats, which then opened the new seats to the public at checkout too.
--
-- This adds a deliberate, audited override to the operator path only:
--
--   1. vd_book_seats takes p_override_capacity (default false). With it, the
--      capacity check is skipped; everything else still applies — the caller
--      must be allowed to manage the departure's inventory, and the
--      per-call seat ceiling holds. Checkout never reaches this function (it
--      holds through vd_hold_inventory), so the public can't overbook.
--   2. An override is audited separately as 'departure.seats_overbooked'.
--   3. vd_departure_guests.over_capacity marks the guest rows that went in
--      past capacity, so the roster shows why the departure is over.
--   4. vd_release_seats only reopens a full departure once seats really
--      become free. It used to flip 'full' → 'open' on any release, so
--      removing one of several overbooked guests showed an overbooked
--      departure as open.
-- ============================================================================
-- @rollback: re-run 20260914_inventory_holds.sql §10 (vd_book_seats) and
--            20260913 §2 (vd_release_seats); the column is additive.

-- ── 1/2. vd_book_seats with an operator override ────────────────────────────
-- Drop the two-argument form so PostgREST resolves a call that sends only
-- (p_departure_id, p_seats) to the new function unambiguously.
drop function if exists public.vd_book_seats(text, int);

create or replace function public.vd_book_seats(
  p_departure_id text, p_seats int, p_override_capacity boolean default false
) returns void language plpgsql security definer set search_path = public as $$
declare
  v_max int; v_booked int;
  v_over boolean;
begin
  if auth.uid() is null then raise exception 'authentication required'; end if;
  if p_seats is null or p_seats <= 0 then raise exception 'invalid seat count'; end if;
  if p_seats > vd_max_seats_per_booking() then
    raise exception 'a single booking cannot reserve more than % seats', vd_max_seats_per_booking();
  end if;
  -- A customer reserving at checkout uses vd_hold_inventory. This path is the
  -- operator recording a guest on their own departure.
  if not vd_may_manage_inventory(p_departure_id) then
    raise exception 'not allowed to book seats on this departure';
  end if;

  select (value->>'maxSeats')::int, coalesce((value->>'bookedSeats')::int, 0)
    into v_max, v_booked
    from vd_entities
   where id = p_departure_id and kind = 'departure'
     for update;

  if not found then raise exception 'departure not found'; end if;

  v_over := v_booked + p_seats > coalesce(v_max, 0);
  if v_over and not coalesce(p_override_capacity, false) then
    raise exception 'not enough seats available';
  end if;

  perform vd_inventory_adjust('departure', p_departure_id, '', p_seats);

  perform vd_audit(
    case when v_over then 'departure.seats_overbooked' else 'departure.seats_booked' end,
    'departure', p_departure_id,
    jsonb_build_object('seats', p_seats, 'bookedAfter', v_booked + p_seats, 'maxSeats', v_max)
  );
end;
$$;

revoke execute on function public.vd_book_seats(text, int, boolean) from public, anon;
grant execute on function public.vd_book_seats(text, int, boolean) to authenticated;

-- ── 3. Mark guests added past capacity ──────────────────────────────────────
alter table vd_departure_guests
  add column if not exists over_capacity boolean not null default false;

-- ── 4. Releasing seats reopens a departure only when there is room ─────────
create or replace function public.vd_release_seats(p_departure_id text, p_seats int)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_booked int;
  v_max    int;
  v_after  int;
  v_reopen boolean;
begin
  if auth.uid() is null and coalesce(auth.role(), '') = '' then
    raise exception 'authentication required';
  end if;

  if not vd_may_release_seats(p_departure_id) then
    raise exception 'not allowed to release seats on this departure';
  end if;

  if p_seats is null or p_seats <= 0 then raise exception 'invalid seat count'; end if;

  select coalesce((value->>'bookedSeats')::int, 0), coalesce((value->>'maxSeats')::int, 0)
    into v_booked, v_max
    from vd_entities where id = p_departure_id and kind = 'departure' for update;
  if not found then return; end if;

  v_after  := greatest(0, v_booked - p_seats);
  v_reopen := v_max <= 0 or v_after < v_max;

  update vd_entities
     set value = value
                 || jsonb_build_object('bookedSeats', v_after)
                 || case when status = 'full' and v_reopen then jsonb_build_object('status', 'open') else '{}'::jsonb end,
         status = case when status = 'full' and v_reopen then 'open' else status end,
         updated_at = now()
   where id = p_departure_id;
end;
$$;

grant execute on function public.vd_release_seats(text, int) to authenticated;
