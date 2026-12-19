-- ============================================================================
-- Visit Drakensberg — Override a part-paid invoice
-- Run AFTER 20261101_invoice_line_discounts.sql.
--
-- vd_update_order (20260803, redefined in 20261101) re-prices an invoice only
-- while nothing has been paid. Once a deposit is in, staff had no way to add
-- the extra night the customer asked for, or take off the activity that was
-- rained out, short of voiding the invoice — which reverses the deposit too.
--
-- vd_override_invoice changes the lines of an invoice that has taken money,
-- and keeps that money where it is:
--
--   * Payments already received stay on the order and the invoice. The new
--     balance is the new total less what has been paid. When the new total is
--     below what has been paid, the excess becomes a refund owing
--     (vd_orders.refund_balance), booked to Refund Liability (2100), the same
--     way vd_cancel_order books it.
--
--   * A reason is required. Every override writes a row to
--     vd_invoice_overrides holding the reason, who did it, and the invoice's
--     figures and lines before and after, so the paper trail shows exactly
--     what the customer was first asked to pay and why it changed. The
--     invoice itself only gains overridden_at: customers can read their own
--     invoice rows, and the reason is written for staff, not for them.
--
--   * Lines keep their identity. A submitted line carrying the lineId of one
--     of the order's lines updates that line in place, so its payment and
--     fulfilment status, assigned guide, tickets and any manual allocation
--     survive. A line whose amounts did not change is not re-priced at all.
--     Lines left out are removed; lines without a lineId are added.
--
--   * Two kinds of line are never touched:
--       - a line already allocated or settled to its supplier: its payout is
--         fixed, so it cannot be removed or re-priced (its wording can change);
--       - a guest gratuity (category 'tip', added by vd_apply_order_tip after
--         payment): it is carried over as is and is not part of the edit.
--
--   * The ledger: the order's sales journals (every journal on the order that
--     does not move cash, account 1000) are reversed and the sale is posted
--     again from the new figures. Payment, refund and void journals, which do
--     move cash, are left alone, so cash and the receivable stay correct.
--
--   * A payment schedule whose earlier instalments no longer fit under the new
--     total is cleared rather than left invalid; the result says so, so staff
--     can set new terms.
--
-- Refused: a void or refunded invoice, a cancelled order, an order with a
-- refund already paid out (a credit note is needed there), and anyone who is
-- not an admin (the same people who can edit an unpaid invoice).
-- ============================================================================
-- @rollback: additive — new table, columns and function; vd_update_order is untouched

alter table vd_invoices add column if not exists overridden_at   timestamptz;

create table if not exists vd_invoice_overrides (
  id              uuid primary key default gen_random_uuid(),
  invoice_id      text not null references vd_invoices(id) on delete cascade,
  order_id        text not null references vd_orders(id) on delete cascade,
  invoice_number  text not null,
  reason          text not null check (length(btrim(reason)) > 0),
  actor_id        uuid references auth.users(id) on delete set null,
  -- {subtotal, serviceFee, tax, total, amountPaid, balance, status, lines}
  previous        jsonb not null,
  next            jsonb not null,
  lines_added     int not null default 0,
  lines_removed   int not null default 0,
  lines_changed   int not null default 0,
  refund_due      numeric not null default 0,
  schedule_cleared boolean not null default false,
  created_at      timestamptz not null default now()
);
create index if not exists vd_invoice_overrides_invoice_idx on vd_invoice_overrides (invoice_id, created_at desc);

alter table vd_invoice_overrides enable row level security;

-- Written only by vd_override_invoice (security definer). Staff read it; the
-- customer never does — it holds internal reasons.
drop policy if exists "Finance read invoice overrides" on vd_invoice_overrides;
create policy "Finance read invoice overrides" on vd_invoice_overrides
  for select using (is_finance());

grant select on vd_invoice_overrides to authenticated;

