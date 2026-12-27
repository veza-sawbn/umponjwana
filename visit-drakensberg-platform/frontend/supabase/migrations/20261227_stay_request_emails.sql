-- ============================================================================
-- Visit Drakensberg — guests on request-to-book stays are actually emailed
-- Run AFTER 20261220_invoice_public_amended.sql.
--
-- THE GAP
--   vd_decide_stay_request, vd_expire_stay_requests and the payment-deadline
--   sweep all act inside the database. The first two write an in-app
--   notification and nothing mails it; the last tells the guest nothing at
--   all. So a guest whose dates were confirmed had 12–24 hours to pay and no
--   way to know, unless they happened to sign in.
--
-- THE FIX
--   1. vd_stay_emails — a queue with one row per (booking, kind), so nobody is
--      mailed the same thing twice. The app sends; the database only records
--      that something is due.
--   2. A trigger on vd_bookings queues the row for every status change that
--      matters, whichever function made it, and adds the in-app notification
--      the payment deadline never had.
--   3. vd_claim_stay_emails / vd_queue_stay_reminders — used by
--      /api/stay-requests/decide (at once) and /api/cron/stay-request-emails
--      (reminders, expiries, and retries of anything that failed).
--   4. The approval notification gives the deadline in South African time. It
--      said UTC, two hours earlier than the guest's clock.
--
--   Only changes made after this runs are queued: no backlog is mailed.
-- ============================================================================
-- @rollback: drop trigger vd_queue_stay_email_trg on vd_bookings; drop functions vd_queue_stay_email(), vd_claim_stay_emails(text, text, int), vd_queue_stay_reminders(); drop table vd_stay_emails; re-run 20260902_stay_booking_requests.sql §4

-- ── 1. The queue ────────────────────────────────────────────────────────────
create table if not exists vd_stay_emails (
  booking_id text not null references vd_bookings(id) on delete cascade,
  kind       text not null check (kind in
    ('approved', 'declined', 'request_expired', 'payment_reminder', 'payment_expired')),
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  attempts   int not null default 0,
  sent_at    timestamptz,
  -- Settled without sending: overtaken by events (paid, cancelled) by the time
  -- it was due.
  skipped_at timestamptz,
  last_error text,
  primary key (booking_id, kind)
);
create index if not exists vd_stay_emails_due_idx
  on vd_stay_emails (created_at) where sent_at is null and skipped_at is null;

-- Server only: RLS on with no policies, and no grants to clients.
alter table vd_stay_emails enable row level security;
revoke all on vd_stay_emails from public, anon, authenticated;
grant select, insert, update on vd_stay_emails to service_role;

-- ── 2. Queue on status change ───────────────────────────────────────────────
create or replace function public.vd_queue_stay_email()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_kind text;
begin
  if coalesce(new.value->'stay'->>'id', '') = '' then return new; end if;

  v_kind := case
    when old.status = 'requested' and new.status = 'pending'  then 'approved'
    when old.status = 'requested' and new.status = 'declined' then 'declined'
    when old.status = 'requested' and new.status = 'expired'  then 'request_expired'
    -- Only a deadline that has really passed: a guest or staff member
    -- cancelling an unpaid booking early is not an expiry.
    when old.status = 'pending' and new.status = 'cancelled'
         and old.hold_expires_at <= now()                     then 'payment_expired'
  end;
  if v_kind is null then return new; end if;

  insert into vd_stay_emails (booking_id, kind) values (new.id, v_kind)
  on conflict do nothing;

  if v_kind = 'payment_expired' and new.user_id is not null then
    insert into vd_notifications (user_id, type, title, body, link) values (
      new.user_id, 'cancellation',
      'Payment window passed — ' || new.reference,
      'We did not receive payment in time, so your room has been released. '
        || 'You are welcome to request the dates again.',
      '/account'
    );
  end if;
  return new;
end;
$$;
revoke all on function public.vd_queue_stay_email() from public, anon, authenticated;

drop trigger if exists vd_queue_stay_email_trg on vd_bookings;
create trigger vd_queue_stay_email_trg
  after update of status on vd_bookings
  for each row when (old.status is distinct from new.status)
  execute function public.vd_queue_stay_email();

-- ── 3. Sending ──────────────────────────────────────────────────────────────
-- Reminders: room still held and unpaid, 4 hours or less left. Not within two
-- hours of the approval email, which on a last-minute stay already says it.
create or replace function public.vd_queue_stay_reminders()
returns int language plpgsql security definer set search_path = public as $$
declare v_count int;
begin
  insert into vd_stay_emails (booking_id, kind)
  select b.id, 'payment_reminder'
    from vd_bookings b
   where b.status = 'pending'
     and coalesce(b.value->'stay'->>'id', '') <> ''
     and b.hold_expires_at > now()
     and b.hold_expires_at <= now() + interval '4 hours'
     and not exists (
       select 1 from vd_stay_emails e
        where e.booking_id = b.id and e.kind = 'approved'
          and e.created_at > now() - interval '2 hours')
  on conflict do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function public.vd_queue_stay_reminders() from public, anon, authenticated;
grant execute on function public.vd_queue_stay_reminders() to service_role;

