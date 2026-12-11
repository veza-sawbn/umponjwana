import type { SupabaseClient } from '@supabase/supabase-js'
import {
  getPublishedPackages, packageHeadlinePrice, packagePricePerPerson, packagePriceUnit,
  type PackageCategory,
} from '@/lib/packages'

// Shared by the /packages server shell (page.tsx) and its client list, so
// both build identical cards from the published packages.

export type PackageCard = {
  id: string
  slug?: string
  title: string
  duration: string
  price: number          // headline price, quoted in `priceUnit`
  priceUnit: string      // 'per person' | 'for 8 guests' — see packagePriceUnit()
  pricePerPerson: number // per-head equivalent, for saved listings
  originalPrice?: number
  location: string
  img: string
  includes: string[]
  tag?: string
  rating?: number
  reviews?: number
  categories: PackageCategory[]
}

export async function loadPackageCards(client: SupabaseClient): Promise<PackageCard[]> {
  const live = await getPublishedPackages(client)
  return live.map(p => ({
    id: p.id,
    slug: p.slug,
    title: p.title,
    duration: `${p.durationNights} night${p.durationNights !== 1 ? 's' : ''}`,
    price: packageHeadlinePrice(p),
    priceUnit: packagePriceUnit(p),
    pricePerPerson: packagePricePerPerson(p),
    originalPrice: p.originalPrice,
    location: p.region || 'Drakensberg',
    img: p.image || 'https://images.unsplash.com/photo-1464822759023-fed622ff2c3b?w=900&q=80',
    includes: p.components.map(c => c.title).filter(Boolean).slice(0, 5),
    tag: p.featured ? (p.tag || 'Featured') : p.tag || undefined,
    categories: p.categories ?? [],
  }))
}
