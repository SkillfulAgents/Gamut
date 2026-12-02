import { z } from 'zod'
import { INTEGRATION_TRANSPORTS } from './transport'

export const integrationSetupQuerySchema = z.object({ name: z.string().trim().min(1).max(80).optional() })
export const integrationSetupMetadataSchema = z.object({
  /** How the provider can receive events; the host fills this in. */
  transports: z.array(z.enum(INTEGRATION_TRANSPORTS)).optional(),
  agentUserEmails: z.array(z.string().email()).optional(),
  emailDomain: z.string().min(1).optional(),
  creationUrl: z.string().url().optional(),
  redirectUri: z.string().url().optional(),
  /** A connected team directory can create this installation's app; the host fills this in. */
  provisioning: z.object({ directoryId: z.string(), workspace: z.string(), pendingRequestId: z.uuid().optional(), needsReconnect: z.boolean().optional() }).optional(),
})
export type IntegrationSetupMetadata = z.infer<typeof integrationSetupMetadataSchema>

export const provisionRequestSchema = z.object({
  requestId: z.uuid().optional(),
  directoryId: z.string().min(1),
  /** What the app shows of its agent. */
  name: z.string().trim().min(1).max(80),
  description: z.string().max(4000).optional(),
  backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  /** The agent's avatar as a square PNG, base64. */
  icon: z.string().max(4_000_000).optional(),
  outlineIcon: z.string().max(4_000_000).optional(),
})
export type ProvisionRequest = z.infer<typeof provisionRequestSchema>
