import { z } from 'zod'

/** The cloud session an agent's browser is, and those whose release did not get through (live-session.ts). */
export const liveSessionSchema = z.object({
  sessionId: z.string().min(1).nullable(),
  unreleased: z.array(z.string().min(1)),
})
