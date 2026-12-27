import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { bearerMatches } from '@/lib/secret-compare'
import { getSiteOrigin } from '@/lib/origin'
import { sendDueStayEmails } from '@/lib/stay-request-emails'

export const dynamic = 'force-dynamic'
// Never serve a database read from Next's fetch cache — see
// tests/route-fetch-cache.test.ts for why force-dynamic alone isn't enough.
export const fetchCache = 'force-no-store'
export const maxDuration = 300

// Payment reminders, expiry notices, and another go at any decision email that
// failed. Guarded like the other crons; each email is queued once per booking,
// so an extra call finds nothing to send.
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET
  if (secret && !bearerMatches(req, secret)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  try {
    return NextResponse.json(await sendDueStayEmails(supabaseAdmin(), getSiteOrigin(req)))
  } catch (e) {
    console.error('[cron] stay-request-emails failed:', e)
    return NextResponse.json({ error: 'could not send stay emails' }, { status: 500 })
  }
}
