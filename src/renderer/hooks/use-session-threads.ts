import { useEffect } from 'react'
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import { readHttpError } from '@renderer/lib/http-error'
import { createdThreadSchema, sessionThreadListSchema, type CreatedThread, type SessionThread } from './session-threads-schema'

/**
 * Keyed by the parent session alone, as its stream is: a session id belongs to
 * one agent, and the stream's `threads_updated` invalidation knows no slug form.
 */
export const sessionThreadsKey = (parentSessionId: string | null) => ['session-threads', parentSessionId]

/** The threads of a session, newest activity first. Refetched when the parent's stream says `threads_updated`. */
export function useSessionThreads(agentSlug: string, parentSessionId: string | null) {
  return useQuery<SessionThread[]>({
    queryKey: sessionThreadsKey(parentSessionId),
    queryFn: async ({ signal }) => {
      const res = await apiFetch(`/api/agents/${agentSlug}/sessions/${parentSessionId}/threads`, { signal })
      if (!res.ok) throw await readHttpError(res, 'Failed to load threads')
      return sessionThreadListSchema.parse(await res.json()).threads
    },
    enabled: !!parentSessionId,
  })
}

/**
 * Refetches the list that holds this thread, when a notification for it arrives. The list is read
 * at the turn's end, before the notification exists, so its `hasUnread` would stay behind.
 */
export function invalidateThreadListOf(queryClient: QueryClient, threadId: string) {
  void queryClient.invalidateQueries({
    queryKey: ['session-threads'],
    predicate: (query) => !!(query.state.data as SessionThread[] | undefined)?.some((thread) => thread.id === threadId),
  })
}

const threadsOnShow = new Set<string>()

/** The drawer is showing this thread. It is on screen then, as the session of the page is, though the URL names only that one. */
export const isThreadOnShow = (threadId: string) => threadsOnShow.has(threadId)

/** Says a thread is on show for as long as its conversation is mounted. */
export function useThreadOnShow(threadId: string | null) {
  useEffect(() => {
    if (!threadId) return
    threadsOnShow.add(threadId)
    return () => { threadsOnShow.delete(threadId) }
  }, [threadId])
}

/** Forks the child session a thread is. The server's reason for a refusal (the answer is still being written) is the error's message. */
export function useCreateThread() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (data: { agentSlug: string; parentSessionId: string; anchorMessageUuid: string }): Promise<CreatedThread> => {
      const res = await apiFetch(`/api/agents/${data.agentSlug}/sessions/${data.parentSessionId}/threads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ anchorMessageUuid: data.anchorMessageUuid }),
      })
      if (!res.ok) throw await readHttpError(res, 'Failed to start thread')
      return createdThreadSchema.parse(await res.json())
    },
    // Not returned: the caller sends the first message next, and must not wait for the list.
    onSuccess: (_created, variables) => {
      void queryClient.invalidateQueries({ queryKey: sessionThreadsKey(variables.parentSessionId) })
    },
  })
}
