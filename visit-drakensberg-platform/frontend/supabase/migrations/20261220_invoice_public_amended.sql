-- ============================================================================
-- Visit Drakensberg — Show the customer that an overridden invoice is amended
-- Run AFTER 20261219_invoice_override.sql.
--
-- An invoice changed after payment (vd_override_invoice) carries
-- overridden_at. The customer's copy now says it is an amended tax invoice,
-- and when it was amended, so they can tell it replaces the one they had.
--
-- vd_invoice_public builds the customer's invoice from an explicit list of
-- fields, so it has to hand over overridden_at too. Only the date: the reason
-- stays in vd_invoice_overrides, for staff.
--
-- Identical to the 20261014_order_customer_details.sql version apart from the
-- added overridden_at key.
-- ============================================================================
-- @rollback: reversible — restore vd_invoice_public from 20261014_order_customer_details.sql

create or replace function public.vd_invoice_public(p_ref text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_invoice  vd_invoices%rowtype;
  v_order    vd_orders%rowtype;
  v_receipts jsonb;
begin
  if p_ref is null or p_ref = '' then return null; end if;

  -- A share token from an older link.
  if length(p_ref) >= 32 and p_ref ~ '^[0-9a-f]+$' then
    select * into v_invoice from vd_invoices where share_token = p_ref;
  end if;

  if v_invoice.id is null and vd_is_unguessable_ref(p_ref) then
    select * into v_invoice from vd_invoices
     where id = p_ref and share_id_access;

    -- Not an invoice id — try it as the order's id, which is what a link
    -- built before the invoice existed (or from an order page) carries.
    if v_invoice.id is null then
      select * into v_invoice from vd_invoices
       where order_id = p_ref and share_id_access order by issued_at limit 1;
    end if;
  end if;

  if v_invoice.id is null then return null; end if;
  if v_invoice.share_revoked_at is not null then return null; end if;

  select * into v_order from vd_orders where id = v_invoice.order_id;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', r.id,
           'receipt_number', r.receipt_number,
           'amount', r.amount,
           'method', r.method,
           'currency', r.currency,
           'created_at', r.created_at
         ) order by r.created_at desc), '[]'::jsonb)
    into v_receipts
    from vd_receipts r
   where r.order_id = v_invoice.order_id;

  return jsonb_build_object(
    'invoice', jsonb_build_object(
      'id', v_invoice.id,
      'invoice_number', v_invoice.invoice_number,
      'order_id', v_invoice.order_id,
      'user_id', v_invoice.user_id,
      'currency', v_invoice.currency,
      'subtotal', v_invoice.subtotal,
      'discount', v_invoice.discount,
      'service_fee', v_invoice.service_fee,
      'tax_amount', v_invoice.tax_amount,
      'total', v_invoice.total,
      'amount_paid', v_invoice.amount_paid,
      'balance', v_invoice.balance,
      'status', v_invoice.status,
      'lines', v_invoice.lines,
      'issued_at', v_invoice.issued_at,
      'share_issued_at', v_invoice.share_issued_at,
      'share_revoked_at', v_invoice.share_revoked_at,
      'share_id_access', v_invoice.share_id_access,
      'share_token', case when v_invoice.share_id_access then null else v_invoice.share_token end,
      'first_viewed_at', v_invoice.first_viewed_at,
      'last_viewed_at', v_invoice.last_viewed_at,
      'view_count', v_invoice.view_count,
      'payment_declined_at', v_invoice.payment_declined_at,
      'payment_schedule', v_invoice.payment_schedule,
      'overridden_at', v_invoice.overridden_at
    ),
    'order', case when v_order.id is null then null else jsonb_build_object(
      'id', v_order.id,
      'order_number', v_order.order_number,
      'customer_name', v_order.customer_name,
      'customer_email', v_order.customer_email,
      'customer_is_company', v_order.customer_is_company,
      'customer_company', v_order.customer_company,
      'customer_vat_number', v_order.customer_vat_number,
      'customer_registration_number', v_order.customer_registration_number,
      'customer_address', v_order.customer_address,
      'trip_name', v_order.trip_name,
      'travel_start', v_order.travel_start,
      'travel_end', v_order.travel_end,
      'currency', v_order.currency
    ) end,
    'receipts', v_receipts
  );
end;
$$;
