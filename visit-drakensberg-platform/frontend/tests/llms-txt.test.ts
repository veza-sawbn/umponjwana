import { describe, it, expect, vi } from 'vitest'

// lib/llms-txt.ts pulls in lib/packages.ts, which creates the browser
// Supabase client on import (lib/auth.ts) — that needs a native WebSocket
// that CI's Node 20 lacks. The builder is pure, so the client is never used.
vi.mock('@/lib/auth', () => ({ supabase: {} }))
import { buildLlmsTxt, rand, shortDate, summarise, type LlmsTxtData } from '@/lib/llms-txt'
import type { Departure } from '@/lib/departures'
import type { Tour } from '@/lib/tours'
import type { Trail } from '@/lib/trails'

const SITE = 'https://example.test'
const TODAY = '2026-12-11'

const tour = (over: Partial<Tour> = {}) => ({
  id: 'tour-a', slug: 'mafadi', trailId: 'mafadi', trailName: 'Mafadi', name: 'Mafadi ', difficulty: 'Extreme',
  days: 4, minAge: 12, maxGroup: 10, meetingPoint: 'Injisuthi', gpsLat: '', gpsLng: '', description: '',
  included: ['Guide', 'Meals'], fitnessNotes: '', cancellation: '', pricePerPerson: 5760, status: 'active',
  supplierName: 'Op', supplierId: 's1', createdAt: '', ...over,
}) as Tour

const dep = (over: Partial<Departure> = {}) => ({
  id: 'dep-1', tourId: 'tour-a', trailId: 'mafadi', tour: 'Mafadi', supplierName: 'Op', supplierId: 's1',
  tourDays: 4, date: '2027-04-24', guide: '', maxSeats: 10, bookedSeats: 2, status: 'open',
  pricePerPerson: 6451, createdAt: '', ...over,
}) as Departure

const trail = (over: Partial<Trail> = {}) => ({
  id: 'mafadi', slug: 'mafadi', name: 'Mafadi', region: 'Central Drakensberg', difficulty: 'Strenuous',
  distance: '44.9 km', duration: '3N/4D', elevation: '+2436m', status: 'published',
  description: 'Mafadi is the highest point in South Africa. It sits on the escarpment.', ...over,
}) as unknown as Trail

function data(over: Partial<LlmsTxtData> = {}): LlmsTxtData {
  return {
    siteUrl: SITE, today: TODAY, tours: [tour()], departures: [dep()], trails: [trail()], stays: [],
    activities: [], packages: [], regions: [], reserves: [], ...over,
  }
}

describe('helpers', () => {
  it('formats rand without decimals unless needed', () => {
    expect(rand(6451)).toBe('R6,451')
    expect(rand(99.5)).toBe('R99.50')
  })
  it('formats ISO dates independent of time zone', () => {
    expect(shortDate('2027-01-01')).toBe('1 Jan 2027')
  })
  it('summarises to the first sentence', () => {
    expect(summarise('One. Two.')).toBe('One.')
    expect(summarise('x '.repeat(200)).length).toBeLessThanOrEqual(160)
    expect(summarise('')).toBe('')
  })
})

describe('buildLlmsTxt', () => {
  it('starts with the llms.txt title and summary', () => {
    const out = buildLlmsTxt(data())
    expect(out.startsWith('# Visit Drakensberg\n\n> ')).toBe(true)
    expect(out).toContain('Generated 11 Dec 2026')
  })

  it('lists a tour with its honest from price and next departure', () => {
    expect(buildLlmsTxt(data())).toContain(
      `- [Mafadi](${SITE}/tours/mafadi): 4 days · Extreme · from R6,451 per person · 1 upcoming departure, next 24 Apr 2027 · operator: Op`,
    )
  })

  it('lists each bookable departure with dates, price, spaces and inclusions', () => {
    expect(buildLlmsTxt(data())).toContain(
      `- [Mafadi, 24 Apr 2027 to 27 Apr 2027](${SITE}/experiences/dep-1): R6,451 per person · 8 of 10 spaces left · operator: Op · meets: Injisuthi · includes: Guide, Meals`,
    )
  })

  it('leaves out past, full, draft and draft-tour departures', () => {
    const out = buildLlmsTxt(data({
      tours: [tour(), tour({ id: 'tour-d', status: 'draft', name: 'Hidden' })],
      departures: [
        dep({ id: 'past', date: '2026-01-01' }),
        dep({ id: 'full', status: 'full' }),
        dep({ id: 'draft', status: 'draft' }),
        dep({ id: 'hidden', tourId: 'tour-d' }),
      ],
    }))
    expect(out).not.toContain('/experiences/')
    expect(out).not.toContain('Hidden')
    expect(out).not.toContain('## Upcoming departures')
    expect(out).toContain('no scheduled departures; custom dates on request')
  })

  it('lists published trails only, with a one-sentence summary', () => {
    const out = buildLlmsTxt(data({ trails: [trail(), trail({ id: 'd', slug: 'd', name: 'Draft trail', status: 'draft' } as Partial<Trail>)] }))
    expect(out).toContain(`- [Mafadi](${SITE}/hikes/mafadi): Central Drakensberg · 44.9 km · 3N/4D · +2436m elevation gain · Strenuous · Mafadi is the highest point in South Africa.`)
    expect(out).not.toContain('Draft trail')
  })

  it('strips link brackets and newlines from listing text', () => {
    const out = buildLlmsTxt(data({ tours: [tour({ name: 'Bad [name]\nhere' })], departures: [] }))
    expect(out).toContain('- [Bad name here](')
  })

  it('omits empty sections', () => {
    const out = buildLlmsTxt(data())
    expect(out).not.toContain('## Places to stay')
    expect(out).not.toContain('## Holiday packages')
  })
})
