-- ============================================================================
-- Operators move an online booking to another rate on their departure.
-- See supabase/migrations/20261218_departure_booking_rate_change.sql.
-- ============================================================================

\set ON_ERROR_STOP on

do $$
declare
  v_supplier uuid;
  v_rival    uuid;
  v_guest    uuid;
  v_dep      text := 'dep-' || gen_random_uuid();
  v_bk       text := 'bk-' || gen_random_uuid();
  v_order    text := 'bo-' || gen_random_uuid();
  v_addon    jsonb;
begin
  raise notice 'departure rate change';

  v_supplier := vdtest.make_user('drc-supplier@example.test', 'supplier', null, true);
  v_rival    := vdtest.make_user('drc-rival@example.test', 'supplier', null, true);
  v_guest    := vdtest.make_user('drc-guest@example.test', 'visitor');

  perform vdtest.act_as_nobody();
  insert into vd_entities (id, kind, owner_id, status, value)
  values (v_dep, 'departure', v_supplier, 'open',
          jsonb_build_object('tour', 'Thukela Falls NYE', 'date', '2027-12-31', 'maxSeats', 10, 'bookedSeats', 1,
                             'packages', jsonb_build_array(
                               jsonb_build_object('id', 'pkg-std', 'name', 'Standard', 'pricePerPerson', 3000),
                               jsonb_build_object('id', 'pkg-jhb', 'name', 'Johannesburg Shuttle Package', 'pricePerPerson', 6875))));

  insert into vd_bookings (id, reference, user_id, status, value)
  values (v_bk, 'DBK-RATE-1', v_guest, 'confirmed',
          jsonb_build_object('total', 3000, 'addons', jsonb_build_array(
            jsonb_build_object('id', 'other-addon', 'title', 'Shuttle (Return)', 'price_per_person', 100),
            jsonb_build_object('id', v_dep, 'title', 'Thukela Falls NYE · Umphafa (Standard)',
                               'packageId', 'pkg-std', 'price_per_person', 3000, 'guests', 1))));
  insert into vd_booking_orders (id, booking_id, reference, supplier_id, user_id, status, value)
  values (v_order, v_bk, 'DBK-RATE-1', v_supplier, v_guest, 'confirmed',
          jsonb_build_object('items', jsonb_build_array(
            jsonb_build_object('id', v_dep, 'title', 'Thukela Falls NYE · Umphafa (Standard)',
                               'unitPrice', 3000, 'total', 3000, 'guests', 1))));

  -- ── Who may change it ─────────────────────────────────────────────────────
  perform vdtest.act_as(v_guest);
  perform vdtest.raises(
    format('select vd_change_departure_booking_rate(%L, %L, %L, %L)', v_bk, v_dep, 'pkg-jhb', 'Johannesburg Shuttle Package'),
    'not allowed', 'the guest cannot change their own rate');
  perform vdtest.act_as(v_rival);
  perform vdtest.raises(
    format('select vd_change_departure_booking_rate(%L, %L, %L, %L)', v_bk, v_dep, 'pkg-jhb', 'Johannesburg Shuttle Package'),
    'not allowed', 'another operator cannot either');

  perform vdtest.act_as(v_supplier);
  perform vdtest.raises(
    format('select vd_change_departure_booking_rate(%L, %L, %L, %L)', v_bk, v_dep, 'pkg-nope', 'Nope'),
    'not offered', 'only a rate the departure offers');

  perform vdtest.allows(
    format('select vd_change_departure_booking_rate(%L, %L, %L, %L)', v_bk, v_dep, 'pkg-jhb', 'Johannesburg Shuttle Package'),
    'the operator moves the booking to another rate');

  select a into v_addon from vd_bookings b, jsonb_array_elements(b.value->'addons') a
   where b.id = v_bk and a->>'id' = v_dep;
  perform vdtest.eq(v_addon->>'packageId', 'pkg-jhb', 'the booking line carries the new rate');
  perform vdtest.eq(v_addon->>'title', 'Thukela Falls NYE · Umphafa (Johannesburg Shuttle Package)',
                    'its title names the new rate');
  perform vdtest.eq((v_addon->>'price_per_person')::int, 3000, 'the price is unchanged');
  perform vdtest.eq((select value->>'total' from vd_bookings where id = v_bk), '3000', 'so is the booking total');
  perform vdtest.eq((select value->'addons'->0->>'title' from vd_bookings where id = v_bk), 'Shuttle (Return)',
                    'other lines are left alone, in order');
  perform vdtest.eq((select value->'items'->0->>'title' from vd_booking_orders where id = v_order),
                    'Thukela Falls NYE · Umphafa (Johannesburg Shuttle Package)',
                    'the operator''s order line names the new rate');
  perform vdtest.eq((select (value->'items'->0->>'total')::int from vd_booking_orders where id = v_order), 3000,
                    'at the same price');
  perform vdtest.ok(
    exists (select 1 from vd_audit_log where action = 'booking.rate_changed' and entity_id = v_bk),
    'the change is audited');

  perform vdtest.act_as_nobody();
  update vd_bookings set status = 'cancelled' where id = v_bk;
  perform vdtest.act_as(v_supplier);
  perform vdtest.raises(
    format('select vd_change_departure_booking_rate(%L, %L, %L, %L)', v_bk, v_dep, 'pkg-std', 'Standard'),
    'cannot be changed', 'a cancelled booking keeps its rate');

  raise notice 'departure rate change: all assertions passed';
end $$;
