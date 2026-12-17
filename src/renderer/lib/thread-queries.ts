import type { QueryClient, QueryKey } from '@tanstack/react-query'

export function threadsQueryKey(sessionId: string) {
  return ['session-threads', sessionId] as const
}

// An invalidation normally cancels an in-flight "load earlier". Let the
// requested page join the cache first so the live refresh includes it.
export async function refreshThreads(client: QueryClient, queryKey: QueryKey) {
  const paging = client.getQueryCache().findAll({
    queryKey, fetchStatus: 'fetching', predicate: query => !!query.state.fetchMeta?.fetchMore,
  })
  if (paging.length) await Promise.allSettled(paging.map(query => query.promise))
  return client.invalidateQueries({ queryKey }, { cancelRefetch: !paging.length })
}
