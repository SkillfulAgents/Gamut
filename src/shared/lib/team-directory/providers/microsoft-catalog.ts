import { zipSync } from 'fflate'
import { z } from 'zod'
import { teamsPackageFiles, type TeamsAppIcons } from '@shared/lib/chat-integrations/teams-manifest'
import { MicrosoftHttpError, microsoftRequest } from './microsoft-api'
import { catalogStateSchema, type CatalogState, type MicrosoftAppRecord } from './microsoft-provisioning-schema'
import { DirectoryConnectError, ProvisioningCredentialsError } from '../types'

const catalogPath = '/appCatalogs/teamsApps'
const catalogDefinition = z.object({ id: z.string().min(1), version: z.string(), publishingState: catalogStateSchema,
  teamsAppId: z.uuid().toLowerCase().optional(), displayName: z.string().optional(), '@odata.etag': z.string().min(1).optional() })
const catalogEntry = z.object({
  id: z.uuid(),
  appDefinitions: z.array(catalogDefinition).optional(),
})
type CatalogEntry = z.infer<typeof catalogEntry>

async function catalogRequest(token: string, path: string, init?: RequestInit) {
  try {
    return await microsoftRequest('graph', token, path, init)
  } catch (error) {
    if (error instanceof MicrosoftHttpError && error.status === 401) {
      throw new ProvisioningCredentialsError('Microsoft revoked or expired this catalog session. Reconnect Agent apps in Settings → Team Directory to continue.')
    }
    if (error instanceof MicrosoftHttpError && error.status === 403) {
      throw new DirectoryConnectError('Microsoft denied this Teams catalog operation. Check the publishing account’s Teams administrator role or reconnect with review-only access.')
    }
    throw error
  }
}

function packageBytes(app: Pick<MicrosoftAppRecord, 'appId' | 'name' | 'version' | 'description' | 'colorIcon' | 'outlineIcon'>) {
  const icons: TeamsAppIcons = { color: Buffer.from(app.colorIcon, 'base64'), outline: Buffer.from(app.outlineIcon, 'base64') }
  return new Blob([Buffer.from(zipSync(teamsPackageFiles(app, icons), { level: 0 }))], { type: 'application/zip' })
}

/** One catalog entry per manifest ID. Retrying a lost publish response retrieves the original entry. */
async function listCatalogApps(token: string, appId: string): Promise<CatalogEntry[]> {
  const query = new URLSearchParams({ '$filter': "externalId eq '" + z.uuid().parse(appId) + "'", '$expand': 'appDefinitions' })
  const result = await catalogRequest(token, catalogPath + '?' + query)
  return z.object({ value: z.array(catalogEntry) }).parse(result).value
}

export async function findCatalogApp(token: string, appId: string, catalogId?: string): Promise<CatalogEntry | undefined> {
  const entries = await listCatalogApps(token, appId)
  return catalogId ? entries.find(entry => entry.id === catalogId) : entries[0]
}

export function publicationState(entry: CatalogEntry, version: string): CatalogState {
  return catalogReceipt(entry, version).status
}

function catalogReceipt(entry: CatalogEntry, version: string, fallback?: CatalogState) {
  const definition = entry.appDefinitions?.find(item => item.version === version)
  const status = definition?.publishingState ?? fallback
  if (!status) throw new DirectoryConnectError('Teams is still processing this app version. Check again shortly.')
  return { catalogId: entry.id, status, ...pendingRevision(definition) }
}

function pendingRevision(definition?: z.infer<typeof catalogDefinition>) {
  if (definition?.publishingState !== 'submitted') return {}
  return { submittedDefinitionId: definition.id, ...(definition['@odata.etag'] && { submittedDefinitionETag: definition['@odata.etag'] }) }
}

export async function ensureCatalogApp(token: string, app: Parameters<typeof packageBytes>[0], review: boolean) {
  const existing = await findCatalogApp(token, app.appId)
  if (existing) return catalogReceipt(existing, app.version)
  try {
    const result = await catalogRequest(token, catalogPath + (review ? '?requiresReview=true' : ''), {
      method: 'POST', headers: { 'content-type': 'application/zip' }, body: packageBytes(app),
    })
    // A reviewed submission may return the descriptor without appDefinitions.
    return catalogReceipt(catalogEntry.parse(result), app.version, review ? 'submitted' : 'published')
  } catch (error) {
    if (!(error instanceof MicrosoftHttpError && error.status === 409)) throw error
    const recovered = await findCatalogApp(token, app.appId)
    if (!recovered) throw error
    return catalogReceipt(recovered, app.version)
  }
}

function updateReceipt(app: MicrosoftAppRecord, definition: z.infer<typeof catalogDefinition>, review: boolean, parent = definition.teamsAppId) {
  // Microsoft can create a separate catalog entry for review of this version. The original entry still installs the app.
  const separateSubmission = parent && parent !== app.appId && parent !== app.catalogId
  if (separateSubmission && (!review || definition.publishingState !== 'submitted' ||
      (definition.displayName !== app.name && definition.displayName !== Array.from(app.name).slice(0, 30).join('')))) {
    throw new DirectoryConnectError('Microsoft returned a revision for a different Teams app.')
  }
  return { publicationStatus: definition.publishingState, ...pendingRevision(definition), ...(separateSubmission && { submittedCatalogId: parent }) }
}

