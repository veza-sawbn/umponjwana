import { supabase } from './auth'
import {
  listEntities, listEntitiesByOwner, getEntity, insertEntity, updateEntity, deleteEntity, newEntityId,
} from './entities'
import { getEffectiveSupplierId } from './effective-supplier'
import type { SupabaseClient } from '@supabase/supabase-js'

// A rate package is one way to buy a seat on a departure — e.g. "Self-Sufficient"
// vs "Portered" on the same scheduled hike, each with its own price and its own
// extra inclusions on top of the departure's baseline inclusions.
export type DeparturePackage = {
  id: string
  name: string
  pricePerPerson: number
  inclusions: string[]
  description?: string
  // Links this package back to the tour pricing tier it was selected from
  // (PricingTier in lib/tours.ts). Absent for freeform custom packages typed
  // directly on the departure. When present, name/inclusions and price are
  // resolved live from the current tour tier at read time — see
  // composePackages() in lib/experiences.ts — so editing a tour tier updates
  // every departure using it automatically, unless overridden below.
  tierId?: string
  // Per-departure override of a tier-linked package's price (e.g. a
  // peak-season surcharge for one date). Ignored for freeform packages.
  // Absent means "follow the tour tier's current price."
  priceOverride?: number
  // Trip length for a *freeform* package (no tierId) only, as a plain
  // truncation of the linked trail's default day-by-day plan — see
  // resolveItinerary() in lib/tours.ts. Ignored for tier-linked packages,
  // which get their itinerary (day count, per-day edits, extra days before/
  // after) from the tour's PricingTier instead, the same way they already
  // follow the tier for name/inclusions/price. Absent means "every day of
  // the trail's plan."
  dayCount?: number
}

export type Departure = {
  id: string
  tourId: string
  trailId: string
  tour: string
  supplierName: string
  supplierId: string
  tourDays: number
  date: string
  guide: string
  maxSeats: number
  bookedSeats: number
  // 'draft' — saved but not published: hidden from the public catalog (the
  // vd_entities read policy doesn't list it) and not bookable (see
  // 20261109_departure_drafts.sql). Only its supplier and ops see it.
  status: 'draft' | 'open' | 'confirmed' | 'full'
  pricePerPerson: number
  // Baseline inclusions covered by every rate package on this departure
  // (e.g. guide, permits). Falls back to the parent tour's `included` list
  // when empty. Older departures won't carry this field.
  inclusions?: string[]
  // Optional rate variants for this departure. When present, `pricePerPerson`
  // above is kept in sync with the cheapest package so existing "from" price
  // displays keep working without changes.
  packages?: DeparturePackage[]
  createdAt: string
}

const KIND = 'departure'

export function newDeparturePackageId(): string {
  return newEntityId('pkg')
}

/**
 * Public catalog read — every bookable departure on the platform.
 * Use only on public-facing pages and in the admin console.
 * Supplier-portal screens must use getMyDepartures() / getDeparturesBySupplier().
 */
export async function getDepartures(client?: SupabaseClient): Promise<Departure[]> {
  // Admins and the owning supplier can read drafts too; the catalog never
  // shows them, whoever is signed in.
  return (await listAllDepartures(client)).filter(d => !isDraftDeparture(d))
}

/**
 * One departure by id, drafts included, as far as the caller may read it —
 * for supplier-side screens and endpoints (e.g. a guest's confirmation email
 * on a departure that isn't published yet). Never for public pages.
 */
export async function getDepartureById(id: string, client?: SupabaseClient): Promise<Departure | null> {
  return client ? getEntity<Departure>(KIND, id, client) : getEntity<Departure>(KIND, id)
}

/** Every departure the caller can read, drafts included. */
function listAllDepartures(client?: SupabaseClient): Promise<Departure[]> {
  return client ? listEntities<Departure>(KIND, client) : listEntities<Departure>(KIND)
}

export function isDraftDeparture(d: Pick<Departure, 'status'>): boolean {
  return d.status === 'draft'
}

/** The status a departure takes when it is published. */
export function publishedStatus(d: Pick<Departure, 'bookedSeats' | 'maxSeats'>): Departure['status'] {
  return d.maxSeats > 0 && d.bookedSeats >= d.maxSeats ? 'full' : 'open'
}

