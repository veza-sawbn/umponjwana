import type { SupabaseClient } from '@supabase/supabase-js'
import { sendMail } from './mailer'
import { formatMoney } from './allocation'
import { emailShell, greeting, paragraph, ctaButton, detailTable, esc } from './email-layout'

// SERVER ONLY — only ever import from app/api/*/route.ts handlers.
//
// What a guest on a request-to-book stay is emailed, and the sending of it.
// The database queues each email in vd_stay_emails (20261227_stay_request_
// emails.sql) with one row per booking and kind, which is what stops the
// decision route and the cron from mailing the same thing twice.

export type StayEmailKind =
  | 'approved' | 'declined' | 'request_expired' | 'payment_reminder' | 'payment_expired'

export type StayEmailBooking = {
  id: string
  reference: string
  status: string
  holdExpiresAt: string | null
  propertyTitle: string
  checkIn: string
  checkOut: string
  guests: number
  total: number
  declineReason?: string
}

/** The booking status each email is true of. Anything else means it is stale. */
const VALID_STATUS: Record<StayEmailKind, string> = {
  approved: 'pending',
  payment_reminder: 'pending',
  declined: 'declined',
  request_expired: 'expired',
  payment_expired: 'cancelled',
}

/** Never ask for money for a room that is paid for, cancelled or released. */
export function isStale(kind: StayEmailKind, b: StayEmailBooking, now = Date.now()): boolean {
  if (b.status !== VALID_STATUS[kind]) return true
  if (kind !== 'approved' && kind !== 'payment_reminder') return false
  return !b.holdExpiresAt || new Date(b.holdExpiresAt).getTime() <= now
}

/** The server runs in UTC; the guest's deadline is on a South African clock. */
export function saDeadline(iso: string): string {
  const text = new Date(iso).toLocaleString('en-ZA', {
    timeZone: 'Africa/Johannesburg',
    weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hour12: false,
  })
  return `${text} (SA time)`
}

