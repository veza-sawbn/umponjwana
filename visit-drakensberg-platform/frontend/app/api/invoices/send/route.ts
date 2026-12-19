import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { createRouteHandlerClient } from '@supabase/auth-helpers-nextjs'
import { sendMail } from '@/lib/mailer'
import { formatMoney as money } from '@/lib/allocation'
import { emailShell, ctaButton, detailTable, esc, finePrint } from '@/lib/email-layout'
import { amountDueNow, parseSchedule, scheduleSummary } from '@/lib/payment-schedule'
import { companyBillingRows } from '@/lib/customer-details'

export const dynamic = 'force-dynamic'

// Emails a customer their invoice link — the counterpart to
// app/api/receipts/send, which only fires once a payment has been recorded.
// Staff trigger this from the Invoices console to chase an unpaid balance or
// re-send a document the customer lost.
//
// Data access runs under the CALLER's Supabase session, so RLS applies: a
// customer can only send their own invoice, staff can send any.

function fmtDate(iso: string) {
  return new Date(iso).toLocaleDateString('en-ZA', { day: 'numeric', month: 'long', year: 'numeric' })
}

function invoiceHtml(o: {
  customerName: string
  invoiceNumber: string
  orderNumber: string
  tripName: string
  currency: string
  total: number
  amountPaid: number
  balance: number
  issuedAt: string
  /** Set when the invoice was changed after payment; the email then says it is amended. */
  amendedAt?: string | null
  invoiceUrl: string
  origin: string
  /** Deposit / split terms, when the invoice has them. */
  terms?: { summary: string; label: string; amount: number; dueDate: string | null } | null
  /** Company billing rows (Billed to / VAT / Registration); empty for an individual. */
  billingRows?: [string, string][]
}) {
  const settled = o.balance <= 0
  const trip = o.tripName ? ` for ${esc(o.tripName)}` : ''
  // Only worth calling out while the next instalment is less than everything owed.
  const terms = !settled && o.terms && o.terms.amount < o.balance ? o.terms : null
  const dueBy = terms?.dueDate ? ` by ${esc(fmtDate(terms.dueDate))}` : ' now'
  const amended = !!o.amendedAt
  // An amended invoice says so first, so the customer knows it replaces the one they had.
  const opener = amended
    ? `Your invoice <strong>${esc(o.invoiceNumber)}</strong>${trip} has been amended and replaces the version we sent before.`
    : `Here is invoice <strong>${esc(o.invoiceNumber)}</strong>${trip}.`

  return emailShell({
    origin: o.origin,
    eyebrow: `Invoice ${o.invoiceNumber}`,
    heading: amended ? 'Your amended invoice' : 'Your invoice',
    preheader: settled
      ? `Invoice ${o.invoiceNumber} is fully paid, with no payment due.`
      : terms
        ? `${terms.label} of ${money(terms.amount, o.currency)} is due on invoice ${o.invoiceNumber}.`
        : `Invoice ${o.invoiceNumber} has ${money(o.balance, o.currency)} outstanding.`,
    bodyHtml: `
      <p style="margin:0 0 4px;">Dear ${esc(o.customerName || 'traveller')},</p>
      <p style="margin:0 0 20px;">
        ${settled
          ? `${opener} It is fully paid, so no further payment is due.`
          : terms
            ? `${opener} It is payable in parts (${esc(terms.summary.toLowerCase())}): the <strong>${esc(terms.label.toLowerCase())}</strong> of <strong>${esc(money(terms.amount, o.currency))}</strong> is due${dueBy}.`
            : `${opener} <strong>${esc(money(o.balance, o.currency))}</strong> is still outstanding.`}
      </p>
      ${detailTable([
        ...(o.billingRows ?? []),
        ['Invoice', o.invoiceNumber],
        ['Order', o.orderNumber],
        ['Trip', o.tripName || '—'],
        ['Issued', fmtDate(o.issuedAt)],
        ...(amended ? [['Amended', fmtDate(o.amendedAt!)] as [string, string]] : []),
        ['Invoice total', money(o.total, o.currency)],
        ['Paid to date', money(o.amountPaid, o.currency)],
        ...(terms ? [[`${terms.label} due${terms.dueDate ? ` ${fmtDate(terms.dueDate)}` : ''}`, money(terms.amount, o.currency)] as [string, string]] : []),
      ], ['Balance due', money(o.balance, o.currency)])}
      ${ctaButton(o.invoiceUrl, settled ? 'View your invoice' : 'View & pay your invoice')}
      ${finePrint(`This invoice covers your single trip with Visit Drakensberg. All accommodation,
        activities, transfers and extras appear on one document.`)}`,
  })
}

