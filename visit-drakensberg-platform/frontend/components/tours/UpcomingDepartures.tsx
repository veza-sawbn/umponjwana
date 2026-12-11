'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { Calendar, Users, Tag, UserCircle, Package, Sparkles, Check, Plus, Minus, MapPin, CheckCircle, GitCompareArrows } from 'lucide-react'
import { motion } from 'framer-motion'
import { useBooking } from '@/lib/booking-context'
import { staggerContainer, staggerChild } from '@/lib/motion'
import { formatMoney } from '@/lib/allocation'
import SaveButton from '@/components/ui/SaveButton'

export type TourDate = {
  id: string
  date: string
  type: 'guide' | 'package' | 'experience'
  operator: string      // supplier / company name
  tourName?: string     // tour product name (shown beneath operator)
  guide?: string
  supplierId?: string
  spots_total: number
  spots_remaining: number
  price_per_person: number
  duration: string
  tourDays?: number     // used to calculate checkout date for accommodation
  notes?: string
  booking_href?: string
  // A child rate only applies once the parent tour has an age cutoff
  // configured (lib/tours.ts) — absent for every departure on a tour
  // without one, same as before these fields existed.
  childPrice?: number
  childMaxAge?: number
  // Optional richer detail (hike pages, where this list is the trail's one
  // departures section). Each renders only when present, so callers that
  // don't set them (activity pages) look exactly as before.
  href?: string            // the departure's own page (/experiences/[id])
  returnDate?: string      // ISO yyyy-mm-dd, last day of the trip
  meetingPoint?: string
  inclusions?: string[]
  rateOptions?: number     // > 1 shows "from" and the number of rate options
}

const TYPE_META: Record<TourDate['type'], { label: string; color: string; bg: string; Icon: React.ElementType }> = {
  guide: { label: 'Guided Departure', color: '#2d6a4f', bg: '#2d6a4f15', Icon: UserCircle },
  package: { label: 'Package', color: '#8B4513', bg: '#8B451315', Icon: Package },
  experience: { label: 'Experience', color: '#C9A96E', bg: '#C9A96E20', Icon: Sparkles },
}

function spotsLabel(remaining: number, total: number) {
  if (remaining === 0) return { text: 'Fully booked', urgent: false, full: true }
  if (remaining <= 2) return { text: `${remaining} spot${remaining === 1 ? '' : 's'} left`, urgent: true, full: false }
  return { text: `${remaining} of ${total} spots`, urgent: false, full: false }
}

