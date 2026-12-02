/**
 * Audit rows keep only the id of the user who decided a review; the logs API
 * adds their name and email back before sending a page. A user who has since
 * been removed keeps just the id.
 */
import type { RequestLogEntry } from '@shared/lib/types/request-log'
import { getUserSummaries } from '@shared/lib/services/user-profile-service'

export async function withDeciders(entries: RequestLogEntry[]): Promise<RequestLogEntry[]> {
  const ids = entries.flatMap((entry) => entry.decidedBy ? [entry.decidedBy.id] : [])
  if (ids.length === 0) return entries
  const profiles = await getUserSummaries(ids)
  return entries.map((entry) => {
    const profile = entry.decidedBy && profiles.get(entry.decidedBy.id)
    return profile ? { ...entry, decidedBy: { id: profile.id, name: profile.name, email: profile.email } } : entry
  })
}
