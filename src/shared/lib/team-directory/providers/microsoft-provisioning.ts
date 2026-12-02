import { imageDimensions } from '@shared/lib/utils/image-dimensions'
import { microsoftClientToken, MicrosoftHttpError, microsoftRequest } from './microsoft-api'
import {
  botResourceName, botResourcePath, createBotPassword, deleteRegistration, ensureApplication, ensureServicePrincipal,
  findApplication, registerBot, renameBot, resourceGroupPath,
} from './microsoft-bot-registration'
import { deleteCatalogApp, ensureCatalogApp, findCatalogApp, publicationState, updateCatalogApp } from './microsoft-catalog'
import { microsoftCatalogAuthorization, rotateMicrosoftCatalogGrant } from './microsoft-catalog-grant'
import {
  microsoftAppRecordSchema, microsoftCheckpointSchema, microsoftProvisioningCredentialsSchema, type CatalogState, type MicrosoftAppRecord, type MicrosoftProvisioningCredentials,
} from './microsoft-provisioning-schema'
import { DirectoryConnectError, type AgentIdentityProvisioner, type AgentIdentityProvisioning } from '../types'

function iconBase64(bytes: Uint8Array | undefined, edge: number): string {
  const data = Buffer.from(bytes ?? [])
  const size = imageDimensions(data)
  if (data.length > 1024 * 1024 || !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    || size?.width !== edge || size.height !== edge) {
    throw new DirectoryConnectError('A ' + edge + ' × ' + edge + ' PNG is required for this Teams app icon.')
  }
  return data.toString('base64')
}

function createdApp(app: MicrosoftAppRecord, clientSecret: string, publicationStatus: CatalogState) {
  const { appId, tenantId, catalogId } = app
  return {
    app, config: { deliveryMode: 'https', tenantId, appId, clientSecret },
    verification: { algorithm: 'microsoft-teams' as const, app_id: appId, tenant_id: tenantId },
    iconSet: true, settingsUrl: 'https://portal.azure.com/#resource' + botResourcePath(app),
    installUrl: 'https://teams.microsoft.com/l/app/' + catalogId + '?tenantId=' + tenantId,
    installMode: 'external' as const, publicationStatus,
  }
}

/** Surface Microsoft's redacted diagnostic code and the two resource grants that can block creation. */
async function createMicrosoftApp(run: () => ReturnType<AgentIdentityProvisioner['createApp']>) {
  try {
    return await run()
  } catch (error) {
    if (!(error instanceof MicrosoftHttpError)) throw error
    const reason = error.status === 403
      ? 'Check Application.ReadWrite.OwnedBy in Entra and the app’s access to Azure Bot resources in the resource group.'
      : 'Retry setup to continue creating this app.'
    throw new DirectoryConnectError('Microsoft could not create the Teams app (' + error.code + '). ' + reason)
  }
}

