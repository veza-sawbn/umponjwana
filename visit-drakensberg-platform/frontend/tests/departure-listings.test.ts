import { describe, it, expect } from 'vitest'
import {
  isBookableDeparture, bookableDeparturesForTour, tourFromPrice, fromPricesByTour,
  trailTourDates, departureEventJsonLd,
} from '@/lib/departure-listings'
import type { Departure } from '@/lib/departures'
import type { Tour } from '@/lib/tours'

const TODAY = '2026-12-11'

function dep(over: Partial<Departure>): Departure {
  return {
    id: 'dep-1', tourId: 'tour-a', trailId: 'mafadi', tour: 'Mafadi ', supplierName: 'Op',
    supplierId: 's1', tourDays: 4, date: '2027-04-24', guide: '', maxSeats: 10, bookedSeats: 0,
    status: 'open', pricePerPerson: 6451, createdAt: '', ...over,
  }
}

function tour(over: Partial<Tour>): Tour {
  return {
    id: 'tour-a', trailId: 'mafadi', trailName: 'Mafadi', name: 'Mafadi', difficulty: 'Extreme',
    days: 4, minAge: 12, maxGroup: 10, meetingPoint: 'Injisuthi', gpsLat: '', gpsLng: '',
    description: '', included: ['Guide'], fitnessNotes: '', cancellation: '', pricePerPerson: 5760,
    status: 'active', supplierName: 'Op', supplierId: 's1', createdAt: '', ...over,
  } as Tour
}

describe('isBookableDeparture', () => {
  it('accepts an open future departure with seats', () => {
    expect(isBookableDeparture(dep({}), TODAY)).toBe(true)
  })
  it('accepts a departure on today’s date', () => {
    expect(isBookableDeparture(dep({ date: TODAY }), TODAY)).toBe(true)
  })
  it.each([
    ['past', { date: '2026-12-10' }],
    ['full', { status: 'full' as const }],
    ['draft', { status: 'draft' as const }],
    ['no seats left', { bookedSeats: 10 }],
  ])('rejects a %s departure', (_, over) => {
    expect(isBookableDeparture(dep(over), TODAY)).toBe(false)
  })
})

describe('bookableDeparturesForTour', () => {
  it('keeps only the tour’s bookable departures, soonest first', () => {
    const all = [
      dep({ id: 'late', date: '2027-09-23' }),
      dep({ id: 'other', tourId: 'tour-b' }),
      dep({ id: 'early', date: '2027-04-24' }),
      dep({ id: 'past', date: '2026-01-01' }),
    ]
    expect(bookableDeparturesForTour(all, 'tour-a', TODAY).map(d => d.id)).toEqual(['early', 'late'])
  })
})

describe('tourFromPrice', () => {
  it('uses the cheapest bookable departure, even above the stored tour price', () => {
    expect(tourFromPrice(tour({}), [dep({ pricePerPerson: 6800 }), dep({ pricePerPerson: 6451 })])).toBe(6451)
  })
  it('falls back to the tour price with no departures', () => {
    expect(tourFromPrice(tour({}), [])).toBe(5760)
  })
  it('ignores unpriced departures', () => {
    expect(tourFromPrice(tour({}), [dep({ pricePerPerson: 0 })])).toBe(5760)
  })
})

describe('fromPricesByTour', () => {
  it('maps every tour to its from price', () => {
    const prices = fromPricesByTour([dep({})], [tour({}), tour({ id: 'tour-b', pricePerPerson: 4000 })], TODAY)
    expect(prices.get('tour-a')).toBe(6451)
    expect(prices.get('tour-b')).toBe(4000)
  })
})

describe('trailTourDates', () => {
  it('lists bookable departures of active tours on the trail', () => {
    const rows = trailTourDates(
      [dep({ id: 'a', bookedSeats: 3 }), dep({ id: 'b', tourId: 'tour-draft' }), dep({ id: 'c', trailId: 'other' })],
      [tour({}), tour({ id: 'tour-draft', status: 'draft' })],
      'mafadi',
      TODAY,
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: 'a', spots_remaining: 7, spots_total: 10, price_per_person: 6451, duration: '4 days' })
  })
  it('carries the detail the merged hike-page list shows', () => {
    const [row] = trailTourDates(
      [dep({ inclusions: ['Meals'], packages: [{ id: 'p1' }, { id: 'p2' }] as never })],
      [tour({})],
      'mafadi',
      TODAY,
    )
    expect(row).toMatchObject({
      href: '/experiences/dep-1',
      returnDate: '2027-04-27',
      meetingPoint: 'Injisuthi',
      inclusions: ['Meals'],
      rateOptions: 2,
    })
  })
  it('falls back to the tour inclusions', () => {
    const [row] = trailTourDates([dep({})], [tour({})], 'mafadi', TODAY)
    expect(row.inclusions).toEqual(['Guide'])
    expect(row.rateOptions).toBeUndefined()
  })
})

describe('departureEventJsonLd', () => {
  it('describes the departure as a dated Event with an Offer', () => {
    const ld = departureEventJsonLd(dep({ bookedSeats: 2, inclusions: ['Meals'] }), {
      siteUrl: 'https://example.test', name: 'Mafadi', meetingPoint: 'Injisuthi', inclusions: ['Guide'],
    })
    expect(ld).toMatchObject({
      '@type': 'Event',
      name: 'Mafadi',
      startDate: '2027-04-24',
      endDate: '2027-04-27',
      url: 'https://example.test/experiences/dep-1',
      location: { name: 'Injisuthi' },
      remainingAttendeeCapacity: 8,
      offers: { price: 6451, priceCurrency: 'ZAR', availability: 'https://schema.org/InStock', description: 'Includes: Meals' },
    })
  })
  it('falls back to the tour’s inclusions and ends a one-day trip the same day', () => {
    const ld = departureEventJsonLd(dep({ tourDays: 1 }), { siteUrl: 'https://x', inclusions: ['Guide'] })
    expect(ld.endDate).toBe('2027-04-24')
    expect(ld.offers.description).toBe('Includes: Guide')
  })
})
