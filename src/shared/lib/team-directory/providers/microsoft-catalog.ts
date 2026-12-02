import { zipSync } from 'fflate'
import { z } from 'zod'
import { teamsPackageFiles, type TeamsAppIcons } from '@shared/lib/chat-integrations/teams-manifest'
import { MicrosoftHttpError, microsoftRequest } from './microsoft-api'
import { catalogStateSchema, type CatalogState, type MicrosoftAppRecord } from './microsoft-provisioning-schema'
import { DirectoryConnectError, ProvisioningCredentialsError } from '../types'

const catalogPath = '/appCatalogs/teamsApps'
const catalogEntry = z.object({
  id: z.uuid(),
  appDefinitions: z.array(z.object({ id: z.string(), version: z.string(), publishingState: catalogStateSchema })).optional(),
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
export async function findCatalogApp(token: string, appId: string): Promise<CatalogEntry | undefined> {
  const query = new URLSearchParams({ '$filter': "externalId eq '" + z.uuid().parse(appId) + "'", '$expand': 'appDefinitions' })
  const result = await catalogRequest(token, catalogPath + '?' + query)
  return z.object({ value: z.array(catalogEntry) }).parse(result).value[0]
}

export function publicationState(entry: CatalogEntry, version: string): CatalogState {
  return catalogReceipt(entry, version).status
}

function catalogReceipt(entry: CatalogEntry, version: string, fallback?: CatalogState) {
  const definition = entry.appDefinitions?.find(item => item.version === version)
  const status = definition?.publishingState ?? fallback
  if (!status) throw new DirectoryConnectError('Teams is still processing this app version. Check again shortly.')
  return { catalogId: entry.id, status, ...(definition?.publishingState === 'submitted' && { submittedDefinitionId: definition.id }) }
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

export async function updateCatalogApp(token: string, app: MicrosoftAppRecord, review: boolean) {
  await catalogRequest(token, catalogPath + '/' + app.catalogId + '/appDefinitions' + (review ? '?requiresReview=true' : ''), {
    method: 'POST', headers: { 'content-type': 'application/zip' }, body: packageBytes(app),
  })
}

export async function deleteCatalogApp(token: string, appId: string, saved: Partial<MicrosoftAppRecord>, lastKnown?: CatalogState) {
  // A partially completed operation might have published before the host could save its receipt.
  const listed = saved.catalogId ? undefined : await findCatalogApp(token, appId)
  const catalogId = saved.catalogId ?? listed?.id
  if (!catalogId) return
  const path = catalogPath + '/' + catalogId
  try {
    if (lastKnown === 'submitted' && saved.submittedDefinitionId) {
      try {
        await catalogRequest(token, path + '/appDefinitions/' + encodeURIComponent(saved.submittedDefinitionId), { method: 'DELETE' })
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
    throw new DirectoryConnectError('Microsoft did not confirm removal of Teams catalog app ' + catalogId + '. Check the app in Teams admin center.', { cause })
  }
}
