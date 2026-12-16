import { z } from 'zod'
import type { threadReplyBodySchema } from '@shared/lib/session-threads/thread-schema'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import type { ApiMessage } from '@shared/lib/types/api'
import { useUser } from '@renderer/context/user-context'
import {
  threadReplyAcceptedSchema,
  threadRepliesResponseSchema,
  threadSummariesResponseSchema,
  threadSourceResponseSchema,
} from '@shared/lib/session-threads/thread-schema'

/**
 * Threads on a session's messages. One query per session feeds every reply
 * row under its messages; the drawer reads one thread. The session stream's
 * `thread_replies_updated` event invalidates both (use-message-stream).
 */

function threadsQueryKey(sessionId: string) {
  return ['session-threads', sessionId] as const
}

function threadsPath(agentSlug: string, sessionId: string) {
  return `/api/agents/${encodeURIComponent(agentSlug)}/sessions/${encodeURIComponent(sessionId)}/threads`
}

/** The session's threads, keyed by discussion ID. Several may share an anchor. */
export function useThreadSummaryQuery(agentSlug: string | undefined, sessionId: string | null | undefined) {
  const { user } = useUser()
  return useQuery({
    queryKey: [...threadsQueryKey(sessionId ?? ''), 'summaries', agentSlug, user?.id],
    queryFn: async ({ signal }) => {
      const res = await apiFetch(threadsPath(agentSlug!, sessionId!), { signal })
      if (!res.ok) throw new Error('Failed to load threads')
      const { threads } = threadSummariesResponseSchema.parse(await res.json())
      return new Map(threads.map((thread) => [thread.parentMessageUuid, thread]))
    },
    enabled: !!agentSlug && !!sessionId,
    staleTime: 30_000,
  })
}

export function useThreadSourceMatches(agentSlug: string, sessionId: string, search: string) {
  const { user } = useUser()
  return useQuery({
    queryKey: [...threadsQueryKey(sessionId), 'source-matches', agentSlug, user?.id, search],
    enabled: !!search,
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      const path = threadsPath(agentSlug, sessionId) + '/source-matches?' + new URLSearchParams({ search })
      const response = await apiFetch(path, { signal })
      if (!response.ok) throw new Error('Could not search earlier messages')
      return new Set(z.object({ matches: z.array(z.string()) }).parse(await response.json()).matches)
    },
  })
}

export function useThreadSource(agentSlug: string, sessionId: string, parentMessageUuid: string | null) {
  const { user } = useUser()
  return useQuery({
    queryKey: ['thread-source', sessionId, agentSlug, parentMessageUuid, user?.id],
    queryFn: async ({ signal }): Promise<ApiMessage> => {
      const path = threadsPath(agentSlug, sessionId) + '/' + encodeURIComponent(parentMessageUuid!) + '/source'
      const res = await apiFetch(path, { signal })
      if (!res.ok) throw new Error('Failed to load the original message')
      const { message } = threadSourceResponseSchema.parse(await res.json())
      return { ...message, createdAt: new Date(message.createdAt) }
    },
    enabled: !!parentMessageUuid,
    staleTime: Infinity,
  })
}

export function useThreadReplies(agentSlug: string, sessionId: string, parentMessageUuid: string | null) {
  const { user } = useUser()
  const query = useInfiniteQuery({
    queryKey: [...threadsQueryKey(sessionId), 'replies', agentSlug, parentMessageUuid, user?.id],
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam, signal }) => {
      const path = threadsPath(agentSlug, sessionId) + '/' + encodeURIComponent(parentMessageUuid!)
      const res = await apiFetch(path + (pageParam ? '?before=' + encodeURIComponent(pageParam) : ''), { signal })
      if (!res.ok) throw new Error('Failed to load thread')
      return threadRepliesResponseSchema.parse(await res.json())
    },
    // Refetches must start at the live end, even after loading older pages.
    getNextPageParam: (page) => page.before,
    select: ({ pages }) =>
      pages
        .slice()
        .reverse()
        .flatMap((page) => page.replies),
    enabled: !!parentMessageUuid,
  })
  return {
    data: query.data,
    hasPreviousPage: query.hasNextPage,
    fetchPreviousPage: query.fetchNextPage,
    isFetchingPreviousPage: query.isFetchingNextPage,
    isLoading: query.isLoading,
    isError: query.isError,
    refetch: query.refetch,
  }
}

export function useMarkThreadRead(agentSlug: string, sessionId: string) {
  const queryClient = useQueryClient()
  const { user } = useUser()
  return useMutation({
    mutationFn: async ({
      parentMessageUuid,
      throughReplyId,
    }: {
      parentMessageUuid: string
      throughReplyId: string
    }) => {
      const path = threadsPath(agentSlug, sessionId) + '/' + encodeURIComponent(parentMessageUuid)
      const res = await apiFetch(path + '/read', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ throughReplyId }),
      })
      if (!res.ok) throw new Error('Failed to mark thread read')
    },
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: [...threadsQueryKey(sessionId), 'summaries', agentSlug, user?.id],
      }),
  })
}

export function useSendThreadReply(agentSlug: string, sessionId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({
      parentMessageUuid,
      ...reply
    }: z.input<typeof threadReplyBodySchema> & { parentMessageUuid: string }) => {
      const res = await apiFetch(
        `${threadsPath(agentSlug, sessionId)}/${encodeURIComponent(parentMessageUuid)}/replies`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(reply),
        },
      )
      if (!res.ok) throw new Error('Failed to send reply')
      return threadReplyAcceptedSchema.parse(await res.json())
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: threadsQueryKey(sessionId) }),
  })
}
