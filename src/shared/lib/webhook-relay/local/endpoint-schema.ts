import { z } from 'zod'
import { MAX_FILTER_EXP_LENGTH } from './filter'

/** Endpoint ids, as the platform mints them: the unguessable id is the URL's only credential. */
export const LOCAL_ENDPOINT_ID = /^whep_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const MAX_ENDPOINT_NAME_LENGTH = 200
const GUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

/** A profile as the verification engine validated it; only validated profiles are stored. */
const storedHmacProfileSchema = z.strictObject({
  algorithm: z.enum(['hmac-sha256', 'hmac-sha1']),
  encoding: z.enum(['hex', 'base64']),
  header: z.string().min(1),
  prefix: z.string().optional(),
  template: z.string().min(1),
  timestamp_header: z.string().optional(),
  webhook_id_header: z.string().optional(),
  tolerance_secs: z.number().positive().optional(),
  secret: z.string().min(1),
  secret_encoding: z.enum(['utf8', 'base64']).optional(),
})

const storedTeamsProfileSchema = z.strictObject({
  algorithm: z.literal('microsoft-teams'),
  app_id: z.string().regex(GUID),
  tenant_id: z.string().regex(GUID),
})

export const storedVerificationProfileSchema = z.union([storedHmacProfileSchema, storedTeamsProfileSchema])
export type StoredVerificationProfile = z.infer<typeof storedVerificationProfileSchema>

/**
 * One endpoint the local relay receives webhooks at, as kept in the app
 * database (`app_records`, key `webhook-relay-endpoint:<id>`). The signing
 * secret is kept here and never leaves the relay: endpoints are returned with
 * `verification.has_secret` instead.
 */
export const localWebhookEndpointSchema = z.object({
  id: z.string().regex(LOCAL_ENDPOINT_ID),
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
