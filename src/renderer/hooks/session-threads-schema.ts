import { z } from 'zod'

/** One thread of a session: a hidden child session attached to one of its messages. */
const sessionThreadSchema = z.object({
  /** The child session's id. Every session route works on it. */
  id: z.string().min(1),
  anchorMessageUuid: z.string().min(1),
  /** The message it is about, until the first request to the agent names it. */
  name: z.string(),
  lastActivityAt: z.string(),
  isActive: z.boolean(),
  isAwaitingInput: z.boolean(),
  /** The agent has been asked something in the thread: a plain reply now reaches it. */
  agentJoined: z.boolean().optional(),
  hasUnread: z.boolean(),
})
export type SessionThread = z.infer<typeof sessionThreadSchema>

export const sessionThreadListSchema = z.object({ threads: z.array(sessionThreadSchema) })

export const createdThreadSchema = sessionThreadSchema.pick({ id: true, anchorMessageUuid: true, name: true })
export type CreatedThread = z.infer<typeof createdThreadSchema>
