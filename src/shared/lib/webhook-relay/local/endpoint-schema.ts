import {
  ENDPOINT_ID,
  MAX_ENDPOINT_NAME_LENGTH,
  MAX_FILTER_EXP_LENGTH,
  validateVerificationProfile,
  type VerificationProfile,
} from 'webhook-ingest'
import { z } from 'zod'

/** Whatever the verification engine accepts, as it normalizes it. */
const storedVerificationProfileSchema = z.unknown().transform((value, ctx): VerificationProfile => {
  const validated = validateVerificationProfile(value)
  if (validated.ok) return validated.profile
  ctx.addIssue({ code: 'custom', message: validated.error })
  return z.NEVER
})

/**
 * One endpoint the local relay receives webhooks at, as kept in the app
 * database (`app_records`, key `webhook-relay-endpoint:<id>`). The signing
 * secret is kept here and never leaves the relay: endpoints are returned with
 * `verification.has_secret` instead.
 */
export const localWebhookEndpointSchema = z.object({
  id: z.string().regex(ENDPOINT_ID),
  /** The scope that minted it, whose consumer receives its events. */
  scope: z.string().min(1),
  name: z.string().trim().min(1).max(MAX_ENDPOINT_NAME_LENGTH),
  /** A disabled endpoint answers 404, like one that never existed. */
  status: z.enum(['active', 'disabled']),
  verification: storedVerificationProfileSchema.nullable(),
  filterExp: z.string().min(1).max(MAX_FILTER_EXP_LENGTH).nullable(),
  createdAt: z.iso.datetime(),
  disabledAt: z.iso.datetime().nullable(),
})

export type LocalWebhookEndpoint = z.infer<typeof localWebhookEndpointSchema>
