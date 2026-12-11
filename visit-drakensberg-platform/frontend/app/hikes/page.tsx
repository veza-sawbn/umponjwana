import { getTrailSummaries } from '@/lib/trails'
import { getUpcomingExperiences } from '@/lib/experiences'
import { publicSupabase } from '@/lib/supabase-public'
import HikesList from './HikesList'

// Server shell: published trails and upcoming guided departures are fetched
// here, before the page is sent, so the HTML itself lists every trail.
// Search engines and AI crawlers that don't run JavaScript previously read
// "0 trails · Loading trails…". Filtering, sorting and paging stay
// client-side in HikesList.
//
// getTrailSummaries(), not getTrailsWithArtwork(): the route-artwork SVGs
// are decorative but ~230KB for a dozen trails, and embedding them would
// put them in the HTML twice (rendered markup plus Next's RSC payload),
// taking the page from ~50KB to ~840KB. HikesList fetches the artwork
// after load and swaps it in, so the HTML carries every trail's name,
// region, distance, climb, duration and difficulty without the weight.
//
// publicSupabase (session-less) — departures are supplier content, and a
// signed-in admin or ops session would otherwise read past the public RLS
// gate. Same 5-minute ISR window as the other converted listing pages; a
// departure that passes today drops off at the next refresh.
export const revalidate = 300

export default async function HikesPage() {
  const [trails, experiences] = await Promise.all([
    getTrailSummaries(publicSupabase),
    getUpcomingExperiences(publicSupabase).catch(() => []),
  ])
  return (
    <HikesList
      initialTrails={trails.filter(t => t.status === 'published')}
      initialExperiences={experiences}
    />
  )
}
