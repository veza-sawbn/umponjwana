import { getRegions } from '@/lib/regions'
import { publicSupabase } from '@/lib/supabase-public'
import StaysList from './StaysList'
import { loadStayCards } from './stay-cards'

// Server shell: stays (with their from-price) and regions are fetched here,
// before the page is sent, so the HTML itself lists every stay. Search
// engines and AI crawlers that don't run JavaScript previously read
// "0 stays · No stays match these filters yet." Filtering and sorting stay
// client-side in StaysList. Same 5-minute ISR window as the stay detail pages.
export const revalidate = 300

export default async function StaysPage() {
  const [stays, regions] = await Promise.all([
    loadStayCards(),
    getRegions(publicSupabase).catch(() => []),
  ])
  return <StaysList initialStays={stays} initialRegions={regions} />
}
