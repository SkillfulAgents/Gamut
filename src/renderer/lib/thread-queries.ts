import type { QueryClient, QueryKey } from '@tanstack/react-query'

export function threadsQueryKey(sessionId: string) {
  return ['session-threads', sessionId] as const
}

export function threadRepliesKey(sessionId: string, agentSlug: string, discussionId: string | null) {
  return [...threadsQueryKey(sessionId), 'replies', agentSlug, discussionId] as const
}

export async function refreshThreadIndex(client: QueryClient, sessionId: string) {
  const key = threadsQueryKey(sessionId)
  await Promise.all([refreshThreads(client, [...key, 'summaries']), refreshThreads(client, [...key, 'list'])])
}

// Refetching an infinite query walks every loaded page. A sibling reply
// changes the parent's counts and list, but leaves this history untouched.
export async function refreshThreadReply(client: QueryClient, sessionId: string, agentSlug: string, discussionId: string) {
  await Promise.all([
    refreshThreadIndex(client, sessionId),
    refreshThreads(client, threadRepliesKey(sessionId, agentSlug, discussionId)),
  ])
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
