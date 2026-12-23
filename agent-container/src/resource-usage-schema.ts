import { z } from 'zod'

/**
 * The container's memory as `GET /resource-usage` reports it. Each row is the
 * proportional set size (PSS) of its processes, so shared pages are split
 * between them. What no row holds (the container's own server, a session
 * process not yet claimed, file cache) is `usedBytes` minus the rows.
 */
export const resourceUsageSchema = z.object({
  /** In use under the limit, without reclaimable file cache. */
  usedBytes: z.number(),
  limitBytes: z.number(),
  sessions: z.array(z.object({ sessionId: z.string(), memoryBytes: z.number() })),
  dashboards: z.array(z.object({ slug: z.string(), memoryBytes: z.number() })),
  browserBytes: z.number(),
})

export type ResourceUsage = z.infer<typeof resourceUsageSchema>
