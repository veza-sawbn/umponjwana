import { supabase } from './auth'
import { getEffectiveSupplierId } from './effective-supplier'
import type { SavedBooking } from './bookings'
import { getPropertyById } from './properties'
import { sendReceiptEmail } from './order-payments'
import type { OrderCustomerDetails } from './customer-details'
export { validateCustomerDetails, type OrderCustomerDetails } from './customer-details'

// ─────────────────────────────────────────────────────────────────────────────
// Master Orders — the single source of truth for a trip's finances.
//
//   Customer → Trip → Master Order → Order Line Items → Supplier Allocation
//   → Invoice → Payments → Supplier Settlements → Receipts → Reporting
//
// The Master Order belongs to Visit Drakensberg, never to a supplier.
// Suppliers only ever see their own order lines (enforced by RLS on
// vd_order_lines); customers see their order + single invoice; internal
// staff see everything. All writes go through SECURITY DEFINER RPCs so
// allocation math and ledger entries are computed server-side.
// ─────────────────────────────────────────────────────────────────────────────

export type OrderLineInput = {
  /**
   * The existing vd_order_lines id, when overriding an invoice: that line is
   * updated in place instead of a new one being added. Ignored elsewhere.
   */
  lineId?: string
  supplierId?: string | null
  supplierName?: string
  category: string        // accommodation|activity|tour|hike|event|shuttle|equipment|permit|levy|donation|meal|package|extra
  productId?: string
  title: string
  /** Free-text detail shown beneath the title on the customer invoice. */
  description?: string
  serviceDate?: string
  endDate?: string
  guests?: number
  quantity: number
  unitLabel?: string
  unitPrice: number
  grossAmount?: number
  /** Staff only — vd_create_order refuses a discount from anyone else. */
  discountAmount?: number
  /** Who carries the discount: the supplier's payout ('supplier', default) or Visit Drakensberg ('platform'). */
  discountFundedBy?: 'supplier' | 'platform'
  /** Shown to the customer beside the discount, e.g. "Included in package". */
  discountReason?: string
  commissionRate?: number   // suggestion only — supplier terms win server-side
  shareCustomerName?: boolean
  // Opt-in: vd_create_order re-prices this line from its canonical
  // vd_entities row (room/activity/departure/supplier_events) instead of
  // trusting unitPrice/grossAmount. Only set for real customer-facing retail
  // lines (checkout) — never for package components or admin manual invoice
  // lines, which intentionally price at internal cost, not retail.
  validatePrice?: boolean
  value?: Record<string, unknown>
}

export type MasterOrder = {
  id: string
  order_number: string
  user_id: string
  booking_id: string | null
  customer_name: string
  customer_email: string
  /** The customer columns below arrive with 20261014_order_customer_details.sql. */
  customer_phone?: string
  customer_is_company?: boolean
  customer_company?: string
  customer_vat_number?: string
  customer_registration_number?: string
  customer_address?: string
  trip_name: string
  destination: string
  trip_status: string
  booking_status: string
  payment_status: string
  supplier_status: string
  financial_status: string
  currency: string
  tax_rate: number
  travel_start: string | null
  travel_end: string | null
  total_value: number
  subtotal: number
  service_fee: number
  tax_amount: number
  deposit_amount: number
  amount_paid: number
  outstanding_balance: number
  refund_balance: number
  value: Record<string, unknown>
  created_at: string
  updated_at: string
}

export type OrderLine = {
  id: string
  order_id: string
  order_number: string
  user_id: string
  supplier_id: string | null
  supplier_name: string
  category: string
  product_id: string | null
  title: string
  description: string
  service_date: string | null
  end_date: string | null
  guests: number | null
  quantity: number
  unit_label: string
  unit_price: number
  gross_amount: number
  discount_amount: number
  /** Arrive with 20261101_invoice_line_discounts.sql. */
  discount_funded_by?: 'supplier' | 'platform'
  discount_reason?: string
  tax_amount: number
  commission_rate: number
  commission_amount: number
  service_fee: number
  platform_fee: number
  supplier_share: number
  platform_share: number
  payment_status: string
  fulfilment_status: string
  settlement_id: string | null
  settlement_status: string
  settled_at: string | null
  payout_reference: string | null
  share_customer_name: boolean
  customer_name: string
  currency: string
  destination: string
  value: Record<string, unknown>
  created_at: string
  // Staff appointed from the supplier's own roster (guide/driver) to deliver
  // this line — see vd_assign_line_staff(). Null until someone is assigned.
  assigned_kind: string | null
  assigned_entity_id: string | null
  assigned_name: string | null
  assigned_email: string | null
  assigned_at: string | null
}

