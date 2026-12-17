/**
 * An upload whose drive object went away under it (a deploy, a reset). rclone answers any failed PUT
 * with a DELETE of the file, and the guard that refuses that DELETE (volume-upload-guard.ts) is told how
 * an upload ended by the object that ran it. So whoever forwarded the upload tells the guard instead.
 */
import { validateProxyTokenWithOwner } from '@shared/lib/proxy/token-store'
import { resolveVolume } from '@shared/lib/services/mount-service'
import { uploadInterrupted } from '@shared/lib/volumes/guarded-upload'
import { volumePathOf } from '@shared/lib/volumes/webdav'

const MOUNT = /^\/api\/volumes\/[^/]+/

/** `request` is a PUT on a mount that got no answer. Its body is not read again. */
export async function noteInterruptedUpload(request: Request): Promise<void> {
  const { pathname } = new URL(request.url)
  const base = MOUNT.exec(pathname)?.[0]
  const token = request.headers.get('Authorization')?.replace('Bearer ', '')
  const caller = base && token ? await validateProxyTokenWithOwner(token) : null
  if (!base || !caller) return
  const mount = await resolveVolume(caller.agentSlug, base.slice('/api/volumes/'.length))
  if (mount) await uploadInterrupted(caller.agentSlug, mount.ops.uploadKey(volumePathOf(pathname, base)))
}