-- Take emails to send. A claim lapses after 10 minutes, so a crashed sender's
-- work is retried; five attempts, then it is left for a person to look at.
-- With no booking named (the cron), a decision made in the last 5 minutes is
-- left alone: the request that made it is sending that one itself.
create or replace function public.vd_claim_stay_emails(
  p_booking_id text default null, p_kind text default null, p_limit int default 25
) returns table (booking_id text, kind text)
language sql security definer set search_path = public as $$
  update vd_stay_emails e
     set claimed_at = now(), attempts = e.attempts + 1
    from (
      select q.booking_id, q.kind from vd_stay_emails q
       where q.sent_at is null and q.skipped_at is null and q.attempts < 5
         and (q.claimed_at is null or q.claimed_at < now() - interval '10 minutes')
         and (p_booking_id is null or q.booking_id = p_booking_id)
         and (p_kind is null or q.kind = p_kind)
         and (p_booking_id is not null
              or q.kind not in ('approved', 'declined')
              or q.created_at < now() - interval '5 minutes')
       order by q.created_at
       limit p_limit
       for update skip locked
    ) due
   where e.booking_id = due.booking_id and e.kind = due.kind
  returning e.booking_id, e.kind
$$;
revoke all on function public.vd_claim_stay_emails(text, text, int) from public, anon, authenticated;
grant execute on function public.vd_claim_stay_emails(text, text, int) to service_role;

-- ── 4. The decision, with the deadline in South African time ────────────────
-- Otherwise exactly 20260902_stay_booking_requests.sql §4.
create or replace function public.vd_decide_stay_request(
  p_booking_id text,
  p_approve    boolean,
  p_reason     text default ''
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_supplier uuid;
  v_booking record;
  v_room_id text;
  v_check_in text;
  v_check_out text;
  v_units int;
  v_deadline timestamptz;
  v_value jsonb;
  v_status text;
begin
  if auth.uid() is null then raise exception 'authentication required'; end if;

  -- The stay order on this booking identifies the property's operator.
  select o.supplier_id into v_supplier
    from vd_booking_orders o
   where o.booking_id = p_booking_id
     and exists (
       select 1 from jsonb_array_elements(coalesce(o.value->'items', '[]'::jsonb)) i
       where i->>'type' = 'stay'
     )
   limit 1;

  if v_supplier is null then
    raise exception 'no stay on this booking to decide on';
  end if;

  -- coalesce for the same reason as in vd_expire_stay_requests below: a
  -- NULL inside the disjunction would make `not (...)` NULL, and IF would
  -- wave it through. The auth.uid() guard above already rules that out here,
  -- but an authorisation check should not depend on a check three
  -- statements away staying where it is.
  if not coalesce(
    v_supplier = auth.uid()
    or has_supplier_permission(v_supplier, 'manage_bookings')
    or is_admin()
  , false) then
    raise exception 'not authorised to decide this request';
  end if;

  select * into v_booking from vd_bookings where id = p_booking_id;
  if not found then raise exception 'booking not found'; end if;
  if v_booking.status <> 'requested' then
    raise exception 'this request has already been % ', v_booking.status;
  end if;

  v_value     := coalesce(v_booking.value, '{}'::jsonb);
  v_room_id   := v_value->'stay'->>'roomId';
  v_check_in  := v_value->>'checkIn';
  v_check_out := v_value->>'checkOut';

  if not p_approve then
    v_status := 'declined';
    v_value := v_value || jsonb_build_object(
      'status', v_status,
      'declineReason', coalesce(nullif(p_reason, ''), 'The property cannot accommodate these dates.')
    );
    update vd_bookings set status = v_status, value = v_value, hold_expires_at = null
      where id = p_booking_id and status = 'requested';
    update vd_booking_orders set status = v_status where booking_id = p_booking_id;

    insert into vd_notifications (user_id, type, title, body, link) values (
      v_booking.user_id, 'info',
      'Stay request declined — ' || v_booking.reference,
      coalesce(nullif(p_reason, ''), 'The property cannot accommodate your dates.') ||
        ' You have not been charged.',
      '/checkout/success?id=' || p_booking_id
    );

    return jsonb_build_object('status', v_status, 'holdExpiresAt', null);
  end if;

  -- Approving takes the room for real, so it goes through the same capacity
  -- gate an instant booking does — the operator may have taken the last unit
  -- elsewhere since the guest asked.
  if v_room_id is not null then
    perform pg_advisory_xact_lock(hashtext(v_room_id));
    select coalesce((value->>'units')::int, 1) into v_units
      from vd_entities where id = v_room_id and kind = 'room';
    if not found then raise exception 'room not found'; end if;
    if vd_room_booked_count(v_room_id, v_check_in, v_check_out) >= v_units then
      raise exception 'room sold out for these dates';
    end if;
  end if;

  v_deadline := vd_stay_payment_deadline(v_check_in);
  v_status   := 'pending';
  v_value    := v_value || jsonb_build_object(
    'status', v_status,
    'holdExpiresAt', to_char(v_deadline at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  );

  update vd_bookings
     set status = v_status, value = v_value, hold_expires_at = v_deadline
   where id = p_booking_id and status = 'requested';
  update vd_booking_orders set status = v_status where booking_id = p_booking_id;

  insert into vd_notifications (user_id, type, title, body, link) values (
    v_booking.user_id, 'approval',
    'Dates confirmed — ' || v_booking.reference,
    'The property confirmed your dates and is holding your room. Pay by ' ||
      to_char(v_deadline at time zone 'Africa/Johannesburg', 'DD Mon HH24:MI') || ' (SA time) to confirm your booking.',
    '/checkout/success?id=' || p_booking_id
  );

  return jsonb_build_object(
    'status', v_status,
    'holdExpiresAt', to_char(v_deadline at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  );
end;
$$;
grant execute on function public.vd_decide_stay_request(text, boolean, text) to authenticated;
