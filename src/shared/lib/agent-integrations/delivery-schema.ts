import { z } from 'zod'
import { AGENT_SPEND_LIMIT } from '../agent-runtime-errors/agent-spend-limit/agent-spend-limit-error'

export const sessionReferenceSchema = z.record(z.string(), z.string())

// A provider may attach durable work to a host-created, outbound-only session.
// Its first runtime takes that data when it replaces the lightweight mapping.
export const outboundSessionFlagPath = '$.outboundOnly'
const outboundSessionFlag = z.object({ outboundOnly: z.literal(true) })
export function hasOutboundSessionState(data: string | null) {
  if (!data) return false
  try { return outboundSessionFlag.safeParse(JSON.parse(data)).success }
  catch { return false }
}

/** Durable payloads are JSON; families validate/decode their own payload on use. */
export const deliveryEnvelopeSchema = z.object({
  event: z.object({ type: z.literal('input'), id: z.string().min(1), externalId: z.string().min(1), timestamp: z.coerce.date(), payload: z.json() }),
  route: z.object({ externalId: z.string().min(1), displayName: z.string().optional(), interactionId: z.string().optional(),
    replyTarget: z.record(z.string(), z.string()).optional(), sessionReference: sessionReferenceSchema.optional(),
    action: z.enum(['run', 'reset', 'ignore']), notice: z.string().optional(),
    /** Why the agent refused the input for good; its failure notice names the cause instead of the generic text. */
    refusal: z.literal(AGENT_SPEND_LIMIT).optional() }),
})

export class InvalidDeliveryEnvelope extends Error {}
export function parseDeliveryEnvelope(json: string | null) {
  try { return deliveryEnvelopeSchema.parse(JSON.parse(json ?? 'null')) }
  catch (error) { throw new InvalidDeliveryEnvelope('Invalid stored integration input', { cause: error }) }
}
