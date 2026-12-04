import { z } from 'zod'
import type { LostBrowser } from './browser-state'
import { restorablePageCount } from './browser-restore'
import type { BrowserLostSummary } from './browser-stream-protocol'

export type { BrowserLostSummary }

/** The host's answer to /api/browser/host-browser-state: whether the provider's session of the agent's browser still runs. */
export const hostBrowserStateSchema = z.object({
  state: z.enum(['running', 'ended', 'unknown']),
})

/**
 * POST /browser/restore. `afterFailure`: a browser call just failed, and the
 * browser is asked whether it still answers before anything is concluded.
 */
export const restoreRequestSchema = z.object({
  sessionId: z.string().min(1).max(1024),
  afterFailure: z.boolean().optional(),
})

/** A lost browser as the user is told of it. */
export function browserLostSummary(lost: LostBrowser): BrowserLostSummary {
  return { cause: lost.cause, lostAt: new Date(lost.lostAt).toISOString(), tabs: restorablePageCount(lost) }
}
