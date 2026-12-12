import type { SupabaseClient } from '@supabase/supabase-js'
import { sendMail } from './mailer'
import { formatMoney as money } from './allocation'
import { emailShell, ctaButton, detailTable, esc } from './email-layout'

// SERVER ONLY — only ever import from app/api/*/route.ts handlers.
//
// Emails the office inbox about online payment activity, so the team hears
// about every payment without having to sign in to the admin. The in-app
// notifications to admin/finance staff stay as they are; this is an extra
// copy to a shared mailbox that nobody has to log in to read.
//
// PAYMENT_NOTIFY_EMAIL overrides the recipient (comma-separate several
// addresses). Set it to "off" to disable these emails entirely.

export const DEFAULT_PAYMENT_NOTIFY_EMAIL = 'info@visitdrakensberg.com'

export function paymentNotifyRecipients(raw = process.env.PAYMENT_NOTIFY_EMAIL): string[] {
  const value = raw?.trim()
  if (!value) return [DEFAULT_PAYMENT_NOTIFY_EMAIL]
  if (['off', 'none', 'false', '0'].includes(value.toLowerCase())) return []
  return value.split(',').map(s => s.trim()).filter(s => s.includes('@'))
}

export type PaymentAlertKind = 'paid' | 'declined' | 'paid_after_expiry'

const HEADINGS: Record<PaymentAlertKind, string> = {
  paid: 'Payment received',
  declined: 'Payment declined',
  paid_after_expiry: 'Paid after booking expired — action needed',
}

/**
 * Send the office a payment alert. Never throws: an alert that cannot be
 * delivered must not fail the payment it is announcing.
 */
export async function sendPaymentAlert(
  admin: SupabaseClient,
  input: {
    kind: PaymentAlertKind
    orderId: string
    amount: number | string
    currency: string
    reference: string
    origin: string
    /** Gratuity included in the amount, if any. */
    tip?: number
    note?: string
  },
): Promise<{ sent: boolean; error: string | null }> {
  try {
    const to = paymentNotifyRecipients()
    if (to.length === 0) return { sent: false, error: 'disabled' }

    const { data: order } = await admin
      .from('vd_orders')
      .select('order_number, customer_name, customer_email, trip_name, amount_paid, outstanding_balance')
      .eq('id', input.orderId)
      .maybeSingle()

    const amount = Number(input.amount)
    const orderNumber = (order?.order_number as string | undefined) ?? input.orderId
    const customer = (order?.customer_name as string | undefined) || 'A customer'
    const heading = HEADINGS[input.kind]

    const rows: [string, string][] = [
      ['Order', orderNumber],
      ['Customer', customer],
      ...(order?.customer_email ? [['Email', String(order.customer_email)] as [string, string]] : []),
      ['Trip', (order?.trip_name as string | undefined) || '—'],
      ['Amount', money(amount, input.currency)],
      ...(input.tip && input.tip > 0 ? [['Includes gratuity', money(input.tip, input.currency)] as [string, string]] : []),
      ['Method', 'Online (iKhokha)'],
      ['Reference', input.reference],
    ]
    if (input.kind !== 'declined' && order) {
      rows.push(['Total paid to date', money(Number(order.amount_paid), input.currency)])
    }

    const intro: Record<PaymentAlertKind, string> = {
      paid: `${esc(customer)} has paid <strong>${esc(money(amount, input.currency))}</strong> online.`,
      declined: `${esc(customer)}'s online payment of <strong>${esc(money(amount, input.currency))}</strong> was declined. No money was taken.`,
      paid_after_expiry: `${esc(customer)} paid <strong>${esc(money(amount, input.currency))}</strong>, but the booking had already been released and its seats returned. Re-seat them or refund the payment.`,
    }

    const subjectPrefix: Record<PaymentAlertKind, string> = {
      paid: 'Payment received',
      declined: 'Payment declined',
      paid_after_expiry: 'ACTION NEEDED: paid after expiry',
    }

    const balance = order ? Number(order.outstanding_balance) : null
    const html = emailShell({
      origin: input.origin,
      eyebrow: 'Payment notification',
      heading,
      preheader: `${subjectPrefix[input.kind]}: ${money(amount, input.currency)} on ${orderNumber}`,
      bodyHtml: `
        <p style="margin:0 0 20px;">${intro[input.kind]}</p>
        ${detailTable(rows, balance !== null && input.kind !== 'declined'
          ? ['Balance due', money(balance, input.currency)]
          : undefined)}
        ${input.note ? `<p style="margin:0 0 20px;">${esc(input.note)}</p>` : ''}
        ${ctaButton(`${input.origin}/admin/orders`, 'Open orders')}`,
    })

    const result = await sendMail({
      to: to.join(', '),
      subject: `${subjectPrefix[input.kind]}: ${money(amount, input.currency)} — ${orderNumber} (${customer})`,
      html,
    })
    if (!result.sent && result.error && result.error !== 'SMTP not configured') {
      console.error('[payment-alerts] email not sent:', result.error)
    }
    return result
  } catch (e) {
    const message = e instanceof Error ? e.message : 'payment alert failed'
    console.error('[payment-alerts] threw:', message)
    return { sent: false, error: message }
  }
}
