import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile, execFileSync } from 'child_process'
import * as http from 'http'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { mountGitDrive, shareGitDriveAuth } from './git-drive'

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
afterEach(() => { execFileSync('chmod', ['-R', 'u+w', tmp]); fs.rmSync(tmp, { recursive: true, force: true }) })

// Accepts connections and never answers, as a stalled host or network does.
async function stalledServer(): Promise<{ url: string; close: () => void }> {
  const sockets = new Set<import('net').Socket>()
  const server = http.createServer(() => {})
  server.on('connection', socket => sockets.add(socket))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return { url: `http://127.0.0.1:${address.port}/x.git`, close: () => { for (const s of sockets) s.destroy(); server.close() } }
}

const AGENT = { id: 'agent-1', name: 'Researcher' }
const drive = (volumeId: string, folder: string) => ({ volumeId, mountPath: path.join(tmp, 'mounts', volumeId), git: { branch: 'main', path: folder } })

describe('mountGitDrive', () => {
  it("clones into the clones folder and links the mount to the drive's folder, or to the clone root for a whole repository", async () => {
    await mountGitDrive(drive('folder', 'docs'), remote, AGENT, path.join(tmp, 'clones'))
    const mountPath = drive('folder', 'docs').mountPath
    expect(fs.readdirSync(mountPath)).toEqual(['a.md'])
    expect(fs.realpathSync(mountPath)).toBe(path.join(tmp, 'clones', 'folder', 'docs'))
    expect(fs.readFileSync(path.join(tmp, 'clones', 'folder', '.git', 'config'), 'utf8')).not.toMatch(/extraHeader|Authorization/)
    await mountGitDrive(drive('whole', ''), remote, AGENT, path.join(tmp, 'clones'))
    expect(fs.readdirSync(drive('whole', '').mountPath).sort()).toEqual(['.git', 'README.md', 'docs'])
  })

  it("only fetches on restart, keeping the agent's commits and uncommitted edits, and mounts the clone when that fetch stalls past the deadline", async () => {
    const d = drive('keep', '')
    await mountGitDrive(d, remote, AGENT, path.join(tmp, 'clones'))
    fs.writeFileSync(path.join(d.mountPath, 'mine.md'), 'committed\n')
    run(d.mountPath, 'add', '.')
    run(d.mountPath, 'commit', '-qm', 'mine')
    fs.writeFileSync(path.join(d.mountPath, 'README.md'), 'edited, not committed\n')
    pushFromElsewhere('theirs.md', 'x\n')
    await mountGitDrive(d, remote, AGENT, path.join(tmp, 'clones'))
    expect(fs.readFileSync(path.join(d.mountPath, 'README.md'), 'utf8')).toBe('edited, not committed\n')
    expect(run(d.mountPath, 'log', '--format=%s', '-1').trim()).toBe('mine')
    expect(run(d.mountPath, 'rev-list', '--count', 'HEAD..origin/main').trim()).toBe('1')
    run(d.mountPath, 'config', '--unset', 'user.email')
    const stalled = await stalledServer()
    await mountGitDrive(d, stalled.url, AGENT, path.join(tmp, 'clones'), 500)
    expect(fs.readFileSync(path.join(d.mountPath, 'README.md'), 'utf8')).toBe('edited, not committed\n')
    expect(run(d.mountPath, 'config', 'user.email').trim()).toBe('agent-1@agents.gamut.invalid')
    stalled.close()
  })

  it("leaves a read-only drive's files unwritable and fast-forwarded to the branch on restart, and writable again once the drive is", async () => {
    const d = { ...drive('ro', ''), readOnly: true }
    await mountGitDrive(d, remote, AGENT, path.join(tmp, 'clones'))
    expect(() => fs.writeFileSync(path.join(d.mountPath, 'README.md'), 'mine\n')).toThrow(expect.objectContaining({ code: 'EACCES' }))
    expect(() => fs.writeFileSync(path.join(d.mountPath, 'docs', 'new.md'), 'mine\n')).toThrow(expect.objectContaining({ code: 'EACCES' }))
    pushFromElsewhere('README.md', 'theirs\n')
    await mountGitDrive(d, remote, AGENT, path.join(tmp, 'clones'))
    expect(fs.readFileSync(path.join(d.mountPath, 'README.md'), 'utf8')).toBe('theirs\n')
    expect(run(d.mountPath, 'rev-parse', 'HEAD')).toBe(run(d.mountPath, 'rev-parse', 'origin/main'))
    expect(() => fs.writeFileSync(path.join(d.mountPath, 'README.md'), 'mine\n')).toThrow(expect.objectContaining({ code: 'EACCES' }))
    await mountGitDrive({ ...d, readOnly: false }, remote, AGENT, path.join(tmp, 'clones'))
    fs.writeFileSync(path.join(d.mountPath, 'README.md'), 'mine\n')
    fs.writeFileSync(path.join(d.mountPath, 'docs', 'new.md'), 'mine\n')
    fs.appendFileSync(path.join(d.mountPath, '.git', 'info', 'exclude'), 'local.md\n')
    fs.writeFileSync(path.join(d.mountPath, 'local.md'), 'mine\n')
    pushFromElsewhere('local.md', 'theirs\n')
    await mountGitDrive(d, remote, AGENT, path.join(tmp, 'clones'))
    expect(fs.readFileSync(path.join(d.mountPath, 'local.md'), 'utf8')).toBe('mine\n')
    run(d.mountPath, 'add', '.')
    run(d.mountPath, 'commit', '-qm', 'mine')
    await mountGitDrive(d, remote, AGENT, path.join(tmp, 'clones'))
    expect(run(d.mountPath, 'log', '--format=%s', '-1').trim()).toBe('mine')
    const stalled = await stalledServer()
    await mountGitDrive(d, stalled.url, AGENT, path.join(tmp, 'clones'), 500)
    stalled.close()
    expect(() => fs.writeFileSync(path.join(d.mountPath, 'README.md'), 'x\n')).toThrow(expect.objectContaining({ code: 'EACCES' }))
  })

  it("commits as the agent in its drive's clone, and leaves another repository's identity alone", async () => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: tmp }
    shareGitDriveAuth(env, 'http://host', 'tok')
    const d = drive('me', '')
    await mountGitDrive(d, remote, AGENT, path.join(tmp, 'clones'))
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: d.mountPath, env })
    expect(execFileSync('git', ['log', '-1', '--format=%an <%ae>'], { cwd: d.mountPath, env, encoding: 'utf8' }).trim()).toBe('Researcher <agent-1@agents.gamut.invalid>')
    const other = fs.mkdtempSync(path.join(tmp, 'repo-'))
    execFileSync('git', ['init', '-q'], { cwd: other, env })
    execFileSync('git', ['config', 'user.email', 'alice@example.com'], { cwd: other, env })
    execFileSync('git', ['config', 'user.name', 'Alice'], { cwd: other, env })
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: other, env })
    expect(execFileSync('git', ['log', '-1', '--format=%an <%ae>'], { cwd: other, env, encoding: 'utf8' }).trim()).toBe('Alice <alice@example.com>')
  })

  it('clones again over a clone a killed start left half made, and a failed clone leaves no drive', async () => {
    const clones = path.join(tmp, 'clones')
    fs.mkdirSync(path.join(clones, 'half.partial', '.git'), { recursive: true })
    await mountGitDrive(drive('half', 'docs'), remote, AGENT, clones)
    expect(fs.readdirSync(drive('half', 'docs').mountPath)).toEqual(['a.md'])
    expect(fs.existsSync(path.join(clones, 'half.partial'))).toBe(false)
    await expect(mountGitDrive(drive('gone', ''), `file://${tmp}/missing.git`, AGENT, clones)).rejects.toThrow()
    expect(fs.existsSync(path.join(clones, 'gone'))).toBe(false)
  })
})

describe('mount deadline', () => {
  it('gives up on a stalled first clone at the deadline and leaves no drive', async () => {
    const stalled = await stalledServer()
    const started = Date.now()
    await expect(mountGitDrive(drive('stalled', 'docs'), stalled.url, AGENT, path.join(tmp, 'clones'), 500)).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(fs.existsSync(path.join(tmp, 'clones', 'stalled'))).toBe(false)
    stalled.close()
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
    await lsRemote(`${host}/volume-git/d1`)
    await lsRemote(`${host}/elsewhere/d1`)
    server.close()
    expect(seen['volume-git']).toBe('Bearer tok')
    expect(seen.elsewhere).toBeUndefined()
  })
})