create or replace function public.vd_override_invoice(
  p_invoice_id text,
  p_order      jsonb,
  p_lines      jsonb,
  p_reason     text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_reason   text := btrim(coalesce(p_reason, ''));
  v_invoice  vd_invoices%rowtype;
  v_order    vd_orders%rowtype;
  v_existing vd_order_lines%rowtype;
  v_vat_rate numeric := coalesce((select (value #>> '{}')::numeric from vd_finance_settings where key = 'vat_rate'), 0.15);
  v_service_fee_rate numeric := coalesce((select (value #>> '{}')::numeric from vd_finance_settings where key = 'service_fee_rate'), 0.12);
  v_default_commission numeric := coalesce((select (value #>> '{}')::numeric from vd_finance_settings where key = 'default_commission_rate'), 0.12);
  v_line jsonb;
  v_line_id text;
  v_seen text[] := '{}';
  v_kept text[] := '{}';         -- existing lines carried over without re-pricing
  v_written text[] := '{}';      -- every line, in the order the invoice lists them
  v_new_id text;
  v_supplier uuid;
  v_supplier_name text;
  v_qty numeric; v_unit numeric;
  v_gross numeric; v_discount numeric; v_net numeric;
  v_funded text; v_reason_line text; v_basis numeric;
  v_comm_rate numeric; v_comm numeric; v_pfee_rate numeric; v_pfee numeric;
  v_supplier_share numeric; v_platform_share numeric;
  v_unchanged boolean;
  v_items_subtotal numeric := 0; -- what the fee and VAT are worked on
  v_tips numeric := 0;           -- gratuities: in the total, outside fee/VAT
  v_service_fee numeric;
  v_tax numeric;
  v_total numeric;
  v_effective_vat numeric;
  v_sum_supplier numeric := 0;
  v_sum_commission numeric := 0;
  v_platform_discount numeric := 0;
  v_platform_revenue numeric;
  v_journal uuid := gen_random_uuid();
  v_reversal uuid := gen_random_uuid();
  v_paid numeric;
  v_refund_due numeric;
  v_order_status text;
  v_invoice_status text;
  v_line_status text;
  v_prev_lines jsonb;
  v_inv_lines jsonb;
  v_schedule jsonb;
  v_schedule_cleared boolean := false;
  v_added int := 0; v_removed int := 0; v_changed int := 0;
  v_override_id uuid;
  v_previous jsonb;
begin
  if not coalesce(is_admin(), false) then
    raise exception 'admin only';
  end if;
  if v_reason = '' then
    raise exception 'a reason for the override is required';
  end if;
  if length(v_reason) > 1000 then
    raise exception 'the reason is too long (1000 characters at most)';
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'an invoice needs at least one line';
  end if;

  select * into v_invoice from vd_invoices where id = p_invoice_id;
  if not found then raise exception 'invoice not found'; end if;

  -- Order first, then invoice: the same order vd_record_order_payment takes
  -- its locks in, so a payment arriving mid-override waits rather than deadlocks.
  select * into v_order from vd_orders where id = v_invoice.order_id for update;
  if not found then raise exception 'order not found'; end if;
  select * into v_invoice from vd_invoices where id = p_invoice_id for update;

  if v_invoice.status = 'void' then
    raise exception 'invoice % is void — reissue it instead', v_invoice.invoice_number;
  end if;
  if v_invoice.status = 'refunded' then
    raise exception 'invoice % has been refunded', v_invoice.invoice_number;
  end if;
  if v_order.booking_status = 'cancelled' then
    raise exception 'order % is cancelled', v_order.order_number;
  end if;
  if exists (select 1 from vd_order_payments
              where order_id = v_order.id and direction = 'out' and status <> 'reversed') then
    raise exception 'order % has had a refund paid out — raise a credit note instead', v_order.order_number;
  end if;

  -- What the invoice said before, for the history row.
  select coalesce(jsonb_agg(to_jsonb(l) - 'value' order by l.created_at), '[]'::jsonb)
    into v_prev_lines from vd_order_lines l where l.order_id = v_order.id;
  v_previous := jsonb_build_object(
    'subtotal', v_invoice.subtotal, 'serviceFee', v_invoice.service_fee, 'tax', v_invoice.tax_amount,
    'total', v_invoice.total, 'amountPaid', v_invoice.amount_paid, 'balance', v_invoice.balance,
    'status', v_invoice.status, 'invoiceLines', v_invoice.lines, 'orderLines', v_prev_lines);

  -- ── Pass 1: validate, and work out the subtotal ──────────────────────────
  for v_line in select * from jsonb_array_elements(p_lines) loop
    v_line_id := nullif(v_line->>'lineId', '');
    v_qty  := coalesce(nullif(v_line->>'quantity', '')::numeric, 1);
    v_unit := coalesce(nullif(v_line->>'unitPrice', '')::numeric, 0);
    v_gross := coalesce(nullif(v_line->>'grossAmount', '')::numeric, v_unit * v_qty);
    if v_qty <= 0 then raise exception 'the quantity on "%" must be more than zero', coalesce(v_line->>'title', 'a line'); end if;
    if v_gross < 0 then raise exception 'the price on "%" cannot be negative', coalesce(v_line->>'title', 'a line'); end if;
    v_discount := vd_line_discount(v_line, v_gross);
    if v_line_id is null and v_line->>'category' = 'tip' then
      raise exception 'gratuities are added by the guest when paying, not by hand';
    end if;

    if v_line_id is not null then
      if v_line_id = any (v_seen) then raise exception 'line % appears twice', v_line_id; end if;
      v_seen := v_seen || v_line_id;
      select * into v_existing from vd_order_lines where id = v_line_id and order_id = v_order.id;
      if not found then raise exception 'line % is not on this invoice', v_line_id; end if;
      if v_existing.category = 'tip' then
        raise exception 'gratuities are kept as they are and cannot be edited';
      end if;

      v_supplier := case when coalesce(v_line->>'supplierId','') ~ '^[0-9a-f]{8}-'
                         then (v_line->>'supplierId')::uuid else null end;
      v_funded := case when v_discount > 0 and v_line->>'discountFundedBy' = 'platform'
                       then 'platform' else 'supplier' end;
      v_unchanged := v_existing.supplier_id is not distinct from v_supplier
        and v_existing.quantity = v_qty
        and v_existing.unit_price = v_unit
        and v_existing.gross_amount = v_gross
        and v_existing.discount_amount = v_discount
        and (v_discount = 0 or v_existing.discount_funded_by = v_funded);

      if (v_existing.settlement_id is not null or v_existing.settlement_status <> 'unsettled')
         and not v_unchanged then
        raise exception '"%" has already been allocated to its supplier for payout, so its price cannot change', v_existing.title;
      end if;
      if v_unchanged then v_kept := v_kept || v_line_id; end if;
    end if;

    v_items_subtotal := v_items_subtotal + (v_gross - v_discount);
  end loop;

  -- Settled lines and gratuities cannot be dropped.
  select * into v_existing from vd_order_lines
   where order_id = v_order.id and category <> 'tip'
     and (settlement_id is not null or settlement_status <> 'unsettled')
     and not (id = any (v_seen))
   limit 1;
  if found then
    raise exception '"%" has already been allocated to its supplier for payout and cannot be removed', v_existing.title;
  end if;

  select coalesce(sum(gross_amount - discount_amount), 0) into v_tips
    from vd_order_lines where order_id = v_order.id and category = 'tip';

  -- Fee and VAT: the configured rates, or the admin's figures — the same rule
  -- as vd_create_order / vd_update_order. Gratuities carry neither.
  v_service_fee := round(v_items_subtotal * v_service_fee_rate, 2);
  if nullif(p_order->>'serviceFeeOverride', '') is not null then
    v_service_fee := round((p_order->>'serviceFeeOverride')::numeric, 2);
  end if;
  v_tax := round((v_items_subtotal + v_service_fee) * v_vat_rate, 2);
  if nullif(p_order->>'taxOverride', '') is not null then
    v_tax := round((p_order->>'taxOverride')::numeric, 2);
  end if;
  if v_service_fee < 0 or v_tax < 0 then raise exception 'the service fee and VAT cannot be negative'; end if;
  v_total := v_items_subtotal + v_tips + v_service_fee + v_tax;
  v_effective_vat := case when (v_items_subtotal + v_service_fee) > 0
                          then v_tax / (v_items_subtotal + v_service_fee) else 0 end;

  -- ── Ledger: take the old sale off the books ──────────────────────────────
  -- Every journal on the order that does not touch cash (1000) is part of the
  -- sale: the original posting, earlier edits and their reversals, gratuities,
  -- manual re-allocations and any earlier override's refund-liability entry.
  -- Payment, refund and void journals touch cash and are left alone.
  insert into vd_ledger_entries (journal_id, account_code, order_id, supplier_id, debit, credit, memo)
  select v_reversal, e.account_code, e.order_id, e.supplier_id, e.credit, e.debit,
         'Reversal — invoice ' || v_invoice.invoice_number || ' overridden'
    from vd_ledger_entries e
   where e.order_id = v_order.id
     and not exists (select 1 from vd_ledger_entries c
                      where c.journal_id = e.journal_id and c.account_code = '1000');

  -- ── Lines removed ────────────────────────────────────────────────────────
  with gone as (
    delete from vd_order_lines
     where order_id = v_order.id and category <> 'tip' and not (id = any (v_seen))
    returning 1)
  select count(*) into v_removed from gone;

  -- ── Pass 2: write the lines ──────────────────────────────────────────────
  for v_line in select * from jsonb_array_elements(p_lines) loop
    v_line_id := nullif(v_line->>'lineId', '');

    if v_line_id = any (v_kept) then
      -- Amounts unchanged: keep its allocation exactly as it stands (which
      -- may have been adjusted by hand); only the wording can move.
      update vd_order_lines set
        title       = coalesce(nullif(btrim(v_line->>'title'), ''), title),
        description = coalesce(v_line->>'description', description),
        category    = coalesce(nullif(v_line->>'category', ''), category),
        unit_label  = coalesce(nullif(v_line->>'unitLabel', ''), unit_label),
        discount_reason = case when discount_amount > 0
                               then left(btrim(coalesce(v_line->>'discountReason', discount_reason)), 200)
                               else discount_reason end,
        updated_at  = now()
      where id = v_line_id;
      v_written := v_written || v_line_id;
      continue;
    end if;

    v_supplier := case when coalesce(v_line->>'supplierId','') ~ '^[0-9a-f]{8}-'
                       then (v_line->>'supplierId')::uuid else null end;
    v_supplier_name := coalesce(nullif(v_line->>'supplierName',''),
                                case when v_supplier is null then 'Visit Drakensberg' else 'Supplier' end);
    v_qty  := coalesce(nullif(v_line->>'quantity', '')::numeric, 1);
    v_unit := coalesce(nullif(v_line->>'unitPrice', '')::numeric, 0);
    v_gross := coalesce(nullif(v_line->>'grossAmount', '')::numeric, v_unit * v_qty);
    v_discount := vd_line_discount(v_line, v_gross);
    v_net := v_gross - v_discount;
    v_funded := case when v_discount > 0 and v_line->>'discountFundedBy' = 'platform'
                     then 'platform' else 'supplier' end;
    v_reason_line := case when v_discount > 0 then left(btrim(coalesce(v_line->>'discountReason', '')), 200) else '' end;

    if v_supplier is not null then
      select coalesce(t.commission_rate, nullif(v_line->>'commissionRate','')::numeric, v_default_commission),
             coalesce(t.platform_fee_rate, 0)
        into v_comm_rate, v_pfee_rate
        from (select 1) x
        left join vd_supplier_terms t on t.supplier_id = v_supplier;
      v_comm_rate := coalesce(v_comm_rate, v_default_commission);
      v_pfee_rate := coalesce(v_pfee_rate, 0);
      v_basis := case when v_funded = 'platform' then v_gross else v_net end;
      v_comm := round(v_basis * v_comm_rate, 2);
      v_pfee := round(v_basis * v_pfee_rate, 2);
      v_supplier_share := v_basis - v_comm - v_pfee;
      v_platform_share := v_net - v_supplier_share;
    else
      v_comm_rate := 0; v_comm := 0; v_pfee := 0;
      v_supplier_share := 0;
      v_platform_share := v_net;
    end if;

    if v_line_id is not null then
      update vd_order_lines set
        supplier_id = v_supplier, supplier_name = v_supplier_name,
        category = coalesce(v_line->>'category', 'extra'),
        title = coalesce(nullif(btrim(v_line->>'title'), ''), 'Service'),
        description = coalesce(v_line->>'description', ''),
        service_date = coalesce(vd_safe_date(v_line->>'serviceDate'), service_date),
        end_date = coalesce(vd_safe_date(v_line->>'endDate'), end_date),
        quantity = v_qty, unit_label = coalesce(nullif(v_line->>'unitLabel', ''), 'unit'),
        unit_price = v_unit, gross_amount = v_gross, discount_amount = v_discount,
        tax_amount = round(v_net * v_effective_vat, 2),
        commission_rate = v_comm_rate, commission_amount = v_comm, platform_fee = v_pfee,
        supplier_share = v_supplier_share, platform_share = v_platform_share,
        discount_funded_by = v_funded, discount_reason = v_reason_line,
        updated_at = now()
      where id = v_line_id;
      v_written := v_written || v_line_id;
      v_changed := v_changed + 1;
    else
      v_new_id := 'vdl-' || gen_random_uuid();
      insert into vd_order_lines (
        id, order_id, order_number, user_id, supplier_id, supplier_name,
        category, product_id, title, description, service_date, end_date, guests,
        quantity, unit_label, unit_price, gross_amount, discount_amount,
        tax_amount, commission_rate, commission_amount, service_fee,
        platform_fee, supplier_share, platform_share,
        share_customer_name, customer_name, currency, destination, value,
        discount_funded_by, discount_reason
      ) values (
        v_new_id, v_order.id, v_order.order_number, v_order.user_id, v_supplier, v_supplier_name,
        coalesce(v_line->>'category', 'extra'), v_line->>'productId',
        coalesce(nullif(btrim(v_line->>'title'), ''), 'Service'),
        coalesce(v_line->>'description', ''),
        vd_safe_date(v_line->>'serviceDate'), vd_safe_date(v_line->>'endDate'),
        nullif(v_line->>'guests','')::int,
        v_qty, coalesce(nullif(v_line->>'unitLabel', ''), 'unit'), v_unit,
        v_gross, v_discount,
        round(v_net * v_effective_vat, 2),
        v_comm_rate, v_comm, 0, v_pfee, v_supplier_share, v_platform_share,
        coalesce((v_line->>'shareCustomerName')::boolean, true),
        case when coalesce((v_line->>'shareCustomerName')::boolean, true) then v_order.customer_name else '' end,
        v_order.currency, v_order.destination, coalesce(v_line->'value', '{}'::jsonb),
        v_funded, v_reason_line
      );
      v_written := v_written || v_new_id;
      v_added := v_added + 1;
    end if;
  end loop;

  -- Allocation totals from the lines as they now stand — kept, changed, new
  -- and gratuities alike — so the journal matches the lines exactly.
  select coalesce(sum(supplier_share) filter (where supplier_id is not null), 0),
         coalesce(sum(commission_amount) filter (where supplier_id is not null), 0),
         coalesce(sum(discount_amount) filter (where supplier_id is not null and discount_funded_by = 'platform'), 0)
    into v_sum_supplier, v_sum_commission, v_platform_discount
    from vd_order_lines where order_id = v_order.id;

  -- ── Money already received stays put ─────────────────────────────────────
  v_paid := coalesce(v_order.amount_paid, 0);
  v_refund_due := greatest(v_paid - v_total, 0);
  v_order_status := case
    when v_paid >= v_total then 'paid'
    when v_paid > 0 and v_order.payment_status = 'deposit' then 'deposit'
    when v_paid > 0 then 'partial'
    else 'unpaid' end;
  v_invoice_status := case
    when v_invoice.amount_paid >= v_total then 'paid'
    when v_invoice.amount_paid > 0 then 'partial'
    else 'unpaid' end;
  v_line_status := case when v_order_status = 'paid' then 'paid'
                        when v_order_status = 'unpaid' then 'unpaid'
                        else 'partial' end;

  update vd_order_lines set payment_status = v_line_status, updated_at = now()
   where order_id = v_order.id and category <> 'tip' and payment_status <> 'refunded';

  update vd_orders set
    customer_name  = coalesce(nullif(p_order->>'customerName', ''), customer_name),
    customer_email = coalesce(nullif(p_order->>'customerEmail', ''), customer_email),
    trip_name      = coalesce(nullif(p_order->>'tripName', ''), trip_name),
    travel_start   = coalesce(vd_safe_date(p_order->>'travelStart'), travel_start),
    travel_end     = coalesce(vd_safe_date(p_order->>'travelEnd'), travel_end),
    tax_rate       = v_effective_vat,
    subtotal       = v_items_subtotal + v_tips,
    service_fee    = v_service_fee,
    tax_amount     = v_tax,
    total_value    = v_total,
    outstanding_balance = greatest(v_total - v_paid, 0),
    refund_balance = v_refund_due,
    payment_status = v_order_status,
    financial_status = case when v_refund_due > 0 then 'open' else financial_status end,
    updated_at     = now()
  where id = v_order.id;

  -- The customer's document, built here from the stored lines rather than
  -- taken from the browser, in the order staff listed them. Gratuities keep the wording they were added with.
  select coalesce(jsonb_agg(jsonb_build_object(
           'title', l.title,
           'description', l.description,
           'category', l.category,
           'quantity', l.quantity,
           'unitLabel', l.unit_label,
           'unitPrice', l.unit_price,
           'total', l.gross_amount - l.discount_amount)
           || case when l.discount_amount > 0 then jsonb_build_object(
                'grossTotal', l.gross_amount, 'discount', l.discount_amount,
                'discountLabel', l.discount_reason) else '{}'::jsonb end
         order by u.n), '[]'::jsonb)
    into v_inv_lines
    from unnest(v_written) with ordinality as u(id, n)
    join vd_order_lines l on l.id = u.id;
  v_inv_lines := v_inv_lines || coalesce((
    select jsonb_agg(x) from jsonb_array_elements(v_invoice.lines) x where x->>'category' = 'tip'), '[]'::jsonb);

  v_schedule := v_invoice.payment_schedule;
  if v_schedule is not null and vd_payment_schedule_error(v_schedule, v_total) is not null then
    v_schedule := null;
    v_schedule_cleared := true;
  end if;

  update vd_invoices set
    subtotal         = v_items_subtotal + v_tips,
    service_fee      = v_service_fee,
    tax_amount       = v_tax,
    total            = v_total,
    balance          = greatest(v_total - amount_paid, 0),
    status           = v_invoice_status,
    lines            = v_inv_lines,
    payment_schedule = v_schedule,
    overridden_at    = now(),
    updated_at       = now()
  where id = v_invoice.id
  returning * into v_invoice;

  -- ── Ledger: post the sale again ──────────────────────────────────────────
  v_platform_revenue := v_total - v_sum_supplier - v_sum_commission - v_service_fee - v_tax + v_platform_discount;
  insert into vd_ledger_entries (journal_id, account_code, order_id, debit, credit, memo) values
    (v_journal, '1100', v_order.id, v_total, 0, 'Order ' || v_order.order_number || ' — customer receivable (invoice overridden)');
  if v_platform_discount <> 0 then
    insert into vd_ledger_entries (journal_id, account_code, order_id, debit, credit, memo)
    values (v_journal, '5100', v_order.id, v_platform_discount, 0, 'Order ' || v_order.order_number || ' — package discounts funded by Visit Drakensberg');
  end if;
  if v_sum_supplier <> 0 then
    insert into vd_ledger_entries (journal_id, account_code, order_id, debit, credit, memo)
    values (v_journal, '2000', v_order.id, 0, v_sum_supplier, 'Order ' || v_order.order_number || ' — supplier payable');
  end if;
  if v_sum_commission <> 0 then
    insert into vd_ledger_entries (journal_id, account_code, order_id, debit, credit, memo)
    values (v_journal, '4100', v_order.id, 0, v_sum_commission, 'Order ' || v_order.order_number || ' — commission revenue');
  end if;
  if v_service_fee <> 0 then
    insert into vd_ledger_entries (journal_id, account_code, order_id, debit, credit, memo)
    values (v_journal, '4200', v_order.id, 0, v_service_fee, 'Order ' || v_order.order_number || ' — service fee');
  end if;
  if v_tax <> 0 then
    insert into vd_ledger_entries (journal_id, account_code, order_id, debit, credit, memo)
    values (v_journal, '2200', v_order.id, 0, v_tax, 'Order ' || v_order.order_number || ' — VAT');
  end if;
  if v_platform_revenue <> 0 then
    insert into vd_ledger_entries (journal_id, account_code, order_id, debit, credit, memo)
    values (v_journal, '4000', v_order.id, greatest(-v_platform_revenue, 0), greatest(v_platform_revenue, 0), 'Order ' || v_order.order_number || ' — platform revenue');
  end if;
  -- Paid more than the new total: the excess is owed back to the customer.
  if v_refund_due > 0 then
    insert into vd_ledger_entries (journal_id, account_code, order_id, debit, credit, memo) values
      (v_journal, '1100', v_order.id, v_refund_due, 0, 'Order ' || v_order.order_number || ' — overpayment after invoice override'),
      (v_journal, '2100', v_order.id, 0, v_refund_due, 'Order ' || v_order.order_number || ' — refund liability');
  end if;

  insert into vd_invoice_overrides (
    invoice_id, order_id, invoice_number, reason, actor_id, previous, next,
    lines_added, lines_removed, lines_changed, refund_due, schedule_cleared
  ) values (
    v_invoice.id, v_order.id, v_invoice.invoice_number, v_reason, auth.uid(), v_previous,
    jsonb_build_object(
      'subtotal', v_invoice.subtotal, 'serviceFee', v_service_fee, 'tax', v_tax,
      'total', v_total, 'amountPaid', v_invoice.amount_paid, 'balance', v_invoice.balance,
      'status', v_invoice_status, 'invoiceLines', v_inv_lines),
    v_added, v_removed, v_changed, v_refund_due, v_schedule_cleared
  ) returning id into v_override_id;

  perform vd_audit('invoice.overridden', 'invoice', v_invoice.id,
    jsonb_build_object(
      'invoiceNumber', v_invoice.invoice_number, 'orderNumber', v_order.order_number,
      'reason', v_reason, 'previousTotal', (v_previous->>'total')::numeric, 'total', v_total,
      'amountPaid', v_paid, 'refundDue', v_refund_due,
      'linesAdded', v_added, 'linesRemoved', v_removed, 'linesChanged', v_changed,
      'scheduleCleared', v_schedule_cleared, 'overrideId', v_override_id));

  return jsonb_build_object(
    'invoiceId', v_invoice.id, 'invoiceNumber', v_invoice.invoice_number,
    'orderId', v_order.id, 'orderNumber', v_order.order_number,
    'previousTotal', (v_previous->>'total')::numeric, 'total', v_total,
    'amountPaid', v_invoice.amount_paid, 'balance', v_invoice.balance,
    'refundDue', v_refund_due, 'scheduleCleared', v_schedule_cleared,
    'overrideId', v_override_id);
end;
$$;

revoke all on function public.vd_override_invoice(text, jsonb, jsonb, text) from public, anon;
grant execute on function public.vd_override_invoice(text, jsonb, jsonb, text) to authenticated;
