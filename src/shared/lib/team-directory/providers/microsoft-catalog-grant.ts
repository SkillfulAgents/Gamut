import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import {
  DirectoryConnectError, ProvisioningCredentialsError, type AgentIdentityProvisioning,
} from '../types'
import {
  microsoftAuthorizationSchema, microsoftProvisioningCredentialsSchema, microsoftResourceGroupSchema,
  type MicrosoftProvisioningCredentials,
} from './microsoft-provisioning-schema'
import { MicrosoftHttpError, microsoftCredentialsSchema, microsoftTokenRequest } from './microsoft-api'

function permission(mode: 'direct' | 'review') { return mode === 'direct' ? 'AppCatalog.ReadWrite.All' : 'AppCatalog.Submit' }
function scope(mode: 'direct' | 'review') { return 'offline_access https://graph.microsoft.com/' + permission(mode) }

type Client = z.infer<typeof microsoftCredentialsSchema> & z.infer<typeof microsoftResourceGroupSchema>
async function catalogGrant(client: Client, grant: Record<string, string>, previousRefresh?: string): Promise<MicrosoftProvisioningCredentials> {
  let result: unknown
  try {
    result = await microsoftTokenRequest(client.tenantId, new URLSearchParams({
      client_id: client.clientId, client_secret: client.clientSecret, scope: scope(client.publicationMode), ...grant,
    }))
  } catch (error) {
    if (!(error instanceof MicrosoftHttpError)) throw error
    if (['invalid_grant', 'interaction_required', 'invalid_client', 'consent_required', 'unauthorized_client'].includes(error.code)) {
      throw new ProvisioningCredentialsError('Microsoft requires a new sign-in. Reconnect Agent apps in Settings → Team Directory.')
    }
    throw new DirectoryConnectError('Microsoft could not renew catalog access (' + error.code + '). Try again.')
  }
  const tokens = z.object({
    access_token: z.string(), refresh_token: z.string().optional(), scope: z.string(), expires_in: z.number().positive(),
  }).parse(result)
  const scopes = tokens.scope.split(/\s+/).map(item => item.replace('https://graph.microsoft.com/', ''))
  if (!scopes.includes(permission(client.publicationMode))) {
    throw new ProvisioningCredentialsError('Reconnect Agent apps and grant Microsoft Graph ' + permission(client.publicationMode) + '.')
  }
  const refreshToken = tokens.refresh_token ?? previousRefresh
  if (!refreshToken) throw new ProvisioningCredentialsError('Reconnect Agent apps and allow continued access to the Teams app catalog.')
  return microsoftProvisioningCredentialsSchema.parse({
    ...client, accessToken: tokens.access_token, refreshToken, expiresAt: Date.now() + tokens.expires_in * 1000,
  })
}

export const microsoftCatalogAuthorization: NonNullable<AgentIdentityProvisioning<MicrosoftProvisioningCredentials>['authorization']> = {
  async authorize(input, directory, redirectUrl) {
    const client = microsoftCredentialsSchema.parse(directory.credentials)
    if (client.tenantId !== directory.tenantId) throw new DirectoryConnectError('The directory and the Entra application belong to different tenants.')
    const settings = microsoftResourceGroupSchema.parse(input)
    const verifier = randomBytes(48).toString('base64url')
    const context = microsoftAuthorizationSchema.parse({ ...client, ...settings, verifier })
    const params = new URLSearchParams({
      client_id: client.clientId, response_type: 'code', redirect_uri: redirectUrl, scope: scope(settings.publicationMode),
      response_mode: 'query', code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    })
    return { url: 'https://login.microsoftonline.com/' + client.tenantId + '/oauth2/v2.0/authorize?' + params, context }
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
