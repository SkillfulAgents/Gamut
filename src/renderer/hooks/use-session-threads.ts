import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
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
