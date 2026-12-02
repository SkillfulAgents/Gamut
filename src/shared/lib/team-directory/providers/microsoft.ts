import { createRemoteJWKSet, jwtVerify } from 'jose'
import { z } from 'zod'
import { TeamsApi, TeamsRequestError } from '@shared/lib/chat-integrations/teams-api'
import { DirectoryConnectError, type DirectoryMessage, type DirectoryUser, type TeamDirectoryProvider } from '../types'
import { microsoftClientToken, microsoftCredentialsSchema, MicrosoftHttpError, microsoftRequest, microsoftTokenRequest } from './microsoft-api'
import { microsoftAppProvisioning } from './microsoft-provisioning'

const providerId = 'microsoft'
const guid = microsoftCredentialsSchema.shape.clientId
const credentialsSchema = microsoftCredentialsSchema.extend({
  notifierCatalogId: z.union([guid, z.literal('')]).optional(),
})
type Credentials = z.infer<typeof credentialsSchema>
const userSchema = z.object({
  '@odata.type': z.string().optional(),
  id: guid, displayName: z.string().nullish(), userPrincipalName: z.string().nullish(),
  userType: z.string().nullish(), accountEnabled: z.boolean().nullish(),
})
const pageSchema = z.object({ value: z.array(userSchema), '@odata.nextLink': z.string().optional() })
// eslint-disable-next-line local-rules/no-unhandled-throwing-builtins -- Fixed Microsoft identity platform JWKS URL.
const microsoftKeys = createRemoteJWKSet(new URL('https://login.microsoftonline.com/common/discovery/v2.0/keys'))

function rosterPage(size: number): string {
  return `/users?$select=id,displayName,userPrincipalName,userType,accountEnabled&$top=${size}`
}

async function listUsers(credentials: Credentials): Promise<DirectoryUser[]> {
  const token = await microsoftClientToken(credentials)
  const users: DirectoryUser[] = []
  let path: string | undefined = rosterPage(250)
  const visited = new Set<string>()
  while (path && users.length < 5000) {
    if (visited.has(path)) throw new Error('Microsoft repeated a directory page.')
    visited.add(path)
    const page = pageSchema.parse(await microsoftRequest('graph', token, path))
    for (const person of page.value) {
      // Entra assigns a member's UPN in a verified tenant domain. Their editable contact email does not establish identity.
      const email = person.userPrincipalName?.trim()
      if (person.accountEnabled !== true || person.userType !== 'Member' || !email || /#EXT#@/i.test(email)
        || (person['@odata.type'] && person['@odata.type'] !== '#microsoft.graph.user') || !z.email().safeParse(email).success) continue
      users.push({ provider: providerId, tenantId: credentials.tenantId, remoteId: person.id,
        name: person.displayName || email, email, emailVerified: true })
    }
    path = undefined
    if (page['@odata.nextLink']) {
      const next = URL.parse(page['@odata.nextLink'])
      if (!next || next.origin !== 'https://graph.microsoft.com' || next.pathname !== '/v1.0/users'
        || next.username || next.password || next.hash) throw new Error('Microsoft returned an invalid directory page.')
      path = `/users${next.search}`
    }
  }
  return users.slice(0, 5000)
}

async function personalChat(api: TeamsApi, credentials: Credentials, remoteId: string) {
  try {
    return await api.openPersonalChat(remoteId)
  } catch (error) {
    if (!(error instanceof TeamsRequestError) || error.status !== 403 || !credentials.notifierCatalogId) throw error
  }
  // A bot needs a personal installation before Teams accepts an Entra object ID as a DM recipient.
  const token = await microsoftClientToken(credentials)
  try {
    await microsoftRequest('graph', token, `/users/${remoteId}/teamwork/installedApps`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        'teamsApp@odata.bind': `https://graph.microsoft.com/v1.0/appCatalogs/teamsApps/${credentials.notifierCatalogId}`,
      }) })
  } catch (error) {
    if (!(error instanceof MicrosoftHttpError) || error.status !== 409) throw error
  }
  // Graph may acknowledge the install before the connector sees it. Opening a personal chat is idempotent.
  for (const delayMs of [500, 1500, 3000]) {
    try {
      return await api.openPersonalChat(remoteId)
    } catch (error) {
      if (!(error instanceof TeamsRequestError) || error.status !== 403) throw error
      await new Promise<void>(resolve => setTimeout(resolve, delayMs))
    }
  }
  return api.openPersonalChat(remoteId)
}

