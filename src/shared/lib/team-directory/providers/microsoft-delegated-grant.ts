import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { DirectoryConnectError, ProvisioningCredentialsError } from '../types'
import { MicrosoftHttpError, microsoftTokenRequest, type MicrosoftCredentials } from './microsoft-api'

export const microsoftDelegatedGrantSchema = z.object({
  accessToken: z.string().min(1), refreshToken: z.string().min(1), expiresAt: z.number(),
})
export type MicrosoftDelegatedGrant = z.infer<typeof microsoftDelegatedGrantSchema>

function scope(permissions: readonly string[]) {
  return ['offline_access', ...permissions.map(permission => 'https://graph.microsoft.com/' + permission)].join(' ')
}

export function authorizeMicrosoftGraph(client: MicrosoftCredentials, permissions: readonly string[], redirect: string) {
  const verifier = randomBytes(48).toString('base64url')
  const params = new URLSearchParams({
    client_id: client.clientId, response_type: 'code', redirect_uri: redirect, scope: scope(permissions),
    response_mode: 'query', code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  })
  return { verifier, url: 'https://login.microsoftonline.com/' + client.tenantId + '/oauth2/v2.0/authorize?' + params }
}

export async function microsoftDelegatedGrant(client: MicrosoftCredentials, permissions: readonly string[],
  grant: Record<string, string>, previousRefresh?: string): Promise<MicrosoftDelegatedGrant> {
  let response: unknown
  try {
    response = await microsoftTokenRequest(client.tenantId, new URLSearchParams({
      client_id: client.clientId, client_secret: client.clientSecret, scope: scope(permissions), ...grant,
    }))
  } catch (error) {
    if (!(error instanceof MicrosoftHttpError)) throw error
    if (['invalid_grant', 'interaction_required', 'invalid_client', 'consent_required', 'unauthorized_client'].includes(error.code)) {
      throw new ProvisioningCredentialsError('Microsoft requires a new sign-in. Reconnect Agent apps in Settings → Team Directory.')
    }
    throw new DirectoryConnectError('Microsoft could not authorize Agent apps (' + error.code + ').')
  }
  const tokens = z.object({
    access_token: z.string().min(1), refresh_token: z.string().optional(), scope: z.string(), expires_in: z.number().positive(),
  }).parse(response)
  const granted = tokens.scope.split(/\s+/).map(item => item.replace('https://graph.microsoft.com/', ''))
  const missing = permissions.filter(permission => !granted.includes(permission))
  if (missing.length) throw new ProvisioningCredentialsError('Reconnect Agent apps and grant Microsoft Graph ' + missing.join(', ') + '.')
  const refreshToken = tokens.refresh_token ?? previousRefresh
  if (!refreshToken) throw new ProvisioningCredentialsError('Reconnect Agent apps and allow continued access.')
  return { accessToken: tokens.access_token, refreshToken, expiresAt: Date.now() + tokens.expires_in * 1000 }
}
