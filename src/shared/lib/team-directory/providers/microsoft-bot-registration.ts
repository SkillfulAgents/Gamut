import { createHash } from 'node:crypto'
import { z } from 'zod'
import { MicrosoftHttpError, microsoftRequest } from './microsoft-api'
import type { MicrosoftAppRecord } from './microsoft-provisioning-schema'

type BotLocation = Pick<MicrosoftAppRecord, 'subscriptionId' | 'resourceGroup' | 'resourceName'>
const apiVersion = '?api-version=2022-09-15'
const application = z.object({ id: z.uuid(), appId: z.uuid() })

export function resourceGroupPath(location: Pick<BotLocation, 'subscriptionId' | 'resourceGroup'>): string {
  return '/subscriptions/' + location.subscriptionId + '/resourceGroups/' + encodeURIComponent(location.resourceGroup)
}
export function botResourcePath(location: BotLocation): string {
  return resourceGroupPath(location) + '/providers/Microsoft.BotService/botServices/' + location.resourceName
}
export function botResourceName(operationId: string) {
  // Names are global in Azure. The same provision operation always addresses the same bot and Entra app.
  return 'gamut-' + createHash('sha256').update(operationId).digest('hex').slice(0, 32)
}

function jsonRequest(method: string, body: unknown, headers: Record<string, string> = {}): RequestInit {
  return { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }
}

export async function findApplication(token: string, resourceName: string) {
  try {
    return application.parse(await microsoftRequest('graph', token, "/applications(uniqueName='" + resourceName + "')?$select=id,appId"))
  } catch (error) {
    if (error instanceof MicrosoftHttpError && error.status === 404) return undefined
    throw error
  }
}

export async function ensureApplication(token: string, resourceName: string, displayName: string) {
  const path = "/applications(uniqueName='" + resourceName + "')"
  const body = await microsoftRequest('graph', token, path, jsonRequest('PATCH', {
    displayName, signInAudience: 'AzureADMyOrg',
  }, { Prefer: 'create-if-missing' }))
  return application.parse(body ?? await microsoftRequest('graph', token, path + '?$select=id,appId'))
}

export async function ensureServicePrincipal(token: string, appId: string, displayName: string) {
  // Graph application upsert doesn't create a service principal, unlike the Entra portal.
  const path = "/servicePrincipals(appId='" + appId + "')"
  await microsoftRequest('graph', token, path, jsonRequest('PATCH', { displayName }, { Prefer: 'create-if-missing' }))
}

export async function createBotPassword(token: string, objectId: string, operationId: string) {
  const path = '/applications/' + objectId
  const displayName = 'Gamut ' + operationId
  // addPassword returns its value only once. If the response or its checkpoint was lost, remove
  // ONLY our orphaned keys for this unfinished operation, then issue one we can actually use.
  const keys = z.object({ passwordCredentials: z.array(z.object({ keyId: z.uuid(), displayName: z.string().nullable() })) })
    .parse(await microsoftRequest('graph', token, path + '?$select=passwordCredentials'))
  for (const key of keys.passwordCredentials.filter(item => item.displayName === displayName)) {
    await microsoftRequest('graph', token, path + '/removePassword', jsonRequest('POST', { keyId: key.keyId }))
  }
  const password = await microsoftRequest('graph', token, path + '/addPassword', jsonRequest('POST', { passwordCredential: { displayName } }))
  return z.object({ secretText: z.string().min(1) }).parse(password).secretText
}

export async function registerBot(token: string, location: BotLocation, identity: { appId: string; tenantId: string; name: string; webhookUrl: string }) {
  const path = botResourcePath(location)
  await microsoftRequest('arm', token, path + apiVersion, jsonRequest('PUT', {
    location: 'global', kind: 'azurebot', sku: { name: 'F0' },
    properties: {
      displayName: identity.name, endpoint: identity.webhookUrl,
      msaAppType: 'SingleTenant', msaAppId: identity.appId, msaAppTenantId: identity.tenantId,
    },
  }))
  await microsoftRequest('arm', token, path + '/channels/MsTeamsChannel' + apiVersion, jsonRequest('PUT', {
    location: 'global', properties: { channelName: 'MsTeamsChannel', properties: { isEnabled: true, acceptedTerms: true } },
  }))
}

export async function renameBot(armToken: string, graphToken: string, app: MicrosoftAppRecord, displayName: string) {
  // The Teams app catalog and the Bot Framework chat profile each have their own display name.
  await microsoftRequest('graph', graphToken, '/applications/' + app.objectId, jsonRequest('PATCH', { displayName }))
  await microsoftRequest('arm', armToken, botResourcePath(app) + apiVersion, jsonRequest('PATCH', { properties: { displayName } }))
}

/** Azure deletes the bot's channels; Entra deletes its corresponding home-tenant service principal. */
export async function deleteRegistration(armToken: string, graphToken: string, app: BotLocation & { objectId: string }) {
  const results = await Promise.allSettled([
    microsoftRequest('arm', armToken, botResourcePath(app) + apiVersion, { method: 'DELETE' }),
    microsoftRequest('graph', graphToken, '/applications/' + app.objectId, { method: 'DELETE' }),
  ])
  for (const result of results) {
    if (result.status === 'rejected' && !(result.reason instanceof MicrosoftHttpError && result.reason.status === 404)) throw result.reason
  }
}
