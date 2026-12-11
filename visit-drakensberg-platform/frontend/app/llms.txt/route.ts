import { getTours } from '@/lib/tours'
import { getDepartures } from '@/lib/departures'
import { getTrailSummaries } from '@/lib/trails'
import { getActivities } from '@/lib/activities'
import { getPublishedPackages } from '@/lib/packages'
import { getRegions, DEFAULT_REGIONS } from '@/lib/regions'
import { getReserves, DEFAULT_RESERVES } from '@/lib/reserves'
import { publicSupabase } from '@/lib/supabase-public'
import { todayISO } from '@/lib/upcoming'
import { buildLlmsTxt } from '@/lib/llms-txt'
import { loadStayCards } from '@/app/stays/stay-cards'

// /llms.txt (https://llmstxt.org) — a Markdown summary and map of the site
// for AI agents, generated from live listings. Each read fails soft: a
// failed source just leaves its section out rather than failing the file.
// Session-less client (lib/supabase-public.ts) — only public listings.
//
// Never from Next's Data Cache (see tests/route-fetch-cache.test.ts): a
// GET route handler's first database answer would otherwise be replayed
// indefinitely. Freshness and load are handled by the CDN instead — the
// response is cached at the edge for 5 minutes, the listing pages' own
// window, so new tours, prices and departures appear within minutes and
// past or sold-out departures drop off.
export const dynamic = 'force-dynamic'
export const fetchCache = 'force-no-store'

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://visitdrakensberg.com'

export async function GET() {
  const [tours, departures, trails, stays, activities, packages, regions, reserves] = await Promise.all([
    getTours(publicSupabase).catch(() => []),
    getDepartures(publicSupabase).catch(() => []),
    getTrailSummaries(publicSupabase).catch(() => []),
    loadStayCards().catch(() => []),
    getActivities(publicSupabase).catch(() => []),
    getPublishedPackages(publicSupabase).catch(() => []),
    getRegions(publicSupabase).catch(() => DEFAULT_REGIONS),
    getReserves(publicSupabase).catch(() => DEFAULT_RESERVES),
  ])

  const body = buildLlmsTxt({
    siteUrl: SITE_URL,
    today: todayISO(),
    tours,
    departures,
    trails,
    stays,
    activities,
    packages,
    regions,
    reserves,
  })

  return new Response(body, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600',
    },
  })
}
