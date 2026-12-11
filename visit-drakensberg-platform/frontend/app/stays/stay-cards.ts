import { getProperties, type Property } from '@/lib/properties'
import { listEntities } from '@/lib/entities'
import type { Room } from '@/lib/rooms'
import { publicSupabase } from '@/lib/supabase-public'
import type { StayCard } from '@/components/stays/StayCarousel'

const AMENITY_MAP: Record<string, string> = {
  'Swimming Pool': 'pool', 'Wi-Fi': 'wifi', 'Braai Facilities': 'braai',
  'Hiking Trails Access': 'hiking', 'Restaurant': 'restaurant', 'Spa': 'spa',
}

function propToCard(p: Property, minPrice = 0): StayCard {
  return {
    id: p.id,
    slug: p.slug,
    title: p.name,
    location: p.region || p.address,
    price: minPrice,
    category: p.type,
    amenities: p.amenities.map(a => AMENITY_MAP[a] ?? a.toLowerCase()),
    img: p.photos[0] || undefined,
  }
}

/**
 * Every active stay as a listing card, priced from its cheapest room.
 *
 * Used by the /stays server page (and, as a fallback, by StaysList in the
 * browser). Reads the room catalog once and groups it by property, instead
 * of the previous one full `room` read per property.
 *
 * publicSupabase (session-less) — a signed-in admin or ops session would
 * otherwise read past the public RLS gate and list suspended suppliers'
 * properties. See lib/supabase-public.ts.
 */
export async function loadStayCards(): Promise<StayCard[]> {
  const [props, rooms] = await Promise.all([
    getProperties(publicSupabase),
    listEntities<Room>('room', publicSupabase),
  ])
  const minPriceByProperty = new Map<string, number>()
  for (const r of rooms) {
    const current = minPriceByProperty.get(r.propertyId)
    if (current === undefined || r.basePrice < current) minPriceByProperty.set(r.propertyId, r.basePrice)
  }
  return props
    .filter(p => p.status === 'active')
    .map(p => propToCard(p, minPriceByProperty.get(p.id) ?? 0))
}
