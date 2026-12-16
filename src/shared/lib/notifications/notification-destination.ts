import { z } from 'zod'

export const threadTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('agent'), parentSessionId: z.string().min(1).max(256) }),
  z.object({ kind: z.literal('teammate'), parentMessageUuid: z.string().min(1).max(256) }),
])
export type ThreadTarget = z.infer<typeof threadTargetSchema>

export const threadNotificationSchema = z.object({
  agentSlug: z.string().min(1),
  sessionId: z.string().min(1),
  messageUuid: z.string().nullish(),
  threadTarget: threadTargetSchema,
})

// Storage keys follow the session that owns the notification. Routing always
// starts at the parent, and only the drawer can resolve a reply inside it.
export function notificationDestination(row: {
  agentSlug: string
  sessionId: string
  messageUuid?: string | null
  threadTarget?: ThreadTarget | null
}) {
  const target = row.threadTarget
  const reply = row.messageUuid ?? undefined
  return {
    params: { slug: row.agentSlug, sessionId: target?.kind === 'agent' ? target.parentSessionId : row.sessionId },
    search:
      target?.kind === 'agent'
        ? { sideChatId: row.sessionId, threadReplyId: reply }
        : target
          ? { threadMessageId: target.parentMessageUuid, threadReplyId: reply }
          : { message: reply },
  }
}

export function notificationPath(row: Parameters<typeof notificationDestination>[0]) {
  const { params, search } = notificationDestination(row)
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(search)) if (value) query.set(key, value)
  return (
    '/agents/' +
    encodeURIComponent(params.slug) +
    '/sessions/' +
    encodeURIComponent(params.sessionId) +
    (query.size ? '?' + query : '')
  )
}
