/**
 * One object per drive, which serves the drive's file requests: an agent's mount of it (rclone, over
 * WebDAV) and its pages in the app.
 *
 * On desktop every mount of a drive runs in one process, so they share its listings, its reads in
 * flight, its limits and the order of its changes. A Worker request cannot share those: a promise
 * ends with the request that made it. The requests of one object can, so here the object is the
 * process. Its storage holds only what a GitHub drive keeps (cloudflare-github-drive.ts): for any other
 * drive a new instance reads the source again.
 *
 * The object runs the same API as the Worker, which authorizes each request. Only the routing is here.
 */
import { DurableObject } from 'cloudflare:workers'
import type { Env } from '../index'
import { nearStorage } from '../lib/object-location'
import { checkedCall, reachCurrentCode, restartIfOlder, type Checked, type Restarting } from '../lib/object-version'
import type { GithubObjectDisk } from '../lib/github-object-disk'
import type { DriveOp, DriveOutcome, DriveRow } from './cloudflare-github-drive'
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
  try {
    return await env.DRIVE.getByName(drive).fetch(request)
  } catch (error) {
    // The object was reset or could not start. The caller may ask again: rclone does for a read.
    console.error(`[drive ${drive}] the drive's object did not answer a ${request.method}:`, error)
    if (request.method === 'PUT') {
      const { noteInterruptedUpload } = await import('../lib/interrupted-upload')
      await noteInterruptedUpload(request).catch((failure: unknown) => console.error(`[drive ${drive}] could not protect the file from the failed upload's cleanup:`, failure))
    }
    return Response.json({ error: 'This drive is unavailable. Please try again.' }, { status: 503 })
  }
}

/** Past the sync's own timer, which pushes at most 2 minutes after a change: an alarm does it only when the object restarted meanwhile. */
const PUSH_CHECK_MS = 150_000
const DRIVE_ID_KEY = 'drive-id'
/** All that is left of a deleted drive: a request that read it before the deletion must not copy it again. */
const DELETED_KEY = 'deleted'

export class DriveDurableObject extends DurableObject<Env> {
  private serving = 0
  /** Made once per instance, and only for a GitHub drive: every other drive keeps nothing here. */
  private disk: GithubObjectDisk | undefined
  private pushCheckSet = false
  private app: typeof import('../boot') | undefined

  constructor(ctx: ConstructorParameters<typeof DurableObject<Env>>[0], env: Env) {
    super(ctx, nearStorage(env))
  }

  async fetch(request: Request): Promise<Response> {
    return this.untilSent(await this.serve(this.ctx.id.name!, app => app.serveInObject(request, this.env)))
  }

  /** A download runs on after its answer: the object counts as serving until the last byte left, or the caller did. */
  private untilSent(response: Response): Response {
    if (!response.body) return response
    return new Response(this.untilRead(response.body), response)
  }

  private untilRead(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
    this.serving++
    this.ctx.waitUntil(body.pipeTo(writable).catch(() => {}).finally(() => { this.serving-- }))
    return readable
  }

  /** One operation on this GitHub drive, for code that runs elsewhere (cloudflare-github-drive.ts). */
  driveCall(row: DriveRow, agentSlug: string | undefined, op: DriveOp, args: unknown[], callerVersion?: string): Promise<DriveOutcome | Restarting | Checked<DriveOutcome>> {
    const run = async () => {
      const outcome = await this.serve(row.volumeId ?? row.id, app => app.runDriveOp(row, agentSlug, op, args))
      const file = 'value' in outcome && op === 'read' ? outcome.value as { size: number; body: ReadableStream<Uint8Array> } : null
      return file ? { ...outcome, value: { ...file, body: this.untilRead(file.body) } } : outcome
    }
    return callerVersion ? checkedCall(this.ctx, this.env.VERSION, callerVersion, run, () => this.idle()) : run()
  }

  /** The drive was deleted: its copy, and its edits GitHub does not have, go with it. */
  async forgetDrive(): Promise<void> {
    if (this.ctx.storage.kv.get(DELETED_KEY)) return
    // An alarm's object can have no name of its own.
    const drive = this.ctx.id.name ?? this.ctx.storage.kv.get<string>(DRIVE_ID_KEY)!
    await this.serve(drive, app => app.removeGithubDrive(drive), { pushes: false })
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
    this.ctx.storage.kv.put(DELETED_KEY, true)
    this.disk = undefined
  }

  /** Pushes what still waits: the sync's timer went with an object that restarted. */
  async alarm(): Promise<void> {
    this.pushCheckSet = false
    // An alarm's object has no name of its own.
    const drive = this.ctx.storage.kv.get<string>(DRIVE_ID_KEY)
    if (drive && await this.serve(drive, app => app.pushGithubDrive(drive)) === 'deleted') await this.forgetDrive()
  }

  /** A restart would cut off an upload or a push, so an object doing either keeps its code until its next idle moment. */
  checkVersion(callerVersion: string): boolean {
    return restartIfOlder(this.ctx, this.env.VERSION, callerVersion, () => this.idle())
  }

  private idle(): boolean {
    // The sync starts most pushes on its own timer, under no request.
    return this.serving === 0 && !(this.disk && runAsOwner(this, () => this.app?.githubDriveWork(this.ctx.id.name!).working))
  }

  private async serve<T>(drive: string, work: (app: typeof import('../boot')) => Promise<T>, { pushes = true } = {}): Promise<T> {
    this.serving++
    try {
      const app = this.app ??= await import('../boot')
      await app.boot(this.env)
      const disk = () => {
        if (this.ctx.storage.kv.get(DELETED_KEY)) throw app.deletedDrive()
        return this.disk ??= app.githubObjectDisk(this.ctx.storage.sql)
      }
      return await runAsOwner(this, () => app.runAsDrive(drive, disk, async () => {
        try { return await work(app) } finally { if (pushes && this.disk) this.follow(drive, app.githubDriveWork(drive)) }
      }))
    } finally {
      this.serving--
    }
  }

  /** Stays up for what a request left running, and wakes for what it left waiting. */
  private follow(drive: string, { working, awaitsPush }: { working: Promise<void> | null; awaitsPush: boolean }): void {
    if (working) {
      this.serving++
      this.ctx.waitUntil(working.catch(() => {}).finally(() => { this.serving-- }))
    }
    if (!awaitsPush || this.pushCheckSet) return
    this.pushCheckSet = true
    if (this.ctx.storage.kv.get(DRIVE_ID_KEY) !== drive) this.ctx.storage.kv.put(DRIVE_ID_KEY, drive)
    this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now() + PUSH_CHECK_MS).catch((error: unknown) => {
      this.pushCheckSet = false
      console.error(`[DriveDurableObject ${drive}] scheduling the push check failed:`, error)
    }))
  }
}
