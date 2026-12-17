import { createHmac, timingSafeEqual } from 'node:crypto'
import { getSettings, type AppSettings } from '@shared/lib/config/settings'
import { CLOUD_BRAIN_PREFIX, type CloudBrainConnection, type DesktopBrain } from '@shared/lib/config/cloud-team-brain-schema'
import { isCloudProxyEnabled } from './cloud-proxy-enabled'
import { getCloudProxyKey } from './cloud-proxy-key'
import { PlatformMountableVolume } from '@shared/lib/volumes/platform-mountable-volume'
import { VolumeError } from '@shared/lib/volumes/volume-error'

export function sameBrainAccount(settings: Readonly<AppSettings>, brain: DesktopBrain): boolean {
  const account = settings.platformAuth
  return !!account?.token && account.orgId === brain.orgId && account.memberId === brain.memberId
}

/** The connection is a grant to an org drive. The workspace may be asleep while its drive is still available. */
export async function connectedBrain(): Promise<CloudBrainConnection | null> {
  if (!isCloudProxyEnabled()) return null
  const settings = await getSettings()
  const link = settings.cloudTeamBrain
  return link && !settings.teamBrain && sameBrainAccount(settings, link.brain) ? link : null
}

// Agent mount ids are visible in the local API. A renderer reading the drive without an agent gets a separate,
// boot-scoped capability over IPC. Neither the mount id nor the Gamut drive id grants access to the preview.
export function brainView(link: CloudBrainConnection | null) {
  if (!link) return null
  const key = createHmac('sha256', getCloudProxyKey()).update(link.id).digest('base64url')
  return { ...link, previewId: CLOUD_BRAIN_PREFIX + key }
}

/** Only the two GET routes for listing a folder and serving a file accept this id. */
export async function openBrainPreview(id: string) {
  const link = brainView(await connectedBrain())
  const candidate = Buffer.from(id)
  if (!link || candidate.length !== link.previewId.length || !timingSafeEqual(candidate, Buffer.from(link.previewId))) {
    throw new VolumeError('Drive not found', 404)
  }
  return new PlatformMountableVolume(link.id, 'Team Brain', { volumeId: link.brain.platformId })
}