function stayDate(d: string): string {
  const at = new Date(`${d}T00:00:00Z`)
  if (Number.isNaN(at.getTime())) return d || '—'
  return at.toLocaleDateString('en-ZA', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' })
}

export function buildStayEmail(
  kind: StayEmailKind, b: StayEmailBooking, name: string | null, origin: string,
): { subject: string; html: string } {
  const property = b.propertyTitle || 'The property'
  const deadline = b.holdExpiresAt ? saDeadline(b.holdExpiresAt) : ''
  const payable = kind === 'approved' || kind === 'payment_reminder'

  const copy: Record<StayEmailKind, { subject: string; heading: string; lines: string[] }> = {
    approved: {
      subject: `Your dates are confirmed, please pay to book (${b.reference})`,
      heading: 'Your dates are available',
      lines: [
        `${property} has confirmed your dates and is holding your room.`,
        `Please pay by ${deadline} to confirm your booking. After that the room is released.`,
      ],
    },
    payment_reminder: {
      subject: `Reminder: your room is held until ${deadline} (${b.reference})`,
      heading: 'Your room is still waiting for payment',
      lines: [
        `We have not received payment for your stay at ${property} yet.`,
        `Your room is held until ${deadline}. After that it is released.`,
      ],
    },
    declined: {
      subject: `Your dates are not available (${b.reference})`,
      heading: 'Your dates are not available',
      lines: [
        b.declineReason || `${property} cannot accommodate your dates.`,
        'You have not been charged. You are welcome to try different dates or another stay.',
      ],
    },
    request_expired: {
      subject: `Your stay request has expired (${b.reference})`,
      heading: 'Your request has expired',
      lines: [
        `${property} did not confirm your dates in time, so your request has expired.`,
        'You have not been charged. You are welcome to try different dates or another stay.',
      ],
    },
    payment_expired: {
      subject: `Your room has been released (${b.reference})`,
      heading: 'Your room has been released',
      lines: [
        `We did not receive payment in time, so your room at ${property} is no longer held.`,
        'You are welcome to request the dates again.',
      ],
    },
  }

  const c = copy[kind]
  const rows: [string, string][] = [
    ['Reference', b.reference],
    ['Property', property],
    ['Check-in', stayDate(b.checkIn)],
    ['Check-out', stayDate(b.checkOut)],
    ['Guests', String(b.guests)],
    ...(payable ? [['Pay by', deadline] as [string, string]] : []),
  ]
  return {
    subject: c.subject,
    html: emailShell({
      origin,
      heading: c.heading,
      preheader: c.lines.join(' ').slice(0, 140),
      bodyHtml: greeting(name)
        + c.lines.map(l => paragraph(esc(l))).join('')
        + detailTable(rows, payable ? ['Amount due', formatMoney(b.total)] : undefined)
        + (payable
          ? ctaButton(`${origin}/checkout/success?id=${encodeURIComponent(b.id)}`, `Pay ${formatMoney(b.total)}`)
          : ctaButton(`${origin}/stays`, 'Find a stay')),
    }),
  }
}

type Delivery = { sent: boolean; skipped?: boolean; error: string | null }

async function deliver(
  admin: SupabaseClient, bookingId: string, kind: StayEmailKind, origin: string,
): Promise<Delivery> {
  try {
    const { data: row, error } = await admin
      .from('vd_bookings')
      .select('id, reference, user_id, status, hold_expires_at, value')
      .eq('id', bookingId)
      .maybeSingle()
    if (error) return { sent: false, error: error.message }
    if (!row) return { sent: false, skipped: true, error: 'booking not found' }

    const v = (row.value ?? {}) as Record<string, any>
    const booking: StayEmailBooking = {
      id: row.id,
      reference: row.reference,
      status: row.status,
      holdExpiresAt: row.hold_expires_at,
      propertyTitle: v.stay?.title ?? '',
      checkIn: v.checkIn ?? '',
      checkOut: v.checkOut ?? '',
      guests: Number(v.guests) || 1,
      total: Number(v.total) || 0,
      declineReason: v.declineReason,
    }
    if (isStale(kind, booking)) return { sent: false, skipped: true, error: `booking is ${row.status}` }

    // The account's own address first: paying needs that account's sign-in.
    const { data: profile } = await admin
      .from('profiles').select('email, full_name').eq('id', row.user_id).maybeSingle()
    const to = profile?.email || v.customerEmail
    if (!to) return { sent: false, error: 'guest has no email on file' }

    const { subject, html } = buildStayEmail(kind, booking, profile?.full_name || v.customerName || null, origin)
    return await sendMail({ to, subject, html })
  } catch (e) {
    return { sent: false, error: e instanceof Error ? e.message : 'send failed' }
  }
}

async function settle(admin: SupabaseClient, bookingId: string, kind: StayEmailKind, r: Delivery) {
  const now = new Date().toISOString()
  const { error } = await admin.from('vd_stay_emails').update({
    sent_at: r.sent ? now : null,
    skipped_at: r.skipped ? now : null,
    last_error: r.error,
  }).eq('booking_id', bookingId).eq('kind', kind)
  if (error) console.error('[stay-emails] result not recorded:', bookingId, kind, error.message)
  if (!r.sent && !r.skipped) console.error('[stay-emails] not sent:', bookingId, kind, r.error)
}

/** Send the decision email now. Never throws: the decision is already made. */
export async function sendDecisionEmail(
  admin: SupabaseClient, bookingId: string, kind: 'approved' | 'declined', origin: string,
): Promise<boolean> {
  try {
    const { data, error } = await admin.rpc('vd_claim_stay_emails', { p_booking_id: bookingId, p_kind: kind })
    // No queue (migration not applied yet, or the claim failed): the guest
    // hearing about it matters more than the bookkeeping, so send regardless.
    if (error) console.error('[stay-emails] claim failed, sending anyway:', error.message)
    else if (!data?.length) return false

    const result = await deliver(admin, bookingId, kind, origin)
    if (error) {
      if (!result.sent) console.error('[stay-emails] not sent:', bookingId, kind, result.error)
    } else {
      await settle(admin, bookingId, kind, result)
    }
    return result.sent
  } catch (e) {
    console.error('[stay-emails] decision email threw:', e)
    return false
  }
}

/** Queue reminders, then send whatever is due. Throws if the queue is unreadable. */
export async function sendDueStayEmails(
  admin: SupabaseClient, origin: string,
): Promise<{ sent: number; skipped: number; failed: number }> {
  const { error: queueError } = await admin.rpc('vd_queue_stay_reminders')
  if (queueError) throw new Error(queueError.message)
  const { data, error } = await admin.rpc('vd_claim_stay_emails')
  if (error) throw new Error(error.message)

  const totals = { sent: 0, skipped: 0, failed: 0 }
  for (const row of (data ?? []) as { booking_id: string; kind: StayEmailKind }[]) {
    const result = await deliver(admin, row.booking_id, row.kind, origin)
    await settle(admin, row.booking_id, row.kind, result)
    totals[result.sent ? 'sent' : result.skipped ? 'skipped' : 'failed'] += 1
  }
  return totals
}
