-- ============================================================================
-- Visit Drakensberg — operators change the rate an online booking is on
-- Run AFTER 20261218_departure_booking_payment_hold.sql.
--
-- A guest books "Standard" and then upgrades to the shuttle package by phone,
-- or was put on the wrong rate. The operator can now move an online booking
-- on their departure to another of its rates.
--
-- Rate only: the booking's packageId (which drives the itinerary and the
-- supplier's rate column) and the "(Rate name)" at the end of the line titles
-- change. The price, invoice, ledger and payments do not — any difference is
-- settled with the guest outside the platform. Hand-added guests
-- (vd_departure_guests.package_id) need no function: the owner's RLS policy
-- already lets them update that column.
-- ============================================================================
-- @rollback: drop function vd_change_departure_booking_rate(text, text, text, text)

create or replace function public.vd_change_departure_booking_rate(
  p_booking_id text, p_departure_id text, p_package_id text, p_rate_name text
) returns void language plpgsql security definer set search_path = public as $$
declare
  v_booking  record;
  v_dep      jsonb;
  v_name     text := btrim(regexp_replace(coalesce(p_rate_name, ''), '[()]', '', 'g'));
  v_previous text;
  v_addons   jsonb;
  v_items    jsonb;
  v_order    record;
begin
  if auth.uid() is null then raise exception 'authentication required'; end if;
  if not coalesce(vd_may_manage_inventory(p_departure_id), false) then
    raise exception 'not allowed to manage bookings on this departure';
  end if;
  if v_name = '' or length(v_name) > 80 then raise exception 'invalid rate name'; end if;

  select value into v_dep from vd_entities where id = p_departure_id and kind = 'departure';
  if not found then raise exception 'departure not found'; end if;
  if not exists (select 1 from jsonb_array_elements(coalesce(v_dep->'packages', '[]'::jsonb)) p
                  where p->>'id' = p_package_id) then
    raise exception 'that rate is not offered on this departure';
  end if;

  select * into v_booking from vd_bookings where id = p_booking_id for update;
  if not found then raise exception 'booking not found'; end if;
  if v_booking.status not in ('pending', 'confirmed') then
    raise exception 'this booking is %, so its rate cannot be changed', v_booking.status;
  end if;

  select a->>'packageId' into v_previous
    from jsonb_array_elements(coalesce(v_booking.value->'addons', '[]'::jsonb)) a
   where a->>'id' = p_departure_id limit 1;
  if not found then raise exception 'this booking is not on this departure'; end if;

  -- The rate is the "(…)" at the end of the line title; put the new one there.
  select jsonb_agg(case when a->>'id' = p_departure_id then
           a || jsonb_build_object(
             'packageId', p_package_id,
             'title', regexp_replace(coalesce(a->>'title', ''), '\s*\([^()]*\)\s*$', '') || ' (' || v_name || ')')
         else a end order by ord)
    into v_addons
    from jsonb_array_elements(v_booking.value->'addons') with ordinality as t(a, ord);

  update vd_bookings set value = value || jsonb_build_object('addons', v_addons)
   where id = p_booking_id;

  -- The operator's own order carries the same line title.
  for v_order in
    select id, value from vd_booking_orders
     where booking_id = p_booking_id
       and exists (select 1 from jsonb_array_elements(coalesce(value->'items', '[]'::jsonb)) i
                    where i->>'id' = p_departure_id)
  loop
    select jsonb_agg(case when i->>'id' = p_departure_id then
             i || jsonb_build_object(
               'packageId', p_package_id,
               'title', regexp_replace(coalesce(i->>'title', ''), '\s*\([^()]*\)\s*$', '') || ' (' || v_name || ')')
           else i end order by ord)
      into v_items
      from jsonb_array_elements(v_order.value->'items') with ordinality as t(i, ord);
    update vd_booking_orders set value = value || jsonb_build_object('items', v_items) where id = v_order.id;
  end loop;

  perform vd_audit('booking.rate_changed', 'booking', p_booking_id,
                   jsonb_build_object('departureId', p_departure_id, 'from', v_previous,
                                      'to', p_package_id, 'rateName', v_name));
end;
$$;
revoke all on function public.vd_change_departure_booking_rate(text, text, text, text) from public, anon;
grant execute on function public.vd_change_departure_booking_rate(text, text, text, text) to authenticated;