function provisioner(credentials: MicrosoftProvisioningCredentials): AgentIdentityProvisioner {
  const { tenantId, subscriptionId, resourceGroup, accessToken } = credentials
  const review = credentials.publicationMode === 'review'
  return {
    createApp: ({ name, description, icon, outlineIcon, webhookUrl, operation }) => createMicrosoftApp(async () => {
      if (!operation) throw new DirectoryConnectError('Microsoft app creation requires a saved provisioning operation.')
      const checkpoint = microsoftCheckpointSchema.parse(operation.record)
      if (checkpoint.tenantId && checkpoint.tenantId !== tenantId) {
        throw new DirectoryConnectError('Reconnect the original Microsoft tenant to resume this app.')
      }
      // A successful upload can precede a failed relay update or local installation write.
      // The catalog's list endpoint can take hours to show a new app; keep the upload receipt.
      if (checkpoint.catalogId && checkpoint.publicationStatus && checkpoint.clientSecret) {
        return createdApp(microsoftAppRecordSchema.parse(checkpoint), checkpoint.clientSecret, checkpoint.publicationStatus)
      }
      const publicationMode = checkpoint.publicationMode ?? credentials.publicationMode
      const resourceName = botResourceName(operation.id)
      // Pin the original target even if the admin reconnects to a different resource group during a retry.
      const location = {
        resourceName, subscriptionId: checkpoint.subscriptionId ?? subscriptionId, resourceGroup: checkpoint.resourceGroup ?? resourceGroup,
      }
      const identity = {
        kind: 'traditional' as const, tenantId, ...location, name, ...(description && { description }), version: '1.0.0',
        colorIcon: iconBase64(icon, 192), outlineIcon: iconBase64(outlineIcon, 32),
      }
      const [graphToken, armToken] = await Promise.all([microsoftClientToken(credentials), microsoftClientToken(credentials, 'arm')])
      // Save the alternate key before the first remote write so an interrupted creation can be removed too.
      if (!checkpoint.resourceName) await operation.save({ ...identity, publicationMode })
      const application = checkpoint.appId ? await findApplication(graphToken, resourceName) : await ensureApplication(graphToken, resourceName, name)
      if (!application || (checkpoint.appId && application.appId !== checkpoint.appId)) {
        throw new DirectoryConnectError('The original Microsoft app registration was removed. Recreate the integration to get a new identity.')
      }
      const { appId, id: objectId } = application
      const started = { ...identity, publicationMode, appId, objectId, clientSecret: checkpoint.clientSecret }
      await operation.save(started)
      await ensureServicePrincipal(graphToken, appId, name)
      const clientSecret = checkpoint.clientSecret ?? await createBotPassword(graphToken, objectId, operation.id)
      if (!checkpoint.clientSecret) await operation.save({ ...started, clientSecret })
      await registerBot(armToken, location, { appId, tenantId, name, webhookUrl })
      const { catalogId, status } = await ensureCatalogApp(accessToken, { ...identity, appId }, publicationMode === 'review')
      const app = microsoftAppRecordSchema.parse({ ...identity, appId, objectId, catalogId })
      await operation.save({ ...app, clientSecret, publicationMode, publicationStatus: status })
      return createdApp(app, clientSecret, status)
    }),

    async getPublicationStatus(record) {
      const app = microsoftAppRecordSchema.parse(record)
      const entry = await findCatalogApp(accessToken, app.appId)
      if (!entry) throw new DirectoryConnectError('The Teams catalog has not returned this app. Check again shortly or look for it in Teams admin center.')
      return publicationState(entry, app.version)
    },

    async completeInstall() {
      throw new DirectoryConnectError('Install this app from its Teams installation link.')
    },

    async updateApp(record, input) {
      const app = microsoftAppRecordSchema.parse(record)
      const [major, minor, patch] = app.version.split('.')
      const next = {
        ...app, version: [major, minor, Number(patch) + 1].join('.'),
        name: input.name?.trim() || app.name,
        colorIcon: input.icon ? iconBase64(input.icon, 192) : app.colorIcon,
        outlineIcon: input.outlineIcon ? iconBase64(input.outlineIcon, 32) : app.outlineIcon,
      }
      if (next.name !== app.name) {
        const [graphToken, armToken] = await Promise.all([microsoftClientToken(credentials), microsoftClientToken(credentials, 'arm')])
        await renameBot(armToken, graphToken, app, next.name)
      }
      await updateCatalogApp(accessToken, next, review)
      return { app: next, iconSet: true, publicationStatus: review ? 'submitted' : 'published' }
    },

    async deleteApp(record) {
      const app = microsoftCheckpointSchema.parse(record)
      if (!app.resourceGroup || !app.resourceName || !app.subscriptionId) return
      const [graphToken, armToken] = await Promise.all([microsoftClientToken(credentials), microsoftClientToken(credentials, 'arm')])
      const application = app.appId && app.objectId ? { id: app.objectId, appId: app.appId } : await findApplication(graphToken, app.resourceName)
      if (!application) return
      // A blocked catalog deletion must still retire the app's Azure bot and credentials.
      const results = await Promise.allSettled([
        deleteCatalogApp(accessToken, application.appId),
        deleteRegistration(armToken, graphToken, {
          resourceName: app.resourceName, resourceGroup: app.resourceGroup, subscriptionId: app.subscriptionId, objectId: application.id,
        }),
      ])
      for (const result of results) if (result.status === 'rejected') throw result.reason
    },
  }
}

export const microsoftAppProvisioning: AgentIdentityProvisioning<MicrosoftProvisioningCredentials> = {
  integrationProvider: 'teams',
  managementAccess: 'owner',
  info: {
    description: 'Create each agent’s Teams app in your Azure resource group and publish it to your Teams app catalog.',
    fields: [
      { key: 'subscriptionId', label: 'Azure subscription ID' },
      { key: 'resourceGroup', label: 'Azure resource group' },
      { key: 'publicationMode', label: 'Catalog publication', choices: [{ value: 'direct', label: 'Publish directly' }, { value: 'review', label: 'Submit for admin approval' }] },
    ],
    steps: [
      'Give the directory application Microsoft Graph’s Application.ReadWrite.OwnedBy application permission and access to manage Azure Bot resources in this resource group.',
      'Register Microsoft.BotService on the subscription. Choose direct to publish as a Teams admin, or review to submit apps for approval.',
      'Register the callback URL as a Web redirect URI on the directory application. Sign in with your work account to authorize catalog access.',
    ],
    setupLink: { label: 'Open Azure portal', href: 'https://portal.azure.com/' },
  },
  credentialsSchema: microsoftProvisioningCredentialsSchema,
  authorization: microsoftCatalogAuthorization,
  async verify(credentials, tenant) {
    if (tenant && tenant.tenantId !== credentials.tenantId) throw new DirectoryConnectError('The Microsoft work account belongs to another directory.')
    try {
      const arm = await microsoftClientToken(credentials, 'arm')
      await microsoftRequest('arm', arm, resourceGroupPath(credentials) + '?api-version=2021-04-01')
      await microsoftRequest('graph', credentials.accessToken, "/appCatalogs/teamsApps?$filter=externalId%20eq%20'00000000-0000-0000-0000-000000000000'&$select=id")
      return credentials
    } catch (error) {
      if (!(error instanceof MicrosoftHttpError)) throw error
      throw new DirectoryConnectError('Microsoft could not verify the resource group or Teams catalog grant (' + error.code + '). Check the application permissions and reconnect.')
    }
  },
  needsRotation: (credentials, now) => credentials.expiresAt <= now + 5 * 60_000,
  rotate: rotateMicrosoftCatalogGrant,
  open: provisioner,
}
