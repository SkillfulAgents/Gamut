import { execFileSync, spawn } from 'child_process'
import { randomUUID } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { redactOwnKeysHook } from './own-keys'

const AGENT_KEY = `synth_${'ab12'.repeat(16)}`
const PLATFORM_KEY = `plat_sa_${'cd34'.repeat(12)}`

beforeEach(() => {
  vi.stubEnv('PROXY_TOKEN', AGENT_KEY)
  vi.stubEnv('PLATFORM_AUTH_TOKEN', `${PLATFORM_KEY}::member_1`)
})
afterEach(() => vi.unstubAllEnvs())

describe('redactOwnKeysHook', () => {
  const run = (tool_response: unknown) =>
    redactOwnKeysHook(
      { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, tool_response, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: '/' },
      't',
      { signal: new AbortController().signal },
    )

  it('hides both keys anywhere in a tool result', async () => {
    const content = `a "${AGENT_KEY}"\nb ${PLATFORM_KEY}::member_2 c ${PLATFORM_KEY}`
    await expect(run({ file: { content }, [AGENT_KEY]: 3, last: null })).resolves.toEqual({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        updatedToolOutput: { file: { content: 'a "[redacted]"\nb [redacted]::member_2 c [redacted]' }, '[redacted]': 3, last: null },
      },
    })
  })

  it('leaves a result without a key alone', async () => {
    await expect(run({ stdout: 'synth_ and nothing else' })).resolves.toEqual({})
    await expect(run(undefined)).resolves.toEqual({})
    vi.stubEnv('PROXY_TOKEN', '')
    vi.stubEnv('PLATFORM_AUTH_TOKEN', undefined)
    await expect(run({ stdout: 'text' })).resolves.toEqual({})
  })
})

describe('redact-output.pl', () => {
  /** Resolves at exit with the code, and after every writer closed with the output. */
  function run(command: string, { merge = false } = {}) {
    const script = path.join(__dirname, '..', 'redact-output.pl')
    const child = merge
      ? spawn('/bin/sh', ['-c', 'exec perl "$0" "$1" 2>&1', script, command])
      : spawn('perl', [script, command])
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    return {
      child,
      code: new Promise((resolve) => child.on('exit', resolve)),
      output: new Promise<{ stdout: string; stderr: string }>((resolve) => child.on('close', () => resolve({ stdout, stderr }))),
    }
  }

  it('hides both keys in a command that fails and keeps its exit code and streams', async () => {
    const { code, output } = run('echo "$PROXY_TOKEN"; echo "$PLATFORM_AUTH_TOKEN" >&2; exit 3')
    expect(await code).toBe(3)
    expect(await output).toEqual({ stdout: '[redacted]\n', stderr: '[redacted]::member_1\n' })
  })

  it('hides a key written in two parts', async () => {
    const { output } = run('printf %s "$(echo $PROXY_TOKEN | cut -c1-30)"; sleep 0.3; printf %s "$(echo $PROXY_TOKEN | cut -c31-)"')
    expect((await output).stdout).toBe('[redacted]')
  })

  it('returns while a child still runs, and hides a key split across that moment', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'own-keys-'))
    const go = path.join(dir, 'go')
    const { code, output } = run(
      `(until [ -e '${go}' ]; do sleep 0.05; done; echo "$(echo $PROXY_TOKEN | cut -c31-)") & printf %s "$(echo $PROXY_TOKEN | cut -c1-30)"`,
    )
    expect(await code).toBe(0)
    fs.writeFileSync(go, '')
    expect((await output).stdout).toBe('[redacted]\n')
    fs.rmSync(dir, { recursive: true })
  })

  it('ends a stream that no child holds', async () => {
    const { child, code } = run('printf yes; sleep 4 >/dev/null &')
    const started = Date.now()
    let stdout = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    await Promise.all([code, new Promise((resolve) => child.stdout.on('end', resolve))])
    expect(Date.now() - started).toBeLessThan(3000)
    expect(stdout).toBe('yes')
  })

  it('gives the whole output at exit and stays out of a process search while a child runs', async () => {
    const worker = `own-keys-worker-${randomUUID()}`
    const { child, code } = run(`printf yes; (exec -a ${worker} sleep 4) &`)
    const started = Date.now()
    let stdout = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    await code
    await new Promise((resolve) => setTimeout(resolve, 200))
    const found = execFileSync('pgrep', ['-f', worker], { encoding: 'utf8' }).trim().split('\n')
    expect(Date.now() - started).toBeLessThan(3000)
    expect(stdout).toBe('yes')
    expect(found).toHaveLength(1)
  })

  it('passes large output whole', async () => {
    const { output } = run('seq 1 200000; echo "$PROXY_TOKEN"')
    const expected = Array.from({ length: 200000 }, (_, i) => `${i + 1}\n`).join('') + '[redacted]\n'
    expect((await output).stdout === expected).toBe(true)
  })

  it('keeps line order when the caller merged the streams', async () => {
    const { output } = run('for i in $(seq 1 50); do echo o$i; echo e$i >&2; done', { merge: true })
    const expected = Array.from({ length: 50 }, (_, i) => `o${i + 1}\ne${i + 1}\n`).join('')
    expect((await output).stdout).toBe(expected)
  })
})
