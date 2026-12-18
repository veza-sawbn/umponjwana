import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { createRouteHandlerClient } from '@supabase/auth-helpers-nextjs'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { getSiteOrigin } from '@/lib/origin'
import { sendOrderReceipt } from '@/lib/receipts-server'
import { sendPaymentAlert } from '@/lib/payment-alerts'
import { notifyServer, supplierManagerIds } from '@/lib/notify-server'

export const dynamic = 'force-dynamic'

// Admin → Orders → Payments → "Resend emails". Re-sends what a confirmed
// payment should have sent and may not have:
//
//   * the customer's receipt
//   * the office alert (PAYMENT_NOTIFY_EMAIL, default info@visitdrakensberg.com)
//   * for a booking, the "New booking" notice to the VD Operations staff who
//     run each supplier's portal. The supplier's own account is NOT told
//     again: the webhook always recorded that one, and a resend should not
//     put a duplicate in their bell.
//
// Exists because, until the webhook awaited its mail, Vercel froze the
// function before SMTP finished and the receipt and office alert were lost.
// Admin or finance only.
export async function POST(req: Request) {
  let body: { paymentId?: string }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'invalid body' }, { status: 400 })
  }
  if (!body.paymentId) return NextResponse.json({ error: 'paymentId required' }, { status: 400 })

  const supabase = createRouteHandlerClient({ cookies })
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const { data: profile } = await supabase
    .from('profiles').select('role, staff_role').eq('id', user.id).maybeSingle()
  if (profile?.role !== 'admin' && profile?.staff_role !== 'finance') {
    return NextResponse.json({ error: 'admin or finance only' }, { status: 403 })
  }

  const admin = supabaseAdmin()
  const { data: payment } = await admin
    .from('vd_order_payments')
    .select('id, order_id, direction, amount, currency, reference, status')
    .eq('id', body.paymentId).maybeSingle()
  if (!payment) return NextResponse.json({ error: 'payment not found' }, { status: 404 })
  if (payment.direction !== 'in') {
    return NextResponse.json({ error: 'only incoming payments can be resent' }, { status: 400 })
  }

  const origin = getSiteOrigin(req)
  const { data: order } = await admin
    .from('vd_orders').select('booking_id').eq('id', payment.order_id).maybeSingle()

  const [receipt, alert] = await Promise.all([
    sendOrderReceipt(admin, { orderId: payment.order_id, paymentId: payment.id, origin }),
    sendPaymentAlert(admin, {
      kind: 'paid',
      orderId: payment.order_id,
      amount: payment.amount,
      currency: payment.currency,
      reference: payment.reference || payment.id,
      origin,
    }),
  ])

  let managersNotified = 0
  if (order?.booking_id) {
    const { data: booking } = await admin
      .from('vd_bookings').select('reference, status, supplier_ids, value')
      .eq('id', order.booking_id).maybeSingle()
    if (booking && booking.status === 'confirmed') {
      const value = booking.value as { customerName?: string; guests?: number } | null
      const guests = value?.guests ?? 1
      for (const supplierId of (booking.supplier_ids ?? []) as string[]) {
        for (const employeeId of await supplierManagerIds(supplierId)) {
          const r = await notifyServer({
            userId: employeeId,
            type: 'booking',
            title: `New booking ${booking.reference}`,
            body: `${value?.customerName ?? 'A guest'} booked with a supplier you manage (${guests} guest${guests !== 1 ? 's' : ''}). Open the supplier for details.`,
            link: `/admin/operations/managed-suppliers/${supplierId}`,
          }, origin)
          if (r.recorded) managersNotified++
        }
      }
    }
  }

  return NextResponse.json({
    receipt: { sent: receipt.sent, error: receipt.error },
    officeAlert: { sent: alert.sent, error: alert.error },
    managersNotified,
  })
}
