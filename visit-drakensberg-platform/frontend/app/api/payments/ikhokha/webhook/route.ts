import { NextResponse } from 'next/server'
import { getPaymentLinkStatus } from '@/lib/ikhokha'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { getSiteOrigin } from '@/lib/origin'
import { sendOrderReceipt } from '@/lib/receipts-server'
import { alertEvent, EVENTS } from '@/lib/observability'
import { notifyServer, notifyServerMany } from '@/lib/notify-server'
import { sendPaymentAlert } from '@/lib/payment-alerts'

export const dynamic = 'force-dynamic'

// iKhokha calls this URL when a payment link's status changes. The callback
// body is never trusted for the actual payment outcome — it's only used to
// learn which paylink to check — because it isn't a signed request we can
// verify. Instead we make our own signed, authenticated server-to-server
// call to iKhokha's status endpoint and reconcile against that answer.
export async function POST(req: Request) {
  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    body = {}
  }

  const paylinkID =
    (body?.paylinkID as string | undefined) ??
    (body?.paylinkId as string | undefined) ??
    ((body?.data as Record<string, unknown> | undefined)?.paylinkID as string | undefined)

  if (!paylinkID) return NextResponse.json({ ok: true }) // nothing actionable — ack so iKhokha stops retrying

  const admin = supabaseAdmin()
  const { data: link } = await admin.from('vd_payment_links').select('*').eq('paylink_id', paylinkID).maybeSingle()
  if (!link) return NextResponse.json({ ok: true })
  if (link.status === 'paid') return NextResponse.json({ ok: true }) // already reconciled — idempotent

  let status
  try {
    status = await getPaymentLinkStatus(paylinkID)
  } catch (e) {
    // The gateway is the only authority on whether this payment cleared, so
    // failing to reach it means we cannot reconcile at all.
    await alertEvent({
      event: EVENTS.PAYMENT_GATEWAY_UNREACHABLE,
      severity: 'error',
      fields: { paylinkId: paylinkID, orderId: link.order_id, reason: e },
    })
    return NextResponse.json({ ok: false }, { status: 502 })
  }

  // Use word-boundary matching so "complete" never matches "completed".
  // iKhokha sets the payment link's lifecycle status to "completed" when the
  // customer finishes the payment flow — regardless of whether the card was
  // approved or declined. The previous substring pattern /success|paid|complete/i
  // therefore matched "completed" for both outcomes, causing declined payments
  // to be recorded as paid. \b anchors require the matched word to stand alone,
  // so "completed", "uncompleted", "unpaid", etc. are all rejected.
  const paid = /\b(success|paid|complete)\b/i.test(
    String(status?.status ?? status?.responseCode ?? ''),
  )

  if (!paid) {
    await admin.from('vd_payment_links')
      .update({ status: 'failed', raw_status_response: status, updated_at: new Date().toISOString() })
      .eq('id', link.id)

    // Stamp the decline on the invoice itself so the customer sees accurate
    // status when they return to the invoice page later — not only via the
    // ?payment=failed redirect that disappears after the first page load.
    if (link.invoice_id) {
      await admin.from('vd_invoices')
        .update({ payment_declined_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq('id', link.invoice_id)
        .neq('status', 'paid') // never overwrite an already-settled invoice
    }

    // A declined attempt used to be silent beyond the ?payment=failed redirect
    // param, which disappears after the first page load — neither the
    // customer nor staff heard about it again. Tell both now.
    const { data: declinedOrder } = await admin
      .from('vd_orders').select('order_number, customer_name').eq('id', link.order_id).maybeSingle()
    const invoiceUrl = `/invoices/${link.invoice_id ?? link.order_id}`

    if (link.user_id) {
      await notifyServer({
        userId: link.user_id,
        type: 'payment',
        title: `Payment declined for ${declinedOrder?.order_number ?? link.order_id}`,
        body: 'Your card payment was declined and no charge was made. You can try again from your invoice.',
        link: invoiceUrl,
      }, getSiteOrigin(req))
    }
    const { data: financeStaff } = await admin
      .from('profiles').select('id').or('role.eq.admin,staff_role.eq.finance')
    if (financeStaff && financeStaff.length > 0) {
      await notifyServerMany(
        financeStaff.map(f => (f as { id: string }).id),
        {
          type: 'payment',
          title: `Payment declined for ${declinedOrder?.order_number ?? link.order_id}`,
          body: `${declinedOrder?.customer_name || 'A customer'}'s online payment attempt of ${link.amount} ${link.currency} was declined.`,
          link: '/admin/orders',
        },
        getSiteOrigin(req),
      )
    }
    // And the office inbox, so nobody has to sign in to find out.
    await sendPaymentAlert(admin, {
      kind: 'declined',
      orderId: link.order_id,
      amount: link.amount,
      currency: link.currency,
      reference: `ikhokha:${paylinkID}`,
      origin: getSiteOrigin(req),
    })

    return NextResponse.json({ ok: true })
  }

  // Compare-and-swap on status='pending' so two near-simultaneous callbacks
  // for the same link can't both proceed to record the payment.
  const { data: claimed } = await admin.from('vd_payment_links')
    .update({ status: 'paid', raw_status_response: status, paid_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', link.id).eq('status', 'pending')
    .select().maybeSingle()

  if (!claimed) return NextResponse.json({ ok: true }) // another callback already handled it

  try {
    // A gratuity the guest chose at checkout is written only now, with the
    // money confirmed — it appends a zero-commission, zero-VAT line per
    // operator and lifts the order and invoice totals, so the payment
    // recorded below (balance + tip) settles the invoice exactly.
    // tip_applied_at keeps a retried callback from crediting it twice.
    const tip = Number(link.tip_amount ?? 0)
    let paidAfterExpiry = false
    if (tip > 0 && !link.tip_applied_at) {
      const { error: tipError } = await admin.rpc('vd_apply_order_tip', {
        p_order_id: link.order_id,
        p_amount: tip,
      })
      if (tipError) throw tipError
      await admin.from('vd_payment_links')
        .update({ tip_applied_at: new Date().toISOString() })
        .eq('id', link.id)
    }

    const { data: paymentId, error } = await admin.rpc('vd_record_order_payment', {
      p_order_id: link.order_id,
      p_amount: Number(link.amount),
      p_type: 'payment',
      p_method: 'online',
      p_reference: `ikhokha:${paylinkID}`,
      p_notes: tip > 0 ? `Paid online via iKhokha (includes ${tip.toFixed(2)} gratuity)` : 'Paid online via iKhokha',
    })
    if (error) throw error
    await admin.from('vd_payment_links').update({ payment_id: paymentId }).eq('id', link.id)

    // A checkout-created booking starts life as status='pending' (holding
    // inventory but unconfirmed) until this point — flip it, its Master
    // Order, and its per-supplier orders to confirmed now that iKhokha has
    // verified the payment. Invoice-only payments (no linked booking) skip
    // this — vd_record_order_payment above already handled the invoice.
    const { data: order } = await admin.from('vd_orders').select('booking_id').eq('id', link.order_id).maybeSingle()
    if (order?.booking_id) {
      const { data: confirmedBooking } = await admin.from('vd_bookings')
        .update({ status: 'confirmed' }).eq('id', order.booking_id).eq('status', 'pending')
        .select('reference, supplier_ids, value').maybeSingle()
      if (confirmedBooking) {
        await admin.from('vd_orders').update({ booking_status: 'confirmed' }).eq('id', link.order_id)
        await admin.from('vd_booking_orders').update({ status: 'confirmed' }).eq('booking_id', order.booking_id)
        // A guest whose first attempt was declined or abandoned and who then
        // paid on a retry still had that first booking holding seats on the
        // same departure. Give them back now rather than at the next sweep.
        // Best-effort: the sweep releases them anyway.
        const { error: supersedeError } = await admin.rpc('vd_supersede_pending_bookings', { p_booking_id: order.booking_id })
        if (supersedeError) console.error('[ikhokha webhook] superseding earlier attempts failed:', supersedeError)
      } else {
        // Paid after the booking had already been released (the guest sat on
        // the payment page past its 2-hour hold): the money is recorded, but
        // their seats were given back. Someone has to re-seat or refund them.
        const { data: lateBooking } = await admin.from('vd_bookings')
          .select('reference, status, value').eq('id', order.booking_id).maybeSingle()
        if (lateBooking && lateBooking.status !== 'confirmed') {
          paidAfterExpiry = true
          const { data: staff } = await admin.from('profiles').select('id').or('role.eq.admin,staff_role.eq.finance')
          if (staff && staff.length > 0) {
            await notifyServerMany(staff.map(f => (f as { id: string }).id), {
              type: 'payment',
              title: `Paid after booking expired: ${lateBooking.reference}`,
              body: `${(lateBooking.value as { customerName?: string } | null)?.customerName || 'A guest'} paid ${link.amount} ${link.currency}, but the booking had already been released and its seats returned. Re-seat them or refund the payment.`,
              link: '/admin/orders',
            }, getSiteOrigin(req))
          }
          await sendPaymentAlert(admin, {
            kind: 'paid_after_expiry',
            orderId: link.order_id,
            amount: link.amount,
            currency: link.currency,
            reference: `ikhokha:${paylinkID}`,
            tip,
            note: `Booking ${lateBooking.reference} is ${lateBooking.status}.`,
            origin: getSiteOrigin(req),
          })
        }
      }

      // Mint the actual tickets now that payment is confirmed — this is what
      // makes an event's capacity real instead of decorative (see
      // supabase/migrations/20261008_event_ticketing.sql). One order line
      // can cover several tickets (quantity = party size); vd_issue_tickets
      // is atomic and capacity-checked, so this can never oversell a session
      // even under concurrent confirmations. Best-effort like the analytics
      // block below: a rare failure here shouldn't fail a payment that has
      // already been taken and confirmed — a supplier can always record a
      // walk-in ticket manually (lib/tickets.ts addManualTicket) as a fallback.
      const { data: eventLines } = await admin
        .from('vd_order_lines')
        .select('id, quantity, value')
        .eq('order_id', link.order_id)
        .eq('category', 'event')
      for (const line of eventLines ?? []) {
        const v = line.value as { eventId?: string; sessionId?: string; ticketTypeId?: string } | null
        if (!v?.eventId || !v?.sessionId || !v?.ticketTypeId) continue
        const { error: ticketError } = await admin.rpc('vd_issue_tickets', {
          p_event_id: v.eventId,
          p_session_id: v.sessionId,
          p_ticket_type_id: v.ticketTypeId,
          p_qty: Math.max(1, Math.floor(Number(line.quantity) || 1)),
          p_booking_id: order.booking_id,
          p_order_id: link.order_id,
          p_order_line_id: line.id,
        })
        if (ticketError) console.error('[ikhokha webhook] ticket issuance failed:', ticketError)
      }

      // Day tours and other timeslotted activities: one boarding ticket per
      // paid seat, carrying the departure and (for a Grand Tour day tour) the
      // hotel pickup, for the operator to scan before the bus leaves. Takes
      // no capacity — the seats were held at checkout and are owned by the
      // booking already — and is idempotent per order line, so a retried
      // callback gets the same tickets back. See
      // supabase/migrations/20261008_grand_tour_boarding.sql.
      const { data: activityLines } = await admin
        .from('vd_order_lines')
        .select('id, quantity, value')
        .eq('order_id', link.order_id)
        .eq('category', 'activity')
      for (const line of activityLines ?? []) {
        const v = line.value as { activityId?: string; slotDate?: string; timeslotId?: string; pickupPointId?: string } | null
        if (!v?.activityId || !v?.slotDate || !v?.timeslotId) continue
        const { error: ticketError } = await admin.rpc('vd_issue_activity_tickets', {
          p_activity_id: v.activityId,
          p_slot_date: v.slotDate,
          p_timeslot_id: v.timeslotId,
          p_qty: Math.max(1, Math.floor(Number(line.quantity) || 1)),
          p_booking_id: order.booking_id,
          p_order_id: link.order_id,
          p_order_line_id: line.id,
          p_pickup_point_id: v.pickupPointId ?? null,
        })
        if (ticketError) console.error('[ikhokha webhook] day-tour ticket issuance failed:', ticketError)
      }

      // Supplier notifications wait for this point rather than firing at
      // booking creation (see lib/bookings.ts) — inserted directly with the
      // service-role client since there's no customer session here to
      // notify() through.
      if (confirmedBooking) {
        const value = confirmedBooking.value as {
          customerName?: string; guests?: number; userId?: string; region?: string; total?: number
          analyticsAnonId?: string; analyticsSessionId?: string | null
          tripRequestId?: string
        } | null
        const guests = value?.guests ?? 1

        // This booking was created from an accepted custom-trip quote (see
        // lib/custom-trips.ts acceptQuote()) — flip the originating request
        // to 'confirmed' too, so /account/requests and /supplier/requests
        // agree with the booking that just cleared. The supplier is not
        // notified again here: the "New booking" notification below already
        // reaches them.
        if (value?.tripRequestId) {
          const { data: tripReq } = await admin.from('vd_trip_requests')
            .select('id, status, value').eq('id', value.tripRequestId).maybeSingle()
          if (tripReq && tripReq.status !== 'confirmed') {
            const tripValue = { ...(tripReq.value as Record<string, unknown> ?? {}) }
            const timeline = Array.isArray(tripValue.timeline) ? tripValue.timeline : []
            tripValue.status = 'confirmed'
            tripValue.timeline = [
              ...timeline,
              { at: new Date().toISOString(), status: 'confirmed', note: 'Payment received, booking confirmed' },
            ]
            await admin.from('vd_trip_requests')
              .update({ status: 'confirmed', value: tripValue, updated_at: new Date().toISOString() })
              .eq('id', tripReq.id)
          }
        }
        const supplierIds: string[] = confirmedBooking.supplier_ids ?? []
        if (supplierIds.length > 0) {
          await notifyServerMany(supplierIds, {
            type: 'booking',
            title: `New booking ${confirmedBooking.reference}`,
            body: `${value?.customerName ?? 'A guest'} booked with you (${guests} guest${guests !== 1 ? 's' : ''}). Open your bookings for details.`,
            link: '/supplier/bookings',
            // Most suppliers are run by VD Operations staff who never sign in
            // as the supplier — tell them too, as browser-side bookings do.
            includeManagers: true,
          }, getSiteOrigin(req))
        }

        // Booking funnel completion (§3/§5) — fires here, on actual payment
        // confirmation, not at checkout submission (which only creates a
        // 'pending' hold; see lib/bookings.ts). No browser session exists in
        // a webhook, so this inserts directly (service role bypasses RLS —
        // vd_analytics_events has no client-facing insert path by design)
        // using the anon/session ids the checkout page stamped onto the
        // booking when it was created, so this still attributes correctly
        // to the visitor session that started the booking. Best-effort:
        // never lets an analytics hiccup fail the payment confirmation.
        if (value?.analyticsAnonId) {
          await admin.from('vd_analytics_events').insert({
            session_id: value.analyticsSessionId ?? null,
            anon_id: value.analyticsAnonId,
            user_id: value.userId ?? null,
            event_name: 'booking_completed',
            properties: {
              booking_id: order.booking_id, reference: confirmedBooking.reference,
              region: value.region, guests, total: value.total,
            },
          }).then(({ error }) => {
            if (error) console.error('[ikhokha webhook] booking_completed tracking failed:', error)
          })
        }
      }
    }

    // Send the same receipt email + in-app notification a manual
    // payment gets, authenticating as a trusted internal caller since there's
    // no customer session here.
    // In-process, with the admin client this handler already holds (audit
    // finding M8). This used to be a fetch() to our own /api/receipts/send
    // carrying SUPABASE_SERVICE_ROLE_KEY as a bearer token — the one
    // credential that bypasses RLS entirely — over the network on every
    // confirmed payment, to an origin derived as `NEXT_PUBLIC_SITE_URL ||
    // new URL(req.url).origin`. That fallback read the host from the INBOUND
    // request, on an endpoint anyone can POST to, so with the env var unset a
    // spoofed host sent the key wherever the caller liked.
    //
    // There is now no request, no token in flight and no origin to get wrong.
    // Same move lib/notify-server.ts already made, for the same reason.
    // AWAITED, not fire-and-forget. On Vercel a serverless function is frozen
    // the moment it returns its response, so an un-awaited promise is simply
    // cut off mid-SMTP-handshake: in production neither the customer's
    // receipt nor the office alert was ever delivered. allSettled (and both
    // helpers never throwing) keeps a mail failure from reaching the catch
    // below, which would roll a confirmed payment back to pending.
    //
    // The office alert goes to info@visitdrakensberg.com by default — see
    // lib/payment-alerts.ts. The paid-after-expiry case above already sent
    // its own, more urgent alert.
    const [receiptOutcome] = await Promise.allSettled([
      sendOrderReceipt(admin, {
        orderId: link.order_id,
        paymentId: paymentId as string,
        origin: getSiteOrigin(req),
      }),
      paidAfterExpiry
        ? Promise.resolve()
        : sendPaymentAlert(admin, {
            kind: 'paid',
            orderId: link.order_id,
            amount: link.amount,
            currency: link.currency,
            reference: `ikhokha:${paylinkID}`,
            tip,
            origin: getSiteOrigin(req),
          }),
    ])
    if (receiptOutcome.status === 'rejected') {
      console.error('[ikhokha webhook] receipt email threw:', receiptOutcome.reason)
    } else if (receiptOutcome.value.error && receiptOutcome.value.error !== 'SMTP not configured') {
      console.error('[ikhokha webhook] receipt email failed:', receiptOutcome.value.error)
    }
  } catch (e) {
    // THE alert this application most needed and did not have: iKhokha has
    // taken the customer's money and we could not record it. The 500 below
    // relies on iKhokha retrying, and until this line nobody was told that a
    // paid order was sitting unpaid in our database.
    await alertEvent({
      event: EVENTS.PAYMENT_RECONCILIATION_FAILED,
      severity: 'critical',
      fields: {
        paylinkId: paylinkID,
        orderId: link.order_id,
        invoiceId: link.invoice_id,
        amount: link.amount,
        currency: link.currency,
        reason: e,
      },
    })
    // Roll back to pending so a retried webhook (or manual reconciliation) can complete it.
    await admin.from('vd_payment_links').update({ status: 'pending' }).eq('id', link.id)
    return NextResponse.json({ ok: false }, { status: 500 })
  }

  return NextResponse.json({ ok: true })
}
