import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile, execFileSync } from 'child_process'
import * as http from 'http'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { gitDriveState, mountGitDrive, prefetchGitDrive, refreshGitDrive, shareGitDriveAuth } from './git-drive'

let tmp: string
let remote: string
const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })

function pushFromElsewhere(file: string, text: string) {
  const other = fs.mkdtempSync(path.join(tmp, 'other-'))
  run(tmp, 'clone', '-q', remote, other)
  fs.writeFileSync(path.join(other, file), text)
  run(other, 'add', '.')
  run(other, 'commit', '-qm', `teammate ${file}`)
  run(other, 'push', '-q', 'origin', 'main')
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-drive-')))
  const bare = path.join(tmp, 'remote.git')
  run(tmp, 'init', '-q', '--bare', '-b', 'main', bare)
  run(bare, 'config', 'uploadpack.allowFilter', 'true')
  remote = `file://${bare}`
  const seed = path.join(tmp, 'seed')
  run(tmp, 'clone', '-q', remote, seed)
  fs.mkdirSync(path.join(seed, 'docs'))
  fs.writeFileSync(path.join(seed, 'README.md'), 'top\n')
  fs.writeFileSync(path.join(seed, 'docs', 'a.md'), 'a\n')
  run(seed, 'add', '.')
  run(seed, 'commit', '-qm', 'seed')
  run(seed, 'push', '-q', 'origin', 'HEAD:main')
  fs.mkdirSync(path.join(tmp, 'mounts'))
})
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }) })

// ArtifactFS's own 30 s refresh: it fetches and never moves the branch.
const artifactFsFetch = (dir: string) => run(dir, 'fetch', '-q', 'origin')

// Stands in for ArtifactFS, which needs FUSE: a blobless clone of the drive's branch, made once.
async function attach(volumeId: string, _remote: string, branch: string): Promise<string> {
  const dir = path.join(tmp, 'drives', volumeId)
  if (!fs.existsSync(dir)) run(tmp, 'clone', '-q', '--filter=blob:none', '--branch', branch, remote, dir)
  return dir
}

const AGENT = { id: 'agent-1', name: 'Researcher' }
const drive = (volumeId: string) => ({ volumeId, mountPath: path.join(tmp, 'mounts', volumeId), git: { branch: 'main' } })
const head = (dir: string) => run(dir, 'log', '--format=%s', '-1').trim()

