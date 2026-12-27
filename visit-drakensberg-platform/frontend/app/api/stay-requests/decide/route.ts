import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { createRouteHandlerClient } from '@supabase/auth-helpers-nextjs'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { getSiteOrigin } from '@/lib/origin'
import { sendDecisionEmail } from '@/lib/stay-request-emails'

export const dynamic = 'force-dynamic'
// Never serve a database read from Next's fetch cache — see
// tests/route-fetch-cache.test.ts for why force-dynamic alone isn't enough.
export const fetchCache = 'force-no-store'
export const maxDuration = 60

// The operator confirms or declines a request-to-book stay, and the guest is
// emailed in the same request. The RPC runs under the caller's own session: it
// decides whether they may answer for this property, and refuses a second
// answer, so nobody can use this route to send repeat mail.
export async function POST(req: Request) {
  let body: { bookingId?: unknown; approve?: unknown; reason?: unknown } | null
  try {
    body = await req.json()
  } catch {
    body = null
  }
  if (!body || typeof body.bookingId !== 'string' || !body.bookingId || typeof body.approve !== 'boolean') {
    return NextResponse.json({ error: 'bookingId and approve are required' }, { status: 400 })
  }
  const { bookingId, approve } = body
  const reason = typeof body.reason === 'string' ? body.reason : ''

  const supabase = createRouteHandlerClient({ cookies })
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Please sign in again.' }, { status: 401 })

  const { data, error } = await supabase.rpc('vd_decide_stay_request', {
    p_booking_id: bookingId,
    p_approve: approve,
    p_reason: reason,
  })
  if (error) {
    return NextResponse.json({ error: error.message || 'Could not record your decision' }, { status: 400 })
  }

  const emailed = await sendDecisionEmail(
    supabaseAdmin(), bookingId, approve ? 'approved' : 'declined', getSiteOrigin(req),
  )
  return NextResponse.json({ ...data, emailed })
}
