import { z } from 'zod'

import { findErrorInCauseChain } from '../../utils/error-cause'
import { AgentRuntimeError, agentRuntimeErrorBodySchema } from '../agent-runtime-error'

export const AGENT_SPEND_LIMIT = 'agent_spend_limit'

export const agentSpendLimitBodySchema = agentRuntimeErrorBodySchema.extend({
  code: z.literal(AGENT_SPEND_LIMIT),
})

/** The agent is at or over one of its spend limits, so it starts no new turn until spend leaves the window. */
export class AgentSpendLimitError extends AgentRuntimeError {
  readonly code = AGENT_SPEND_LIMIT
  readonly status = 429
  protected readonly bodySchema = agentSpendLimitBodySchema

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AgentSpendLimitError'
  }
}

/** The budget refusal in an error's cause chain. Final for every caller: never retried, never reported as a crash. */
export function spendLimitRefusal(error: unknown): AgentSpendLimitError | null {
  return findErrorInCauseChain(error, AgentSpendLimitError)
}