/** Make a draft departure public and bookable. Returns its new status. */
export async function publishDeparture(d: Departure): Promise<Departure['status']> {
  const status = publishedStatus(d)
  await updateEntity(KIND, d.id, { status })
  return status
}

/**
 * Take a departure back off the public catalog. Only while nobody holds a
 * seat: the check here is just the page's snapshot — the database refuses it
 * against the live count (vd_entities_keep_draft in 20261109_departure_drafts.sql).
 */
export async function unpublishDeparture(d: Departure): Promise<void> {
  if (d.bookedSeats > 0) throw new Error('Guests already hold seats on this departure')
  try {
    await updateEntity(KIND, d.id, { status: 'draft' })
  } catch (e) {
    // A PostgREST error is a plain object with a message, not an Error.
    const msg = String((e as { message?: unknown } | null)?.message ?? '')
    if (/hold seats/i.test(msg)) throw new Error('Guests have booked seats on this departure since the page loaded, so it can\'t go back to draft. Refresh to see them.')
    throw e
  }
}

/** Only the departures owned by `supplierId`. */
export async function getDeparturesBySupplier(supplierId: string): Promise<Departure[]> {
  return listEntitiesByOwner<Departure>(KIND, supplierId)
}

/**
 * The signed-in supplier's own departures — or, for operations staff who have
 * entered a managed supplier, that supplier's departures.
 */
export async function getMyDepartures(): Promise<Departure[]> {
  const ownerId = await getEffectiveSupplierId()
  return ownerId ? getDeparturesBySupplier(ownerId) : []
}

export async function addDeparture(dep: Omit<Departure, 'id' | 'createdAt'>): Promise<Departure> {
  const newDep: Departure = { ...dep, id: newEntityId('dep'), createdAt: new Date().toISOString() }
  return insertEntity(KIND, newDep)
}

// Owner-side edit of arbitrary departure fields (guide, notified flag, …).
export async function updateDeparture(id: string, patch: Partial<Departure> & Record<string, unknown>): Promise<void> {
  await updateEntity(KIND, id, patch)
}

// Owner-side edit (supplier adjusting counts on their own departure).
export async function updateDepartureSeats(id: string, bookedSeats: number): Promise<void> {
  const all = await listAllDepartures()
  const dep = all.find(d => d.id === id)
  if (!dep) return
  const status: Departure['status'] = isDraftDeparture(dep) ? 'draft' : bookedSeats >= dep.maxSeats ? 'full' : dep.status
  await updateEntity(KIND, id, { bookedSeats, status })
}

// OPERATOR-side booking: a permanent, capacity-checked take on a departure
// you run, used when recording a guest who booked off-platform
// (lib/departure-guests.ts addManualGuest). NOT the checkout path — a guest
// reserving at checkout takes a TTL'd hold instead, through
// lib/inventory-holds.ts, and vd_book_seats now refuses anyone who is not the
// departure's owner, an ops employee managing them, or staff.
//
// overrideCapacity lets the operator put a guest on past maxSeats (a full
// departure). The server still checks they manage this departure and audits
// the take as 'departure.seats_overbooked' (20261218 migration).
export async function bookDepartureSeats(
  id: string, seats: number, opts: { overrideCapacity?: boolean } = {},
): Promise<void> {
  const { error } = await supabase.rpc('vd_book_seats', {
    p_departure_id: id, p_seats: seats, p_override_capacity: !!opts.overrideCapacity,
  })
  if (error) throw new Error(error.message || 'Could not reserve seats')
}

// Free seats taken by the operator path above (booking owner, the departure's
// operator, or staff). Seats a guest holds come back through
// releaseBookingInventory / the hold sweep instead.
export async function releaseDepartureSeats(id: string, seats: number): Promise<void> {
  const { error } = await supabase.rpc('vd_release_seats', { p_departure_id: id, p_seats: seats })
  if (error) throw new Error(error.message || 'Could not release seats')
}

export async function deleteDeparture(id: string): Promise<void> {
  await deleteEntity(KIND, id)
}

export async function deleteDeparturesByTour(tourId: string): Promise<void> {
  const all = await listAllDepartures()
  await Promise.all(all.filter(d => d.tourId === tourId).map(d => deleteEntity(KIND, d.id)))
}