describe('mountGitDrive', () => {
  // The host serves a folder drive as that folder's own repository, so every drive links to its repository's root.
  it("links the mount to the drive's repository, with no token in its config", async () => {
    await mountGitDrive(drive('whole'), remote, AGENT, undefined, attach)
    expect(fs.realpathSync(drive('whole').mountPath)).toBe(path.join(tmp, 'drives', 'whole'))
    expect(fs.readdirSync(drive('whole').mountPath).sort()).toEqual(['.git', 'README.md', 'docs'])
    expect(fs.readFileSync(path.join(tmp, 'drives', 'whole', '.git', 'config'), 'utf8')).not.toMatch(/extraHeader|Authorization/)
  })

  it('moves the drive at mount to the branch ArtifactFS last fetched, with no fetch of its own', async () => {
    const d = drive('wake')
    await mountGitDrive(d, remote, AGENT, undefined, attach)
    pushFromElsewhere('theirs.md', 'x\n')
    await mountGitDrive(d, remote, AGENT, undefined, attach)
    expect(head(d.mountPath)).toBe('seed')
    artifactFsFetch(path.join(tmp, 'drives', 'wake'))
    await mountGitDrive(d, remote, AGENT, undefined, attach)
    expect(head(d.mountPath)).toBe('teammate theirs.md')
  })

  it("commits as the agent in its drive, and leaves another repository's identity alone", async () => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: tmp }
    shareGitDriveAuth(env, 'http://host', 'tok')
    const d = drive('me')
    await mountGitDrive(d, remote, AGENT, undefined, attach)
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: d.mountPath, env })
    expect(execFileSync('git', ['log', '-1', '--format=%an <%ae>'], { cwd: d.mountPath, env, encoding: 'utf8' }).trim()).toBe('Researcher <agent-1@agents.gamut.invalid>')
    const other = fs.mkdtempSync(path.join(tmp, 'repo-'))
    execFileSync('git', ['init', '-q'], { cwd: other, env })
    execFileSync('git', ['config', 'user.email', 'alice@example.com'], { cwd: other, env })
    execFileSync('git', ['config', 'user.name', 'Alice'], { cwd: other, env })
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: other, env })
    expect(execFileSync('git', ['log', '-1', '--format=%an <%ae>'], { cwd: other, env, encoding: 'utf8' }).trim()).toBe('Alice <alice@example.com>')
  })
  it("waits out ArtifactFS's own write to a new drive's git config", async () => {
    const lock = path.join(tmp, 'drives', 'locked', '.git', 'config.lock')
    const held = async (...args: Parameters<typeof attach>) => {
      const dir = await attach(...args)
      fs.writeFileSync(lock, '')
      setTimeout(() => fs.rmSync(lock), 300)
      return dir
    }
    await mountGitDrive(drive('locked'), remote, AGENT, undefined, held)
    expect(run(drive('locked').mountPath, 'config', 'user.name').trim()).toBe('Researcher')
  })

  it('fails at once on any other git config error', async () => {
    const broken = async (...args: Parameters<typeof attach>) => {
      const dir = await attach(...args)
      fs.writeFileSync(path.join(dir, '.git', 'config'), '[broken\n')
      return dir
    }
    await expect(mountGitDrive(drive('broken'), remote, AGENT, undefined, broken)).rejects.toThrow()
  })

  it("gives up on a git config lock that outlasts the mount's deadline", async () => {
    const stuck = async (...args: Parameters<typeof attach>) => {
      const dir = await attach(...args)
      fs.writeFileSync(path.join(dir, '.git', 'config.lock'), '')
      return dir
    }
    await expect(mountGitDrive(drive('stuck'), remote, AGENT, 2000, stuck)).rejects.toThrow(/could not lock config file/)
  })

  it('merges on a plain git pull after a push was refused, as the refusal asks', async () => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: tmp, GIT_CONFIG_NOSYSTEM: '1' }
    const d = drive('pull')
    await mountGitDrive(d, remote, AGENT, undefined, attach)
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'mine'], { cwd: d.mountPath, env })
    pushFromElsewhere('theirs.md', 'x\n')
    const mine = run(d.mountPath, 'rev-parse', 'HEAD').trim()
    execFileSync('git', ['pull', '-q', '--no-edit'], { cwd: d.mountPath, env })
    expect(run(d.mountPath, 'log', '-1', '--format=%P').trim().split(' ')).toEqual([mine, run(d.mountPath, 'rev-parse', 'origin/main').trim()])
  })
})

describe('prefetchGitDrive', () => {
  it("downloads every file of a new drive's head, and none of its history", async () => {
    pushFromElsewhere('README.md', 'changed\n')
    // As ArtifactFS clones: no checkout, so no file is downloaded yet.
    const dir = path.join(tmp, 'lazy')
    run(tmp, 'clone', '-q', '--filter=blob:none', '--no-checkout', remote, dir)
    const missing = (...revs: string[]) => run(dir, 'rev-list', '--objects', '--missing=print', ...revs).split('\n').filter((entry) => entry.startsWith('?')).length
    expect(missing('--no-walk', 'HEAD')).toBe(2)
    await prefetchGitDrive(dir, AbortSignal.timeout(10_000), 1)
    expect(missing('--no-walk', 'HEAD')).toBe(0)
    expect(missing('HEAD')).toBe(1)
  })
})

