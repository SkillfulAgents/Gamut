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

/** The stamp the SDK's forkSession puts on every line it copied, and on no line it adds of its own. */
export const forkStampSchema = z.object({
  type: z.string().optional(),
  forkedFrom: z.object({ sessionId: z.string(), messageUuid: z.string() }).optional(),
});