export type OrderNote = {
  id: string
  order_id: string
  author: string
  note: string
  created_at: string
}

export type CreateOrderInput = {
  bookingId?: string
  /** 'pending' until a real payment (e.g. iKhokha) confirms it — defaults to 'confirmed'. */
  bookingStatus?: 'pending' | 'confirmed'
  /** Staff-only: order for a walk-in/phone customer with no account. */
  guest?: boolean
  customerName: string
  customerEmail: string
  tripName: string
  destination?: string
  currency?: string
  travelStart?: string
  travelEnd?: string
  subtotal: number
  serviceFee: number
  taxAmount: number
  total: number
  depositAmount?: number
  /**
   * Admin-only: force an exact service fee / VAT amount instead of the rate
   * from vd_finance_settings. Honoured server-side only for admins, so
   * checkout can never zero out its own charges. Omit (or pass '') to derive
   * as normal — note that '0' is a real override, not an absent one.
   */
  serviceFeeOverride?: string
  taxOverride?: string
  value?: Record<string, unknown>
}

export type CreateOrderResult = {
  orderId: string
  orderNumber: string
  invoiceId: string
  invoiceNumber: string
}

/** Create a Master Order (+ lines, invoice, ledger and optional payment) atomically. */
/** A line as it is printed on the customer's invoice document. */
export type InvoiceDocLine = {
  title: string
  description?: string
  category?: string
  quantity: number
  unitLabel?: string
  unitPrice: number
  /** What the customer pays for the line. */
  total: number
  /** Before any discount. */
  grossTotal?: number
  discount?: number
  discountLabel?: string
}

export async function createOrder(
  order: CreateOrderInput,
  lines: OrderLineInput[],
  opts?: {
    invoiceLines?: InvoiceDocLine[]
    payment?: { amount: number; type?: string; method?: string; reference?: string }
    userId?: string
  },
): Promise<CreateOrderResult> {
  const { data, error } = await supabase.rpc('vd_create_order', {
    p_order: order,
    p_lines: lines,
    p_invoice_lines: opts?.invoiceLines ?? null,
    p_payment: opts?.payment ?? null,
    p_user_id: opts?.userId ?? null,
  })
  if (error) throw new Error(error.message || 'Order creation failed')
  const result = data as CreateOrderResult
  // Orders created with an initial payment (checkout, packages) get their
  // receipt emailed straight away.
  if (opts?.payment && opts.payment.amount > 0) sendReceiptEmail(result.orderId)
  return result
}

/**
 * Re-price an existing order in place, keeping its id, order number and
 * invoice number. Admin only, and rejected server-side once any payment has
 * been recorded — a paid invoice has to be corrected with a credit note, not
 * rewritten. The RPC reverses the order's original ledger journal and re-posts
 * from the new figures, so the books stay balanced across the edit.
 */