export async function POST(req: Request) {
  let body: { invoiceId?: string }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'invalid body' }, { status: 400 })
  }
  if (!body.invoiceId) return NextResponse.json({ error: 'invoiceId required' }, { status: 400 })

  const supabase = createRouteHandlerClient({ cookies })
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const { data: invoice } = await supabase
    .from('vd_invoices').select('*').eq('id', body.invoiceId).maybeSingle()
  if (!invoice) return NextResponse.json({ error: 'invoice not found' }, { status: 404 })

  // The customer's contact details live on the order, not the invoice.
  const { data: order } = await supabase
    .from('vd_orders').select('*').eq('id', invoice.order_id).maybeSingle()
  if (!order) return NextResponse.json({ error: 'order not found for invoice' }, { status: 404 })

  const email = order.customer_email as string
  if (!email) return NextResponse.json({ sent: false, error: 'order has no customer email' })

  // Emailing a revoked link would send the customer to an error and quietly
  // undo the revocation's intent. Staff withdrew it deliberately, so ask them
  // to re-issue rather than guessing on their behalf.
  if (invoice.share_revoked_at) {
    return NextResponse.json({
      sent: false,
      error: 'This invoice\'s share link has been revoked. Re-issue it before sending.',
    })
  }

  const origin = process.env.NEXT_PUBLIC_SITE_URL || new URL(req.url).origin

  // Just the invoice's address. The id in it is 'inv-' + a v4 UUID, which is
  // credential enough to open and pay without signing in — so there is no
  // query string for a mail client or chat app to truncate away.
  const invoiceUrl = `${origin}/invoices/${invoice.id}`

  const schedule = parseSchedule(invoice.payment_schedule)
  const next = amountDueNow(schedule, Number(invoice.total), Number(invoice.amount_paid))
  const terms = schedule && next.label
    ? { summary: scheduleSummary(schedule), label: next.label, amount: next.amount, dueDate: next.dueDate }
    : null

  const { sent, error } = await sendMail({
    to: email,
    subject: `${invoice.overridden_at && invoice.status !== 'void' ? 'Amended invoice' : 'Invoice'} ${invoice.invoice_number} from Visit Drakensberg`,
    html: invoiceHtml({
      customerName: order.customer_name,
      invoiceNumber: invoice.invoice_number,
      orderNumber: order.order_number,
      tripName: order.trip_name,
      currency: invoice.currency,
      total: Number(invoice.total),
      amountPaid: Number(invoice.amount_paid),
      balance: Number(invoice.balance),
      issuedAt: invoice.issued_at,
      amendedAt: invoice.status !== 'void' ? invoice.overridden_at ?? null : null,
      invoiceUrl,
      origin,
      terms,
      billingRows: companyBillingRows(order, { invoice: true }),
    }),
  })

  // In-app only, on purpose: this route has ALREADY emailed the customer the
  // invoice above. Do NOT convert this to notifyServer() — it would
  // send a second, near-identical email. The row is the fallback for when
  // SMTP is down, not a missing notification.
  if (order.user_id) {
    await supabase.from('vd_notifications').insert({
      user_id: order.user_id,
      type: 'invoice',
      title: `Invoice ${invoice.invoice_number}`,
      body: Number(invoice.balance) > 0
        ? `${money(Number(invoice.balance), invoice.currency)} is outstanding on order ${order.order_number}.`
        : `Your invoice for order ${order.order_number} is fully paid.`,
      link: `/invoices/${invoice.id}`,
    })
  }

  return NextResponse.json({ sent, error })
}
