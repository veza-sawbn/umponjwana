import type { Departure } from './departures'
import type { Tour } from './tours'
import type { TourDate } from '@/components/tours/UpcomingDepartures'

// Shared, pure helpers for showing a tour's or trail's bookable departures.
// Used by the server shells (so dates and prices are in the first HTML a
// crawler or AI agent reads) and by the client islands that refresh the
// same list after mount, so both always agree on what counts as bookable.

/** A departure a visitor can still book: published, not sold out, not past. */
export function isBookableDeparture(d: Departure, today: string): boolean {
  return d.date >= today && d.status !== 'full' && d.status !== 'draft' && d.maxSeats - d.bookedSeats > 0
}

/** Bookable departures of one tour, soonest first. */
export function bookableDeparturesForTour(all: Departure[], tourId: string, today: string): Departure[] {
  return all
    .filter(d => d.tourId === tourId && isBookableDeparture(d, today))
    .sort((a, b) => a.date.localeCompare(b.date))
}

/**
 * The price a tour is honestly bookable "from": the cheapest bookable
 * departure when it has any, else the tour's own stored price. The stored
 * Tour.pricePerPerson tracks the cheapest pricing tier, which can sit below
 * every price a guest can actually pay once departures are priced.
 */
export function tourFromPrice(tour: Pick<Tour, 'pricePerPerson'>, bookable: Pick<Departure, 'pricePerPerson'>[]): number {
  const prices = bookable.map(d => d.pricePerPerson).filter(p => typeof p === 'number' && p > 0)
  return prices.length > 0 ? Math.min(...prices) : tour.pricePerPerson
}

/** The cheapest bookable departure price per tour id. */
export function fromPricesByTour(all: Departure[], tours: Tour[], today: string): Map<string, number> {
  return new Map(tours.map(t => [t.id, tourFromPrice(t, bookableDeparturesForTour(all, t.id, today))]))
}

/** Bookable departures on one trail (active tours only), as hike-page rows. */
export function trailTourDates(all: Departure[], tours: Tour[], trailId: string, today: string): TourDate[] {
  const activeTourIds = new Set(tours.filter(t => t.status === 'active').map(t => t.id))
  const tourById = new Map(tours.map(t => [t.id, t]))
  return all
    .filter(d => d.trailId === trailId && isBookableDeparture(d, today) && activeTourIds.has(d.tourId))
    .sort((a, b) => a.date.localeCompare(b.date))
    .map(d => {
      // A child rate lives on the parent Tour (lib/tours.ts), applying
      // across every departure and pricing tier of that tour — only set
      // here when the tour has an age cutoff configured.
      const tour = tourById.get(d.tourId)
      return {
        id: d.id,
        date: d.date,
        type: 'guide' as const,
        operator: d.supplierName || d.tour,
        tourName: d.tour,
        guide: d.guide || undefined,
        supplierId: d.supplierId,
        spots_total: d.maxSeats,
        spots_remaining: d.maxSeats - d.bookedSeats,
        price_per_person: d.pricePerPerson,
        duration: `${d.tourDays ?? 1} day${(d.tourDays ?? 1) > 1 ? 's' : ''}`,
        tourDays: d.tourDays ?? 1,
        childPrice: tour?.childMaxAge ? (tour.childPrice || d.pricePerPerson || 0) : undefined,
        childMaxAge: tour?.childMaxAge || undefined,
        href: `/experiences/${d.id}`,
        returnDate: addDaysISO(d.date, Math.max(1, d.tourDays ?? 1) - 1),
        meetingPoint: tour?.meetingPoint || undefined,
        inclusions: d.inclusions && d.inclusions.length > 0 ? d.inclusions : (tour?.included ?? []),
        rateOptions: d.packages?.length || undefined,
      }
    })
}

function addDaysISO(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/**
 * schema.org Event for one dated departure — the same shape
 * app/experiences/[id]/page.tsx emits for the departure's own page, so the
 * tour and hike pages can list every bookable date in structured data too.
 */
export function departureEventJsonLd(
  d: Departure,
  opts: { siteUrl: string; name?: string; description?: string; meetingPoint?: string; inclusions?: string[] },
) {
  const url = `${opts.siteUrl}/experiences/${d.id}`
  const days = Math.max(1, d.tourDays ?? 1)
  const inclusions = (d.inclusions && d.inclusions.length > 0 ? d.inclusions : opts.inclusions) ?? []
  return {
    '@context': 'https://schema.org',
    '@type': 'Event',
    name: (opts.name || d.tour || '').trim(),
    description: opts.description || undefined,
    startDate: d.date,
    endDate: addDaysISO(d.date, days - 1),
    eventStatus: 'https://schema.org/EventScheduled',
    eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
    url,
    location: { '@type': 'Place', name: opts.meetingPoint || 'Drakensberg, KwaZulu-Natal, South Africa' },
    organizer: d.supplierName ? { '@type': 'Organization', name: d.supplierName } : undefined,
    maximumAttendeeCapacity: d.maxSeats || undefined,
    remainingAttendeeCapacity: Math.max(0, d.maxSeats - d.bookedSeats),
    offers: {
      '@type': 'Offer',
      price: d.pricePerPerson,
      priceCurrency: 'ZAR',
      availability: d.maxSeats - d.bookedSeats > 0 ? 'https://schema.org/InStock' : 'https://schema.org/SoldOut',
      url,
      ...(inclusions.length > 0 ? { description: `Includes: ${inclusions.join(', ')}` } : {}),
    },
  }
}