async function notifyUser(api: TeamsApi, credentials: Credentials, user: DirectoryUser, message: DirectoryMessage): Promise<void> {
  if (user.provider !== providerId || user.tenantId !== credentials.tenantId) throw new DirectoryConnectError('The invite belongs to another directory.')
  try {
    const { serviceUrl, conversationId } = await personalChat(api, credentials, guid.parse(user.remoteId))
    const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
    const text = [escape(message.headline), ...(message.quote ? [`<blockquote>${escape(message.quote)}</blockquote>`] : []),
      `<a href="${escape(message.link.url)}">${escape(message.link.label)}</a>`].join('<br>')
    await api.sendActivity(serviceUrl, conversationId, { type: 'message', textFormat: 'xml', text })
  } catch (error) {
    if (error instanceof MicrosoftHttpError || error instanceof TeamsRequestError) {
      if (error.status === 403) {
        throw new DirectoryConnectError('The invitation is pending. Install or unblock the directory app in the recipient’s personal Teams apps, or copy their invitation link from Settings → Users.')
      }
      if (error.status === 400 || error.status === 404) {
        throw new DirectoryConnectError('The invitation is pending. Check that the recipient still has a Teams account and that the directory app is published. You can copy their invitation link from Settings → Users.')
      }
    }
    throw error
  }
}

export const microsoftDirectoryProvider: TeamDirectoryProvider<Credentials> = {
  requiresInviteIdentity: true,
  provisioning: microsoftAppProvisioning,
  info: {
    id: providerId, label: 'Microsoft 365',
    description: 'Find people in your Microsoft 365 directory when sharing an agent or mentioning a teammate.',
    fields: [
      { key: 'tenantId', label: 'Directory (tenant) ID' },
      { key: 'clientId', label: 'Application (client) ID' },
      { key: 'clientSecret', label: 'Client secret value', secret: true },
      { key: 'notifierCatalogId', label: 'Teams directory app catalog ID (optional)', optional: true },
    ],
    steps: [
      'Register a single-tenant web application in Microsoft Entra. Add your Gamut URL followed by /api/team-directories/invites/callback as a Web redirect URI so invitees can verify their work account.',
      'Under API permissions, grant admin consent to Microsoft Graph’s User.Read.All application permission. Under Certificates & secrets, create a client secret and copy its value.',
      'For Teams invitations, publish a personal Teams bot using this app registration. Enter the catalog ID returned by Microsoft Graph when you publish. Install it for recipients or grant TeamsAppInstallation.ReadWriteSelfForUser.All and set webApplicationInfo in its manifest to allow automatic installation.',
    ],
    setupLink: { label: 'Open app registrations in Microsoft Entra', href: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade' },
  },
  credentialsSchema,
  invitationMessages: ({ notifierCatalogId }) => notifierCatalogId
    ? { enabled: true, description: 'Invitations use the Teams directory app. Recipients must be able to install or receive it.' }
    : { enabled: false, description: 'Add a Teams directory app to send invitation messages.' },
  async verify(credentials) {
    try {
      const token = await microsoftClientToken(credentials)
      const page = pageSchema.parse(await microsoftRequest('graph', token, rosterPage(1)))
      const domain = page.value.find(person => person.userType === 'Member')?.userPrincipalName?.split('@')[1]
      // Saving a working people directory must also succeed when Teams delivery is disabled by tenant policy.
      return { tenantId: credentials.tenantId, tenantName: domain || credentials.tenantId,
        notices: credentials.notifierCatalogId ? [] : ['People search is connected. Add a Teams directory app to send invitation messages.'] }
    } catch (error) {
      if (error instanceof MicrosoftHttpError && error.status === 403) {
        throw new DirectoryConnectError('Grant the directory app the Microsoft Graph User.Read.All application permission and admin consent, then reconnect.')
      }
      throw new DirectoryConnectError('Microsoft could not verify the directory app. Check the tenant ID, client ID and client secret value.')
    }
  },
  open({ credentials, tenantId }) {
    if (tenantId !== credentials.tenantId) throw new DirectoryConnectError('These credentials belong to another Microsoft directory.')
    const api = new TeamsApi({ ...credentials, appId: credentials.clientId })
    return {
      listUsers: () => listUsers(credentials),
      ...(credentials.notifierCatalogId ? { notifyUser: (user: DirectoryUser, message: DirectoryMessage) => notifyUser(api, credentials, user, message) } : {}),
      inviteIdentity: {
        authorizationUrl({ redirectUrl, state, challenge, email }) {
          const query = new URLSearchParams({
            response_type: 'code', scope: 'openid profile', client_id: credentials.clientId,
            redirect_uri: redirectUrl, response_mode: 'query', state, nonce: state,
            code_challenge: challenge, code_challenge_method: 'S256', login_hint: email,
          })
          return `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize?${query}`
        },
        async verify({ redirectUrl, state, verifier, code }) {
          const tokens = z.object({ id_token: z.string().min(1) }).parse(await microsoftTokenRequest(tenantId, new URLSearchParams({
            grant_type: 'authorization_code', client_id: credentials.clientId, client_secret: credentials.clientSecret,
            code_verifier: verifier, code, redirect_uri: redirectUrl,
          })))
          const { payload } = await jwtVerify(tokens.id_token, microsoftKeys, {
            algorithms: ['RS256'], issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`, audience: credentials.clientId,
            requiredClaims: ['exp', 'iat', 'sub', 'tid', 'oid', 'nonce'],
          })
          const identity = z.object({ tid: z.literal(tenantId), oid: guid, nonce: z.literal(state) }).parse(payload)
          return { tenantId: identity.tid, remoteId: identity.oid }
        },
      },
    }
  },
}
