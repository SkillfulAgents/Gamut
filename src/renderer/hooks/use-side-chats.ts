import { useMemo, useCallback } from 'react'
import { skipToken, useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { z } from 'zod'
import { apiFetch } from '@renderer/lib/api'
import { threadPersonSchema } from '@shared/lib/session-threads/thread-schema'
import type { MessagesPage } from './use-messages'
import type { ApiMessage } from '@shared/lib/types/api'
import { parseUserSends, readableUserSends } from '@shared/lib/utils/user-message-parts'

// The full loaded source is searchable even when its title is truncated.
// Unloaded sources are searched by the session actor.
export function sourceText(parent: ApiMessage) {
  if (parent.createdAt.getTime() === 0) return ''
  return (parent.type === 'user' ? readableUserSends(parseUserSends(parent.content)) : parent.content.text).trim()
}

export interface Discussion {
  id: string
  parent: ApiMessage
  title: string
  discussionId?: string
  model?: string
  summary: Pick<
    z.infer<typeof summary>,
    'replyCount' | 'lastActivity' | 'preview' | 'isActive' | 'isAwaitingInput' | 'unreadCount' | 'participants'
  > & { lastMessageUuid?: string }
}

const summary = z.object({
  id: z.string(),
  name: z.string().nullish(),
  discussionId: z.string().optional(),
  model: z.string().nullish(),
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

const anchor = summary
  .pick({ id: true, discussionId: true, anchorMessageUuid: true, lastMessageUuid: true })
  .extend({ unreadCount: z.number().default(0), replyCount: z.number().default(0) })
const anchors = z.object({ chats: z.array(anchor) })

export function useSideChats(agentSlug: string, sessionId: string, viewer: string) {
  const client = useQueryClient()
  const root = '/api/agents/' + agentSlug + '/sessions/' + sessionId + '/side-chats'
  const key = useMemo(() => ['side-chats', sessionId, agentSlug, viewer], [sessionId, agentSlug, viewer])
  const parents = useQuery<MessagesPage>({ queryKey: ['messages', sessionId, agentSlug], queryFn: skipToken })
  const query = useQuery({
    queryKey: [...key, 'anchors'],
    enabled: !!sessionId,
    queryFn: async ({ signal }) =>
      anchors.parse(await request(root + '?projection=anchors', 'GET', undefined, signal)).chats,
  })
  const sources = useMemo(() => new Map(parents.data?.messages.map((item) => [item.id, item])), [parents.data])
  const byId = useMemo(() => new Map(query.data?.map((row) => [row.id, row])), [query.data])
  const parentFor = useCallback(
    (id: string): ApiMessage => {
      const source = sources.get(id)
      return source?.type === 'assistant' || source?.type === 'user'
        ? { ...source, toolCalls: [], createdAt: new Date(source.createdAt) }
        : { id, type: 'assistant', content: { text: 'View original answer' }, createdAt: new Date(0), toolCalls: [] }
    },
    [sources],
  )
  const refresh = useCallback(
    () => client.invalidateQueries({ queryKey: key }, { cancelRefetch: false }),
    [client, key],
  )
  const loading = query.isLoading
  return useMemo(
    () => ({
      sources,
      byId,
      parentFor,
      root,
      key,
      loading,
      async rename(id: string, name: string) {
        await request(root + '/' + id, 'PATCH', { name })
        await refresh()
      },
      async read(id: string, throughMessageUuid: string) {
        await request(root + '/' + id + '/read', 'POST', { throughMessageUuid })
        // The server accepted this exact latest message. Preserve any newer
        // activity already delivered while the receipt was in flight.
        client.setQueryData<z.infer<typeof anchors>['chats']>([...key, 'anchors'], (data) =>
          data?.map((chat) =>
            chat.id === id && chat.lastMessageUuid === throughMessageUuid ? { ...chat, unreadCount: 0 } : chat,
          ),
        )
        client.setQueriesData<InfiniteData<z.infer<typeof list>>>(
          { queryKey: [...key, 'detail', id] },
          (data) =>
            data && {
              ...data,
              pages: data.pages.map((page) => ({
                ...page,
                chats: page.chats.map((chat) =>
                  chat.lastMessageUuid === throughMessageUuid ? { ...chat, unreadCount: 0 } : chat,
                ),
              })),
            },
        )
      },
    }),
    [sources, byId, parentFor, root, key, loading, refresh, client],
  )
}

// Only a visible drawer reads full summaries. A link can open any child
// directly, including one beyond the last page the viewer loaded.
export function useSideChatPage(
  side: ReturnType<typeof useSideChats>,
  enabled: boolean,
  { childId, anchorId, search }: { childId?: string; anchorId?: string; search: string },
) {
  const params = new URLSearchParams()
  if (childId) params.set('childId', childId)
  if (anchorId) params.set('anchorMessageUuid', anchorId)
  const needle = search.trim().toLowerCase()
  if (needle) params.set('search', needle)
  const query = useInfiniteQuery({
    queryKey: [...side.key, childId ? 'detail' : 'list', childId, params.toString()],
    enabled,
    initialPageParam: '',
    queryFn: async ({ signal, pageParam }) => {
      const page = new URLSearchParams(params)
      if (pageParam) page.set('cursor', pageParam)
      return list.parse(await request(side.root + (page.size ? '?' + page : ''), 'GET', undefined, signal))
    },
    getNextPageParam: (page) => page.nextCursor,
  })
  const { parentFor } = side
  const chats = useMemo(() => {
    const results = new Map<string, Discussion>()
    for (const page of query.data?.pages ?? []) {
      for (const row of page.chats) {
        results.set(row.id, {
          id: row.id,
          title: row.name || 'Thread',
          discussionId: row.discussionId,
          model: row.model ?? undefined,
          summary: row,
          parent: parentFor(row.anchorMessageUuid),
        })
      }
    }
    return [...results.values()]
  }, [query.data, parentFor])
  return { ...query, chats }
}
