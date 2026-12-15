import { presencePlaceKey, type PresencePlace, type PresentPerson } from '@shared/lib/presence/presence-schema'
import { useAgentPresence } from './use-presence'

/** All people here, before the header groups and truncates faces. Only the header needs to fetch. */
export function usePeopleHereAt(agentSlug: string, place: PresencePlace, refresh = true): PresentPerson[] {
  const { data, isError } = useAgentPresence(agentSlug, refresh)
  if (!data || isError) return []
  const key = presencePlaceKey(place)
  return data.filter(person => presencePlaceKey(person.place) === key)
}