export async function updateCatalogApp(token: string, app: MicrosoftAppRecord, review: boolean) {
  // Check the intended revision before retrying an update whose acknowledgement did not reach Gamut.
  const entries = await listCatalogApps(token, app.appId)
  for (const entry of entries) {
    const found = entry.appDefinitions?.find(item => item.version === app.version)
    if (found) return updateReceipt(app, found, review, entry.id === app.catalogId ? found.teamsAppId : entry.id)
  }
  let response: unknown
  try {
    response = await catalogRequest(token, catalogPath + '/' + app.catalogId + '/appDefinitions' + (review ? '?requiresReview=true' : ''), {
      method: 'POST', headers: { 'content-type': 'application/zip' }, body: packageBytes(app),
    })
  } catch (error) {
    if (error instanceof MicrosoftHttpError && error.status === 409) {
      throw new DirectoryConnectError('Teams already has a submission for this app version. Check its status in Teams admin center, then retry when the catalog lists it.')
    }
    throw error
  }
  // Direct publication can return 204. A review submission normally returns its distinct revision and ETag.
  if (response === null) return { publicationStatus: review ? 'submitted' as const : 'published' as const }
  const definition = catalogDefinition.parse(response)
  if (definition.version !== app.version) {
    // The POST accepted this package. A descriptor for the previous version cannot identify the new submission.
    if (review) return { publicationStatus: 'submitted' as const }
    throw new DirectoryConnectError('Microsoft acknowledged the update with version ' + definition.version + '. Check the app in Teams admin center, then retry.')
  }
  return updateReceipt(app, definition, review)
}

export async function submittedRevisionStatus(token: string, app: MicrosoftAppRecord): Promise<CatalogState | undefined> {
  if (!app.submittedDefinitionId) return
  const parent = app.submittedCatalogId ?? app.catalogId
  const path = catalogPath + '/' + parent + '/appDefinitions/' + encodeURIComponent(app.submittedDefinitionId)
  try {
    const revision = catalogDefinition.parse(await catalogRequest(token, path))
    if (revision.version === app.version && (!revision.teamsAppId || [app.appId, app.catalogId, parent].includes(revision.teamsAppId))) return revision.publishingState
  } catch (error) {
    if (!(error instanceof MicrosoftHttpError && error.status === 404)) throw error
  }
}

export async function deleteCatalogApp(token: string, appId: string, saved: Partial<MicrosoftAppRecord>, lastKnown?: CatalogState) {
  // A partially completed operation might have published before the host could save its receipt.
  const listed = saved.catalogId ? undefined : await findCatalogApp(token, appId)
  const catalogId = saved.catalogId ?? listed?.id
  if (!catalogId) return
  const path = catalogPath + '/' + catalogId
  try {
    if (lastKnown !== 'published' && saved.submittedCatalogId && saved.submittedCatalogId !== catalogId && saved.submittedDefinitionId) {
      // Disconnect retires the published app as well as its separately submitted update, even if one deletion fails.
      const stagingPath = catalogPath + '/' + saved.submittedCatalogId + '/appDefinitions/' + encodeURIComponent(saved.submittedDefinitionId)
      const removals = await Promise.allSettled([catalogRequest(token, stagingPath, { method: 'DELETE' }), catalogRequest(token, path, { method: 'DELETE' })])
      for (const removal of removals) if (removal.status === 'rejected') throw removal.reason
      return
    }
    // With an update, the published base also needs removal. Resolve all revisions below.
    if (lastKnown === 'submitted' && saved.submittedDefinitionId && saved.version === '1.0.0') {
      try {
        await catalogRequest(token, path + '/appDefinitions/' + encodeURIComponent(saved.submittedDefinitionId), {
          method: 'DELETE', ...(saved.submittedDefinitionETag && { headers: { 'If-Match': saved.submittedDefinitionETag } }),
        })
        return
      } catch (error) {
        // The admin might have approved it since the receipt. Check the current catalog revisions.
        if (!(error instanceof MicrosoftHttpError && error.status === 404)) throw error
      }
    }
    let deletePath = path
    if (lastKnown !== 'published') {
      const entry = listed ?? catalogEntry.parse(await catalogRequest(token, path + '?$expand=appDefinitions'))
      if (entry.id !== catalogId || !entry.appDefinitions?.length) throw new Error('Microsoft has not returned the catalog revisions.')
      if (!entry.appDefinitions.some(item => item.publishingState === 'published')) {
        const pending = entry.appDefinitions.find(item => item.publishingState === 'submitted')
        if (!pending) return // All revisions have already been rejected.
        deletePath += '/appDefinitions/' + encodeURIComponent(pending.id)
      }
    }
    await catalogRequest(token, deletePath, { method: 'DELETE' })
  } catch (cause) {
    // A published app can still be absent from the caller's catalog view. Do not accept a 404 as removal.
    const receipt = saved.submittedCatalogId ? catalogId + ' and its submission ' + saved.submittedCatalogId : catalogId
    throw new DirectoryConnectError('Microsoft did not confirm removal of Teams catalog app ' + receipt + '. Check the app in Teams admin center.', { cause })
  }
}
