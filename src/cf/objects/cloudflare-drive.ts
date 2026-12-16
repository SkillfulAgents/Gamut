/**
 * One object per drive, which serves the drive's file requests: an agent's mount of it (rclone, over
 * WebDAV) and its pages in the app.
 *
 * On desktop every mount of a drive runs in one process, so they share its listings, its reads in
 * flight, its limits and the order of its changes. A Worker request cannot share those: a promise
 * ends with the request that made it. The requests of one object can, so here the object is the
 * process. It keeps nothing in storage: a new instance reads the drive again.
 *
 * The object runs the same API as the Worker, which authorizes each request. Only the routing is here.
 */
import { DurableObject } from 'cloudflare:workers'
import type { Env } from '../index'
import { nearStorage } from '../lib/object-location'
import { reachCurrentCode, restartIfOlder } from '../lib/object-version'
import { runAsOwner } from '@shared/lib/execution-scope'

const MOUNT_PATH = /^\/api\/volumes\/([^/]+)(\/|$)/
const DRIVE_PAGE_PATH = /^\/api\/volume-definitions\/([^/]+)\/(folders|file)$/
const MAX_KNOWN = 1_000

// What each id in a path names. A mount never moves to another drive, so an answer stays right: who may
// use it is asked again by the object, on every request.
const known = new Map<string, string>()

/** The drive whose files a request reads or changes; null when it is another request, or no such drive exists. */
export async function driveServing(pathname: string): Promise<string | null> {
  const mount = MOUNT_PATH.exec(pathname)
  const page = mount ? null : DRIVE_PAGE_PATH.exec(pathname)
  const path = mount ?? page
  if (!path) return null
  const key = mount ? `mount:${path[1]}` : `drive:${path[1]}`
  const found = known.get(key)
  if (found) return found
  // Only a drive that exists gets an object: the id comes from the URL, before anyone is signed in.
  const { driveOfMount, existingDrive } = await import('@shared/lib/services/mount-service')
  const drive = await (mount ? driveOfMount(path[1]) : existingDrive(path[1]))
  if (!drive) return null
  if (known.size >= MAX_KNOWN) known.clear()
  known.set(key, drive)
  return drive
}

/** One API request, served in the drive's object. */
export async function serveInDrive(request: Request, env: Pick<Env, 'DRIVE' | 'VERSION'>, drive: string): Promise<Response> {
  await reachCurrentCode(env.DRIVE, drive, env.VERSION?.timestamp)
  return env.DRIVE.getByName(drive).fetch(request)
}

export class DriveDurableObject extends DurableObject<Env> {
  private serving = 0

  constructor(ctx: ConstructorParameters<typeof DurableObject<Env>>[0], env: Env) {
    super(ctx, nearStorage(env))
  }

  async fetch(request: Request): Promise<Response> {
    this.serving++
    try {
      const app = await import('../boot')
      await app.boot(this.env)
      return await runAsOwner(this, () => app.serveInObject(request, this.env))
    } finally {
      this.serving--
    }
  }

  /** A restart would cut off an upload, so an object serving one keeps its code until its next idle moment. */
  checkVersion(callerVersion: string): boolean {
    return restartIfOlder(this.ctx, this.env.VERSION, callerVersion, () => this.serving === 0)
  }
}
