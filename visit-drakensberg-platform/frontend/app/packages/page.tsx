import { publicSupabase } from '@/lib/supabase-public'
import { loadPackageCards } from './package-cards'
import PackagesList from './PackagesList'

// Server shell: published packages, prices and what each includes are
// rendered into the first HTML, so crawlers and AI agents that don't run
// JavaScript see them. Same pattern as /stays, /hikes and /activities.
export const revalidate = 300

export default async function PackagesPage() {
  const cards = await loadPackageCards(publicSupabase).catch(() => [])
  return <PackagesList initialCards={cards} />
}
