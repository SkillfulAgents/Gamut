import { execFile, spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

// ArtifactFS keeps each drive's git data, unpushed edits and downloaded files here, so they survive a restart.
const AFS_ROOT = '/workspace/.drives/.artifact-fs';
// Outside /workspace, so nothing that walks the workspace downloads a whole drive.
const MOUNT_ROOT = '/drives';
// The host waits 60 s for every mount before it fails the agent's start, so one deadline covers a whole mount.
const MOUNT_TIMEOUT_MS = 40_000;
const PREFETCH_TIMEOUT_MS = 600_000;
// Files per request, so the host never packs a whole large drive at once.
const PREFETCH_BATCH = 1000;

interface GitDrive {
  volumeId: string;
  mountPath: string;
  git: { branch: string };
  readOnly?: boolean;
}

/** Commits on the drive not on its branch, commits on the branch not on the drive, and paths the agent changed without committing. */
export interface GitDriveState { ahead: number; behind: number; dirty: number }

type Attach = (volumeId: string, remote: string, branch: string, signal: AbortSignal) => Promise<string>;

async function git(signal: AbortSignal | undefined, dir: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', dir, ...args], { signal })).stdout.trim();
}

/**
 * Has git send the container's token to the host's drive route only. Set in the process env, which the agent's shell
 * and ArtifactFS inherit, so the token is never in a command line, a log or a drive's config.
 */
export function shareGitDriveAuth(env: NodeJS.ProcessEnv, hostApiUrl: string, token: string): void {
  setGitConfig(env, `http.${hostApiUrl}/volumes/.extraHeader`, `Authorization: Bearer ${token}`);
}

function setGitConfig(env: NodeJS.ProcessEnv, key: string, value: string): void {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  for (let i = 0; i < count; i++) if (env[`GIT_CONFIG_KEY_${i}`] === key) return;
  env[`GIT_CONFIG_KEY_${count}`] = key;
  env[`GIT_CONFIG_VALUE_${count}`] = value;
  env.GIT_CONFIG_COUNT = String(count + 1);
}

let daemon: ChildProcess | undefined;

function artifactFs(signal: AbortSignal, ...args: string[]): Promise<unknown> {
  return execFileAsync('artifact-fs', args, { env: { ...process.env, ARTIFACT_FS_ROOT: AFS_ROOT }, signal });
}

/** Mounts the drive's branch with ArtifactFS, and returns its folder once git can read it. */
async function attachWithArtifactFs(volumeId: string, remote: string, branch: string, signal: AbortSignal): Promise<string> {
  await fs.promises.mkdir(AFS_ROOT, { recursive: true });
  // One daemon mounts every drive, and picks up a drive registered after it started.
  if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) {
    daemon = spawn('artifact-fs', ['daemon', '--root', MOUNT_ROOT], { env: { ...process.env, ARTIFACT_FS_ROOT: AFS_ROOT }, stdio: ['ignore', 'inherit', 'inherit'] });
    daemon.once('error', (error) => console.error('[volumes] ArtifactFS did not start:', error));
  }
  // A drive from an earlier start keeps its data. prepare retries a first clone that failed and leaves a ready one alone.
  // ArtifactFS fetches every 30 s from the host, which checks GitHub. It never moves the branch: refreshGitDrive does.
  const known = await artifactFs(signal, 'status', '--name', volumeId).then(() => true, () => false);
  if (known) await artifactFs(signal, 'prepare', '--name', volumeId);
  else await artifactFs(signal, 'add-repo', '--name', volumeId, '--remote', remote, '--ref', `refs/heads/${branch}`, '--mount-root', MOUNT_ROOT, '--async', '--refresh', '30s');
  // ArtifactFS holds every call in a mount until its clone is ready, and the mount appears within its next registry poll.
  const dir = path.join(MOUNT_ROOT, volumeId);
  while (!(await git(signal, dir, 'rev-parse', '--verify', '--quiet', 'HEAD').then(() => true, () => false))) {
    if (signal.aborted) throw new Error(`${dir} was not ready in time`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return dir;
}

/**
 * Moves a drive to the branch ArtifactFS last fetched, and returns whether its files changed. Local only: the fetch is
 * ArtifactFS's. A read-only drive drops what the agent changed in it. A writable one only fast-forwards, so the agent's
 * commits, and its edits to files the branch changed, hold it where it is.
 */
export async function refreshGitDrive(dir: string, drive: Pick<GitDrive, 'git' | 'readOnly'>, signal: AbortSignal): Promise<boolean> {
  // The agent's own git is running in the drive: the next round moves it.
  if (fs.existsSync(await git(signal, dir, 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock'))) return false;
  const target = `origin/${drive.git.branch}`;
  const before = await git(signal, dir, 'rev-parse', 'HEAD');
  const moved = before !== await git(signal, dir, 'rev-parse', target);
  if (drive.readOnly) {
    const now = await gitDriveState(dir, drive.git, signal);
    if (!moved && !now.dirty) return false;
    // Commits made while the drive was writable stay, holding it behind its branch: only edits go.
    await git(signal, dir, 'reset', '--hard', '--quiet', now.ahead ? 'HEAD' : target);
    await git(signal, dir, 'clean', '-fdq');
  } else if (moved) await git(signal, dir, 'merge', '--ff-only', '--no-overwrite-ignore', '--quiet', target).catch(() => {});
  return await git(signal, dir, 'rev-parse', 'HEAD') !== before;
}

/**
 * Takes a detached drive out of ArtifactFS, which stops its fetches. A drive holding unpushed work (other branches and
 * stashes included) stays registered: a drive the host lists again after a failed health check comes back with it.
 */
export async function detachGitDrive(volumeId: string, dir: string, drive: GitDrive['git'], signal: AbortSignal): Promise<void> {
  const [now, branches, stashes] = await Promise.all([
    gitDriveState(dir, drive, signal),
    git(signal, dir, 'rev-list', '--count', '--branches', '--not', '--remotes'),
    git(signal, dir, 'stash', 'list'),
  ]);
  if (!now.ahead && !now.dirty && branches === '0' && !stashes) await artifactFs(signal, 'remove-repo', '--name', volumeId);
}

/** The drive against the branch ArtifactFS last fetched. Local only. */
export async function gitDriveState(dir: string, drive: GitDrive['git'], signal: AbortSignal): Promise<GitDriveState> {
  const [counts, status] = await Promise.all([
    git(signal, dir, 'rev-list', '--left-right', '--count', `HEAD...origin/${drive.branch}`),
    git(signal, dir, 'status', '--porcelain'),
  ]);
  const [ahead, behind] = counts.split(/\s+/).map(Number);
  return { ahead, behind, dirty: status ? status.split('\n').length : 0 };
}

/** Tells the host where the drive stands, so detaching or deleting it warns of work GitHub lacks. */
export async function reportGitDrive(volumeId: string, state: GitDriveState, signal: AbortSignal): Promise<void> {
  const response = await fetch(`${process.env.SUPERAGENT_HOST_API_URL ?? ''}/volumes/${volumeId}/git/state`, {
    method: 'POST', signal, body: JSON.stringify(state),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.PROXY_TOKEN ?? ''}` },
  });
  if (!response.ok) throw new Error(`The host refused the drive's state (HTTP ${response.status})`);
}

// ArtifactFS writes a new drive's git config right after its clone, and git fails a second writer instead of waiting.
async function setDriveConfig(signal: AbortSignal, dir: string, ...args: string[]): Promise<void> {
  for (;;) {
    try {
      await git(undefined, dir, ...args);
      return;
    } catch (error) {
      const locked = error instanceof Error && 'stderr' in error && /could not lock config file .*: File exists/.test(String(error.stderr));
      if (!locked || signal.aborted) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** Mounts the drive, moves it to its branch, and links `mountPath` to it. A folder drive's repository is that folder. */
export async function mountGitDrive(drive: GitDrive, remote: string, author: { id: string; name: string }, timeoutMs = MOUNT_TIMEOUT_MS, attach: Attach = attachWithArtifactFs): Promise<void> {
  const signal = AbortSignal.timeout(timeoutMs);
  const dir = await attach(drive.volumeId, remote, drive.git.branch, signal);
  // Local, so these wait only on ArtifactFS's lock, up to the mount's deadline (a lock left by a killed git holds them that long). The host's address can change between starts. The identity is in the drive's own
  // git config, so the agent commits as itself in its drives only.
  await setDriveConfig(signal, dir, 'remote', 'set-url', 'origin', remote);
  await setDriveConfig(signal, dir, 'config', 'user.name', author.name);
  await setDriveConfig(signal, dir, 'config', 'user.email', `${author.id}@agents.gamut.invalid`);
  // The host refuses a push behind GitHub and asks for a merging `git pull`; git refuses to pull diverged branches with no mode set.
  await setDriveConfig(signal, dir, 'config', 'pull.rebase', 'false');
  void prefetchGitDrive(dir, AbortSignal.timeout(PREFETCH_TIMEOUT_MS)).catch((error) => console.warn(`[volumes] Could not download ${drive.mountPath}:`, error));
  await refreshGitDrive(dir, drive, signal).catch((error) => console.warn(`[volumes] Could not update ${drive.mountPath}:`, error));
  // An empty folder left from an earlier mount, or a link to an old one, is replaced by the link.
  await fs.promises.rm(drive.mountPath, { recursive: false, force: true }).catch(() => fs.promises.rmdir(drive.mountPath));
  await fs.promises.symlink(dir, drive.mountPath);
}

/**
 * Downloads the files the drive's head lacks, a batch per request. ArtifactFS asks for one file at a time, so the first
 * `git status` (the drive's state report runs one each refresh) would otherwise take a request per file.
 */
export async function prefetchGitDrive(dir: string, signal: AbortSignal, batch = PREFETCH_BATCH): Promise<void> {
  const listed = await execFileAsync('git', ['-C', dir, 'rev-list', '--objects', '--no-object-names', '--missing=print', '--no-walk', 'HEAD'], { signal, maxBuffer: 256 * 1024 * 1024 });
  const missing = listed.stdout.split('\n').filter((entry) => entry.startsWith('?')).map((entry) => entry.slice(1));
  for (let at = 0; at < missing.length; at += batch) {
    const fetch = execFileAsync('git', ['-C', dir, '-c', 'fetch.negotiationAlgorithm=noop', 'fetch', 'origin', '--no-tags', '--no-write-fetch-head', '--recurse-submodules=no', '--filter=blob:none', '--stdin'], { signal });
    fetch.child.stdin?.end(`${missing.slice(at, at + batch).join('\n')}\n`);
    await fetch;
  }
}
