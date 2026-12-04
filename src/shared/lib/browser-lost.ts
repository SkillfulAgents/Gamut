import { z } from 'zod'

/**
 * A browser that went away by itself (a cloud provider's timeout), as the
 * container reports it: on a session's stream (`browser_active` with `lost`),
 * on the viewer's socket (`browser_lost`), and in /browser/status. The
 * container owns the contract (agent-container/src/browser-stream-protocol.ts,
 * `BrowserLostSummary`); this is its shape where the app reads it.
 */
export const browserLostSchema = z.object({
  /** `ended`: the provider said its session ended; `exited`: the container's own Chrome is gone; `unreachable`: it stopped answering. */
  cause: z.enum(['ended', 'exited', 'unreachable']),
  /** When it was seen to go (ISO 8601). */
  lostAt: z.string(),
  /** The pages a restore opens again. */
  tabs: z.number().int().nonnegative(),
})

export type BrowserLost = z.infer<typeof browserLostSchema>

/** /browser/status's `lost`: the same, with the sessions that were using it. */
export const browserStatusLostSchema = browserLostSchema.extend({
  sessionIds: z.array(z.string()),
})

/** The lost browser a value names, or null when it names none (or not in this shape). */
export function parseBrowserLost(value: unknown): BrowserLost | null {
  const parsed = browserLostSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}
