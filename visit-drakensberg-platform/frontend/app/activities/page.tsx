import { getActivities } from '@/lib/activities'
import { publicSupabase } from '@/lib/supabase-public'
import ActivitiesList from './ActivitiesList'

// Server shell: the activity list is fetched here, before the page is sent,
// so the HTML itself lists every activity. Search engines and AI crawlers
// that don't run JavaScript previously saw only "Loading activities…".
// Category/region filtering stays client-side in ActivitiesList.
//
// publicSupabase (session-less), as the old client fetch used: only what the
// public RLS gate allows, never a signed-in admin's wider view. Same 5-minute
// ISR window as the activity detail pages.
export const revalidate = 300

export default async function ActivitiesPage() {
  const activities = (await getActivities(publicSupabase)).filter(a => a.status === 'active')
  return <ActivitiesList initialActivities={activities} />
}