export async function updateOrder(
  orderId: string,
  order: Partial<Pick<CreateOrderInput,
    'customerName' | 'customerEmail' | 'tripName' | 'currency' | 'travelStart' | 'travelEnd'
    | 'serviceFeeOverride' | 'taxOverride'>>,
  lines: OrderLineInput[],
  opts?: { invoiceLines?: InvoiceDocLine[] },
): Promise<CreateOrderResult> {
  const { data, error } = await supabase.rpc('vd_update_order', {
    p_order_id: orderId,
    p_order: order,
    p_lines: lines,
    p_invoice_lines: opts?.invoiceLines ?? null,
  })
  if (error) throw new Error(error.message || 'Invoice update failed')
  return data as CreateOrderResult
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Translate a checkout booking into Master Order line items. Every trip
 * component — stay, activities, tours, event tickets, shuttle — becomes an
 * independent financial object allocated to one supplier.
 */
export async function buildOrderLinesFromBooking(booking: SavedBooking): Promise<OrderLineInput[]> {
  const lines: OrderLineInput[] = []

  if (booking.stay) {
    let supplierId: string | null = null
    let supplierName = booking.stay.title
    if (booking.stay.id?.startsWith('prop-')) {
      try {
        const prop = await getPropertyById(booking.stay.id)
        if (prop?.supplierId && UUID_RE.test(prop.supplierId)) supplierId = prop.supplierId
      } catch {}
    }
    lines.push({
      supplierId,
      supplierName,
      category: 'accommodation',
      productId: booking.stay.id,
      title: booking.stay.roomName ? `${booking.stay.title} · ${booking.stay.roomName}` : booking.stay.title,
      serviceDate: booking.checkIn,
      endDate: booking.checkOut,
      guests: booking.guests,
      quantity: booking.nights || 1,
      unitLabel: 'night',
      // roomId lets vd_create_order look up the room's canonical basePrice
      // server-side and re-price this line instead of trusting the client.
      value: { roomId: booking.stay.roomId },
      unitPrice: booking.stay.price_per_night,
      grossAmount: booking.stay.price_per_night * booking.nights,
      validatePrice: true,
    })
  }

  for (const a of booking.addons) {
    lines.push({
      supplierId: a.supplierId && UUID_RE.test(a.supplierId) ? a.supplierId : null,
      supplierName: a.operator || 'Visit Drakensberg',
      category: a.type, // activity | hike | tour | event
      // An event addon's `id` is a composite cart key (`event-<eventId>`),
      // not the event's own id — vd_canonical_unit_price's 'event' branch
      // needs "<eventId>:<ticketTypeId>" to price the chosen tier. Every
      // other addon type keeps pricing by its plain `id`, unchanged.
      productId: a.type === 'event' && a.eventId && a.ticketTypeId ? `${a.eventId}:${a.ticketTypeId}` : a.id,
      title: a.title,
      serviceDate: a.date,
      guests: a.guests,
      quantity: a.guests || 1,
      unitLabel: 'guest',
      unitPrice: a.price_per_person,
      grossAmount: a.price_per_person * a.guests,
      validatePrice: true,
      ...(a.eventId && a.sessionId && a.ticketTypeId
        ? { value: { eventId: a.eventId, sessionId: a.sessionId, ticketTypeId: a.ticketTypeId } }
        : {}),
      // A timeslotted activity line carries the departure it booked, so the
      // payment webhook can mint one ticket per seat for it — and, for a
      // Grand Tour day tour, the pickup point printed on those tickets.
      ...(a.type === 'activity' && a.activityId && a.timeslotId && a.date
        ? {
            value: {
              activityId: a.activityId,
              slotDate: a.date,
              timeslotId: a.timeslotId,
              ...(a.pickupPointId ? { pickupPointId: a.pickupPointId } : {}),
            },
          }
        : {}),
    })
  }

  for (const shuttle of booking.shuttles) {
    // Allocate the line to the transport partner the guest chose, so the
    // order says who is actually driving. Falls back to the platform only
    // when no partner was picked (dispatch assigns one later).
    const shuttleSupplierId = shuttle.supplierId && UUID_RE.test(shuttle.supplierId) ? shuttle.supplierId : null
    lines.push({
      supplierId: shuttleSupplierId,
      supplierName: (shuttleSupplierId && shuttle.companyName) || 'Visit Drakensberg',
      category: 'shuttle',
      productId: shuttle.id,
      title: shuttle.label,
      serviceDate: shuttle.date || booking.checkIn,
      quantity: 1,
      unitLabel: 'trip',
      unitPrice: shuttle.price,
      grossAmount: shuttle.price,
      // No canonical shuttle price exists yet (live distance quote) — see
      // the 20260802 migration header for the follow-up needed to close
      // this. Flag included for when that lands.
      validatePrice: true,
      value: {
        pickup: shuttle.pickup,
        destination: shuttle.destination,
        passengers: shuttle.passengers,
        ...(shuttle.companyId ? { companyId: shuttle.companyId } : {}),
        ...(shuttle.vehicleId ? { vehicleId: shuttle.vehicleId, vehicleName: shuttle.vehicleName } : {}),
      },
    })
  }

  return lines
}

/**
 * Checkout hook: create the Master Order for a just-saved booking, including
 * the customer's single invoice and the payment taken at checkout.
 */
export async function createOrderForBooking(booking: SavedBooking): Promise<CreateOrderResult> {
  const lines = await buildOrderLinesFromBooking(booking)
  return createOrder(
    {
      bookingId: booking.id,
      bookingStatus: booking.status === 'confirmed' ? 'confirmed' : 'pending',
      customerName: booking.customerName,
      customerEmail: booking.customerEmail,
      tripName: `${booking.region || 'Drakensberg'} trip · ${booking.reference}`,
      travelStart: booking.checkIn || undefined,
      travelEnd: booking.checkOut || undefined,
      subtotal: booking.subtotal,
      serviceFee: booking.serviceFee,
      taxAmount: booking.vat,
      total: booking.total,
      value: { reference: booking.reference, guests: booking.guests },
    },
    lines,
    {
      // Real payment now happens via iKhokha after the order/invoice exists
      // (see app/api/payments/ikhokha/*) — never attached at creation time.
      payment: booking.status === 'confirmed' && booking.total > 0
        ? { amount: booking.total, type: 'payment', method: 'card', reference: booking.reference }
        : undefined,
    },
  )
}

/**
 * The Master Order for a booking, creating it if it doesn't exist yet.
 *
 * A request-to-book stay has no financial object while it waits on its
 * operator — no order, no invoice, no ledger entries for a trip that may be
 * declined (see addBooking()). Once the operator approves and the guest goes
 * to pay, the invoice has to exist for /api/payments/ikhokha/create to resolve
 * it. Creating it here, from the guest's own session, keeps the order
 * attributed to the guest — vd_create_order reads auth.uid(), so building it
 * from the operator's or a webhook's session would file it under the wrong
 * user.
 *
 * Idempotent: a second call returns the existing order rather than raising a
 * duplicate invoice for the same booking.
 */
export async function ensureOrderForBooking(
  booking: SavedBooking,
): Promise<{ orderId: string; invoiceId: string | null }> {
  const { data } = await supabase
    .from('vd_orders').select('id').eq('booking_id', booking.id).maybeSingle()
  if (data) {
    const existing = data as { id: string }
    const { data: invoice } = await supabase
      .from('vd_invoices').select('id').eq('order_id', existing.id).maybeSingle()
    return { orderId: existing.id, invoiceId: (invoice as { id: string } | null)?.id ?? null }
  }
  const created = await createOrderForBooking(booking)
  return { orderId: created.orderId, invoiceId: created.invoiceId }
}

/** Cancel the financial side of an order when its booking is cancelled. */
export async function cancelOrderForBooking(bookingId: string): Promise<void> {
  try {
    const { data } = await supabase
      .from('vd_orders').select('id').eq('booking_id', bookingId)
    for (const row of data ?? []) {
      await supabase.rpc('vd_cancel_order', { p_order_id: (row as { id: string }).id })
    }
  } catch (err) {
    console.error('Order cancellation failed:', err)
  }
}

// ── Queries (RLS scopes rows: customers see their own, staff see all) ───────

export async function getOrders(): Promise<MasterOrder[]> {
  try {
    const { data } = await supabase
      .from('vd_orders').select('*').order('created_at', { ascending: false })
    if (Array.isArray(data)) return data as MasterOrder[]
  } catch {}
  return []
}

export async function getOrderById(id: string): Promise<MasterOrder | null> {
  try {
    const { data } = await supabase.from('vd_orders').select('*').eq('id', id).maybeSingle()
    if (data) return data as MasterOrder
  } catch {}
  return null
}

export async function getOrderLines(orderId: string): Promise<OrderLine[]> {
  try {
    const { data } = await supabase
      .from('vd_order_lines').select('*').eq('order_id', orderId).order('created_at')
    if (Array.isArray(data)) return data as OrderLine[]
  } catch {}
  return []
}

export async function getAllOrderLines(): Promise<OrderLine[]> {
  try {
    const { data } = await supabase
      .from('vd_order_lines').select('*').order('created_at', { ascending: false })
    if (Array.isArray(data)) return data as OrderLine[]
  } catch {}
  return []
}

/** Supplier portal: only the lines allocated to the signed-in supplier. */
export async function getMyOrderLines(): Promise<OrderLine[]> {
  try {
    // The signed-in user id is the wrong id whenever an operations employee
    // has entered a managed supplier: it is the EMPLOYEE's, and no order line
    // is owned by them, so /supplier/earnings showed a managed supplier a
    // confident R0 rather than their money. Same resolver the rest of the
    // portal uses.
    const supplierId = await getEffectiveSupplierId()
    if (!supplierId) return []
    const { data } = await supabase
      .from('vd_order_lines').select('*')
      .eq('supplier_id', supplierId)
      .order('created_at', { ascending: false })
    if (Array.isArray(data)) return data as OrderLine[]
  } catch {}
  return []
}

/** Admin: update operational status fields directly (RLS admin policy). */
export async function updateOrderStatus(
  id: string,
  patch: Partial<Pick<MasterOrder, 'trip_status' | 'booking_status' | 'supplier_status' | 'financial_status'>>,
): Promise<void> {
  const { error } = await supabase
    .from('vd_orders')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', id)
  if (error) throw error
}


/** The order's customer, as the edit form holds it. */
export function orderCustomerDetails(order: MasterOrder): OrderCustomerDetails {
  return {
    name: order.customer_name ?? '',
    email: order.customer_email ?? '',
    phone: order.customer_phone || String((order.value as { customerPhone?: unknown } | null)?.customerPhone ?? ''),
    isCompany: !!order.customer_is_company,
    company: order.customer_company ?? '',
    vatNumber: order.customer_vat_number ?? '',
    registrationNumber: order.customer_registration_number ?? '',
    address: order.customer_address ?? '',
  }
}

/**
 * Staff: correct the customer on an order — name, contact details, and the
 * company billing details (VAT and registration number) a company needs on
 * its tax invoice. Validated and audited server-side; the invoice and its
 * emails pick the new details up from the order.
 */
export async function updateOrderCustomer(orderId: string, details: OrderCustomerDetails): Promise<void> {
  const { error } = await supabase.rpc('vd_update_order_customer', { p_order_id: orderId, p_details: details })
  if (error) throw new Error(error.message || 'Could not save the customer details')
}

/** Admin: recompute a line's supplier/platform allocation server-side. */
export async function updateLineAllocation(
  lineId: string,
  patch: { commissionRate?: number; platformFee?: number; discount?: number },
): Promise<void> {
  const { error } = await supabase.rpc('vd_update_line_allocation', {
    p_line_id: lineId,
    p_commission_rate: patch.commissionRate ?? null,
    p_platform_fee: patch.platformFee ?? null,
    p_discount: patch.discount ?? null,
  })
  if (error) throw new Error(error.message)
}

/** Supplier or ops: progress a line's fulfilment. */
export async function setLineFulfilment(lineId: string, status: string): Promise<void> {
  const { error } = await supabase.rpc('vd_set_line_fulfilment', {
    p_line_id: lineId,
    p_status: status,
  })
  if (error) throw new Error(error.message)
}

/**
 * Supplier portal: this supplier's order lines for one specific booking,
 * found by joining through vd_orders.booking_id (order lines don't carry a
 * booking id of their own). Used to let a supplier act on the same booking
 * they see on /supplier/bookings (which reads the older vd_booking_orders
 * table) without exposing the rest of the platform's order data.
 */
export async function getMyOrderLinesForBooking(bookingId: string): Promise<OrderLine[]> {
  try {
    // Effective, not signed-in — see getMyOrderLines above.
    const supplierId = await getEffectiveSupplierId()
    if (!supplierId) return []
    const { data } = await supabase
      .from('vd_order_lines')
      .select('*, vd_orders!inner(booking_id)')
      .eq('supplier_id', supplierId)
      .eq('vd_orders.booking_id', bookingId)
    if (Array.isArray(data)) {
      return (data as Array<OrderLine & { vd_orders?: unknown }>).map(({ vd_orders: _vd_orders, ...line }) => line)
    }
  } catch {}
  return []
}

// ── Staff assignment (appoint a supplier's own guide/driver to a booking) ───

export type AssignedStaff = { name: string; email: string }

/**
 * Ops (with manage_bookings) or the owning supplier appoints a roster entry
 * (guide/driver) to deliver this line, then emails them directly — roster
 * entities aren't platform users, so this can't go through lib/notifications.
 * Assignment succeeding but the email failing is reported, not thrown: the
 * appointment itself is the durable part.
 */
export async function assignLineStaff(
  lineId: string,
  kind: 'guides' | 'drivers',
  entityId: string,
): Promise<{ assigned: AssignedStaff; emailed: boolean }> {
  const { data, error } = await supabase.rpc('vd_assign_line_staff', {
    p_line_id: lineId,
    p_kind: kind,
    p_entity_id: entityId,
  })
  if (error) throw new Error(error.message)
  const row = Array.isArray(data) ? data[0] : data
  const assigned: AssignedStaff = { name: row.name, email: row.email }

  let emailed = false
  try {
    const res = await fetch('/api/notifications/staff-assignment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lineId }),
    })
    emailed = res.ok && (await res.json())?.sent === true
  } catch {}

  return { assigned, emailed }
}

/** Remove a line's staff assignment (reassign from scratch, or the trip fell through). */
export async function clearLineStaff(lineId: string): Promise<void> {
  const { error } = await supabase.rpc('vd_clear_line_staff', { p_line_id: lineId })
  if (error) throw new Error(error.message)
}

// ── Internal notes (staff only — customers and suppliers can never read) ────

export async function getOrderNotes(orderId: string): Promise<OrderNote[]> {
  try {
    const { data } = await supabase
      .from('vd_order_notes').select('*').eq('order_id', orderId).order('created_at', { ascending: false })
    if (Array.isArray(data)) return data as OrderNote[]
  } catch {}
  return []
}

export async function addOrderNote(orderId: string, note: string, author: string): Promise<void> {
  const { error } = await supabase.from('vd_order_notes').insert({
    id: `note-${crypto.randomUUID()}`,
    order_id: orderId,
    author,
    note,
  })
  if (error) throw error
}
