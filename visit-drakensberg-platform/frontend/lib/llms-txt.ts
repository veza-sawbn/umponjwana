import type { Departure } from './departures'
import type { Tour } from './tours'
import type { Trail } from './trails'
import type { Activity } from './activities'
import type { Region } from './regions'
import type { Reserve } from './reserves'
import type { MarketplacePackage } from './packages'
import { packageHeadlinePrice, packagePriceUnit } from './packages'
import type { StayCard } from '@/components/stays/StayCarousel'
import { bookableDeparturesForTour, isBookableDeparture, tourFromPrice } from './departure-listings'

// Builds /llms.txt (https://llmstxt.org): a plain Markdown summary and map
// of the site for AI agents, generated from the same live data and the same
// "bookable" / "from price" rules as the pages themselves, so it never
// contradicts them. Pure — app/llms.txt/route.ts does the fetching.

export type LlmsTxtData = {
  siteUrl: string
  today: string // ISO yyyy-mm-dd
  tours: Tour[]
  departures: Departure[]
  trails: Trail[]
  stays: StayCard[]
  activities: Activity[]
  packages: MarketplacePackage[]
  regions: Region[]
  reserves: Reserve[]
}

const MAX_DEPARTURES = 60
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "R6,451" — plain ASCII, no decimals unless the amount has cents. */
export function rand(amount: number): string {
  const cents = Math.round(amount * 100) % 100 !== 0
  return `R${amount.toLocaleString('en-US', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: 2 })}`
}

/** "24 Apr 2027" from an ISO date, independent of locale and time zone. */
export function shortDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number)
  return `${d} ${MONTHS[m - 1]} ${y}`
}