function formatDate(iso: string) {
  const d = new Date(iso)
  return d.toLocaleDateString('en-ZA', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
}

function addDays(iso: string, days: number) {
  const d = new Date(iso)
  d.setDate(d.getDate() + days)
  return d.toISOString().slice(0, 10)
}

export default function UpcomingDepartures({
  dates,
  context,
  trailRegion,
  customDatesHref,
  compareTrailId,
}: {
  dates: TourDate[]
  context?: string
  trailRegion?: string
  customDatesHref?: string
  /** Enables ticking departures to compare side by side on /experiences/compare. */
  compareTrailId?: string
}) {
  const [filter, setFilter] = useState<'all' | TourDate['type']>('all')
  const [compare, setCompare] = useState<string[]>([])
  const [adultCounts, setAdultCounts] = useState<Record<string, number>>({})
  const [childCounts, setChildCounts] = useState<Record<string, number>>({})
  const booking = useBooking()
  const router = useRouter()

  function hasChildRate(d: TourDate) {
    return d.childMaxAge !== undefined
  }

  function getAdults(id: string, maxSpots: number) {
    return Math.min(adultCounts[id] ?? 1, maxSpots)
  }

  function getChildren(id: string, maxSpots: number) {
    const adults = getAdults(id, maxSpots)
    return Math.min(childCounts[id] ?? 0, Math.max(0, maxSpots - adults))
  }

  // Legacy single counter — used only for departures with no child rate.
  function changeGuests(id: string, delta: number, maxSpots: number) {
    setAdultCounts(prev => ({
      ...prev,
      [id]: Math.max(1, Math.min(maxSpots, (prev[id] ?? 1) + delta)),
    }))
  }

  function changeAdults(id: string, delta: number, maxSpots: number) {
    setAdultCounts(prev => {
      const children = getChildren(id, maxSpots)
      return { ...prev, [id]: Math.max(1, Math.min(maxSpots - children, (prev[id] ?? 1) + delta)) }
    })
  }

  function changeChildren(id: string, delta: number, maxSpots: number) {
    setChildCounts(prev => {
      const adults = getAdults(id, maxSpots)
      return { ...prev, [id]: Math.max(0, Math.min(maxSpots - adults, (prev[id] ?? 0) + delta)) }
    })
  }

  function handleAdd(d: TourDate) {
    const childRate = hasChildRate(d)
    const adults = getAdults(d.id, d.spots_remaining)
    const children = childRate ? getChildren(d.id, d.spots_remaining) : 0
    const guests = adults + children
    const total = adults * d.price_per_person + children * (d.childPrice ?? d.price_per_person)
    const days = d.tourDays ?? 1
    // Night before departure → night after last day of tour
    booking.setSearch(
      trailRegion ?? booking.region,
      addDays(d.date, -1),
      addDays(d.date, days),
      guests,
    )
    booking.addAddon({
      id: d.id,
      type: d.type === 'guide' ? 'hike' : d.type === 'package' ? 'activity' : 'tour',
      title: `${d.operator}${d.guide ? ` · ${d.guide}` : ''}`,
      supplierId: d.supplierId,
      date: d.date,
      // Blended average per-person price so every `price_per_person * guests`
      // total calculation across the cart/checkout pipeline stays correct
      // unchanged, even with separate adult/child rates — see
      // BookingAddon.price_per_person in lib/booking-context.tsx.
      price_per_person: guests > 0 ? total / guests : d.price_per_person,
      guests,
      ...(childRate ? { adults, children } : {}),
    })
    router.push('/trip')
  }

  function toggleCompare(id: string) {
    setCompare(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id].slice(-4))
  }

  const canCompare = !!compareTrailId && dates.length > 1

  const visible = dates.filter(d => filter === 'all' || d.type === filter)
  const hasTypes = new Set(dates.map(d => d.type))

  if (dates.length === 0) return null

  return (
    <div>
      <div className="flex items-end justify-between mb-5 flex-wrap gap-3">
        <div>
          <h2 className="font-display italic text-2xl text-[#000000]">Upcoming Departures</h2>
          {context && <p className="font-sans text-xs text-gray-400 mt-0.5">{context}</p>}
        </div>
        {canCompare && (
          <button
            onClick={() => router.push(`/experiences/compare?trail=${encodeURIComponent(compareTrailId!)}&ids=${compare.join(',')}`)}
            disabled={compare.length < 2}
            className={`inline-flex items-center gap-2 font-sans text-sm px-4 py-2 transition-colors ${
              compare.length >= 2
                ? 'bg-[#2d6a4f] text-white hover:bg-[#235a3f]'
                : 'border border-gray-200 text-gray-400 cursor-not-allowed'
            }`}
          >
            <GitCompareArrows size={14} />
            Compare{compare.length > 0 ? ` (${compare.length})` : ''}
          </button>
        )}
        {hasTypes.size > 1 && (
          <div className="flex gap-1.5">
            {(['all', ...Array.from(hasTypes)] as const).map(t => (
              <button
                key={t}
                onClick={() => setFilter(t as typeof filter)}
                className={`font-sans text-[10px] tracking-[0.1em] uppercase px-3 py-1.5 transition-colors ${
                  filter === t
                    ? 'bg-[#2d6a4f] text-white'
                    : 'border border-gray-200 text-gray-600 bg-white hover:border-[#2d6a4f] hover:text-[#2d6a4f]'
                }`}
              >
                {t === 'all' ? 'All' : TYPE_META[t as TourDate['type']].label}
              </button>
            ))}
          </div>
        )}
      </div>

      <motion.div
        className="space-y-3"
        variants={staggerContainer(0.04)}
        initial="hidden"
        animate="show"
      >
        {visible.map(d => {
          const meta = TYPE_META[d.type]
          const Icon = meta.Icon
          const spots = spotsLabel(d.spots_remaining, d.spots_total)
          const isAdded = booking.addons.some(a => a.id === d.id)
          const childRate = hasChildRate(d)
          const adults = getAdults(d.id, d.spots_remaining)
          const children = childRate ? getChildren(d.id, d.spots_remaining) : 0
          const guests = adults + children
          const total = adults * d.price_per_person + children * (d.childPrice ?? d.price_per_person)

          return (
            <motion.div key={d.id} variants={staggerChild} className={`bg-white border ${spots.full ? 'border-gray-100 opacity-60' : 'border-gray-200'} p-5`}>
              <div className="flex items-start justify-between gap-4 flex-wrap">
                {/* Left: date + type + operator */}
                <div className="flex items-start gap-4">
                  <div className="text-center shrink-0 bg-[#F7F5F2] px-3 py-2 min-w-[56px]">
                    <p className="font-sans text-[10px] text-gray-400 uppercase tracking-wide">
                      {new Date(d.date).toLocaleDateString('en-ZA', { month: 'short' })}
                    </p>
                    <p className="font-display italic text-2xl text-[#000000] leading-none">
                      {new Date(d.date).getDate()}
                    </p>
                    <p className="font-sans text-[10px] text-gray-400">
                      {new Date(d.date).toLocaleDateString('en-ZA', { weekday: 'short' })}
                    </p>
                  </div>

                  <div>
                    <div className="flex items-center gap-2 mb-1.5 flex-wrap">
                      <span
                        className="inline-flex items-center gap-1 font-sans text-[10px] tracking-[0.1em] uppercase px-2.5 py-1"
                        style={{ color: meta.color, background: meta.bg }}
                      >
                        <Icon size={10} />
                        {meta.label}
                      </span>
                      {d.notes && (
                        <span className="font-sans text-[10px] text-gray-400">{d.notes}</span>
                      )}
                    </div>
                    <p className="font-display italic text-lg leading-snug">
                      {d.href ? <Link href={d.href} className="hover:text-[#2d6a4f] transition-colors">{d.operator}</Link> : d.operator}
                    </p>
                    {d.tourName && d.tourName !== d.operator && (
                      <p className="font-sans text-xs text-black/50 mt-0.5">{d.tourName}</p>
                    )}
                    {d.guide && (
                      <p className="font-sans text-xs text-[#2d6a4f] mt-0.5 flex items-center gap-1">
                        <UserCircle size={11} /> {d.guide}
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2 font-sans text-xs text-gray-400">
                      <span className="flex items-center gap-1">
                        <Calendar size={11} />{formatDate(d.date)}{d.returnDate && d.returnDate !== d.date ? ` → ${formatDate(d.returnDate)}` : ''}
                      </span>
                      <span className="flex items-center gap-1"><Tag size={11} />{d.duration}</span>
                      {d.meetingPoint && <span className="flex items-center gap-1"><MapPin size={11} />{d.meetingPoint}</span>}
                    </div>
                    {d.inclusions && d.inclusions.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 mt-2">
                        {d.inclusions.map(item => (
                          <span key={item} className="inline-flex items-center gap-1 font-sans text-[10px] text-[#2d6a4f] bg-[#2d6a4f]/8 px-2 py-0.5">
                            <CheckCircle size={9} /> {item}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {/* Right: price + guest picker + CTA */}
                <div className="flex flex-col items-end gap-3 shrink-0">
                  <div className="text-right">
                    <p className="font-display italic text-xl text-[#2d6a4f]">
                      {(d.rateOptions ?? 0) > 1 && <span className="font-sans text-xs text-gray-400 mr-1">from</span>}
                      {formatMoney(d.price_per_person)}
                      {childRate && <span className="text-sm text-gray-400"> / {formatMoney(d.childPrice ?? d.price_per_person)}</span>}
                    </p>
                    <p className="font-sans text-[10px] text-gray-400">
                      {childRate ? `per adult / child (${d.childMaxAge} & under)` : 'per person'}
                      {(d.rateOptions ?? 0) > 1 ? ` · ${d.rateOptions} rate options` : ''}
                    </p>
                  </div>

                  {!spots.full && !isAdded && (childRate ? (
                    <div className="flex items-center gap-3">
                      <div className="flex items-center gap-1.5">
                        <span className="font-sans text-[10px] text-gray-400">Adults</span>
                        <div className="flex items-center border border-gray-200 rounded">
                          <button onClick={() => changeAdults(d.id, -1, d.spots_remaining)} className="px-2 py-1 text-gray-500 hover:text-black disabled:opacity-30" disabled={adults <= 1}>
                            <Minus size={11} />
                          </button>
                          <span className="font-sans text-sm px-2 min-w-[24px] text-center">{adults}</span>
                          <button onClick={() => changeAdults(d.id, 1, d.spots_remaining)} className="px-2 py-1 text-gray-500 hover:text-black disabled:opacity-30" disabled={guests >= d.spots_remaining}>
                            <Plus size={11} />
                          </button>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span className="font-sans text-[10px] text-gray-400">Children</span>
                        <div className="flex items-center border border-gray-200 rounded">
                          <button onClick={() => changeChildren(d.id, -1, d.spots_remaining)} className="px-2 py-1 text-gray-500 hover:text-black disabled:opacity-30" disabled={children <= 0}>
                            <Minus size={11} />
                          </button>
                          <span className="font-sans text-sm px-2 min-w-[24px] text-center">{children}</span>
                          <button onClick={() => changeChildren(d.id, 1, d.spots_remaining)} className="px-2 py-1 text-gray-500 hover:text-black disabled:opacity-30" disabled={guests >= d.spots_remaining}>
                            <Plus size={11} />
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <span className="font-sans text-xs text-gray-400">Spots:</span>
                      <div className="flex items-center border border-gray-200 rounded">
                        <button
                          onClick={() => changeGuests(d.id, -1, d.spots_remaining)}
                          className="px-2 py-1 text-gray-500 hover:text-black disabled:opacity-30"
                          disabled={guests <= 1}
                        >
                          <Minus size={11} />
                        </button>
                        <span className="font-sans text-sm px-2 min-w-[24px] text-center">{guests}</span>
                        <button
                          onClick={() => changeGuests(d.id, 1, d.spots_remaining)}
                          className="px-2 py-1 text-gray-500 hover:text-black disabled:opacity-30"
                          disabled={guests >= d.spots_remaining}
                        >
                          <Plus size={11} />
                        </button>
                      </div>
                    </div>
                  ))}

                  <div className="flex items-center gap-3">
                    <span
                      className={`font-sans text-[10px] px-2.5 py-1 ${
                        spots.full
                          ? 'bg-gray-100 text-gray-400'
                          : spots.urgent
                          ? 'bg-red-50 text-red-600'
                          : 'bg-[#2d6a4f]/8 text-[#2d6a4f]'
                      }`}
                    >
                      <Users size={10} className="inline mr-1" />
                      {spots.text}
                    </span>
                    {spots.full ? (
                      <span className="font-sans text-xs text-gray-400 px-5 py-2.5 border border-gray-200">Full</span>
                    ) : isAdded ? (
                      <motion.button
                        whileTap={{ scale: 0.96 }}
                        transition={{ duration: 0.1 }}
                        onClick={() => booking.removeAddon(d.id)}
                        className="font-sans text-sm px-5 py-2.5 bg-[#2d6a4f] text-white hover:bg-red-600 transition-colors inline-flex items-center gap-1.5"
                      >
                        <Check size={13} /> Added
                      </motion.button>
                    ) : (
                      <motion.button
                        whileTap={{ scale: 0.96 }}
                        transition={{ duration: 0.1 }}
                        onClick={() => handleAdd(d)}
                        className="font-sans text-sm px-5 py-2.5 bg-[#2d6a4f] text-white hover:bg-[#235a3f] transition-colors inline-flex items-center gap-1.5"
                      >
                        <Plus size={13} /> Add to Trip
                      </motion.button>
                    )}
                  </div>

                  {!spots.full && !isAdded && guests > 1 && (
                    <p className="font-sans text-[10px] text-gray-400">
                      Total: {formatMoney(total)}
                    </p>
                  )}

                  {(canCompare || d.href) && (
                    <div className="flex items-center gap-2">
                      {canCompare && (
                        <label className={`flex items-center gap-1.5 font-sans text-xs cursor-pointer px-3 py-2 border transition-colors ${compare.includes(d.id) ? 'border-[#2d6a4f] text-[#2d6a4f] bg-[#2d6a4f]/5' : 'border-gray-200 text-gray-500 hover:border-[#2d6a4f]'}`}>
                          <input
                            type="checkbox"
                            checked={compare.includes(d.id)}
                            onChange={() => toggleCompare(d.id)}
                            className="accent-[#2d6a4f]"
                          />
                          Compare
                        </label>
                      )}
                      {d.href && (
                        <>
                          <SaveButton
                            variant="inline"
                            className="!py-2"
                            listing={{
                              id: d.id,
                              type: 'experience',
                              title: d.tourName || d.operator,
                              location: trailRegion || d.meetingPoint || 'Drakensberg',
                              price: d.price_per_person,
                            }}
                          />
                          <Link href={d.href} className="font-sans text-xs text-[#2d6a4f] hover:underline whitespace-nowrap">
                            View details →
                          </Link>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </motion.div>
          )
        })}
      </motion.div>

      <div className="mt-5 bg-[#F7F5F2] border border-gray-200 px-5 py-4 flex items-center justify-between flex-wrap gap-3">
        <div>
          <p className="font-sans text-sm text-gray-700 font-medium">Can't find the right date?</p>
          <p className="font-sans text-xs text-gray-400">Request a private departure for your group</p>
        </div>
        <Link href={customDatesHref ?? '/guides'} className="font-sans text-sm border border-[#2d6a4f] text-[#2d6a4f] px-5 py-2.5 hover:bg-[#2d6a4f] hover:text-white transition-colors">
          {customDatesHref ? 'Book on Custom Dates →' : 'Enquire about private dates →'}
        </Link>
      </div>
    </div>
  )
}
