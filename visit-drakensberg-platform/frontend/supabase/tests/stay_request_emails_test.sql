-- ============================================================================
-- Guests on request-to-book stays are emailed, once, about what happened.
-- See supabase/migrations/20261227_stay_request_emails.sql.
-- ============================================================================

\set ON_ERROR_STOP on

do $$
declare
  v_supplier uuid;
  v_rival    uuid;
  v_guest    uuid;
  v_value    jsonb := jsonb_build_object('stay', jsonb_build_object('id', 'prop-sre'),
                        'checkIn', to_char(now() + interval '90 days', 'YYYY-MM-DD'),
                        'checkOut', to_char(now() + interval '92 days', 'YYYY-MM-DD'));
  v_id       text;
begin
  raise notice 'stay request emails';
  v_supplier := vdtest.make_user('sre-supplier@example.test', 'supplier', null, true);
  v_rival    := vdtest.make_user('sre-rival@example.test', 'supplier', null, true);
  v_guest    := vdtest.make_user('sre-guest@example.test', 'visitor');

  perform vdtest.act_as_nobody();
  foreach v_id in array array['sre-yes', 'sre-no', 'sre-silent', 'sre-early'] loop
    insert into vd_bookings (id, reference, user_id, supplier_ids, status, value)
    values (v_id, upper(v_id), v_guest, array[v_supplier], 'requested', v_value);
    insert into vd_booking_orders (id, booking_id, reference, supplier_id, user_id, status, value)
    values ('ord-' || v_id, v_id, upper(v_id), v_supplier, v_guest, 'requested',
            '{"items":[{"type":"stay"}]}'::jsonb);
  end loop;

  -- ── Decisions queue an email ──────────────────────────────────────────────
  perform vdtest.act_as(v_rival);
  perform vdtest.raises('select vd_decide_stay_request(''sre-yes'', true)', 'not authorised',
                        'another supplier still cannot decide');
  perform vdtest.act_as(v_supplier);
  perform vd_decide_stay_request('sre-yes', true);
  perform vd_decide_stay_request('sre-early', true);
  perform vd_decide_stay_request('sre-no', false, 'Full');
  perform vdtest.ok(
    (select n.body like '%' || to_char(b.hold_expires_at at time zone 'Africa/Johannesburg', 'DD Mon HH24:MI') || ' (SA time)%'
       from vd_notifications n, vd_bookings b where b.id = 'sre-yes' and n.title = 'Dates confirmed — SRE-YES'),
    'the approval notification gives the deadline in SA time');

  perform vdtest.act_as_service();
  perform vdtest.eq((select count(*)::int from vd_claim_stay_emails()), 0,
                    'the cron leaves a fresh decision to the request that made it');
  perform vdtest.eq((select count(*)::int from vd_claim_stay_emails('sre-yes', 'approved')), 1, 'approval claimed');
  perform vdtest.eq((select count(*)::int from vd_claim_stay_emails('sre-yes', 'approved')), 0, 'but only once');
  update vd_stay_emails set sent_at = now() where booking_id = 'sre-yes';
  update vd_stay_emails set created_at = now() - interval '1 hour' where booking_id = 'sre-no';
  perform vdtest.eq((select string_agg(booking_id || ':' || kind, ',') from vd_claim_stay_emails()), 'sre-no:declined',
                    'the cron picks up a decision email that never went');
  update vd_stay_emails set claimed_at = now() - interval '1 hour', attempts = 5 where booking_id = 'sre-no';
  perform vdtest.eq((select count(*)::int from vd_claim_stay_emails('sre-no')), 0, 'and gives up after five tries');

  -- ── Reminder ──────────────────────────────────────────────────────────────
  perform vdtest.eq(vd_queue_stay_reminders(), 0, 'no reminder with a day left');
  update vd_bookings set hold_expires_at = now() + interval '3 hours' where id = 'sre-yes';
  perform vdtest.eq(vd_queue_stay_reminders(), 0, 'nor straight after the approval email');
  update vd_stay_emails set created_at = now() - interval '20 hours' where booking_id = 'sre-yes';
  perform vdtest.eq(vd_queue_stay_reminders(), 1, 'one reminder near the deadline');
  perform vdtest.eq(vd_queue_stay_reminders(), 0, 'and never a second');

  -- ── Expiry ────────────────────────────────────────────────────────────────
  update vd_bookings set status = 'cancelled' where id = 'sre-early';
  perform vdtest.ok(not exists (select 1 from vd_stay_emails where booking_id = 'sre-early' and kind = 'payment_expired'),
                    'cancelling before the deadline is not an expiry');
  update vd_bookings set hold_expires_at = now() - interval '1 minute' where id = 'sre-yes';
  perform vd_expire_pending_bookings(30);
  perform vdtest.ok(exists (select 1 from vd_stay_emails where booking_id = 'sre-yes' and kind = 'payment_expired'),
                    'a lapsed payment window is queued');
  perform vdtest.ok(exists (select 1 from vd_notifications where user_id = v_guest and title = 'Payment window passed — SRE-YES'),
                    'and shown in the app');
  update vd_bookings set created_at = now() - interval '80 hours' where id = 'sre-silent';
  perform vd_expire_stay_requests(72);
  perform vdtest.ok(exists (select 1 from vd_stay_emails where booking_id = 'sre-silent' and kind = 'request_expired'),
                    'an unanswered request is queued');

  -- ── Server only ───────────────────────────────────────────────────────────
  perform vdtest.ok(not has_function_privilege('authenticated', 'vd_claim_stay_emails(text,text,int)', 'execute')
                    and not has_function_privilege('anon', 'vd_queue_stay_reminders()', 'execute'),
                    'clients cannot work the queue');
  raise notice 'stay request emails: all assertions passed';
end $$;
