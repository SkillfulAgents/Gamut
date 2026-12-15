import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import { sideChatListSchema, type SideChatSummary } from '@shared/lib/side-chats/side-chat-schema'

const sideChatsPath = (agentSlug: string, sessionId: string) =>
  `/api/agents/${encodeURIComponent(agentSlug)}/sessions/${encodeURIComponent(sessionId)}/side-chats`

export const sideChatsQueryKey = (agentSlug: string, sessionId: string) => ['side-chats', agentSlug, sessionId] as const

const NO_SIDE_CHATS: SideChatSummary[] = []

/** The side chats on a session's answers, oldest first. Teammates' new ones turn up on the next poll. */
export function useSideChats(agentSlug: string | null | undefined, sessionId: string | null | undefined) {
  const query = useQuery({
    queryKey: sideChatsQueryKey(agentSlug ?? '', sessionId ?? ''),
    enabled: !!agentSlug && !!sessionId,
    queryFn: async ({ signal }) => {
      const res = await apiFetch(sideChatsPath(agentSlug!, sessionId!), { signal })
      if (!res.ok) throw new Error('Failed to load side chats')
      return sideChatListSchema.parse(await res.json()).sideChats
    },
    refetchInterval: 15_000,
  })
  return { ...query, sideChats: query.data ?? NO_SIDE_CHATS }
}

/** Start a side chat from an agent answer: the conversation up to the end of it, beside the session. */
export function useStartSideChat() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ agentSlug, sessionId, messageId }: { agentSlug: string; sessionId: string; messageId: string }) => {
      const res = await apiFetch(sideChatsPath(agentSlug, sessionId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageId }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: string } | null
        throw new Error(body?.error ?? 'Failed to start side chat')
      }
      return res.json() as Promise<{ id: string; name: string }>
    },
    onSuccess: (_chat, { agentSlug, sessionId }) => {
      void queryClient.invalidateQueries({ queryKey: sideChatsQueryKey(agentSlug, sessionId) })
    },
  })
}
