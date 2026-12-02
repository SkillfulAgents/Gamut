import type { z } from 'zod'
import { DirectoryConnectError, type AgentIdentityProvisioning } from '../types'
import {
  microsoftAuthorizationSchema, microsoftProvisioningCredentialsSchema, microsoftResourceGroupSchema,
  type MicrosoftProvisioningCredentials,
} from './microsoft-provisioning-schema'
import { microsoftCredentialsSchema } from './microsoft-api'
import { authorizeMicrosoftGraph, microsoftDelegatedGrant } from './microsoft-delegated-grant'

function permissions(mode: 'direct' | 'review') { return [mode === 'direct' ? 'AppCatalog.ReadWrite.All' : 'AppCatalog.Submit'] }

type Client = z.infer<typeof microsoftCredentialsSchema> & z.infer<typeof microsoftResourceGroupSchema>
async function catalogGrant(client: Client, grant: Record<string, string>, previousRefresh?: string): Promise<MicrosoftProvisioningCredentials> {
  const delegated = await microsoftDelegatedGrant(client, permissions(client.publicationMode), grant, previousRefresh)
  return microsoftProvisioningCredentialsSchema.parse({ ...client, ...delegated })
}

export const microsoftCatalogAuthorization: NonNullable<AgentIdentityProvisioning<MicrosoftProvisioningCredentials>['authorization']> = {
  async authorize(input, directory, redirectUrl) {
    const client = microsoftCredentialsSchema.parse(directory.credentials)
    if (client.tenantId !== directory.tenantId) throw new DirectoryConnectError('The directory and the Entra application belong to different tenants.')
    const settings = microsoftResourceGroupSchema.parse(input)
    const { url, verifier } = authorizeMicrosoftGraph(client, permissions(settings.publicationMode), redirectUrl)
    return { url, context: microsoftAuthorizationSchema.parse({ ...client, ...settings, verifier }) }
  },
  async complete(input, code, redirectUrl) {
    const context = microsoftAuthorizationSchema.parse(input)
    return catalogGrant(context, {
      grant_type: 'authorization_code', code, code_verifier: context.verifier, redirect_uri: redirectUrl,
    })
  },
}

export function rotateMicrosoftCatalogGrant(credentials: MicrosoftProvisioningCredentials) {
  return catalogGrant(credentials, { grant_type: 'refresh_token', refresh_token: credentials.refreshToken }, credentials.refreshToken)
}
