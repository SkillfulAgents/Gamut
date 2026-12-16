import { execFile, spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { promisify } from 'util';
import { z } from 'zod';
import { vfsItemSchema, volumesEnvSchema, type ContainerMount } from './volume-mounts-schema';
import { withinStopDeadline } from './stop-deadline';
import { createVolumeCache, preserveVolumeCache } from './volume-recovery';
import { detachGitDrive, gitDriveState, mountGitDrive, refreshGitDrive, reportGitDrive, shareGitDriveAuth } from './git-drive';

const execFileAsync = promisify(execFile);

const MOUNTS_DIR = '/mounts';
const MOUNT_TIMEOUT_MS = 10_000;
const INDEX_MAX_CHARS = 20_000;
const INJECT_END = '<!-- inject:end -->';
// Same budget as a stop gives its drain.
const REMOVE_DRAIN_MS = 15_000;
// The host cuts a live sync's post at 30 s, and the index read after a mount takes up to 10 s.
const LIVE_GIT_MOUNT_MS = 20_000;
// How often git drives move to the branch ArtifactFS fetched, as often as it fetches.
const GIT_REFRESH_MS = 30_000;

/** A folder's root INDEX.md as the system prompt shows it. */
export interface VolumeIndex {
  text: string;
  truncated: boolean;
}

// A git drive has no rclone and no cache: ArtifactFS mounts it, its data lives in /workspace, and nothing of it stops.
// `reported` is the git drive's state the host last took.
let mounted: (ContainerMount & { rclone?: ChildProcess; cache?: string; index?: VolumeIndex; reported?: string })[] = [];
let finished: Promise<{ drained: boolean; recovered: number; recoveryErrors: number }> | undefined;

export function parseVolumes(raw: string | undefined): ContainerMount[] {
  if (!raw) return [];
  try {
    return volumesEnvSchema.parse(JSON.parse(raw));
  } catch (error) {
    console.error('[volumes] Ignoring invalid SUPERAGENT_VOLUMES:', error);
    return [];
  }
}

function controlSocket(volumeId: string): string {
  return `/tmp/rclone-${volumeId}.sock`;
}

export function rcloneMountArgs(volumeId: string, mountPath: string, hostApiUrl: string, cacheMode: ContainerMount['cacheMode'] = 'local', caseInsensitive = false, ignoreSize = false, dirCacheSeconds?: number, cacheDir = `/workspace/.volume-cache/${volumeId}`, readOnly = false): string[] {
  return [
    // mount's bazil FUSE adapter caches newly created entries for a minute,
    // regardless of --attr-timeout. After a directory rename/refresh those
    // inodes can still refer to old VFS nodes. mount2 applies the configured
    // expiry to creates and lookups alike.
    'mount2', ':webdav:', mountPath,
    '--webdav-url', `${hostApiUrl}/volumes/${volumeId}`,
    // Plain WebDAV gives rclone no modification time, so a cached copy is checked against the app by size alone and a
    // same-size edit on the host is missed. The rclone vendor setting reads modification times. The app ignores the
    // X-OC-Mtime header it adds to uploads.
    '--webdav-vendor', 'rclone',
    // WebDAV defaults to case-sensitive. On Dropbox, rclone otherwise deletes
    // "FILE" as a separate destination before moving "file", deleting the source
    // itself. Keep Linux VFS lookups case-sensitive: making both spellings the
    // same inode lets the kernel silently skip a case-only rename.
    ...(caseInsensitive ? ['--disable', '!CaseInsensitive'] : []),
    // rclone waits 10ms between WebDAV requests by default, while the app answers in about 1ms, so git on a mount
    // ran 15x slower than through a bind mount. Not 0, so retries after a server error still back off. Retries
    // back off from that 1ms, so 13 of them ride out an app restart as long as the default 10 did from 10ms.
    '--webdav-pacer-min-sleep', '1ms', '--low-level-retries', '13',
    '--vfs-cache-mode', cacheMode === 'remote' ? 'full' : 'writes',
    '--cache-dir', cacheDir,
    // Remote reads benefit from a disk cache; keep its footprint bounded per mount.
    ...(cacheMode === 'remote' ? ['--vfs-cache-max-size', '512M', '--vfs-cache-max-age', '1h'] : []),
    // Drive stores a markdown file saved into a Google Doc as the Doc, and reports the Doc's export size after
    // the upload. rclone would call that corruption and delete the file it just wrote. The host checks Drive's
    // stored size for plain uploads instead.
    ...(ignoreSize ? ['--ignore-size'] : []),
    // Refuses writes at the mount, so a write fails at once instead of looking saved until the host refuses its upload.
    ...(readOnly ? ['--read-only'] : []),
    // Reopening a file within the handle-caching window after its cached copy went stale reads zeros instead of
    // downloading the new contents.
    '--vfs-handle-caching', '0',
    // A directory move replaces VFS child nodes. Kernel-cached dentries can
    // still point at children with the old paths; resolve them through VFS on
    // each lookup. The VFS directory/read caches above still serve those calls.
    '--attr-timeout', '0s',
    // Every upload goes through rclone's queue, so a rename made right after close (as git and editors do) carries onto it.
    '--vfs-write-back', '1s',
    // Local edits must appear promptly; remote listings are expensive. Writes through
    // this mount invalidate its cache, while outside changes appear after expiry.
    '--dir-cache-time', dirCacheSeconds ? `${dirCacheSeconds}s` : cacheMode === 'remote' ? '5m' : '1s',
    // WebDAV keeps no file mode and rclone ignores chmod, so every file is executable, or no script could run.
    '--file-perms', '0777',
    // Shutdown reads the upload queue through this socket and starts what is waiting. Any claude process can use it,
    // including to quit rclone, which claude can already do by killing it.
    '--rc', '--rc-addr', `unix://${controlSocket(volumeId)}`, '--rc-no-auth',
  ];
}

// One authenticated PROPFIND of the volume root, the request rclone makes first. A 207 proves the app answers and
// accepts the token without listing anything: a remote source may have to export every document a listing names.
// A dropped connection, 408, 429 or 5xx can clear on its own, so it is asked again until `signal` aborts. Any
// other status is a rejection, which a retry would get again.
export async function volumeAnswers(hostApiUrl: string, volumeId: string, token: string, signal: AbortSignal): Promise<void> {
  for (let delay = 250; ; delay = Math.min(delay * 2, 2_000)) {
    const answer: unknown = await fetch(`${hostApiUrl}/volumes/${volumeId}`, {
      method: 'PROPFIND', headers: { Authorization: `Bearer ${token}`, Depth: '0' }, signal,
    }).then((response) => {
      // The status is the answer. A body that fails to close must not turn a rejection into a retry.
      response.body?.cancel().catch(() => {});
      return response.status;
    }).catch((error: unknown) => error);
    if (answer === 207) return;
    const failure = typeof answer === 'number' ? new Error(`volume answered ${answer}`) : answer;
    const transient = typeof answer !== 'number' || answer === 408 || answer === 429 || answer >= 500;
    if (!transient || signal.aborted) throw failure;
    console.warn(`[volumes] ${volumeId} check failed, asking again:`, failure);
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (signal.aborted) throw failure;
  }
}

export async function untilMountAnswers(mountPath: string, unmountedDev: number, settled: () => boolean, answers: () => Promise<void>): Promise<void> {
  while ((await fs.promises.stat(mountPath)).dev === unmountedDev) {
    if (settled()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // The mount exists even when the app is unreachable.
  await answers();
}

export function indexPath(mountPath: string): string {
  return path.join(mountPath, 'INDEX.md');
}

// Over the cap, keep what the folder marked for injection, else the start. The text lands verbatim inside a
// <mount-index> tag, so it must not be able to open or close one.
export function fitIndex(raw: string): VolumeIndex {
  const truncated = raw.length > INDEX_MAX_CHARS;
  const marker = raw.indexOf(INJECT_END);
  const kept = !truncated ? raw : marker !== -1 && marker <= INDEX_MAX_CHARS ? raw.slice(0, marker) : raw.slice(0, INDEX_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, '');
  return { text: kept.trimEnd().replace(/<(\s*\/?\s*mount-index)/gi, '\u2039$1'), truncated };
}

// Boot waits on every mount, so a read hung on a remote source must not hold it.
export async function readIndex(mountPath: string): Promise<VolumeIndex | undefined> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), MOUNT_TIMEOUT_MS);
  try {
    // A git drive can hold INDEX.md as a link: only the file itself goes into the prompt.
    if (!(await withinStopDeadline(fs.promises.lstat(indexPath(mountPath)), deadline.signal)).isFile()) return undefined;
    const raw = await withinStopDeadline(fs.promises.readFile(indexPath(mountPath), 'utf8'), deadline.signal);
    return raw.trim() ? fitIndex(raw) : undefined;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) console.error(`[volumes] No index for ${mountPath}:`, error);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function mountVolume(volume: ContainerMount, gitTimeoutMs?: number): Promise<(typeof mounted)[number] | undefined> {
  const { volumeId, name, cacheMode, caseInsensitive, ignoreSize, dirCacheSeconds, readOnly, git } = volume;
  const mountPath = path.join(MOUNTS_DIR, name);
  if (git) {
    try {
      const author = { id: process.env.SUPERAGENT_AGENT_ID ?? '', name: process.env.SUPERAGENT_AGENT_NAME || (process.env.SUPERAGENT_AGENT_ID ?? '') };
      await mountGitDrive({ volumeId, mountPath, git, readOnly }, `${process.env.SUPERAGENT_HOST_API_URL ?? ''}/volumes/${volumeId}/git`, author, gitTimeoutMs);
      return volume;
    } catch (error) {
      console.error(`[volumes] Leaving out ${mountPath}:`, error);
      return undefined;
    }
  }
  let rclone: ChildProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  const stop = new AbortController();
  try {
    await fs.promises.mkdir(mountPath, { recursive: true });
    const cache = await createVolumeCache(volume);
    // A killed rclone leaves its control socket behind, and a new one for the same drive could not bind it.
    await fs.promises.rm(controlSocket(volumeId), { force: true });
    const unmountedDev = (await fs.promises.stat(mountPath)).dev;
    const hostApiUrl = process.env.SUPERAGENT_HOST_API_URL ?? '';
    const token = process.env.PROXY_TOKEN ?? '';
    const child = spawn('rclone', rcloneMountArgs(volumeId, mountPath, hostApiUrl, cacheMode, caseInsensitive, ignoreSize, dirCacheSeconds, cache, readOnly), {
      env: { ...process.env, RCLONE_WEBDAV_BEARER_TOKEN: token },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    rclone = child;
    await Promise.race([
      untilMountAnswers(mountPath, unmountedDev, () => stop.signal.aborted, () => volumeAnswers(hostApiUrl, volumeId, token, stop.signal)),
      new Promise((_, reject) => {
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error(`rclone exited with code ${code}`)));
        timer = setTimeout(() => reject(new Error('mount timed out')), MOUNT_TIMEOUT_MS);
      }),
    ]).finally(() => stop.abort());
    return { ...volume, rclone: child, cache };
  } catch (error) {
    console.error(`[volumes] Leaving out ${mountPath}:`, error);
    rclone?.kill();
    await execFileAsync('fusermount3', ['-uz', mountPath]).catch(() => {});
    // An empty folder left here would take writes that never reach the volume.
    await fs.promises.rmdir(mountPath).catch(() => {});
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function mountVolumes(mounts: ContainerMount[]): Promise<void> {
  // Before any session starts: a session's CLI keeps the env it started with, and a live sync can add a git drive later.
  shareGitDriveAuth(process.env, process.env.SUPERAGENT_HOST_API_URL ?? '', process.env.PROXY_TOKEN ?? '');
  const processes = await Promise.all(mounts.map((v) => mountVolume(v)));
  // Read after the mount settles, so a slow index never delays noticing that rclone exited.
  mounted = await Promise.all(processes.filter((m): m is NonNullable<typeof m> => m !== undefined)
    .map(async (m) => ({ ...m, index: await readIndex(path.join(MOUNTS_DIR, m.name)) })));
  finished = undefined;
  // Every 30 s, open sessions or not, as other drives change when their source does. A live sync can add a git drive later.
  refreshTimer ??= setInterval(() => { void refreshGitDrives(); }, GIT_REFRESH_MS).unref();
}

let refreshTimer: NodeJS.Timeout | undefined;
let refreshing: Promise<void> | undefined;

/**
 * Moves each git drive to its branch, one at a time, rereads the index of each that moved for the next session's
 * prompt, and tells the host each state it does not have yet.
 */
export function refreshGitDrives(): Promise<void> {
  return refreshing ??= (async () => {
    for (const { volumeId, name, git, readOnly } of mounted) {
      if (!git) continue;
      const mountPath = path.join(MOUNTS_DIR, name);
      const moved = await refreshGitDrive(mountPath, { git, readOnly }, AbortSignal.timeout(GIT_REFRESH_MS))
        .catch((error) => { console.warn(`[volumes] Could not update ${mountPath}:`, error); return false; });
      // A sync may have replaced the entry while this one updated.
      const current = () => mounted.find((m) => m.volumeId === volumeId);
      if (moved) {
        const index = await readIndex(mountPath);
        const entry = current();
        if (entry) entry.index = index;
      }
      await reportGitDriveOnce(volumeId, mountPath, git, current, AbortSignal.timeout(GIT_REFRESH_MS));
    }
  })().finally(() => { refreshing = undefined; });
}

async function reportGitDriveOnce(volumeId: string, mountPath: string, git: { branch: string }, current: () => (typeof mounted)[number] | undefined, signal: AbortSignal): Promise<void> {
  try {
    const state = await gitDriveState(mountPath, git, signal);
    const key = JSON.stringify(state);
    if (current()?.reported === key) return;
    await reportGitDrive(volumeId, state, signal);
    const entry = current();
    if (entry) entry.reported = key;
  } catch (error) {
    console.warn(`[volumes] Could not report ${mountPath}'s state:`, error);
  }
}

function rc(volumeId: string, command: string, params: object = {}): Promise<unknown> {
  return new Promise((resolve) => {
    const req = http.request({ socketPath: controlSocket(volumeId), path: `/${command}`, method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch {
          resolve(body);
        }
      });
      res.on('error', () => resolve(undefined));
    });
    // No answer means rclone is gone.
    req.on('error', () => resolve(undefined));
    req.end(JSON.stringify(params));
  });
}

const uploadQueueSchema = z.object({
  queue: z.array(z.object({ id: z.number(), name: z.string(), expiry: z.number(), uploading: z.boolean() })),
});

// Starts every waiting upload now rather than after the write-back delay, and returns all still queued or uploading.
async function startQueuedUploads(volumeId: string): Promise<string[]> {
  const reply = await rc(volumeId, 'vfs/queue');
  if (reply === undefined) return ['upload status unavailable'];
  const parsed = uploadQueueSchema.safeParse(reply);
  if (!parsed.success) {
    console.error('[volumes] Unexpected vfs/queue reply:', reply);
    return ['upload status unavailable'];
  }
  const { queue } = parsed.data;
  const waiting = queue.filter((u) => !u.uploading && u.expiry > 0);
  await Promise.all(waiting.map((u) => rc(volumeId, 'vfs/queue-set-expiry', { id: u.id, expiry: 0 })));
  return queue.map((u) => u.name);
}

// A closed file uploads in the background, and rclone drops that upload when stopped.
// Returns what was still pending once the deadline passes.
export async function waitForUploads(uploads: () => Promise<string[]>, deadline: number): Promise<string[]> {
  let pending: string[] = ['upload status not checked'];
  while (Date.now() < deadline) {
    // FUSE queues a file after close() has returned, so an answer right away can miss it.
    await new Promise((resolve) => setTimeout(resolve, 250));
    pending = await uploads();
    if (pending.length === 0) return [];
  }
  return pending;
}

function drainUploads(volumeId: string, deadline: number): Promise<boolean> {
  let empty = 0;
  return waitForUploads(async () => {
    const queue = await startQueuedUploads(volumeId);
    empty = queue.length === 0 ? empty + 1 : 0;
    return empty >= 2 ? [] : queue.length ? queue : ['checking uploads'];
  }, deadline).then((pending) => pending.length === 0);
}

export async function drainVolumeUploads(deadline: number): Promise<boolean> {
  // A sync in flight changes what is mounted: let it land first.
  await syncing;
  const drained = await Promise.all(mounted.filter((m) => m.rclone).map(({ volumeId }) => drainUploads(volumeId, deadline)));
  return drained.every(Boolean);
}

// Freeze the cache before moving it: a late upload must not remove the
// preserved copy. Killing rclone also prevents any further FUSE writes.
async function stopRclone(rclone: ChildProcess): Promise<void> {
  if (rclone.exitCode !== null || rclone.signalCode !== null) return;
  await new Promise<void>(resolve => {
    const timer = setTimeout(resolve, 1_000);
    rclone.once('exit', () => { clearTimeout(timer); resolve(); });
    rclone.kill('SIGKILL');
  });
}

async function settleCache(cache: string, drained: boolean): Promise<'removed' | 'recovered'> {
  if (drained) { await fs.promises.rm(cache, { recursive: true, force: true }); return 'removed'; }
  await preserveVolumeCache(cache);
  return 'recovered';
}

export function finishVolumeStop(drained: boolean): Promise<{ drained: boolean; recovered: number; recoveryErrors: number }> {
  return finished ??= (async () => {
    const result = { drained, recovered: 0, recoveryErrors: 0 };
    await Promise.all(mounted.map(async ({ rclone, cache }) => {
      if (!rclone || !cache) return;
      await stopRclone(rclone);
      try {
        if (await settleCache(cache, drained) === 'recovered') result.recovered++;
      } catch (error) {
        // The original cache is already durable in /workspace/.volume-cache.
        result.recoveryErrors++;
        console.error('[volumes] Could not finalize workspace cache:', error);
      }
    }));
    return result;
  })();
}

export async function unmountVolumes(deadline: number): Promise<void> {
  if (finished) { await finished; return; }
  // The host warns from the last state it took, and a stopped agent sends no more. Local git and one request: a
  // second past the drain's deadline at most.
  await Promise.all(mounted.flatMap(({ volumeId, name, git }) => git
    ? [reportGitDriveOnce(volumeId, path.join(MOUNTS_DIR, name), git, () => mounted.find((m) => m.volumeId === volumeId), AbortSignal.timeout(Math.max(deadline - Date.now(), 1_000)))]
    : []));
  const drained = await drainVolumeUploads(deadline);
  const result = await finishVolumeStop(drained);
  if (!result.drained) console.error('[volumes] Unfinished uploads preserved in the workspace:', result);
}

// rclone records each cached file it has not finished uploading as dirty. Read once it has exited, so nothing changes under the read.
// Anything unreadable counts as unsent.
export async function cacheHoldsUnsent(cache: string): Promise<boolean> {
  const meta = path.join(cache, 'vfsMeta');
  let files: string[];
  try {
    files = (await fs.promises.readdir(meta, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ENOENT');
  }
  for (const file of files) {
    let item: unknown;
    try {
      item = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    } catch {
      return true;
    }
    const parsed = vfsItemSchema.safeParse(item);
    if (!parsed.success || parsed.data.Dirty) return true;
  }
  return false;
}

// A live removal keeps the agent's sessions running, so a write can land after the drain: rclone's own record decides once it has stopped.
async function removeVolume(volume: (typeof mounted)[number]): Promise<'removed' | 'recovered' | 'failed'> {
  const mountPath = path.join(MOUNTS_DIR, volume.name);
  if (!volume.rclone || !volume.cache) {
    if (volume.git) await detachGitDrive(volume.volumeId, mountPath, volume.git, AbortSignal.timeout(REMOVE_DRAIN_MS))
      .catch((error) => console.warn(`[volumes] ${mountPath} stays in ArtifactFS:`, error));
    await fs.promises.rm(mountPath, { force: true });
    return 'removed';
  }
  // rclone's control socket can stop answering. The deadline holds then too, and the cache is kept.
  const drained = await withinStopDeadline(drainUploads(volume.volumeId, Date.now() + REMOVE_DRAIN_MS), AbortSignal.timeout(REMOVE_DRAIN_MS)).catch(() => false);
  await stopRclone(volume.rclone);
  await execFileAsync('fusermount3', ['-uz', mountPath]).catch(() => {});
  let settled: Awaited<ReturnType<typeof removeVolume>>;
  try {
    settled = await settleCache(volume.cache, drained && !(await cacheHoldsUnsent(volume.cache)));
  } catch (error) {
    console.error(`[volumes] Could not finalize ${mountPath}'s cache; it remains in the workspace:`, error);
    settled = 'failed';
  }
  // An empty folder left here would take writes that never reach the volume.
  await fs.promises.rmdir(mountPath).catch(() => {});
  return settled;
}

let syncing: Promise<unknown> = Promise.resolve();

/**
 * Mounts and unmounts so the container holds `volumes`, and keeps what it has mounted for an id in `leave`.
 * One sync runs at a time. Returns whether anything the agent sees changed, and how many removed drives kept unsent files in recovery.
 */
export function syncVolumes(volumes: ContainerMount[], leave: string[]): Promise<{ changed: boolean; recovered: number; recoveryErrors: number }> {
  const run = syncing.then(() => reconcile(volumes, new Set(leave)));
  syncing = run.catch(() => {});
  return run;
}

async function reconcile(volumes: ContainerMount[], leave: Set<string>): Promise<{ changed: boolean; recovered: number; recoveryErrors: number }> {
  const before = JSON.stringify(mountedDrives());
  const wanted = new Map(volumes.map((v) => [v.volumeId, v]));
  const drop = mounted.filter((m) => {
    if (leave.has(m.volumeId)) return false;
    return !wanted.has(m.volumeId);
  });
  const removed = await Promise.all(drop.map(removeVolume));
  mounted = mounted.filter((m) => !drop.includes(m)).map((m) => {
    const want = wanted.get(m.volumeId);
    return want ? { ...want, rclone: m.rclone, cache: m.cache, index: m.index, reported: m.reported } : m;
  });
  // A folder another mount holds waits for a restart: a failed mount over it would take the other down.
  const added = await Promise.all(volumes.filter((v) => !mounted.some((m) => m.volumeId === v.volumeId || m.name === v.name)).map((v) => mountVolume(v, LIVE_GIT_MOUNT_MS)));
  mounted.push(...await Promise.all(added.filter((m): m is NonNullable<typeof m> => m !== undefined)
    .map(async (m) => ({ ...m, index: await readIndex(path.join(MOUNTS_DIR, m.name)) }))));
  return {
    changed: JSON.stringify(mountedDrives()) !== before,
    recovered: removed.filter((r) => r === 'recovered').length,
    recoveryErrors: removed.filter((r) => r === 'failed').length,
  };
}

export function mountedDrives(): { name: string; path: string; readOnly: boolean; sourceLabel?: string; agentNote?: string }[] {
  return mounted.map((m) => ({ name: m.volumeName ?? m.name, path: path.join(MOUNTS_DIR, m.name), readOnly: m.readOnly ?? false, sourceLabel: m.sourceLabel, agentNote: m.agentNote }));
}

export function mountedVolumeIndexes(): { path: string; index: VolumeIndex }[] {
  return mounted.flatMap((m) => (m.index ? [{ path: path.join(MOUNTS_DIR, m.name), index: m.index }] : []));
}

export function mountedVolumeIds(): string[] {
  return mounted.map((m) => m.volumeId);
}
