import { z } from 'zod'
import { PNG } from 'pngjs'
import jpeg from 'jpeg-js'
import { factoryManagementToken, factoryRelay, configureBlueprint } from '../../chat-integrations/teams-factory-blueprint'
import { teamsFactoryPackage } from '../../chat-integrations/teams-factory-package'
import { factoryPackageIcons } from '../../chat-integrations/teams-factory-icons'
import { imageDimensions } from '../../utils/image-dimensions'
import { DirectoryConnectError, type AgentIdentityProvisioner, type AgentIdentityProvisioning, type DirectoryProviderInfo } from '../types'
import { microsoftClientToken, microsoftCredentialsSchema, MicrosoftHttpError, microsoftRequest } from './microsoft-api'
import { authorizeMicrosoftGraph, microsoftDelegatedGrant, microsoftDelegatedGrantSchema } from './microsoft-delegated-grant'
import { createFactoryAgent, factorySetupSchema, factoryCheckpointSchema } from './microsoft-factory-create'

const e7 = '9a18296a-025f-4e37-9ffa-30bf8d1ce775'
const frontier = '304b93a3-b1f1-427f-aa02-da21e7c7d675'
const docs = 'https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/agentic-identity/agent-factory/setup'
const admin = 'https://admin.cloud.microsoft/#/agents/all'
const skuList = z.object({ value: z.array(z.object({
  skuId: z.uuid().toLowerCase(), capabilityStatus: z.string(), consumedUnits: z.number(), prepaidUnits: z.object({ enabled: z.number() }),
})) })
const factoryPermissions = [
  'AgentIdUser.ReadWrite.IdentityParentedBy', 'LicenseAssignment.Read.All', 'AgentIdentityBlueprint.Read.All', 'AgentIdentity.Read.All',
] as const
const readSharedFilesInput = z.enum(['on', 'off']).optional()
export const factoryCredentialsSchema = microsoftCredentialsSchema.extend({
  ...factorySetupSchema.shape, ...microsoftDelegatedGrantSchema.shape, mode: z.literal('factory'), readSharedFiles: readSharedFilesInput,
})
export type FactoryCredentials = z.infer<typeof factoryCredentialsSchema>
const factoryInput = factorySetupSchema.omit({ tenantId: true }).extend({
  mode: z.literal('factory'), readSharedFiles: readSharedFilesInput, managedIdentityClientId: z.uuid().optional(), blueprintSecret: z.string().min(1).optional(),
}).refine(input => !!input.managedIdentityClientId !== !!input.blueprintSecret, 'Enter a managed identity client ID or a development blueprint secret.')

export const factoryMode: DirectoryProviderInfo = {
  id: 'factory', label: 'Agent Factory (Frontier)',
  description: 'Create searchable Agentic Users with one Microsoft 365 blueprint.',
  fields: [
    { key: 'blueprintId', label: 'Blueprint application (client) ID' },
    { key: 'domain', label: 'Verified tenant domain', placeholder: 'contoso.onmicrosoft.com' },
    { key: 'sponsorId', label: 'Directory sponsor object ID' },
    { key: 'usageLocation', label: 'License usage location', placeholder: 'US' },
    { key: 'readSharedFiles', label: 'Read files shared in Teams', checkbox: true, optional: true },
    { key: 'managedIdentityClientId', label: 'Federated managed identity client ID', optional: true },
    { key: 'blueprintSecret', label: 'Blueprint client secret (local development)', secret: true, optional: true },
  ],
  steps: [
    'In Microsoft 365 admin center, open Agents → Overview and enroll in the Agent 365 Frontier program. Check Billing → Licenses for your Microsoft 365 E7 license and available Frontier seats.',
    'In the Microsoft Entra admin center, open Entra ID → Agents → Agent blueprints → New agent blueprint. The signed-in creator is the default owner and sponsor. Keep or edit those selections, then review and create. Copy the Blueprint Application ID. For local development, open Developer settings → Credentials and add a client secret. For a hosted deployment, configure a federated managed identity.',
    'Grant the blueprint principal the delegated AgentData.ReadWrite permission on Microsoft’s Messaging Bot API. Configure that same scope as an enumerated inheritable permission so child agents can reply in Teams. To enable Read files shared in Teams, grant the blueprint principal delegated Microsoft Graph Files.Read.All and add the same scope to its enumerated inheritable permissions. This lets each agent read files already shared with it. For renaming and removal, assign Microsoft Graph AgentIdUser.ReadWrite.IdentityParentedBy as an application role on the blueprint principal itself.',
    'Register the callback URL as a Web redirect on your directory application. Sign in as an authorized factory creator. After sign-in, open the blueprint in Teams Developer Portal, select URL, and paste the messaging endpoint into Notification endpoint URL. Upload and activate the factory package in Microsoft 365.',
  ], setupLink: { label: 'Microsoft Agent Factory setup', href: docs },
}