describe('refreshGitDrive', () => {
  const branch = { branch: 'main' }
  const refresh = (dir: string, readOnly = false) => {
    artifactFsFetch(dir)
    return refreshGitDrive(dir, { git: branch, readOnly }, AbortSignal.timeout(10_000))
  }

  it("fast-forwards a writable drive and keeps the agent's edits to other files, and reports no move when nothing changed", async () => {
    const dir = await attach('w', remote, 'main')
    expect(await refresh(dir)).toBe(false)
    fs.writeFileSync(path.join(dir, 'README.md'), 'mine, not committed\n')
    pushFromElsewhere('theirs.md', 'x\n')
    expect(await refresh(dir)).toBe(true)
    expect(head(dir)).toBe('teammate theirs.md')
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe('mine, not committed\n')
  })

  it('holds a writable drive with unpushed commits, or with edits to a file the branch changed', async () => {
    const dir = await attach('held', remote, 'main')
    fs.writeFileSync(path.join(dir, 'README.md'), 'mine, not committed\n')
    pushFromElsewhere('README.md', 'theirs\n')
    expect(await refresh(dir)).toBe(false)
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe('mine, not committed\n')
    run(dir, 'commit', '-qam', 'mine')
    pushFromElsewhere('other.md', 'x\n')
    expect(await refresh(dir)).toBe(false)
    expect(head(dir)).toBe('mine')
  })

  it("resets a read-only drive to its branch, dropping the agent's edits but not commits made while it was writable", async () => {
    const dir = await attach('ro', remote, 'main')
    fs.writeFileSync(path.join(dir, 'README.md'), 'stray edit\n')
    pushFromElsewhere('README.md', 'theirs\n')
    expect(await refresh(dir, true)).toBe(true)
    expect(head(dir)).toBe('teammate README.md')
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe('theirs\n')

    fs.writeFileSync(path.join(dir, 'docs', 'a.md'), 'mine\n')
    run(dir, 'commit', '-qam', 'unpushed')
    fs.writeFileSync(path.join(dir, 'README.md'), 'stray edit\n')
    pushFromElsewhere('other.md', 'x\n')
    await refresh(dir, true)
    expect(head(dir)).toBe('unpushed')
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe('theirs\n')
    expect(await gitDriveState(dir, branch, AbortSignal.timeout(10_000))).toEqual({ ahead: 1, behind: 1, dirty: 0 })

    // Every round drops them, whether or not the branch moved.
    fs.writeFileSync(path.join(dir, 'README.md'), 'stray again\n')
    fs.writeFileSync(path.join(dir, 'new.md'), 'stray file\n')
    expect(await refresh(dir, true)).toBe(false)
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe('theirs\n')
    expect(fs.existsSync(path.join(dir, 'new.md'))).toBe(false)
  })

  it('counts unpushed commits, commits behind, and uncommitted paths', async () => {
    const dir = await attach('state', remote, 'main')
    run(dir, 'commit', '-q', '--allow-empty', '-m', 'one')
    run(dir, 'commit', '-q', '--allow-empty', '-m', 'two')
    fs.writeFileSync(path.join(dir, 'README.md'), 'edit\n')
    fs.writeFileSync(path.join(dir, 'new.md'), 'new\n')
    pushFromElsewhere('theirs.md', 'x\n')
    artifactFsFetch(dir)
    expect(await gitDriveState(dir, branch, AbortSignal.timeout(10_000))).toEqual({ ahead: 2, behind: 1, dirty: 2 })
  })

  it("leaves a drive alone while the agent's git holds its index, from a folder drive's link too", async () => {
    const dir = await attach('busy', remote, 'main')
    pushFromElsewhere('theirs.md', 'x\n')
    fs.writeFileSync(path.join(dir, '.git', 'index.lock'), '')
    expect(await refresh(path.join(dir, 'docs'))).toBe(false)
    fs.rmSync(path.join(dir, '.git', 'index.lock'))
    expect(await refresh(path.join(dir, 'docs'))).toBe(true)
  })
})

describe('shareGitDriveAuth', () => {
  it("sends the token to the host's drive route only, once however many drives mount", async () => {
    const seen: Record<string, string | undefined> = {}
    const server = http.createServer((req, res) => { seen[req.url!.split('/')[1]] = req.headers.authorization; res.writeHead(404).end() })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    const host = `http://127.0.0.1:${address.port}`
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: tmp }
    shareGitDriveAuth(env, host, 'tok')
    shareGitDriveAuth(env, host, 'tok')
    expect(env.GIT_CONFIG_COUNT).toBe('1')
    const lsRemote = (url: string) => new Promise(resolve => execFile('git', ['ls-remote', url], { env }, resolve))
    await lsRemote(`${host}/volumes/d1/git`)
    await lsRemote(`${host}/elsewhere/d1`)
    server.close()
    expect(seen.volumes).toBe('Bearer tok')
    expect(seen.elsewhere).toBeUndefined()
  })
})
