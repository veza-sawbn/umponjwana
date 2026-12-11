'use client'
import { useState, useEffect } from 'react'
import type { Swiper as SwiperInstance } from 'swiper'
import Link from 'next/link'
import Footer from '@/components/layout/Footer'
import { X, SlidersHorizontal, ChevronDown } from 'lucide-react'
import { getTrailsWithArtwork, trailCategory, type Trail, type TrailCategory } from '@/lib/trails'
import { regionsMatch } from '@/lib/regions'
import { getReserves, type Reserve } from '@/lib/reserves'
import type { TrekkingExperience } from '@/lib/experiences'
import { publicSupabase } from '@/lib/supabase-public'
import TrailCardsGrid from '@/components/trails/TrailCardsGrid'
import HikesRegionExplorer from '@/components/trails/HikesRegionExplorer'
import { FeaturedExperiencesCarousel, CarouselNav, trekkingExperienceToFeatured } from '@/components/home/FeaturedExperiences'
import HikesHero from '@/components/trails/HikesHero'
import { ROUTE_TYPES } from '@/lib/gpx'

const DIFF_COLOR: Record<string, string> = { Easy: '#4A7251', Moderate: '#C9A96E', Strenuous: '#c0392b', Extreme: '#7f1d1d' }
const DIFF_OPTS = ['All', 'Easy', 'Moderate', 'Strenuous', 'Extreme']
const TYPE_OPTS = ['All', ...ROUTE_TYPES]

const DIFF_RANK: Record<string, number> = { Easy: 0, Moderate: 1, Strenuous: 2, Extreme: 3 }

// 'recommended' keeps the order trails come back in (the curated admin order).
const SORT_OPTS = [
  { value: 'recommended', label: 'Recommended' },
  { value: 'distance_asc', label: 'Shortest first' },
  { value: 'distance_desc', label: 'Longest first' },
  { value: 'elevation_asc', label: 'Least climbing' },
  { value: 'elevation_desc', label: 'Most climbing' },
  { value: 'difficulty_asc', label: 'Easiest first' },
  { value: 'difficulty_desc', label: 'Hardest first' },
  { value: 'name', label: 'Name (A–Z)' },
] as const
type SortValue = typeof SORT_OPTS[number]['value']

// One grid page = three full rows at desktop width.
const PAGE_SIZE = 9

const CATEGORY_TABS: { value: 'All' | TrailCategory; label: string }[] = [
  { value: 'All', label: 'All Hikes' },
  { value: 'day_hike', label: 'Day Hikes' },
  { value: 'multi_day_hike', label: 'Multi-Day Hikes' },
  { value: 'speciality_walk', label: 'Speciality Walks' },
]

function parseKm(distance: string): number {
  const m = distance.match(/[\d.]+/)
  return m ? parseFloat(m[0]) : 0
}

// "+2119m" / "+1,200m total" → 2119 / 1200
function parseElevation(elevation: string | undefined): number {
  const m = (elevation || '').replace(/,/g, '').match(/[\d.]+/)
  return m ? parseFloat(m[0]) : 0
}

function sortTrails(trails: Trail[], sort: SortValue): Trail[] {
  if (sort === 'recommended') return trails
  const by: Record<Exclude<SortValue, 'recommended'>, (a: Trail, b: Trail) => number> = {
    distance_asc: (a, b) => parseKm(a.distance) - parseKm(b.distance),
    distance_desc: (a, b) => parseKm(b.distance) - parseKm(a.distance),
    elevation_asc: (a, b) => parseElevation(a.elevation) - parseElevation(b.elevation),
    elevation_desc: (a, b) => parseElevation(b.elevation) - parseElevation(a.elevation),
    difficulty_asc: (a, b) => (DIFF_RANK[a.difficulty] ?? 0) - (DIFF_RANK[b.difficulty] ?? 0),
    difficulty_desc: (a, b) => (DIFF_RANK[b.difficulty] ?? 0) - (DIFF_RANK[a.difficulty] ?? 0),
    name: (a, b) => a.name.localeCompare(b.name),
  }
  return [...trails].sort(by[sort])
}

