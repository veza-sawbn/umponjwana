import { getTours } from '@/lib/tours'
import { getTrailSummaries } from '@/lib/trails'
import { getOperators } from '@/lib/operators'
import { getDepartures } from '@/lib/departures'
import { publicSupabase } from '@/lib/supabase-public'
import { todayISO } from '@/lib/upcoming'
import { fromPricesByTour } from '@/lib/departure-listings'
import ToursList from './ToursList'

// Server shell: tours, their honest "from" prices (cheapest bookable
// departure) and links are rendered into the first HTML, so crawlers and AI
// agents that don't run JavaScript see the catalogue rather than an empty
// "Loading tours…" state. ToursList refreshes prices and loads route
// artwork after mount. Same pattern as /stays, /hikes and /activities.
export const revalidate = 300

export default async function ToursPage() {
  const [tours, trails, operators, departures] = await Promise.all([
    getTours(publicSupabase).catch(() => []),
    getTrailSummaries(publicSupabase).catch(() => []),
    getOperators(publicSupabase).catch(() => []),
    getDepartures(publicSupabase).catch(() => []),
  ])
  const active = tours.filter(t => t.status === 'active')
  const fromPrices = Object.fromEntries(fromPricesByTour(departures, active, todayISO()))

  return (
    <ToursList
      initialTours={active}
      initialTrails={trails}
      initialOperators={operators}
      initialFromPrices={fromPrices}
    />
  )
}