export async function availableFactorySeats(token: string) {
  let result: z.infer<typeof skuList>
  try { result = skuList.parse(await microsoftRequest('graph', token, '/subscribedSkus?$select=skuId,capabilityStatus,consumedUnits,prepaidUnits')) }
  catch (error) {
    if (error instanceof MicrosoftHttpError && error.status === 403) throw new DirectoryConnectError('Grant the signed-in provisioning account Microsoft Graph LicenseAssignment.Read.All to check Frontier licenses.')
    throw error
  }
  const active = result.value.filter(sku => sku.capabilityStatus === 'Enabled')
  if (!active.some(sku => sku.skuId === e7 && sku.prepaidUnits.enabled > 0) || !active.some(sku => sku.skuId === frontier)) {
    throw new DirectoryConnectError('Agent Factory requires an enrolled Microsoft 365 tenant with an E7 license and a Frontier license pool. Check Agents → Overview and Billing → Licenses.')
  }
  return active.filter(sku => sku.skuId === frontier).reduce((total, sku) => total + Math.max(0, sku.prepaidUnits.enabled - sku.consumedUnits), 0)
}

async function readBlueprint(token: string, blueprintId: string) {
  try { return await microsoftRequest('graph', token, "/applications(appId='" + blueprintId + "')/microsoft.graph.agentIdentityBlueprint?$select=appId") }
  catch (error) {
    if (error instanceof MicrosoftHttpError && error.status === 403) throw new DirectoryConnectError('Grant the signed-in provisioning account Microsoft Graph AgentIdentityBlueprint.Read.All to verify this blueprint.')
    if (error instanceof MicrosoftHttpError && error.status === 404) throw new DirectoryConnectError('No Agent Factory blueprint with that application ID was found in this directory.')
    throw error
  }
}

const authorizationContext = z.object({
  mode: z.literal('factory'), client: microsoftCredentialsSchema, settings: factoryInput, verifier: z.string().min(43),
})

export const factoryAuthorization: NonNullable<AgentIdentityProvisioning<FactoryCredentials>['authorization']> = {
  async authorize(input, directory, redirect) {
    const client = microsoftCredentialsSchema.parse(directory.credentials)
    if (client.tenantId !== directory.tenantId) throw new DirectoryConnectError('This application belongs to another directory.')
    const settings = factoryInput.parse(input)
    const { url, verifier } = authorizeMicrosoftGraph(client, factoryPermissions, redirect)
    return { url, context: authorizationContext.parse({ mode: 'factory', client, settings, verifier }) }
  },
  async complete(input, code, redirect) {
    const { client, settings, verifier } = authorizationContext.parse(input)
    const grant = await microsoftDelegatedGrant(client, factoryPermissions, {
      grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect,
    })
    const credentials = factoryCredentialsSchema.parse({ ...client, ...settings, ...grant })
    await verifyFactory(credentials, settings)
    return credentials
  },
}

export async function renewFactory(credentials: FactoryCredentials): Promise<FactoryCredentials> {
  const grant = await microsoftDelegatedGrant(credentials, factoryPermissions,
    { grant_type: 'refresh_token', refresh_token: credentials.refreshToken }, credentials.refreshToken)
  return { ...credentials, ...grant }
}

async function verifyFactory(credentials: FactoryCredentials, settings: z.infer<typeof factoryInput>) {
  const token = credentials.accessToken
  await availableFactorySeats(token)
  // The appId is the blueprint's public identifier. The tenant domain and sponsor must belong to this directory.
  const directoryToken = await microsoftClientToken(credentials)
  const [blueprint, organization, sponsor] = await Promise.all([
    readBlueprint(token, credentials.blueprintId),
    microsoftRequest('graph', directoryToken, '/organization?$select=verifiedDomains'),
    microsoftRequest('graph', directoryToken, '/users/' + settings.sponsorId + '?$select=id,accountEnabled,userType'),
  ])
  if (z.object({ appId: z.uuid().toLowerCase() }).parse(blueprint).appId !== credentials.blueprintId ||
    !z.object({ value: z.array(z.object({ verifiedDomains: z.array(z.object({ name: z.string().toLowerCase() })) })) }).parse(organization).value
      .some(org => org.verifiedDomains.some(domain => domain.name === credentials.domain)) ||
    !z.object({ id: z.literal(settings.sponsorId), accountEnabled: z.literal(true), userType: z.literal('Member') }).safeParse(sponsor).success) {
    throw new DirectoryConnectError('Check the blueprint, verified domain and active member sponsor in this tenant.')
  }
  await configureBlueprint(credentials, settings.managedIdentityClientId
    ? { managedIdentityClientId: settings.managedIdentityClientId } : { clientSecret: settings.blueprintSecret! }, settings.readSharedFiles === 'on')
}

