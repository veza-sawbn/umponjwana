-- ============================================================================
-- Overriding a part-paid invoice — add and remove lines after a deposit, with
-- a reason on record. See supabase/migrations/20261219_invoice_override.sql.
-- ============================================================================

\set ON_ERROR_STOP on

do $$
declare
  v_admin     uuid;
  v_finance   uuid;
  v_customer  uuid;
  v_hikes     uuid;
  v_transport uuid;
  v_res       jsonb;
  v_order     text;
  v_invoice   text;
  v_hike_id   text;
  v_extra_id  text;
  v_lines     jsonb;
  v_hike      jsonb;
  v_shuttle   jsonb;
  v_i         vd_invoices%rowtype;
  v_o         vd_orders%rowtype;
  v_l         vd_order_lines%rowtype;
  v_h         vd_invoice_overrides%rowtype;
  v_n         numeric;
  v_m         numeric;
  v_count     int;
begin
  raise notice 'invoice override';

  v_admin     := vdtest.make_user('ovr-admin@example.test', 'admin');
  v_finance   := vdtest.make_user('ovr-finance@example.test', 'visitor', 'finance');
  v_customer  := vdtest.make_user('ovr-customer@example.test', 'visitor');
  v_hikes     := vdtest.make_user('ovr-hikes@example.test', 'supplier', null, true);
  v_transport := vdtest.make_user('ovr-shuttle@example.test', 'supplier', null, true);

  insert into vd_finance_settings (key, value) values
    ('vat_rate', '0.15'), ('service_fee_rate', '0'), ('default_commission_rate', '0.10')
  on conflict (key) do update set value = excluded.value;

  -- Hike R2000 + platform extra R500 = R2500, VAT R375, total R2875.
  perform vdtest.act_as(v_admin);
  v_res := vd_create_order(
    jsonb_build_object('guest', true, 'customerName', 'Thandi', 'customerEmail', 'thandi@example.test',
                       'tripName', 'Amphitheatre weekend'),
    jsonb_build_array(
      jsonb_build_object('supplierId', v_hikes, 'supplierName', 'Umphafa Berg Tours', 'category', 'hike',
        'title', 'Tugela Gorge hike', 'quantity', 2, 'unitPrice', 1000),
      jsonb_build_object('category', 'extra', 'title', 'Packed lunch', 'quantity', 1, 'unitPrice', 500)),
    null, null, null);
  v_order   := v_res->>'orderId';
  v_invoice := v_res->>'invoiceId';
  select id into v_hike_id  from vd_order_lines where order_id = v_order and category = 'hike';
  select id into v_extra_id from vd_order_lines where order_id = v_order and category = 'extra';

  perform vd_record_order_payment(v_order, 1000, 'deposit', 'eft', 'OVR-DEP-1', '');
  update vd_order_lines set assigned_name = 'Sipho' where id = v_hike_id;

  perform vdtest.raises(
    format('select vd_update_order(%L, %L::jsonb, %L::jsonb)', v_order, '{}', '[]'),
    'payments recorded', 'the ordinary edit is still locked once a deposit is in');

  v_hike := jsonb_build_object('lineId', v_hike_id, 'supplierId', v_hikes, 'category', 'hike',
    'title', 'Tugela Gorge hike', 'quantity', 2, 'unitPrice', 1000);
  v_shuttle := jsonb_build_object('supplierId', v_transport, 'supplierName', 'Berg Shuttles', 'category', 'shuttle',
    'title', 'Shuttle from Bergville', 'quantity', 2, 'unitPrice', 150);
  -- Keep the hike, drop the lunch, add a shuttle: R2300 + VAT R345 = R2645.
  v_lines := jsonb_build_array(v_hike, v_shuttle);

  -- ── Who, and why ─────────────────────────────────────────────────────────
  perform vdtest.act_as(v_customer);
  perform vdtest.raises(
    format('select vd_override_invoice(%L, %L::jsonb, %L::jsonb, %L)', v_invoice, '{}', v_lines, 'Changed plans'),
    'admin only', 'a customer cannot override their invoice');
  perform vdtest.act_as(v_finance);
  perform vdtest.raises(
    format('select vd_override_invoice(%L, %L::jsonb, %L::jsonb, %L)', v_invoice, '{}', v_lines, 'Changed plans'),
    'admin only', 'finance staff cannot re-price lines either (same rule as editing)');
  perform vdtest.act_as(v_admin);
  perform vdtest.raises(
    format('select vd_override_invoice(%L, %L::jsonb, %L::jsonb, %L)', v_invoice, '{}', v_lines, '   '),
    'reason .* required', 'an override needs a reason');
  perform vdtest.raises(
    format('select vd_override_invoice(%L, %L::jsonb, %L::jsonb, %L)', v_invoice, '{}', '[]', 'Changed plans'),
    'at least one line', 'an override cannot empty the invoice');
  perform vdtest.raises(
    format('select vd_override_invoice(%L, %L::jsonb, %L::jsonb, %L)', v_invoice, '{}',
      jsonb_build_array(v_hike || '{"lineId":"vdl-not-mine"}'), 'Changed plans'),
    'not on this invoice', 'a line from another order cannot be pulled in');

  -- ── Add and remove after a deposit ───────────────────────────────────────
  v_res := vd_override_invoice(v_invoice, '{}'::jsonb, v_lines,
    'Customer dropped the packed lunch and asked for a shuttle from Bergville');

  perform vdtest.act_as_nobody();
  select * into v_i from vd_invoices where id = v_invoice;
  select * into v_o from vd_orders where id = v_order;
  perform vdtest.eq(v_i.total, 2645::numeric, 'the invoice is re-priced');
  perform vdtest.eq(v_i.amount_paid, 1000::numeric, 'the deposit stays on the invoice');
  perform vdtest.eq(v_i.balance, 1645::numeric, 'balance is the new total less the deposit');
  perform vdtest.eq(v_i.status, 'partial', 'still part-paid');
  perform vdtest.ok(v_i.overridden_at is not null, 'the invoice records when it was overridden');
  perform vdtest.ok((vd_invoice_public(v_invoice)->'invoice'->>'overridden_at') is not null,
    'the customer''s link carries the amended date (20261220_invoice_public_amended.sql)');
  perform vdtest.ok(not (vd_invoice_public(v_invoice)->'invoice' ? 'override_reason'),
    'but never the reason');
  perform vdtest.eq(jsonb_array_length(v_i.lines), 2, 'the customer document lists the two lines');
  perform vdtest.eq(v_i.lines->1->>'title', 'Shuttle from Bergville', 'in the order staff gave them');
  perform vdtest.eq(v_o.total_value, 2645::numeric, 'order total follows');
  perform vdtest.eq(v_o.amount_paid, 1000::numeric, 'order keeps the deposit');
  perform vdtest.eq(v_o.outstanding_balance, 1645::numeric, 'order balance follows');
  perform vdtest.eq(v_o.payment_status, 'deposit', 'order still shows a deposit');

  select * into v_l from vd_order_lines where id = v_hike_id;
  perform vdtest.ok(found, 'the kept hike line keeps its id');
  perform vdtest.eq(v_l.assigned_name, 'Sipho', 'and its assigned guide');
  perform vdtest.eq(v_l.payment_status, 'partial', 'and shows part-paid');
  perform vdtest.ok(not exists (select 1 from vd_order_lines where id = v_extra_id), 'the dropped lunch is gone');
  select * into v_l from vd_order_lines where order_id = v_order and category = 'shuttle';
  perform vdtest.eq(v_l.supplier_id, v_transport, 'the new shuttle routes to its supplier');
  perform vdtest.eq(v_l.supplier_share, 270::numeric, 'with its payout worked out (300 less 10%)');

  select count(*) into v_count from vd_order_payments where order_id = v_order and status = 'completed';
  perform vdtest.eq(v_count, 1, 'the deposit payment is untouched');

  select * into v_h from vd_invoice_overrides where invoice_id = v_invoice;
  perform vdtest.eq(v_h.reason, 'Customer dropped the packed lunch and asked for a shuttle from Bergville', 'the history keeps the reason');
  perform vdtest.eq(v_h.actor_id, v_admin, 'and who did it');
  perform vdtest.eq((v_h.previous->>'total')::numeric, 2875::numeric, 'and what the invoice said before');
  perform vdtest.eq(jsonb_array_length(v_h.previous->'invoiceLines'), 2, 'including its old lines');
  perform vdtest.eq((v_h.next->>'total')::numeric, 2645::numeric, 'and after');
  perform vdtest.eq(v_h.lines_added, 1, 'one line added');
  perform vdtest.eq(v_h.lines_removed, 1, 'one removed');
  perform vdtest.eq(v_h.lines_changed, 0, 'and the kept line was not re-priced');
  perform vdtest.ok(exists (select 1 from vd_audit_log where action = 'invoice.overridden' and entity_id = v_invoice),
    'the override is in the audit log');

  select sum(debit), sum(credit) into v_n, v_m from vd_ledger_entries where order_id = v_order;
  perform vdtest.eq(v_n, v_m, 'the ledger balances');
  select sum(debit - credit) into v_n from vd_ledger_entries where order_id = v_order and account_code = '1100';
  perform vdtest.eq(v_n, 1645::numeric, 'the receivable is exactly what is still owed');
  select sum(debit - credit) into v_n from vd_ledger_entries where order_id = v_order and account_code = '1000';
  perform vdtest.eq(v_n, 1000::numeric, 'cash still shows the deposit');
  select sum(credit - debit) into v_n from vd_ledger_entries where order_id = v_order and account_code = '2000';
  perform vdtest.eq(v_n, 2070::numeric, 'supplier payable covers the hike and the shuttle');
  select sum(credit - debit) into v_n from vd_ledger_entries where order_id = v_order and account_code = '2200';
  perform vdtest.eq(v_n, 345::numeric, 'VAT is on the new figures');

  -- ── Cut below what was paid: the excess is owed back ─────────────────────
  perform vdtest.act_as(v_admin);
  v_res := vd_override_invoice(v_invoice, '{}'::jsonb,
    jsonb_build_array(v_shuttle || jsonb_build_object('lineId',
      (select id from vd_order_lines where order_id = v_order and category = 'shuttle'))),
    'Hike cancelled by the operator — weather');
  perform vdtest.eq((v_res->>'refundDue')::numeric, 655::numeric, 'R1000 paid against R345 leaves R655 to refund');
  perform vdtest.act_as_nobody();
  select * into v_i from vd_invoices where id = v_invoice;
  select * into v_o from vd_orders where id = v_order;
  perform vdtest.eq(v_i.status, 'paid', 'the invoice is paid in full');
  perform vdtest.eq(v_i.balance, 0::numeric, 'with nothing left to pay');
  perform vdtest.eq(v_o.refund_balance, 655::numeric, 'the order owes the customer R655');
  select sum(debit - credit) into v_n from vd_ledger_entries where order_id = v_order and account_code = '1100';
  perform vdtest.eq(v_n, 0::numeric, 'no receivable left');
  select sum(credit - debit) into v_n from vd_ledger_entries where order_id = v_order and account_code = '2100';
  perform vdtest.eq(v_n, 655::numeric, 'the excess sits in refund liability');
  select sum(debit), sum(credit) into v_n, v_m from vd_ledger_entries where order_id = v_order;
  perform vdtest.eq(v_n, v_m, 'the ledger still balances');

  -- ── And back up: the refund owing goes away ──────────────────────────────
  perform vdtest.act_as(v_admin);
  v_res := vd_override_invoice(v_invoice, '{}'::jsonb,
    jsonb_build_array(v_shuttle || jsonb_build_object('lineId',
      (select id from vd_order_lines where order_id = v_order and category = 'shuttle')),
      v_hike - 'lineId'),
    'Operator rescheduled the hike for the Sunday');
  perform vdtest.act_as_nobody();
  select * into v_o from vd_orders where id = v_order;
  perform vdtest.eq(v_o.refund_balance, 0::numeric, 'no refund owing any more');
  perform vdtest.eq(v_o.outstanding_balance, 1645::numeric, 'R1645 to pay again');
  select sum(credit - debit) into v_n from vd_ledger_entries where order_id = v_order and account_code = '2100';
  perform vdtest.eq(v_n, 0::numeric, 'refund liability is cleared');
  select sum(debit - credit) into v_n from vd_ledger_entries where order_id = v_order and account_code = '1100';
  perform vdtest.eq(v_n, 1645::numeric, 'the receivable is back');
  select count(*) into v_count from vd_invoice_overrides where invoice_id = v_invoice;
  perform vdtest.eq(v_count, 3, 'each override has its own history row');

  -- ── A gratuity added at payment is carried over untouched ────────────────
  perform vdtest.act_as_service();
  perform vd_apply_order_tip(v_order, 100);
  perform vd_record_order_payment(v_order, 100, 'payment', 'card', 'OVR-TIP-1', '');
  perform vdtest.act_as(v_admin);
  perform vdtest.raises(
    format('select vd_override_invoice(%L, %L::jsonb, %L::jsonb, %L)', v_invoice, '{}',
      jsonb_build_array(v_shuttle || jsonb_build_object('lineId',
        (select id from vd_order_lines where order_id = v_order and category = 'tip' limit 1))), 'x'),
    'gratuities', 'a gratuity line cannot be edited');
  v_res := vd_override_invoice(v_invoice, '{}'::jsonb,
    jsonb_build_array(v_shuttle || jsonb_build_object('lineId',
      (select id from vd_order_lines where order_id = v_order and category = 'shuttle'))),
    'Hike cancelled again');
  perform vdtest.act_as_nobody();
  select * into v_i from vd_invoices where id = v_invoice;
  perform vdtest.eq(v_i.total, 445::numeric, 'R345 plus the R100 gratuity, which carries no VAT');
  perform vdtest.eq(v_i.lines->-1->>'category', 'tip', 'the gratuity stays on the document');
  select count(*) into v_count from vd_order_lines where order_id = v_order and category = 'tip';
  perform vdtest.ok(v_count > 0, 'and on the order');
  select sum(debit), sum(credit) into v_n, v_m from vd_ledger_entries where order_id = v_order;
  perform vdtest.eq(v_n, v_m, 'the ledger balances with a gratuity');
  select sum(debit - credit) into v_n from vd_ledger_entries where order_id = v_order and account_code = '1100';
  perform vdtest.eq(v_n, 0::numeric, 'R1100 paid against R445 — nothing receivable');
  select sum(credit - debit) into v_n from vd_ledger_entries where order_id = v_order and account_code = '2100';
  perform vdtest.eq(v_n, 655::numeric, 'R655 owed back');

  -- ── Settled lines are fixed ──────────────────────────────────────────────
  perform vdtest.act_as(v_admin);
  v_res := vd_create_order(
    jsonb_build_object('guest', true, 'customerName', 'Lwazi', 'customerEmail', 'lwazi@example.test'),
    jsonb_build_array(
      jsonb_build_object('supplierId', v_hikes, 'category', 'hike', 'title', 'Cathedral Peak', 'quantity', 1, 'unitPrice', 2000),
      jsonb_build_object('category', 'extra', 'title', 'Park fees', 'quantity', 1, 'unitPrice', 500)),
    null, null, null);
  v_order := v_res->>'orderId';
  v_invoice := v_res->>'invoiceId';
  perform vd_record_order_payment(v_order, 500, 'deposit', 'eft', 'OVR-DEP-2', '');
  select id into v_hike_id from vd_order_lines where order_id = v_order and category = 'hike';
  select id into v_extra_id from vd_order_lines where order_id = v_order and category = 'extra';
  update vd_order_lines set settlement_status = 'settled' where id = v_hike_id;
  v_hike := jsonb_build_object('lineId', v_hike_id, 'supplierId', v_hikes, 'category', 'hike',
    'title', 'Cathedral Peak', 'quantity', 1, 'unitPrice', 2000);

  perform vdtest.raises(
    format('select vd_override_invoice(%L, %L::jsonb, %L::jsonb, %L)', v_invoice, '{}',
      jsonb_build_array(jsonb_build_object('lineId', v_extra_id, 'category', 'extra', 'title', 'Park fees', 'quantity', 1, 'unitPrice', 500)), 'x'),
    'cannot be removed', 'a line settled to its supplier cannot be removed');
  perform vdtest.raises(
    format('select vd_override_invoice(%L, %L::jsonb, %L::jsonb, %L)', v_invoice, '{}',
      jsonb_build_array(jsonb_set(v_hike, '{unitPrice}', '2500')), 'x'),
    'cannot change', 'nor re-priced');
  perform vdtest.allows(
    format('select vd_override_invoice(%L, %L::jsonb, %L::jsonb, %L)', v_invoice, '{}',
      jsonb_build_array(jsonb_set(v_hike, '{title}', '"Cathedral Peak summit"'),
        jsonb_build_object('category', 'extra', 'title', 'Porter', 'quantity', 1, 'unitPrice', 800)),
      'Swapped park fees for a porter'),
    'but it can be kept, renamed, alongside new lines');

  -- ── A schedule that no longer fits is cleared, and says so ───────────────
  perform vd_set_invoice_payment_schedule(v_invoice,
    '{"kind":"deposit","instalments":[{"label":"Deposit","amount":3000},{"label":"Balance","amount":0}]}'::jsonb);
  v_res := vd_override_invoice(v_invoice, '{}'::jsonb, jsonb_build_array(v_hike), 'Porter no longer needed');
  perform vdtest.eq((v_res->>'scheduleCleared')::boolean, true, 'a R3000 deposit on a R2300 invoice is cleared');
  select payment_schedule into v_lines from vd_invoices where id = v_invoice;
  perform vdtest.ok(v_lines is null, 'the invoice is back to pay in full');

  -- ── What it refuses ──────────────────────────────────────────────────────
  perform vd_void_invoice(v_invoice, 'test');
  perform vdtest.raises(
    format('select vd_override_invoice(%L, %L::jsonb, %L::jsonb, %L)', v_invoice, '{}', jsonb_build_array(v_hike), 'x'),
    'void', 'a void invoice cannot be overridden');

  raise notice 'invoice override: all assertions passed';
end $$;
