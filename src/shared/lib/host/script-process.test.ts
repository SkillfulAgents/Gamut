import { spawn } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startScriptProcess } from './script-process'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Whether a process is still there. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Real processes: what is being tested is the operating system's part of it.
describe.skipIf(process.platform === 'win32')('startScriptProcess', () => {
  let dir: string
  const sh = (script: string) => startScriptProcess('/bin/sh', ['-c', script])
  const file = (name: string) => path.join(dir, name)
  const pidIn = (name: string) => Number(readFileSync(file(name), 'utf8'))
  const until = async (condition: () => boolean, ms = 3000) => {
    const deadline = Date.now() + ms
    while (!condition() && Date.now() < deadline) await sleep(20)
    expect(condition()).toBe(true)
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'script-process-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('gives the exit code and what the script printed', async () => {
    const script = sh('echo out; echo err >&2; exit 3')
    expect(await script.ended).toBe(3)
    expect(script.output()).toEqual({ stdout: 'out\n', stderr: 'err\n' })
  })

  it('shows what was printed while the script still runs', async () => {
    const script = sh('echo first; sleep 30')
    await until(() => script.output().stdout === 'first\n')
    await script.stop()
  })

  it('names the signal that ended a script', async () => {
    expect(await sh('kill -KILL $$').ended).toBe('SIGKILL')
  })

  it('ends as a shell says it when the interpreter is not there', async () => {
    const script = startScriptProcess('/no/such/interpreter', [])
    // 126 from bash, 127 from dash.
    expect([126, 127]).toContain(await script.ended)
    expect(script.output().stderr).toContain('/no/such/interpreter')
    await script.stop()
  })

  it('takes its arguments as they are, whatever is in them', async () => {
    const args = ['a  b', '$HOME `id` "q" \'s\'', 'line one\n\nline two\\n', '-n', '*', '']
    const script = startScriptProcess(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', ...args])
    expect(await script.ended).toBe(0)
    expect(JSON.parse(script.output().stdout)).toEqual(args)
  })

  // A crash runs no shutdown hook.
  it('stops with everything it started when this process is killed', async () => {
    const holder = file('holder.cjs')
    writeFileSync(holder, `
      const { startScriptProcess } = require(${JSON.stringify(path.resolve(__dirname, 'script-process.ts'))})
      startScriptProcess('/bin/sh', ['-c', ${JSON.stringify(`trap '' TERM; echo $$ > ${file('stubborn')}; sleep 60 & echo $! > ${file('child')}; while :; do sleep 0.1; done`)}])
      setInterval(() => {}, 1000)
    `)
    const app = spawn(process.execPath, ['--import', 'tsx', holder], { stdio: 'ignore' })
    await until(() => existsSync(file('child')) && readFileSync(file('child'), 'utf8') !== '', 10_000)
    expect(alive(pidIn('stubborn'))).toBe(true)
    app.kill('SIGKILL')
    await until(() => !alive(pidIn('child')) && !alive(pidIn('stubborn')), 5_000)
  })

  // The guard would be one more child, which never ends while the script runs.
  it.runIf(existsSync('/usr/bin/perl'))('lets a program wait for all its children', async () => {
    const script = startScriptProcess('/usr/bin/perl', ['-e', 'fork() or exit; 1 while wait() != -1; print "all done"'])
    const waiting = new Promise((resolve) => setTimeout(() => resolve('still waiting'), 3_000))
    expect(await Promise.race([script.ended, waiting])).toBe(0)
    expect(script.output().stdout).toBe('all done')
  })

  it('leaves no guard behind once the script ended', async () => {
    const script = sh(`echo $$ > ${file('pid')}`)
    await script.ended
    await until(() => { try { process.kill(-pidIn('pid'), 0); return false } catch { return true } })
  })

  it('gives a command that reads its input the end of it', async () => {
    const script = sh('cat; echo done')
    expect(await script.ended).toBe(0)
    expect(script.output().stdout).toBe('done\n')
  })

  it('stops everything the script started, in the foreground and in the background', async () => {
    const script = sh(`
      nohup sleep 30 >/dev/null 2>&1 & echo $! > ${file('background')}
      sh -c 'echo $$ > ${file('foreground')}; sleep 30; echo late > ${file('late')}'
    `)
    await until(() => existsSync(file('foreground')) && readFileSync(file('foreground'), 'utf8') !== '')
    await script.stop()

    expect(await script.ended).toBe('SIGTERM')
    await until(() => !alive(pidIn('foreground')) && !alive(pidIn('background')))
    expect(existsSync(file('late'))).toBe(false)
  })

  it('kills what ignores being asked to stop', async () => {
    const script = sh(`trap '' TERM; echo $$ > ${file('pid')}; while :; do sleep 0.1; done`)
    await until(() => existsSync(file('pid')) && readFileSync(file('pid'), 'utf8') !== '')
    await script.stop()
    expect(await script.ended).toBe('SIGKILL')
    await until(() => !alive(pidIn('pid')))
  })

  it('stopping a script that already ended does nothing', async () => {
    const script = sh('exit 0')
    await script.ended
    await script.stop()
    expect(await script.ended).toBe(0)
  })

  it('ends with the script, not with a command it left in the background, which runs on', async () => {
    // It holds the script's output open, and prints to it after the script ended.
    const script = sh(`(sleep 1; echo still here; echo ran > ${file('ran')}) & echo launched`)
    const started = Date.now()
    expect(await script.ended).toBe(0)
    expect(Date.now() - started).toBeLessThan(900)
    await until(() => existsSync(file('ran')))
    expect(script.output().stdout).toBe('launched\n')
  })

  it('keeps the start and the latest part of a long output', async () => {
    const script = sh(`echo first; head -c 3000000 /dev/zero | tr '\\0' x; echo; echo last`)
    expect(await script.ended).toBe(0)
    const { stdout } = script.output()
    expect(stdout.startsWith('first\n')).toBe(true)
    expect(stdout.endsWith('\nlast\n')).toBe(true)
    expect(stdout.length).toBeLessThan(1_000_100)
    // "first\n", the 3,000,000 characters, and "\nlast\n".
    expect(stdout).toContain(`[… ${3_000_012 - 1_000_000} characters left out …]`)
  })

  it('cuts a long output without leaving half a character', async () => {
    // One byte first, so the emoji (two UTF-16 units each) straddle both cuts.
    const script = startScriptProcess(process.execPath, ['-e', `process.stdout.write('a' + '😀'.repeat(700000))`])
    expect(await script.ended).toBe(0)
    const { stdout } = script.output()
    expect(stdout).toContain('characters left out')
    expect(stdout.isWellFormed()).toBe(true)
  })
})
