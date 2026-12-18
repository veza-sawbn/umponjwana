import { supabase } from './auth'
import { getEffectiveSupplierId } from './effective-supplier'
import { bookDepartureSeats, releaseDepartureSeats } from './departures'

// Guests manually recorded against a departure by the supplier — the
// "migrating from Wix Events" path: a departure already has people booked
// on it from outside this platform, and the supplier just needs to record
// who they are, not sell them a seat. See supabase/migrations/
// 20260821_departure_guests.sql for the table/RLS this wraps; unlike
// vd_entities, it has no public read policy since these rows carry PII.

export type DepartureGuest = {
  id: string
  departureId: string
  supplierId: string
  name: string
  email: string | null
  phone: string | null
  seats: number
  notes: string | null
  /** Which DeparturePackage (lib/departures.ts) this guest paid for, if the departure has more than one rate. */
  packageId: string | null
  /** Added past the departure's capacity with the operator override. */
  overCapacity: boolean
  createdAt: string
}

type GuestRow = {
  id: string
  departure_id: string
  supplier_id: string
  name: string
  email: string | null
  phone: string | null
  seats: number
  notes: string | null
  package_id: string | null
  over_capacity?: boolean | null
  created_at: string
}

function rowToGuest(row: GuestRow): DepartureGuest {
  return {
    id: row.id,
    departureId: row.departure_id,
    supplierId: row.supplier_id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    seats: row.seats,
    notes: row.notes,
    packageId: row.package_id,
    overCapacity: !!row.over_capacity,
    createdAt: row.created_at,
  }
}

/** Guests recorded against one departure, oldest first. */
export async function getGuestsForDeparture(departureId: string): Promise<DepartureGuest[]> {
  const { data } = await supabase
    .from('vd_departure_guests')
    .select('*')
    .eq('departure_id', departureId)
    .order('created_at', { ascending: true })
  return ((data ?? []) as GuestRow[]).map(rowToGuest)
}

/**
 * Records a guest who already booked outside the platform (e.g. migrating
 * a departure's existing Wix Events guest list) and reserves their seats on
 * the departure through the same atomic, capacity-checked RPC the public
 * checkout flow uses (bookDepartureSeats/vd_book_seats) — so a manual entry
 * can never oversell a departure the way a plain field edit could.
 *
 * Also adds the guest to the supplier's contacts (vd_add_supplier_contact,
 * 20260828 migration) whenever they have a name or email — this always
 * happens, it isn't optional, matching how a real checkout booking already
 * creates a contact automatically. Best-effort: a contact-save failure
 * (e.g. neither name nor email given) never blocks saving the guest itself.
 */
export async function addManualGuest(input: {
  departureId: string
  name: string
  email?: string
  phone?: string
  seats?: number
  notes?: string
  /** DeparturePackage id (lib/departures.ts) this guest paid for, if the departure has more than one rate. */
  packageId?: string
  /**
   * Add the guest even if the departure doesn't have the seats — the
   * operator's deliberate overbooking. Without it a full departure refuses.
   */
  overrideCapacity?: boolean
}): Promise<DepartureGuest> {
  const supplierId = await getEffectiveSupplierId()
  if (!supplierId) throw new Error('You need to be signed in to add a guest.')
  const name = input.name.trim()
  if (!name) throw new Error('Guest name is required.')
  const seats = Math.max(1, Math.floor(input.seats ?? 1))

  // Reserve the seats first — if the departure doesn't have room (and the
  // operator didn't override capacity), this throws and no guest row is
  // written.
  await bookDepartureSeats(input.departureId, seats, { overrideCapacity: input.overrideCapacity })

  const { data, error } = await supabase
    .from('vd_departure_guests')
    .insert({
      departure_id: input.departureId,
      supplier_id: supplierId,
      name,
      email: input.email?.trim() || null,
      phone: input.phone?.trim() || null,
      seats,
      notes: input.notes?.trim() || null,
      package_id: input.packageId || null,
      ...(input.overrideCapacity ? { over_capacity: true } : {}),
    })
    .select()
    .maybeSingle()

  if (error || !data) {
    // Roll back the seat reservation so a failed save never leaves phantom
    // booked seats behind.
    await releaseDepartureSeats(input.departureId, seats).catch(() => {})
    throw new Error(error?.message || 'Could not save this guest.')
  }

  await supabase
    .rpc('vd_add_supplier_contact', {
      p_supplier_id: supplierId,
      p_name: name,
      p_email: input.email?.trim() || null,
      p_phone: input.phone?.trim() || null,
    })
    .then(({ error: contactError }) => {
      if (contactError) console.error('[departure-guests] contact save failed:', contactError)
    })

  return rowToGuest(data as GuestRow)
}

