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
  const definition = entry.appDefinitions?.find(item => item.version === version)
  if (!definition) throw new DirectoryConnectError('Teams is still processing this app version. Check again shortly.')
  return definition.publishingState
}

export async function ensureCatalogApp(token: string, app: Parameters<typeof packageBytes>[0], review: boolean) {
  const existing = await findCatalogApp(token, app.appId)
  if (existing) return { catalogId: existing.id, status: publicationState(existing, app.version) }
  try {
    const result = await catalogRequest(token, catalogPath + (review ? '?requiresReview=true' : ''), {
      method: 'POST', headers: { 'content-type': 'application/zip' }, body: packageBytes(app),
    })
    // A reviewed submission may return the descriptor without appDefinitions.
    const created = catalogEntry.parse(result)
    const status = created.appDefinitions?.find(item => item.version === app.version)?.publishingState
    return { catalogId: created.id, status: status ?? (review ? 'submitted' : 'published') as CatalogState }
  } catch (error) {
    if (!(error instanceof MicrosoftHttpError && error.status === 409)) throw error
    const recovered = await findCatalogApp(token, app.appId)
    if (!recovered) throw error
    return { catalogId: recovered.id, status: publicationState(recovered, app.version) }
  }
}

export async function updateCatalogApp(token: string, app: MicrosoftAppRecord, review: boolean) {
  await catalogRequest(token, catalogPath + '/' + app.catalogId + '/appDefinitions' + (review ? '?requiresReview=true' : ''), {
    method: 'POST', headers: { 'content-type': 'application/zip' }, body: packageBytes(app),
  })
}

export async function deleteCatalogApp(token: string, appId: string) {
  const entry = await findCatalogApp(token, appId)
  if (!entry) return
  const path = catalogPath + '/' + entry.id
  const pending = entry.appDefinitions?.find(item => item.publishingState === 'submitted')
  if (pending && !entry.appDefinitions?.some(item => item.publishingState === 'published')) {
    await catalogRequest(token, path + '/appDefinitions/' + encodeURIComponent(pending.id), { method: 'DELETE' })
  } else {
    await catalogRequest(token, path, { method: 'DELETE' })
  }
}
