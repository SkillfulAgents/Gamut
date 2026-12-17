import { z } from 'zod'
import { resourceUsageSchema } from '../../../../agent-container/src/resource-usage-schema'
export { resourceUsageSchema, type ResourceUsage } from '../../../../agent-container/src/resource-usage-schema'

/** The fields of a background task (`ActiveBackgroundTaskSnapshot`) the resource tray shows. */
const resourceTaskSchema = z.object({
  taskId: z.string(),
  description: z.string().optional(),
  taskType: z.string().optional(),
  subagentType: z.string().optional(),
})

/** `GET /api/agents/:id/resource-usage`: the container's reading, each session named and with its background tasks. */
export const agentResourceUsageResponseSchema = z.object({
  usage: resourceUsageSchema.extend({
    sessions: z.array(z.object({
      sessionId: z.string(),
      memoryBytes: z.number(),
      name: z.string().nullable(),
      backgroundTasks: z.array(resourceTaskSchema),
    })),
  }).nullable(),
})

export type AgentResourceUsageResponse = z.infer<typeof agentResourceUsageResponseSchema>
export type AgentResourceUsage = NonNullable<AgentResourceUsageResponse['usage']>
