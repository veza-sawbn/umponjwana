import { getTrailsWithArtwork } from '@/lib/trails'
import { getUpcomingExperiences } from '@/lib/experiences'
import { publicSupabase } from '@/lib/supabase-public'
import HikesList from './HikesList'

// Server shell: published trails and upcoming guided departures are fetched
// here, before the page is sent, so the HTML itself lists every trail.
// Search engines and AI crawlers that don't run JavaScript previously read
// "0 trails · Loading trails…". Filtering, sorting and paging stay
// client-side in HikesList.
//
// getTrailsWithArtwork() rather than getTrails(): the cards and the hero draw
// a route-artwork silhouette per trail, so they need analytics.routeArtworkSvg
// but not the multi-megabyte GPS profile behind it (see lib/trails.ts).
//
// publicSupabase (session-less) — departures are supplier content, and a
// signed-in admin or ops session would otherwise read past the public RLS
// gate. Same 5-minute ISR window as the other converted listing pages; a
// departure that passes today drops off at the next refresh.
export const revalidate = 300

export default async function HikesPage() {
  const [trails, experiences] = await Promise.all([
    getTrailsWithArtwork(publicSupabase),
    getUpcomingExperiences(publicSupabase).catch(() => []),
  ])
  return (
    <HikesList
      initialTrails={trails.filter(t => t.status === 'published')}
      initialExperiences={experiences}
    />
  )
}
