import { z } from 'zod'

export const modelDiscovery = 'call mcp__agents__list_models first. Choose an id or family alias from the account marked checksModel. Skip models marked unavailable.'

export const automationModel = z.string().optional().describe(
  `Omit to use the agent's default. To select a model, ${modelDiscovery} The automation owner's plan may differ. If rejected, use a model from the error message.`
)