// Trails and upcoming departures arrive already fetched from the server (see
// ./page.tsx), so the first HTML a crawler or AI reader receives lists every
// published trail rather than "0 trails · Loading trails…". Filtering,
// sorting and paging still run here in the browser.
export default function HikesList({ initialTrails, initialExperiences }: { initialTrails: Trail[]; initialExperiences: TrekkingExperience[] }) {
  const [trails, setTrails] = useState<Trail[]>(initialTrails)
  const [experiences] = useState<TrekkingExperience[]>(initialExperiences)
  const [diff, setDiff] = useState('All')
  const [region, setRegion] = useState('All')
  const [routeType, setRouteType] = useState('All')
  const [maxDist, setMaxDist] = useState(250)
  const [category, setCategory] = useState<'All' | TrailCategory>('All')
  const [specialityType, setSpecialityType] = useState('All')
  // Set only via ?nature-reserves=<Reserve.id> (from a reserve's "View
  // Hikes" button) — a separate axis from the region dropdown above, since
  // a reserve can span, or be narrower than, a region.
  const [reserveId, setReserveId] = useState<string | null>(null)
  const [reserve, setReserve] = useState<Reserve | null>(null)
  // Secondary filters (difficulty/region/route type/distance) stay collapsed
  // behind a toggle by default — the category tabs above already narrow most
  // browsing, so a minimalist first view doesn't need every control exposed.
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [sort, setSort] = useState<SortValue>('recommended')
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)
  const [experienceSwiper, setExperienceSwiper] = useState<SwiperInstance | null>(null)

  useEffect(() => {
    // The server sends trail summaries without route artwork (see ./page.tsx)
    // to keep the HTML small. TrailCardsGrid (ExploreCard) and HikesHero
    // draw a silhouette per trail from analytics.routeArtworkSvg, so fetch
    // the artwork-bearing list here and swap it in; both render fine
    // without it until it arrives. This also covers an empty server list
    // (a failed read during an ISR refresh). publicSupabase (session-less):
    // only what the public RLS gate allows.
    getTrailsWithArtwork(publicSupabase)
      .then(all => {
        const published = all.filter(t => t.status === 'published')
        if (published.length > 0) setTrails(published)
      })
      .catch(() => {})
    const params = new URLSearchParams(window.location.search)
    const regionParam = params.get('region')
    if (regionParam) setRegion(regionParam)
    // Pre-filters the category tabs from a nav link (e.g. Hikes ▸ Day Hikes
    // → /hikes?category=day_hike) — only a recognised CATEGORY_TABS value
    // is honoured, so a stray/old param can't land on a blank tab state.
    const categoryParam = params.get('category')
    if (CATEGORY_TABS.some(c => c.value === categoryParam)) setCategory(categoryParam as TrailCategory)
    // Difficulty / route type deep links (e.g. the homepage trip-planning
    // tools → /hikes?difficulty=Easy) — recognised values only, and the
    // filter panel opens so the applied filter is visible.
    const difficultyParam = params.get('difficulty')
    const routeTypeParam = params.get('route_type')
    const validDifficulty = difficultyParam && difficultyParam !== 'All' && DIFF_OPTS.includes(difficultyParam)
    const validRouteType = routeTypeParam && routeTypeParam !== 'All' && TYPE_OPTS.includes(routeTypeParam)
    if (validDifficulty) setDiff(difficultyParam)
    if (validRouteType) setRouteType(routeTypeParam)
    if (validDifficulty || validRouteType) setFiltersOpen(true)
    const sortParam = params.get('sort')
    if (SORT_OPTS.some(o => o.value === sortParam)) setSort(sortParam as SortValue)
    const reserveParam = params.get('nature-reserves')
    if (reserveParam) {
      setReserveId(reserveParam)
      getReserves().then(all => setReserve(all.find(r => r.id === reserveParam) ?? null))
    }
  }, [initialTrails.length])

  const regionOpts = ['All', ...Array.from(new Set(trails.map(t => t.region))).sort()]
  if (region !== 'All' && !regionOpts.includes(region)) regionOpts.push(region)

  const specialityWalks = trails.filter(t => trailCategory(t) === 'speciality_walk')
  const specialityTypeOpts = ['All', ...Array.from(new Set(specialityWalks.map(t => t.speciality_type).filter(Boolean))).sort() as string[]]

  const filtered = trails.filter(t =>
    (category === 'All' || trailCategory(t) === category) &&
    (category !== 'speciality_walk' || specialityType === 'All' || t.speciality_type === specialityType) &&
    (diff === 'All' || t.difficulty === diff) &&
    (region === 'All' || regionsMatch(t.region, region)) &&
    (routeType === 'All' || (t.trail_type || '') === routeType) &&
    (!reserveId || t.reserveId === reserveId) &&
    parseKm(t.distance) <= maxDist
  )

  // Any change to what's listed starts the grid back at its first page.
  useEffect(() => { setVisibleCount(PAGE_SIZE) }, [category, specialityType, diff, region, routeType, reserveId, maxDist, sort])

  const sorted = sortTrails(filtered, sort)
  const visible = sorted.slice(0, visibleCount)

  // Marketplace departures on the trails that pass the active filters,
  // soonest first, as the same cards as the homepage reel — each opens
  // its departure's /experiences page.
  const filteredById = new Map(filtered.map(t => [t.id, t]))
  const experienceItems = experiences
    .filter(e => filteredById.has(e.trailId))
    .sort((a, b) => a.departureDate.localeCompare(b.departureDate))
    .map(e => trekkingExperienceToFeatured(e, filteredById.get(e.trailId)?.image, DIFF_COLOR[e.difficulty] || '#4A7251'))

  const allKms = trails.map(t => parseKm(t.distance))
  const sliderMax = allKms.length ? Math.max(...allKms) : 250

  // maxDist only counts as "active" once it's actually excluding something —
  // comparing to sliderMax directly would misfire while trails are still
  // loading (sliderMax briefly sits at the 250 fallback, same as maxDist's
  // initial state, so this stays correct as the real max comes in too).
  const activeFilterCount = [diff !== 'All', region !== 'All', routeType !== 'All', maxDist < sliderMax]
    .filter(Boolean).length

  return (
    <main className="bg-mist min-h-screen pt-16">
      {/* Header */}
      <HikesHero trails={trails} />

      <div className="max-w-[1440px] mx-auto px-6 lg:px-12 py-10">
        {reserveId && (
          <div className="flex items-center justify-between gap-3 mb-5 bg-forest/5 border border-forest/15 px-4 py-2.5">
            <p className="font-sans text-sm text-forest/70">
              Filtered to trails in <span className="font-medium text-forest">{reserve?.name || 'this nature reserve'}</span>
            </p>
            <button
              onClick={() => { setReserveId(null); setReserve(null) }}
              className="inline-flex items-center gap-1 font-sans text-xs text-forest/50 hover:text-forest transition-colors"
            >
              <X size={12} /> Clear
            </button>
          </div>
        )}
        {/* Category tabs */}
        <div className="flex flex-wrap gap-2 mb-4 border-b border-black/8">
          {CATEGORY_TABS.map((c) => (
            <button
              key={c.value}
              onClick={() => { setCategory(c.value); setSpecialityType('All') }}
              className={`font-sans text-sm px-4 py-3 -mb-px border-b-2 transition-colors ${
                category === c.value ? 'border-forest text-forest' : 'border-transparent text-forest/40 hover:text-forest'
              }`}
            >
              {c.label}
            </button>
          ))}
        </div>

        {category === 'speciality_walk' && specialityTypeOpts.length > 2 && (
          <div className="flex flex-wrap gap-2 mb-6">
            {specialityTypeOpts.map((s) => (
              <button key={s} onClick={() => setSpecialityType(s)}
                className={`font-sans text-xs px-3 py-1.5 border transition-colors ${specialityType === s ? 'bg-gold border-gold text-forest' : 'bg-white border-black/15 text-forest/50 hover:border-gold'}`}>
                {s === 'All' ? 'All types' : s}
              </button>
            ))}
          </div>
        )}

        {/* Filters — collapsed behind a toggle by default; the category
            tabs above already narrow most browsing. */}
        <div className="flex flex-wrap items-center gap-4 mb-6">
          <button
            onClick={() => setFiltersOpen(o => !o)}
            className={`inline-flex items-center gap-2 font-sans text-xs px-4 py-2 border transition-colors ${
              filtersOpen ? 'bg-forest border-forest text-white' : 'bg-white border-black/15 text-forest/60 hover:border-forest'
            }`}
            aria-expanded={filtersOpen}
          >
            <SlidersHorizontal size={13} />
            Filters
            {activeFilterCount > 0 && (
              <span className={`font-sans text-[10px] px-1.5 rounded-full ${filtersOpen ? 'bg-white text-forest' : 'bg-forest text-white'}`}>
                {activeFilterCount}
              </span>
            )}
            <ChevronDown size={13} className={`transition-transform ${filtersOpen ? 'rotate-180' : ''}`} />
          </button>
          <p className="font-sans text-sm text-forest/50">
            <span className="text-forest font-medium">{filtered.length}</span> {filtered.length === 1 ? 'trail' : 'trails'}
          </p>
          <label className="ml-auto inline-flex items-center gap-2 font-sans text-xs text-forest/40">
            Sort by
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as SortValue)}
              className="font-sans text-xs border border-black/15 bg-white px-3 py-2 text-forest/70 focus:outline-none hover:border-forest transition-colors"
            >
              {SORT_OPTS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
        </div>

        {filtersOpen && (
          <div className="flex flex-wrap items-center gap-4 mb-8 pb-6 border-b border-black/8">
            <div className="flex gap-2 flex-wrap">
              {DIFF_OPTS.map((d) => (
                <button key={d} onClick={() => setDiff(d)}
                  className={`font-sans text-xs px-4 py-2 border transition-colors ${diff === d ? 'bg-forest border-forest text-white' : 'bg-white border-black/15 text-forest/60 hover:border-forest'}`}>
                  {d}
                </button>
              ))}
            </div>
            <select
              value={region}
              onChange={(e) => setRegion(e.target.value)}
              className="font-sans text-xs border border-black/15 bg-white px-3 py-2 text-forest/70 focus:outline-none hover:border-forest transition-colors"
              aria-label="Filter by region"
            >
              {regionOpts.map((r) => <option key={r} value={r}>{r === 'All' ? 'All regions' : r}</option>)}
            </select>
            <select
              value={routeType}
              onChange={(e) => setRouteType(e.target.value)}
              className="font-sans text-xs border border-black/15 bg-white px-3 py-2 text-forest/70 focus:outline-none hover:border-forest transition-colors"
              aria-label="Filter by route type"
            >
              {TYPE_OPTS.map((t) => <option key={t} value={t}>{t === 'All' ? 'All route types' : t}</option>)}
            </select>
            <div className="flex items-center gap-3 ml-auto">
              <span className="font-sans text-xs text-forest/40">Max {maxDist} km</span>
              <input type="range" min={1} max={sliderMax} step={1} value={maxDist}
                onChange={(e) => setMaxDist(Number(e.target.value))}
                className="w-28 accent-forest" />
            </div>
          </div>
        )}

        {trails.length === 0 ? (
          <div className="py-20 text-center font-sans text-sm text-forest/30">No trails are published yet.</div>
        ) : (
          <>
            {filtered.length === 0 ? (
              <div className="bg-white border border-black/8 px-6 py-12 text-center font-sans text-sm text-forest/30">
                No trails match your filters
              </div>
            ) : (
              <div className="mb-12">
                <TrailCardsGrid trails={visible} difficultyColor={DIFF_COLOR} />
                {sorted.length > visible.length && (
                  <div className="mt-10 flex flex-col items-center gap-3">
                    <p className="font-sans text-xs text-forest/40">
                      Showing {visible.length} of {sorted.length} trails
                    </p>
                    <button
                      onClick={() => setVisibleCount(c => c + PAGE_SIZE)}
                      className="font-sans text-xs tracking-[0.15em] uppercase px-8 py-3 border border-forest text-forest hover:bg-forest hover:text-white transition-colors"
                    >
                      Show more trails
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Explore by region — a way to narrow down trails independent of
                (and even from) an empty filtered result, so it isn't gated
                behind filtered.length. */}
            <div className="h-px bg-black/8 mb-10" />
            <HikesRegionExplorer onSelectRegion={setRegion} />

            {/* What's on: upcoming trekking experiences across these trails */}
            {experienceItems.length > 0 && (
              <>
                <div className="h-px bg-black/8 mt-12 mb-10" />
                <div className="flex items-end justify-between gap-6 mb-8">
                  <div>
                    <p className="font-sans text-xs tracking-[0.2em] uppercase text-gold mb-2">What's on</p>
                    <h2 className="font-display text-3xl text-forest leading-none mb-2">Upcoming Trekking Experiences</h2>
                    <p className="font-sans text-sm text-forest/50">
                      departures offered by trusted suppliers on these trails - compare and book, or open a trail for the full route details
                    </p>
                  </div>
                  <div className="hidden sm:block shrink-0"><CarouselNav swiper={experienceSwiper} count={experienceItems.length} /></div>
                </div>
                <FeaturedExperiencesCarousel items={experienceItems} onSwiper={setExperienceSwiper} />
              </>
            )}
          </>
        )}
      </div>
      <Footer />
    </main>
  )
}
