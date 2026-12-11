import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const CLONES_DIR = '/workspace/.drives';
// The host waits 60 s for every mount before it fails the agent's start, so one deadline covers a whole mount.
const MOUNT_TIMEOUT_MS = 40_000;

interface GitDrive {
  volumeId: string;
  mountPath: string;
  git: { branch: string; path: string };
  readOnly?: boolean;
}

function git(signal: AbortSignal, dir: string, ...args: string[]): Promise<unknown> {
  return execFileAsync('git', ['-C', dir, ...args], { signal });
}

/**
 * Has git send the container's token to the host's drive route only. Set in the process env, which the agent's shell
 * inherits, so the token is never in a command line, a log or a clone's config.
 */
export function shareGitDriveAuth(env: NodeJS.ProcessEnv, hostApiUrl: string, token: string): void {
  setGitConfig(env, `http.${hostApiUrl}/volume-git/.extraHeader`, `Authorization: Bearer ${token}`);
}

function setGitConfig(env: NodeJS.ProcessEnv, key: string, value: string): void {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  for (let i = 0; i < count; i++) if (env[`GIT_CONFIG_KEY_${i}`] === key) return;
  env[`GIT_CONFIG_KEY_${count}`] = key;
  env[`GIT_CONFIG_VALUE_${count}`] = value;
  env.GIT_CONFIG_COUNT = String(count + 1);
}

/**
 * Clones the drive's branch into `clonesDir` once, and links `mountPath` to it (or to its folder). A clone from an
 * earlier start is only fetched, and fast-forwarded if read-only, never reset, so the agent's commits and uncommitted
 * edits survive a restart.
 */
export async function mountGitDrive(drive: GitDrive, remote: string, author: { id: string; name: string }, clonesDir = CLONES_DIR, timeoutMs = MOUNT_TIMEOUT_MS): Promise<void> {
  const dir = path.join(clonesDir, drive.volumeId);
  const signal = AbortSignal.timeout(timeoutMs);
  if (fs.existsSync(path.join(dir, '.git'))) {
    // The host's address can change between starts.
    await git(signal, dir, 'remote', 'set-url', 'origin', remote);
    await git(signal, dir, 'fetch', '--quiet', 'origin').catch((error) => console.warn(`[volumes] Fetch failed for ${drive.mountPath}:`, error));
  } else {
    // Cloned beside its folder and renamed once complete, so a clone found at start is never half made.
    // A clone a failed or killed start left behind is removed here.
    const partial = `${dir}.partial`;
    await fs.promises.rm(partial, { recursive: true, force: true });
    await fs.promises.mkdir(clonesDir, { recursive: true });
    await execFileAsync('git', ['clone', '--quiet', '--filter=blob:none', '--single-branch', '--branch', drive.git.branch,
      ...(drive.git.path ? ['--sparse'] : []), '--', remote, partial], { signal });
    if (drive.git.path) await git(signal, partial, 'sparse-checkout', 'set', '--cone', '--', drive.git.path);
    await fs.promises.rename(partial, dir);
  }
  // In the clone's own config, so the agent commits as itself in its drives only. Local, so it takes no deadline.
  await execFileAsync('git', ['-C', dir, 'config', 'user.name', author.name]);
  await execFileAsync('git', ['-C', dir, 'config', 'user.email', `${author.id}@agents.gamut.invalid`]);
  // The agent never pulls a read-only drive, so it moves to the branch here, unless that would replace commits or files of
  // its own. Its files then refuse writes. chmod and find take no deadline, so a fetch that used it up still leaves the
  // tree read-only.
  if (drive.readOnly) {
    await execFileAsync('chmod', ['-R', 'u+w', dir]);
    await git(signal, dir, 'merge', '--ff-only', '--no-overwrite-ignore', '--quiet', `origin/${drive.git.branch}`).catch((error) => console.warn(`[volumes] Fast-forward failed for ${drive.mountPath}:`, error));
    await execFileAsync('find', [dir, '-path', path.join(dir, '.git'), '-prune', '-o', '!', '-type', 'l', '-exec', 'chmod', 'a-w', '{}', '+']);
  } else if (!(await fs.promises.access(dir, fs.constants.W_OK).then(() => true, () => false))) {
    await execFileAsync('chmod', ['-R', 'u+w', dir]);
  }
  // An empty folder left from an earlier mount, or a link to an old clone, is replaced by the link.
  await fs.promises.rm(drive.mountPath, { recursive: false, force: true }).catch(() => fs.promises.rmdir(drive.mountPath));
  await fs.promises.symlink(drive.git.path ? path.join(dir, drive.git.path) : dir, drive.mountPath);
}
