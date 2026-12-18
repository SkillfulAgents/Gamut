import { z } from 'zod';

/** The two fields of a transcript line the elapsed-time note reads. */
export const transcriptEntrySchema = z.object({
  type: z.string(),
  timestamp: z.string(),
});

/** A transcript line's identity and time; a line the SDK's forkSession copied also names its source line. */
export const forkEntrySchema = z.object({
  uuid: z.string(),
  timestamp: z.string(),
  forkedFrom: z.object({ messageUuid: z.string() }).optional(),
});

/**
 * An entry of the conversation, as the CLI writes it: it names its parent and
 * says it is not a subagent's. Bookkeeping lines (a title, a summary) and the
 * notes the host adds for display carry neither, and are not the conversation.
 */
export const conversationEntrySchema = z
  .object({
    uuid: z.string(),
    parentUuid: z.string().nullable(),
    isSidechain: z.literal(false),
    userType: z.string().optional(),
    entrypoint: z.string().optional(),
    cwd: z.string().optional(),
    version: z.string().optional(),
    gitBranch: z.string().optional(),
  })
  .loose();

/**
 * The user entry the container writes itself for a message that asks nothing
 * of the agent (see appendUserEntry), with its fields in the CLI's order.
 */
export const appendedUserEntrySchema = z.object({
  parentUuid: z.string(),
  isSidechain: z.literal(false),
  type: z.literal('user'),
  message: z.object({
    role: z.literal('user'),
    content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
  }),
  uuid: z.string(),
  timestamp: z.string(),
  promptSource: z.literal('sdk'),
  queueTranscriptOnly: z.literal(true),
  userType: z.string().optional(),
  entrypoint: z.string().optional(),
  cwd: z.string().optional(),
  sessionId: z.string(),
  version: z.string().optional(),
  gitBranch: z.string().optional(),
});
