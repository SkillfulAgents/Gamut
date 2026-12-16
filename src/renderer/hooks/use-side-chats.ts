import type { RuntimeOptions } from '@shared/lib/container/runtime-options'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { apiFetch } from '@renderer/lib/api'
import { threadPersonSchema } from '@shared/lib/session-threads/thread-schema'
import type { MessagesPage } from './use-messages'
import type { ApiMessage } from '@shared/lib/types/api'
export interface Discussion {
  id: string
  parent: ApiMessage
  title: string
  summary: Pick<
    z.infer<typeof summary>,
    'replyCount' | 'lastActivity' | 'preview' | 'isActive' | 'isAwaitingInput' | 'unreadCount' | 'participants'
  > & { lastMessageUuid?: string }
}

const summary = z.object({
  id: z.string(),
  name: z.string().nullish(),
  anchorMessageUuid: z.string(),
  replyCount: z.number(),
  lastActivity: z.string(),
  lastMessageUuid: z.string().optional(),
  preview: z.string(),
  isActive: z.boolean(),
  isAwaitingInput: z.boolean(),
  unreadCount: z.number(),
  participants: z.array(threadPersonSchema),
})
const list = z.object({ chats: z.array(summary), nextCursor: z.string().nullable() })
const started = z.object({ id: z.string() })
async function request(path: string, method = 'GET', body?: unknown, signal?: AbortSignal) {
  const res = await apiFetch(path, {
    method,
    signal,
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  if (!res.ok)
    throw Error(
      res.status === 409
        ? 'This conversation changed. Refresh and try again.'
        : 'Could not update the thread. Try again.',
    )
  return res.status === 204 ? null : await res.json()
}

export function useSideChats(agentSlug: string, sessionId: string, viewer: string, agentName?: string) {
  const client = useQueryClient()
  const root = '/api/agents/' + agentSlug + '/sessions/' + sessionId + '/side-chats'
  const key = ['side-chats', sessionId, agentSlug, viewer]
  const parents = useQuery<MessagesPage>({ queryKey: ['messages', sessionId, agentSlug], enabled: false })
  const query = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const chats = new Map<string, z.infer<typeof summary>>()
      let cursor: string | null = null
      do {
        const page = list.parse(
          await request(
            root + '?limit=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
            'GET',
            undefined,
            signal,
          ),
        )
        const size = chats.size
        for (const row of page.chats) chats.set(row.id, row)
        if (chats.size === size) break
        cursor = page.nextCursor
      } while (cursor)
      return Array.from(chats.values())
    },
  })
  const sources = new Map(parents.data?.messages.map((item) => [item.id, item]))
  const chats: Discussion[] = (query.data ?? []).map((row) => {
    const source = sources.get(row.anchorMessageUuid)
    return {
      id: row.id,
      title: row.name || 'New thread with ' + (agentName || 'the agent'),
      summary: row,

      parent:
        source?.type === 'assistant'
          ? { ...source, toolCalls: [], createdAt: new Date(source.createdAt) }
          : {
              id: row.anchorMessageUuid,
              type: 'assistant',
              content: { text: 'View original answer' },
              createdAt: new Date(row.lastActivity),
              toolCalls: [],
            },
    }
  })
  const refresh = () => client.invalidateQueries({ queryKey: key })
  return {
    sources,
    sessionId,
    chats,
    root,
    key,
    refresh,
    loading: query.isLoading,
    error: query.isError,
    async start(message: string, anchorMessageUuid: string, requestId: string, options: RuntimeOptions) {
      const child = started.parse(await request(root, 'POST', { message, anchorMessageUuid, requestId, ...options })).id
      await refresh()
      return child
    },
    async rename(id: string, name: string) {
      await request(root + '/' + id, 'PATCH', { name })
      await refresh()
    },
    async read(id: string, throughMessageUuid: string) {
      await request(root + '/' + id + '/read', 'POST', { throughMessageUuid })
      await refresh()
    },
  }
}
