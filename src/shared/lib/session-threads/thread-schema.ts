import type { SessionMetadata } from '@shared/lib/types/agent'
import { personColorSchema } from '@shared/lib/person-color'
import { z } from 'zod'

/** Shared threads on messages by either a teammate or the session's agent. */

// Only the first tool call can race the host's acknowledgment. Its reader
// also verifies the creation receipt. Everyone else needs an accepted child.
export function belongsToThread(
  side: SessionMetadata['sideChat'],
  key: { sessionId: string; discussionId: string },
  anchorMessageUuid: string,
  purpose: 'accepted' | 'opening' = 'accepted',
) {
  return !!side && !side.preparing && (!side.pending || purpose === 'opening') &&
    side.parentSessionId === key.sessionId &&
    side.discussionId === key.discussionId && side.anchorMessageUuid === anchorMessageUuid
}

export const THREAD_REPLY_MAX = 20_000
/** Faces the reply row draws under the parent message. */
export const THREAD_SUMMARY_FACES = 3

const userIdSchema = z.string().min(1).max(200)

/** `session_threads.tagged_user_ids`: who the parent message tagged. */
export const sessionThreadTaggedSchema = z.array(userIdSchema).max(100)

export const THREAD_INVOCATION_STATUSES = ['pending', 'uncertain', 'delivered', 'queued', 'failed', 'cancelled'] as const
// A queued request is exposed as delivered with a cancellable queuedUuid.
const invocationStatus = z.enum(THREAD_INVOCATION_STATUSES).exclude(['queued'])
export type ThreadInvocationStatus = z.infer<typeof invocationStatus>

export const threadReplyBodySchema = z.object({
  anchorMessageUuid: z.uuid(),
  requestId: z.uuid(),
  recoverRequest: z.literal(true).optional(),
  /** Requests initial participation. The host routes follow-ups from the stored child binding. */
  invokeAgent: z.boolean().optional(),
  text: z.string().trim().min(1).max(THREAD_REPLY_MAX),
})
export const threadReplyAcceptedSchema = z.object({
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  invocationStatus: invocationStatus.optional(),
  queuedUuid: z.uuid().optional(),
})

export const threadPersonSchema = z.object({
  id: z.string(),
  name: z.string(),
  image: z.string().nullable().optional(),
  avatarColor: personColorSchema.optional(),
})
export type ThreadPerson = z.infer<typeof threadPersonSchema>

export const threadSourceResponseSchema = z.object({
  message: z.object({
    id: z.string(),
    type: z.enum(['user', 'assistant']),
    sender: threadPersonSchema.extend({ email: z.string() }).optional(),
    content: z.object({ text: z.string(), sendOffsets: z.array(z.number().int()).optional() }),
    createdAt: z.string(),
    toolCalls: z.tuple([]),
  }),
})

export const threadReplySchema = z.object({
  id: z.string(),
  discussionId: z.string(),
  text: z.string(),
  invokeAgent: z.boolean().optional(),
  followUp: z.boolean().optional(),
  invocationStatus: invocationStatus.optional(),
  queuedUuid: z.uuid().optional(),
  createdAt: z.string(),
  /** Null when the person who wrote it is no longer in the directory. */
  sender: threadPersonSchema.nullable(),
})
export type ThreadReply = z.infer<typeof threadReplySchema>

export const threadAnchorSchema = z.object({
  /** Included in unreadCount. Only human replies advance the SQL read cursor. */
  agentUnreadCount: z.number().int().nonnegative().optional(),
  lastAgentMessageUuid: z.string().optional(),
  name: z.string().optional(),
  discussionId: z.string(),
  anchorMessageUuid: z.string(),
  childId: z.string().optional(),
  model: z.string().optional(),
  replyCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
})
export type ThreadAnchor = z.infer<typeof threadAnchorSchema>

export const threadSummarySchema = threadAnchorSchema.extend({
  lastReplyId: z.string(),
  lastReplyAt: z.string(),
  /** A bounded preview of the latest reply. */
  lastReplyText: z.string(),
  /** The latest people to reply, newest first, at most THREAD_SUMMARY_FACES. */
  repliers: z.array(threadPersonSchema),
})
export type ThreadSummary = z.infer<typeof threadSummarySchema>

export const threadSummariesResponseSchema = z.object({ threads: z.array(threadAnchorSchema) })
export const threadRepliesResponseSchema = z.object({ replies: z.array(threadReplySchema), before: z.string().nullable() })
export const threadReplyQuerySchema = z.object({ before: z.uuid().optional() })
// Each visible row advances only its own side of the mixed history.
export const threadReadBodySchema = z.union([
  z.strictObject({ throughReplyId: z.uuid() }),
  z.strictObject({ throughAgentMessageUuid: z.uuid() }),
])
export type ThreadReadBody = z.infer<typeof threadReadBodySchema>

/** The session stream event that tells every viewer a thread changed. */
export const THREAD_REPLIES_UPDATED_EVENT = 'thread_replies_updated'
