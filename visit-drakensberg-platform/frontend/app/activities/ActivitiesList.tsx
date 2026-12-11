'use client'
import { useEffect, useState } from 'react'
import Link from 'next/link'
import Footer from '@/components/layout/Footer'
import EditablePageHeader from '@/components/editor/EditablePageHeader'
import { getActivities, ACTIVITY_CATEGORIES, type Activity } from '@/lib/activities'
import { publicSupabase } from '@/lib/supabase-public'
import { StayDistance } from '@/lib/stay-distance'
import { regionsMatch } from '@/lib/regions'
import { formatMoney } from '@/lib/allocation'
import SaveButton from '@/components/ui/SaveButton'

// Derived from the canonical activity-category vocabulary (lib/activities.ts)
// so every category a supplier can tag is reachable via a public filter tab —
// previously this list had drifted from the supplier form's, leaving
// 'Nature'/'Water'-tagged activities permanently unreachable here.
const CATEGORIES = [
  { label: 'All', slug: '' },
  ...ACTIVITY_CATEGORIES.map(c => ({ label: c, slug: c })),
]

// The list arrives already fetched from the server (see ./page.tsx), so the
// first HTML a crawler or AI reader receives contains every activity rather
// than a "Loading…" placeholder. Only filtering happens here in the browser.
export default function ActivitiesList({ initialActivities }: { initialActivities: Activity[] }) {
  const [activities, setActivities] = useState<Activity[]>(initialActivities)
  const [category, setCategory] = useState('')
  const [regionFilter, setRegionFilter] = useState('')

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const regionParam = params.get('region')
    if (regionParam) setRegionFilter(regionParam)
    // ?category=<ActivityCategory> (e.g. from the homepage trip-planning
    // tools) — only a recognised tab value is honoured.
    const categoryParam = params.get('category')
    if (categoryParam && CATEGORIES.some(c => c.slug === categoryParam)) setCategory(categoryParam)
    // Safety net: the server-side read swallows errors and returns [], so a
    // momentary Supabase failure during an ISR refresh would otherwise cache
    // an empty list for everyone. Re-read once in the browser in that case.
    if (initialActivities.length === 0) {
      getActivities(publicSupabase)
        .then(items => setActivities(items.filter(a => a.status === 'active')))
        .catch(() => {})
    }
  }, [initialActivities.length])

  const filtered = activities.filter(a =>
    (!category || a.category.toLowerCase() === category.toLowerCase()) &&
    (!regionFilter || regionsMatch(a.region, regionFilter))
  )

  return (
    <main className="bg-mist min-h-screen pt-16">
      <EditablePageHeader section="activities_page" />

      <section className="bg-white border-b border-black/8 px-6 lg:px-12">
        <div className="max-w-[1440px] mx-auto flex gap-8 overflow-x-auto">
          {CATEGORIES.map((c) => (
            <button
              key={c.slug}
              onClick={() => setCategory(c.slug)}
              className={`font-sans text-sm py-4 border-b-2 transition-all whitespace-nowrap ${
                category === c.slug
                  ? 'text-forest border-forest'
                  : 'text-forest/50 border-transparent hover:text-forest hover:border-forest'
              }`}
            >
              {c.label}
            </button>
          ))}
        </div>
      </section>

      <div className="max-w-[1440px] mx-auto px-6 lg:px-12 py-12">
        {filtered.length === 0 ? (
          <div className="py-12 text-center">
            <p className="font-display italic text-2xl text-forest/30 mb-2">No activities {category ? `in ${category}` : 'yet'}</p>
            <p className="font-sans text-sm text-forest/50">
              {category ? 'Try another category, or ' : 'New experiences are added as suppliers publish them. '}
              <Link href="/search" className="text-forest underline hover:text-gold">browse everything</Link>.
            </p>
          </div>
        ) : (
          <>
            <p className="font-sans text-sm text-forest/50 mb-8">
              <span className="text-forest font-medium">{filtered.length}</span> experience{filtered.length !== 1 ? 's' : ''}
            </p>
            <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-x-6 gap-y-10">
              {filtered.map((a) => {
                const durationLabel = [a.durationH && `${a.durationH}h`, a.durationM && `${a.durationM}m`].filter(Boolean).join(' ') || ''
                return (
                  // The heart is a sibling of the Link, not a child — a
                  // <button> inside an <a> is invalid HTML.
                  <div key={a.id} className="relative">
                  <Link href={`/activities/${a.slug || a.id}`} className="group block">
                    <div className="relative overflow-hidden aspect-[4/3] mb-4 bg-[#1a1a2e] rounded-2xl">
                      {a.photos?.[0] && (
                        <img
                          src={a.photos[0]}
                          alt={a.name}
                          loading="lazy"
                          decoding="async"
                          className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105"
                        />
                      )}
                      <span className="absolute top-3 left-3 font-sans text-[10px] tracking-[0.1em] uppercase bg-white/90 text-forest px-2.5 py-1">
                        {a.category}
                      </span>
                    </div>
                    <p className="font-sans text-[10px] tracking-[0.15em] uppercase text-gold mb-1">
                      {a.meetingPoint || 'Drakensberg'}{durationLabel ? ` · ${durationLabel}` : ''}
                    </p>
                    <StayDistance lat={a.gpsLat} lng={a.gpsLng} className="mb-1" />
                    <h3 className="font-display text-lg text-forest leading-snug mb-2 group-hover:text-brown-700 transition-colors">{a.name}</h3>
                    <div className="flex items-center justify-between">
                      <span className="font-sans text-xs text-forest/40">{a.difficulty}</span>
                      <span className="font-display text-base text-forest">
                        {formatMoney(a.pricePerPerson)}<span className="font-sans text-xs text-forest/40"> /p</span>
                      </span>
                    </div>
                  </Link>
                  <SaveButton
                    listing={{
                      id: a.id,
                      type: 'activity',
                      title: a.name,
                      location: a.meetingPoint || a.region || 'Drakensberg',
                      price: a.pricePerPerson,
                      image: a.photos?.[0],
                    }}
                  />
                  </div>
                )
              })}
            </div>
          </>
        )}
      </div>
      <Footer />
    </main>
  )
}
