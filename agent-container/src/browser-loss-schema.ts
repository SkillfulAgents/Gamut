import { z } from 'zod'

/** The host's answer to /api/browser/host-browser-state: whether the provider's session of the agent's browser still runs. */
export const hostBrowserStateSchema = z.object({
  state: z.enum(['running', 'ended', 'unknown']),
})

/** POST /browser/call-failed: a browser call of the session's just failed. */
export const browserCallFailedSchema = z.object({
  sessionId: z.string().min(1).max(1024),
})
