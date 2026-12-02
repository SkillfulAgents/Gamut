import { z } from 'zod'
import { teamsPackageVersionSchema } from '@shared/lib/chat-integrations/teams-manifest'
import { microsoftCredentialsSchema } from './microsoft-api'

const id = z.uuid().toLowerCase()
/** Azure resources use application credentials. Only catalog publication needs a delegated grant. */
export const microsoftResourceGroupSchema = z.object({
  subscriptionId: id,
  resourceGroup: z.string().trim().min(1).max(90).regex(/^[\w().-]+$/).refine(value => !value.endsWith('.')),
  publicationMode: z.preprocess(value => value === '' ? undefined : value, z.enum(['direct', 'review']).default('direct')),
})
export const microsoftProvisioningCredentialsSchema = microsoftCredentialsSchema.extend({
  ...microsoftResourceGroupSchema.shape,
  refreshToken: z.string().min(1),
  accessToken: z.string().min(1),
  expiresAt: z.number(),
})
export type MicrosoftProvisioningCredentials = z.infer<typeof microsoftProvisioningCredentialsSchema>

export const microsoftAuthorizationSchema = microsoftCredentialsSchema.extend({
  ...microsoftResourceGroupSchema.shape,
  verifier: z.string().min(43),
})
export const catalogStateSchema = z.enum(['submitted', 'published', 'rejected'])
export type CatalogState = z.infer<typeof catalogStateSchema>

export const microsoftAppRecordSchema = z.object({
  kind: z.literal('traditional'),
  tenantId: id,
  appId: id,
  objectId: id,
  subscriptionId: id,
  resourceGroup: microsoftResourceGroupSchema.shape.resourceGroup,
  resourceName: z.string().regex(/^gamut-[a-f0-9]{32}$/),
  catalogId: id,
  /** Microsoft-issued revision identifiers for a submission still awaiting catalog review. */
  submittedCatalogId: id.optional(),
  submittedDefinitionId: z.string().min(1).optional(),
  submittedDefinitionETag: z.string().min(1).optional(),
  name: z.string(),
  description: z.string().optional(),
  colorIcon: z.string(),
  outlineIcon: z.string(),
  version: teamsPackageVersionSchema,
})
export type MicrosoftAppRecord = z.infer<typeof microsoftAppRecordSchema>
/** Stored sealed with the host's provisioning operation until it can commit the installation. */
export const microsoftCheckpointSchema = microsoftAppRecordSchema.partial().extend({
  clientSecret: z.string().min(1).optional(),
  publicationMode: z.enum(['direct', 'review']).optional(),
  publicationStatus: catalogStateSchema.optional(),
})
