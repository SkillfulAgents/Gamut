import { threadTitle } from '@shared/lib/session-threads/thread-title'
import { useMemo, useCallback } from 'react'
import { skipToken, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { apiFetch } from '@renderer/lib/api'
import { threadsQueryKey } from '@renderer/lib/thread-queries'
import { threadSummaryKey } from './use-session-threads'
import { threadPersonSchema } from '@shared/lib/session-threads/thread-schema'
import type { MessagesPage } from './use-messages'
import type { ApiMessage } from '@shared/lib/types/api'
import { parseUserSends, readableUserSends } from '@shared/lib/utils/user-message-parts'

// An offscreen anchor has no known author until its source loads.
export function hasThreadSource(parent: ApiMessage) {
  return new Date(parent.createdAt).getTime() !== 0
}

export function sourceTitle(parent: ApiMessage) {
  if (!hasThreadSource(parent)) return 'Thread'
  return threadTitle(parent.type === 'user' ? readableUserSends(parseUserSends(parent.content)) : parent.content.text)
}

export interface ThreadRow {
  id: string
  parent: ApiMessage
  title: string
  summary: z.infer<typeof summary>
}

const summary = z.object({
  id: z.string(),
  name: z.string().nullish(),
  anchorMessageUuid: z.string(),
  replyCount: z.number(),
  lastActivity: z.string(),
  preview: z.string(),
  isActive: z.boolean(),
  isAwaitingInput: z.boolean(),
  unreadCount: z.number(),
  participants: z.array(threadPersonSchema),
})
const list = z.object({ chats: z.array(summary), nextCursor: z.string().nullable() })
async function request(path: string, method = 'GET', body?: unknown, signal?: AbortSignal) {
  const res = await apiFetch(path, {
    method,
    signal,
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  if (!res.ok) throw new Error('Could not load or update the thread.')
  return res.status === 204 ? null : await res.json()
}

export function useSideChats(agentSlug: string, sessionId: string, viewer: string) {
  const client = useQueryClient()
  const session = '/api/agents/' + agentSlug + '/sessions/' + sessionId
  const root = session + '/side-chats'
  const listKey = useMemo(() => [...threadsQueryKey(sessionId), 'list', agentSlug, viewer], [sessionId, agentSlug, viewer])
  // Only the open list subscribes to the transcript. A citation or notification
  // resolves its source at click time without refreshing every Reply button.
  const messagesKey = useMemo(() => ['messages', sessionId, agentSlug], [sessionId, agentSlug])
  const parentFor = useCallback((id: string) => {
    const source = client.getQueryData<MessagesPage>(messagesKey)?.messages.find(item => item.id === id)
    return threadSource(id, source)
  }, [client, messagesKey])
  return useMemo(
    () => ({
      parentFor,
      messagesKey,
      listPath: session + '/threads/page',
      listKey,
      async rename(id: string, name: string) {
        await request(root + '/' + id, 'PATCH', { name })
        await client.invalidateQueries({ queryKey: threadSummaryKey(agentSlug, sessionId, viewer) })
      },
    }),
    [agentSlug, sessionId, viewer, parentFor, messagesKey, root, session, listKey, client],
  )
}

function threadSource(id: string, source?: MessagesPage['messages'][number]): ApiMessage {
  return source?.type === 'assistant' || source?.type === 'user'
    ? { ...source, toolCalls: [], createdAt: new Date(source.createdAt) }
    : { id, type: 'assistant', content: { text: 'View original answer' }, createdAt: new Date(0), toolCalls: [] }
}

export function useThreadPage(
  side: ReturnType<typeof useSideChats>,
  enabled: boolean,
  { anchorId, search }: { anchorId?: string; search: string },
) {
  const params = new URLSearchParams()
  if (anchorId) params.set('anchorMessageUuid', anchorId)
  const needle = search.trim().toLowerCase()
  if (needle) params.set('search', needle)
  const query = useInfiniteQuery({
    queryKey: [...side.listKey, params.toString()],
    enabled,
    initialPageParam: '',
    queryFn: async ({ signal, pageParam }) => {
      const page = new URLSearchParams(params)
      if (pageParam) page.set('cursor', pageParam)
      return list.parse(await request(side.listPath + (page.size ? '?' + page : ''), 'GET', undefined, signal))
    },
    getNextPageParam: (page) => page.nextCursor,
  })
  const parents = useQuery<MessagesPage>({ queryKey: side.messagesKey, queryFn: skipToken, subscribed: enabled })
  const chats = useMemo(() => {
    const sources = new Map(parents.data?.messages.map(item => [item.id, item]))
    const results = new Map<string, ThreadRow>()
    for (const page of query.data?.pages ?? []) {
      for (const row of page.chats) {
        const parent = threadSource(row.anchorMessageUuid, sources.get(row.anchorMessageUuid))
        results.set(row.id, {
          id: row.id,
          title: row.name || sourceTitle(parent),
          summary: row,
          parent,
        })
      }
    }
    return [...results.values()]
  }, [query.data, parents.data])
  return { ...query, chats }
}