/** Moves a hand-added guest to another of the departure's rates (or none). */
export async function changeGuestRate(guestId: string, packageId: string | null): Promise<void> {
  const { error } = await supabase
    .from('vd_departure_guests')
    .update({ package_id: packageId })
    .eq('id', guestId)
  if (error) throw new Error(error.message || 'Could not change the rate.')
}

/**
 * Moves an online booking to another of the departure's rates. Rate only: the
 * price, invoice and payments stay as booked (20261218 migration), so any
 * difference is settled with the guest directly.
 */
export async function changeBookingRate(
  bookingId: string, departureId: string, pkg: { id: string; name: string },
): Promise<void> {
  const { error } = await supabase.rpc('vd_change_departure_booking_rate', {
    p_booking_id: bookingId, p_departure_id: departureId, p_package_id: pkg.id, p_rate_name: pkg.name,
  })
  if (error) throw new Error(error.message || 'Could not change the rate.')
}

/** Removes a manually-added guest and releases their seats back to the departure. */
export async function removeManualGuest(guest: DepartureGuest): Promise<void> {
  const { error } = await supabase.from('vd_departure_guests').delete().eq('id', guest.id)
  if (error) throw new Error(error.message || 'Could not remove this guest.')
  await releaseDepartureSeats(guest.departureId, guest.seats)
}

/**
 * A guest who booked this departure through checkout. Read through
 * vd_departure_bookings (20261102_checkout_seat_cleanup.sql) — the supplier,
 * people managing them, and ops only; name and email, never the phone.
 */
export type DepartureBooking = {
  bookingId: string
  reference: string
  /** 'confirmed' = paid; 'pending' = checkout started, not paid yet. */
  status: 'confirmed' | 'pending'
  customerName: string
  customerEmail: string | null
  seats: number
  packageId: string | null
  rateTitle: string | null
  bookedAt: string
  paymentOpen: boolean
  /** When an unpaid booking gives its seats back, if nobody pays. */
  releasesAt: string | null
  /** The release time is a payment deadline someone set (holdDepartureBooking), not the automatic one. */
  heldByOperator: boolean
}

/** Checkout bookings holding seats on one departure, oldest first. */
export async function getBookingsForDeparture(departureId: string): Promise<DepartureBooking[]> {
  const { data, error } = await supabase.rpc('vd_departure_bookings', { p_departure_id: departureId })
  if (error) {
    // Before the migration is applied the function doesn't exist; the guests
    // list still works, just without online bookings.
    console.error('[departure-guests] online bookings unavailable:', error.message)
    return []
  }
  return ((data ?? []) as any[]).map(r => ({
    bookingId: r.booking_id,
    reference: r.reference,
    status: r.status === 'confirmed' ? 'confirmed' : 'pending',
    customerName: r.customer_name || 'Guest',
    customerEmail: r.customer_email ?? null,
    seats: Number(r.seats) || 0,
    packageId: r.package_id ?? null,
    rateTitle: r.rate_title ?? null,
    bookedAt: r.booked_at,
    paymentOpen: !!r.payment_open,
    releasesAt: r.releases_at ?? null,
    heldByOperator: !!r.held_by_operator,
  }))
}

/** How long an operator can hold an unpaid booking's seats, in hours. */
export const PAYMENT_HOLD_OPTIONS = [
  { hours: 24, label: '24 hours' },
  { hours: 72, label: '3 days' },
  { hours: 168, label: '7 days' },
] as const

/**
 * Keeps an unpaid checkout booking's seats on this departure until the guest
 * pays, instead of releasing them 30 minutes after checkout. The server caps
 * the deadline at 7 days and at the start of the departure day, notifies the
 * guest, and returns the deadline it actually set (ISO string).
 */
export async function holdDepartureBooking(bookingId: string, departureId: string, hours: number): Promise<string> {
  const until = new Date(Date.now() + hours * 3600_000).toISOString()
  const { data, error } = await supabase.rpc('vd_hold_departure_booking', {
    p_booking_id: bookingId, p_departure_id: departureId, p_until: until,
  })
  if (error) throw new Error(error.message || 'Could not hold these seats.')
  return data as string
}

/**
 * The online booking a hand-entered guest duplicates, if any: the same
 * booking reference in their notes, or the same email. A duplicate holds a
 * second seat for one person.
 */
export function duplicatedBooking(guest: DepartureGuest, bookings: DepartureBooking[]): DepartureBooking | null {
  const notes = (guest.notes ?? '').toUpperCase()
  const email = (guest.email ?? '').trim().toLowerCase()
  return bookings.find(b =>
    (b.reference && notes.includes(b.reference.toUpperCase()))
    || (!!email && (b.customerEmail ?? '').toLowerCase() === email)
  ) ?? null
}
