-- ============================================================================
-- Operators hold an unpaid booking's seats so the guest can still pay.
-- See supabase/migrations/20261218_departure_booking_payment_hold.sql.
-- ============================================================================

\set ON_ERROR_STOP on

do $$
declare
  v_supplier uuid;
  v_rival    uuid;
  v_guest    uuid;
  v_admin    uuid;
  v_dep      text := 'dep-' || gen_random_uuid();
  v_soon     text := 'dep-' || gen_random_uuid();
  v_rival_dep text := 'dep-' || gen_random_uuid();
  v_bk       text := 'bk-' || gen_random_uuid();
  v_mixed    text := 'bk-' || gen_random_uuid();
  v_soon_bk  text := 'bk-' || gen_random_uuid();
  v_until    timestamptz;
  v_n        int;
  r          record;
begin
  raise notice 'departure payment hold';

  v_supplier := vdtest.make_user('dph-supplier@example.test', 'supplier', null, true);
  v_rival    := vdtest.make_user('dph-rival@example.test', 'supplier', null, true);
  v_guest    := vdtest.make_user('dph-guest@example.test', 'visitor');
  v_admin    := vdtest.make_user('dph-ops@example.test', 'admin');

  perform vdtest.act_as_nobody();
  insert into vd_entities (id, kind, owner_id, status, value) values
    (v_dep, 'departure', v_supplier, 'open',
     jsonb_build_object('tour', 'Thukela Falls NYE', 'date', to_char(now() + interval '60 days', 'YYYY-MM-DD'),
                        'maxSeats', 10, 'bookedSeats', 0, 'status', 'open')),
    (v_soon, 'departure', v_supplier, 'open',
     jsonb_build_object('tour', 'Sunrise', 'date', to_char(now() + interval '2 days', 'YYYY-MM-DD'),
                        'maxSeats', 10, 'bookedSeats', 0, 'status', 'open')),
    (v_rival_dep, 'departure', v_rival, 'open',
     jsonb_build_object('tour', 'Rival hike', 'date', to_char(now() + interval '60 days', 'YYYY-MM-DD'),
                        'maxSeats', 10, 'bookedSeats', 0, 'status', 'open'));

  -- An unpaid checkout made 25 minutes ago: the sweep would take it in 5.
  insert into vd_bookings (id, reference, user_id, status, value, created_at)
  values (v_bk, 'DBK-HOLD-1', v_guest, 'pending',
          jsonb_build_object('customerName', 'Anele Guest', 'addons',
                             jsonb_build_array(jsonb_build_object('id', v_dep, 'guests', 1))),
          now() - interval '25 minutes');
  insert into vd_bookings (id, reference, user_id, status, value)
  values (v_mixed, 'DBK-HOLD-MIX', v_guest, 'pending', '{}'::jsonb),
         (v_soon_bk, 'DBK-HOLD-SOON', v_guest, 'pending', '{}'::jsonb);

  perform vdtest.act_as(v_guest);
  perform vd_claim_inventory_holds(v_bk, array[vd_hold_inventory('departure', v_dep, '', 1)]);
  perform vd_claim_inventory_holds(v_mixed, array[
    vd_hold_inventory('departure', v_dep, '', 1),
    vd_hold_inventory('departure', v_rival_dep, '', 1)]);
  perform vd_claim_inventory_holds(v_soon_bk, array[vd_hold_inventory('departure', v_soon, '', 1)]);

  -- ── Who may hold ──────────────────────────────────────────────────────────
  perform vdtest.raises(
    format('select vd_hold_departure_booking(%L, %L, now() + interval ''1 day'')', v_bk, v_dep),
    'not allowed', 'the guest cannot extend their own hold');

  perform vdtest.act_as(v_rival);
  perform vdtest.raises(
    format('select vd_hold_departure_booking(%L, %L, now() + interval ''1 day'')', v_bk, v_dep),
    'not allowed', 'another operator cannot hold seats on this departure');

  perform vdtest.act_as(v_supplier);
  v_until := vd_hold_departure_booking(v_bk, v_dep, now() + interval '1 day');
  perform vdtest.ok(v_until between now() + interval '23 hours' and now() + interval '25 hours',
                    'the operator holds the seats for a day');
  perform vdtest.ok(
    (select hold_expires_at = v_until and value->>'holdExpiresAt' is not null from vd_bookings where id = v_bk),
    'the deadline is stored on the booking, where the guest''s pages read it');
  perform vdtest.ok(
    exists (select 1 from vd_notifications where user_id = v_guest and title like 'Your seat is held%'),
    'the guest is told their seat is held');
  perform vdtest.ok(
    exists (select 1 from vd_audit_log where action = 'booking.payment_hold_set' and entity_id = v_bk),
    'the hold is audited');

  -- At most a week, and never past the start of the departure day.
  v_until := vd_hold_departure_booking(v_bk, v_dep, now() + interval '30 days');
  perform vdtest.ok(v_until <= now() + interval '7 days', 'a hold is capped at 7 days');
  v_until := vd_hold_departure_booking(v_soon_bk, v_soon, now() + interval '7 days');
  perform vdtest.ok(
    v_until <= ((to_char(now() + interval '2 days', 'YYYY-MM-DD'))::date)::timestamp at time zone 'Africa/Johannesburg',
    'a hold ends when the departure day starts');

  -- A booking with another operator's seats is not this operator's to hold.
  perform vdtest.raises(
    format('select vd_hold_departure_booking(%L, %L, now() + interval ''1 day'')', v_mixed, v_dep),
    'another operator', 'an operator cannot hold a booking that includes someone else''s seats');
  perform vdtest.act_as(v_admin);
  perform vdtest.allows(
    format('select vd_hold_departure_booking(%L, %L, now() + interval ''1 day'')', v_mixed, v_dep),
    'Visit Drakensberg ops can');

  -- ── The sweep respects the deadline ───────────────────────────────────────
  perform vdtest.act_as_nobody();
  update vd_bookings set created_at = now() - interval '3 hours' where id in (v_bk, v_mixed, v_soon_bk);
  perform vdtest.act_as_service();
  perform vd_expire_pending_bookings(30);
  perform vdtest.eq((select status from vd_bookings where id = v_bk), 'pending',
                    'a held booking outlives the 30-minute sweep');

  perform vdtest.act_as_nobody();
  update vd_bookings set hold_expires_at = now() - interval '1 minute' where id = v_bk;
  perform vdtest.act_as_service();
  perform vd_expire_pending_bookings(30);
  perform vdtest.eq((select status from vd_bookings where id = v_bk), 'cancelled',
                    'once the deadline passes, the seats go back');
  perform vdtest.eq((select (value->>'bookedSeats')::int from vd_entities where id = v_dep), 1,
                    'and only the lapsed booking''s seat was released');

  -- ── The supplier's list shows the deadline ────────────────────────────────
  perform vdtest.act_as(v_supplier);
  select * into r from vd_departure_bookings(v_soon) where booking_id = v_soon_bk;
  perform vdtest.ok(r.held_by_operator and r.releases_at = (select hold_expires_at from vd_bookings where id = v_soon_bk),
                    'the guests list shows the operator''s deadline as the release time');

  perform vdtest.act_as(v_supplier);
  perform vdtest.raises(
    format('select vd_hold_departure_booking(%L, %L, now() + interval ''1 day'')', v_bk, v_dep),
    'only an unpaid booking', 'a cancelled booking cannot be held');

  raise notice 'departure payment hold: all assertions passed';
end $$;
