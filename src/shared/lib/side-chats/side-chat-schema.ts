import { z } from 'zod'

/** POST /side-chats: the agent answer to start a side chat from. */
export const startSideChatBodySchema = z.object({
  messageId: z.string().min(1).max(200),
})

const participantSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  image: z.string().nullish(),
  avatarColor: z.string().nullish(),
}).loose()

/** One side chat as the drawer and the row under its answer show it. */
export const sideChatSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  /** The agent answer it was started from, in the source session. */
  anchorMessageId: z.string(),
  createdAt: z.string(),
  lastActivityAt: z.string(),
  /** Messages written in the side chat, by people and the agent: the copied history is not counted. */
  replyCount: z.number().int().nonnegative(),
  /** The latest of them, as plain text. */
  preview: z.string().nullable(),
  /** Auth mode: who wrote in it, in the order they first did. */
  participants: z.array(participantSchema),
})

export const sideChatListSchema = z.object({ sideChats: z.array(sideChatSummarySchema) })

export type SideChatSummary = z.infer<typeof sideChatSummarySchema>