function addDaysISO(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** One line of plain text: no newlines, no Markdown link brackets, trimmed. */
function clean(text: string | undefined | null): string {
  return (text ?? '').replace(/\s+/g, ' ').replace(/[[\]]/g, '').trim()
}

/** First sentence (or the first ~160 characters) of a description. */
export function summarise(text: string | undefined | null, max = 160): string {
  const t = clean(text)
  if (!t) return ''
  const sentence = t.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? t
  if (sentence.length <= max) return sentence
  return `${sentence.slice(0, max - 1).replace(/\s+\S*$/, '')}…`
}

function link(name: string, url: string): string {
  return `[${clean(name) || url}](${url})`
}

function line(name: string, url: string, facts: (string | false | undefined | null)[]): string {
  const parts = facts.map(f => (f ? clean(f) : '')).filter(Boolean)
  return `- ${link(name, url)}${parts.length ? `: ${parts.join(' · ')}` : ''}`
}

function section(title: string, lines: string[], intro?: string): string[] {
  if (lines.length === 0) return []
  return ['', `## ${title}`, ...(intro ? ['', intro] : []), '', ...lines]
}

export function buildLlmsTxt(data: LlmsTxtData): string {
  const { siteUrl: site, today } = data

  const activeTours = data.tours.filter(t => t.status === 'active' && t.robotsIndex !== false)
  const tourById = new Map(activeTours.map(t => [t.id, t]))
  const trailById = new Map(data.trails.map(t => [t.id, t]))

  const tourLines = activeTours
    .map(t => {
      const bookable = bookableDeparturesForTour(data.departures, t.id, today)
      return { t, bookable, from: tourFromPrice(t, bookable) }
    })
    .sort((a, b) => b.bookable.length - a.bookable.length || a.t.name.localeCompare(b.t.name))
    .map(({ t, bookable, from }) => line(t.name, `${site}/tours/${t.slug || t.id}`, [
      t.days ? `${t.days} day${t.days !== 1 ? 's' : ''}` : '',
      t.difficulty,
      t.trailName && clean(t.trailName) !== clean(t.name) ? `trail: ${t.trailName}` : '',
      from > 0 ? `from ${rand(from)} per person` : '',
      bookable.length > 0
        ? `${bookable.length} upcoming departure${bookable.length !== 1 ? 's' : ''}, next ${shortDate(bookable[0].date)}`
        : 'no scheduled departures; custom dates on request',
      t.supplierName ? `operator: ${t.supplierName}` : '',
    ]))

  const departureLines = data.departures
    .filter(d => tourById.has(d.tourId) && isBookableDeparture(d, today))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, MAX_DEPARTURES)
    .map(d => {
      const tour = tourById.get(d.tourId)!
      const days = Math.max(1, d.tourDays ?? 1)
      const end = addDaysISO(d.date, days - 1)
      const inclusions = d.inclusions && d.inclusions.length > 0 ? d.inclusions : (tour.included ?? [])
      const left = d.maxSeats - d.bookedSeats
      return line(
        `${clean(tour.name)}, ${shortDate(d.date)}${days > 1 ? ` to ${shortDate(end)}` : ''}`,
        `${site}/experiences/${d.id}`,
        [
          `${rand(d.pricePerPerson)} per person${(d.packages?.length ?? 0) > 1 ? ` (from; ${d.packages!.length} rate options)` : ''}`,
          `${left} of ${d.maxSeats} spaces left`,
          d.supplierName ? `operator: ${d.supplierName}` : '',
          tour.meetingPoint ? `meets: ${tour.meetingPoint}` : '',
          inclusions.length > 0 ? `includes: ${inclusions.map(clean).join(', ')}` : '',
        ],
      )
    })

  const trailLines = data.trails
    .filter(t => t.status === 'published' && t.robotsIndex !== false)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(t => line(t.name, `${site}/hikes/${t.slug || t.id}`, [
      t.region,
      t.distance,
      t.duration,
      t.elevation ? `${t.elevation} elevation gain` : '',
      t.difficulty,
      summarise(t.description),
    ]))

  const stayLines = data.stays
    .slice()
    .sort((a, b) => a.title.localeCompare(b.title))
    .map(s => line(s.title, `${site}/stays/${s.slug || s.id}`, [
      s.category,
      s.location,
      s.price > 0 ? `from ${rand(s.price)} per night` : '',
    ]))

  const activityLines = data.activities
    .filter(a => a.status === 'active' && a.robotsIndex !== false)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(a => {
      const mins = (a.durationH || 0) * 60 + (a.durationM || 0)
      const duration = mins > 0 ? (mins % 60 === 0 ? `${mins / 60}h` : `${Math.floor(mins / 60)}h ${mins % 60}m`) : ''
      return line(a.name, `${site}/activities/${a.slug || a.id}`, [
        a.category,
        a.region,
        duration,
        a.pricePerPerson > 0 ? `${rand(a.pricePerPerson)} per person` : '',
        summarise(a.description),
      ])
    })

  const packageLines = data.packages
    .filter(p => p.robotsIndex !== false)
    .map(p => {
      const price = packageHeadlinePrice(p)
      return line(p.title, `${site}/packages/${p.slug || p.id}`, [
        p.region,
        p.durationNights ? `${p.durationNights} night${p.durationNights !== 1 ? 's' : ''}` : '',
        price > 0 ? `${rand(price)} ${packagePriceUnit(p)}` : '',
        summarise(p.summary || p.description),
      ])
    })

  const regionLines = data.regions.map(r => line(r.name, `${site}/regions/${r.slug}`, [r.tagline]))
  const reserveLines = data.reserves.map(r => line(r.name, `${site}/nature-reserves/${r.slug}`, [r.tagline || summarise(r.description)]))

  // Count only trails a guest can hike with a scheduled guide right now.
  const guidedTrailIds = new Set(
    data.departures.filter(d => tourById.has(d.tourId) && isBookableDeparture(d, today)).map(d => d.trailId),
  )
  const guidedTrails = Array.from(guidedTrailIds).map(id => trailById.get(id)?.name).filter(Boolean) as string[]

  const out: string[] = [
    '# Visit Drakensberg',
    '',
    '> Discovery and booking platform for the uKhahlamba-Drakensberg Park, a UNESCO World Heritage Site in KwaZulu-Natal, South Africa. Visitors find and book accommodation, hiking trails, guided multi-day treks with scheduled departures, activities and holiday packages from verified local operators.',
    '',
    `Generated ${shortDate(today)} from live listings. Prices are in South African rand (ZAR). Prices, dates and spaces change; the linked page is always the source of truth, and bookings are made on the site.`,
    '',
    'Key facts:',
    '- The Drakensberg is usually described in three areas: Northern (Royal Natal, Thukela Falls, the Amphitheatre), Central (Champagne Castle, Cathedral Peak, Giant\'s Castle, Injisuthi) and Southern (Sani Pass, Underberg, Himeville).',
    '- A guided tour is a reusable trip product; each tour runs on scheduled, dated departures with their own price and spaces. Guests can join a departure or request custom dates.',
    ...(guidedTrails.length > 0 ? [`- Trails with scheduled guided departures right now: ${guidedTrails.map(clean).join(', ')}.`] : []),
    '- Conservation (park entry) fees apply in the park; a tour\'s inclusions say whether they are covered.',
  ]

  out.push(
    ...section('Guided tours', tourLines, `All tours: ${site}/tours`),
    ...section('Upcoming departures', departureLines, 'Bookable dated departures, soonest first.'),
    ...section('Hiking trails', trailLines, `All trails: ${site}/hikes`),
    ...section('Places to stay', stayLines, `All stays: ${site}/stays`),
    ...section('Activities', activityLines, `All activities: ${site}/activities`),
    ...section('Holiday packages', packageLines, `All packages: ${site}/packages`),
    ...section('Regions', regionLines),
    ...section('Nature reserves', reserveLines),
    ...section('Planning', [
      line('Plan your trip', `${site}/plan`, []),
      line('Shuttles and transport routes', `${site}/transport`, []),
      line('Events', `${site}/events`, []),
      line('Local guides and operators', `${site}/guides`, []),
      line('Stories from the Drakensberg', `${site}/mydrakensberg`, []),
      line('Search', `${site}/search`, []),
    ]),
    ...section('Optional', [
      line('List your business', `${site}/list-with-us`, ['for accommodation owners, guides and operators']),
      line('Terms of use', `${site}/terms`, []),
      line('Privacy policy', `${site}/privacy`, []),
    ]),
  )

  return `${out.join('\n')}\n`
}
