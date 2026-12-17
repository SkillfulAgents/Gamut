import { refreshThreadReply, threadRepliesKey, threadsQueryKey } from '@renderer/lib/thread-queries'
import { z } from 'zod'
import type { threadReplyBodySchema, ThreadAnchor, ThreadReadBody } from '@shared/lib/session-threads/thread-schema'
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

function threadsPath(agentSlug: string, sessionId: string) {
  return `/api/agents/${encodeURIComponent(agentSlug)}/sessions/${encodeURIComponent(sessionId)}/threads`
}

export function threadSummaryKey(agentSlug: string | undefined, sessionId: string, viewer: string) {
  return [...threadsQueryKey(sessionId), 'summaries', agentSlug, viewer] as const
}

/** The session's threads, keyed by discussion ID. Several may share an anchor. */
export function useThreadSummaryQuery(agentSlug: string | undefined, sessionId: string | null | undefined) {
  const { user } = useUser()
  return useQuery({
    queryKey: threadSummaryKey(agentSlug, sessionId ?? '', user?.id ?? 'local'),
    queryFn: async ({ signal }) => {
      const res = await apiFetch(threadsPath(agentSlug!, sessionId!), { signal })
      if (!res.ok) throw new Error('Failed to load threads')
      const { threads } = threadSummariesResponseSchema.parse(await res.json())
      return new Map(threads.map((thread) => [thread.discussionId, thread]))
    },
    enabled: !!agentSlug && !!sessionId,
    staleTime: 30_000,
  })
}

export function useThreadSource(agentSlug: string, sessionId: string, anchorMessageUuid: string | null) {
  const { user } = useUser()
  return useQuery({
    queryKey: ['thread-source', sessionId, agentSlug, anchorMessageUuid, user?.id],
    queryFn: async ({ signal }): Promise<ApiMessage> => {
      const path = threadsPath(agentSlug, sessionId) + '/' + encodeURIComponent(anchorMessageUuid!) + '/source'
      const res = await apiFetch(path, { signal })
      if (!res.ok) throw new Error('Failed to load the original message')
      const { message } = threadSourceResponseSchema.parse(await res.json())
      return { ...message, createdAt: new Date(message.createdAt) }
    },
    enabled: !!anchorMessageUuid,
    staleTime: Infinity,
  })
}

export function useThreadReplies(agentSlug: string, sessionId: string, discussionId: string | null) {
  const { user } = useUser()
  const query = useInfiniteQuery({
    queryKey: [...threadRepliesKey(sessionId, agentSlug, discussionId), user?.id],
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam, signal }) => {
      const path = threadsPath(agentSlug, sessionId) + '/' + encodeURIComponent(discussionId!)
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
    enabled: !!discussionId,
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
    meta: { skipGlobalErrorToast: true },
    mutationFn: async ({ discussionId, cursor }: {
      discussionId: string
      cursor: ThreadReadBody
      childId?: string
    }) => {
      const path = threadsPath(agentSlug, sessionId) + '/' + encodeURIComponent(discussionId)
      const res = await apiFetch(path + '/read', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cursor),
      })
      if (!res.ok) throw new Error('Failed to mark thread read')
    },
    onSuccess: (_, { discussionId, cursor, childId }) => {
      const queryKey = threadSummaryKey(agentSlug, sessionId, user?.id ?? 'local')
      if ('throughReplyId' in cursor) return queryClient.invalidateQueries({ queryKey })
      // An agent receipt covers the exact latest answer. Preserve newer
      // activity and any unread human replies that arrived during the request.
      queryClient.setQueryData<Map<string, ThreadAnchor>>(queryKey, data => {
        const current = data?.get(discussionId)
        if (!current || current.childId !== childId || current.lastAgentMessageUuid !== cursor.throughAgentMessageUuid) return data
        return new Map(data).set(discussionId, {
          ...current,
          unreadCount: current.unreadCount - (current.agentUnreadCount ?? 0),
          agentUnreadCount: 0,
        })
      })
    },
  })
}

export class ThreadReplyRejected extends Error {}
export const uncertainThreadDelivery = 'Could not confirm delivery. Retry to check without sending twice.'

export function useSendThreadReply(agentSlug: string, sessionId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    meta: { skipGlobalErrorToast: true },
    mutationFn: async ({
      discussionId,
      ...reply
    }: z.input<typeof threadReplyBodySchema> & { discussionId: string }) => {
      const res = await apiFetch(
        `${threadsPath(agentSlug, sessionId)}/${encodeURIComponent(discussionId)}/replies`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(reply),
        },
      )
      // Timeouts and server failures may follow a successful write.
      if (res.status >= 400 && res.status < 500 && res.status !== 408) {
        const reason = z.object({ error: z.string().trim().min(1) }).safeParse(await res.json().catch(() => null))
        throw new ThreadReplyRejected(reason.success ? reason.data.error : 'Could not send this reply.')
      }
      if (!res.ok) throw new Error(uncertainThreadDelivery)
      return threadReplyAcceptedSchema.parse(await res.json())
    },
    onSettled: (_, __, { discussionId }) => refreshThreadReply(queryClient, sessionId, agentSlug, discussionId),
  })
}
