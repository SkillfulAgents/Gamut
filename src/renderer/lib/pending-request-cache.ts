import type { QueryClient } from '@tanstack/react-query'
import { invalidateSnapshot } from './query-snapshot'

/** A request opened or settled, or a stream reconnected after missing those events. */
export function invalidatePendingUserRequests(client: QueryClient) {
  return invalidateSnapshot(client, ['pending-user-requests'])
}