async function setAvatar(token: string, userId: string, icon?: Uint8Array) {
  if (!icon) return false
  const bytes = Buffer.from(icon)
  const dimensions = imageDimensions(bytes)
  if (!dimensions || dimensions.width !== dimensions.height || dimensions.width > 512 || bytes.length > 1_048_576) return false
  try {
    const data = jpeg.encode(PNG.sync.read(bytes), 90).data
    await microsoftRequest('graph', token, '/users/' + userId + '/photo/$value', {
      method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: new Uint8Array(data),
    })
    return true
  } catch (error) {
    if (error instanceof MicrosoftHttpError && [400, 403, 404].includes(error.status)) return false
    throw error
  }
}

export function factoryProvisioner(credentials: FactoryCredentials): AgentIdentityProvisioner {
  return {
    async details() {
      return { mode: 'factory', fieldValues: { readSharedFiles: credentials.readSharedFiles ?? 'off' }, packageName: 'gamut-agent-factory.zip', values: [
        { label: 'Read files shared in Teams', value: credentials.readSharedFiles === 'on' ? 'On' : 'Off' },
        { label: 'Blueprint messaging endpoint', value: (await factoryRelay(credentials)).url },
      ], links: [
        { label: 'Set the blueprint messaging endpoint', href: 'https://dev.teams.microsoft.com/tools/agent-blueprint/' + credentials.blueprintId + '/configuration' },
        { label: 'Upload the package and activate the factory for your authorized creators', href: admin },
      ] }
    },
    downloadPackage: () => teamsFactoryPackage(credentials.blueprintId, factoryPackageIcons),
    sharedRelay: () => factoryRelay(credentials),
    async createApp({ name, operation, icon, webhookUrl }) {
      if (!operation) throw new DirectoryConnectError('Agent Factory requires a saved provisioning operation.')
      if (webhookUrl !== (await factoryRelay(credentials)).url) throw new DirectoryConnectError('Resume this operation with its original blueprint callback.')
      const token = credentials.accessToken
      if (!Object.keys(operation.record).length && await availableFactorySeats(token) === 0) throw new DirectoryConnectError('All Frontier licenses have been assigned. Free a seat or add licenses before creating another agent.')
      const app = await createFactoryAgent(credentials, name, token, operation)
      const { identity } = app
      return { app, config: { factory: identity, tenantId: identity.tenantId, appId: identity.agentClientId, deliveryMode: 'https' },
        installMode: 'external', publicationStatus: 'published', workloadStatus: 'onboarding', settingsUrl: admin,
        installUrl: 'https://teams.microsoft.com/l/chat/0/0?' + new URLSearchParams({ users: app.upn, tenantId: identity.tenantId }),
        iconSet: !!icon && await setAvatar(await microsoftClientToken(credentials), identity.agentUserId, icon),
      }
    },
    async completeInstall() { throw new DirectoryConnectError('Teams onboards this Agentic User automatically.') },
    async updateApp(raw, input) {
      const record = factoryCheckpointSchema.parse(raw)
      if (!record.identity || record.tenantId !== credentials.tenantId) throw new DirectoryConnectError('The Agentic User has not finished provisioning in this tenant.')
      if (input.name) {
        try {
          await microsoftRequest('graph', await factoryManagementToken(record), '/users/microsoft.graph.agentUser/' + record.identity.agentUserId, {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ '@odata.type': '#microsoft.graph.agentUser', displayName: input.name }),
          })
        } catch (error) {
          if (error instanceof MicrosoftHttpError && error.status === 403) throw new DirectoryConnectError('Microsoft denied the blueprint permission to rename its Agentic User. Grant AgentIdUser.ReadWrite.IdentityParentedBy as an application role on the blueprint principal, or manage the instance in Microsoft 365 admin center.')
          throw error
        }
      }
      if (input.icon && !await setAvatar(await microsoftClientToken(credentials), record.identity.agentUserId, input.icon)) {
        throw new DirectoryConnectError('Microsoft could not update the Agentic User’s photo. Check profile-photo permissions and Teams onboarding.')
      }
      return { app: { ...record, displayName: input.name || record.displayName }, ...(input.icon && { iconSet: true }) }
    },
    async deleteApp(raw) {
      const record = factoryCheckpointSchema.parse(raw)
      if (!record.identity || record.tenantId !== credentials.tenantId) throw new DirectoryConnectError('Check the outstanding Agentic User in the Microsoft 365 admin center.')
      // The blueprint can retire its own Agentic User. An Entra administrator separately manages the underlying principal.
      try {
        await microsoftRequest('graph', await factoryManagementToken(record), '/users/microsoft.graph.agentUser/' + record.identity.agentUserId, { method: 'DELETE' })
      } catch (error) {
        if (error instanceof MicrosoftHttpError && error.status === 403) throw new DirectoryConnectError('Microsoft denied the blueprint permission to remove its Agentic User. Grant AgentIdUser.ReadWrite.IdentityParentedBy as an application role on the blueprint principal, or retire the instance in Microsoft 365 admin center.')
        if (!(error instanceof MicrosoftHttpError) || error.status !== 404) throw error
      }
    },
  }
}
