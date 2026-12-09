import { spawn, type ChildProcess } from 'child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { ChromeProvider } from './chrome-provider'

// The agent's container asks whether its Chrome still runs when its connection
// to Chrome drops: that is how a Chrome the user quit is noticed. The answer
// comes from the process itself, so it is right before the darwin exit poll
// has noticed anything.

type Instances = Map<string, { process: ChildProcess | null; pid: number }>
const instancesOf = (provider: ChromeProvider) => (provider as unknown as { instances: Instances }).instances

const children: ChildProcess[] = []
function child(): ChildProcess {
  const proc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' })
  children.push(proc)
  return proc
}
const exited = (proc: ChildProcess) => new Promise<void>((resolve) => {
  if (proc.exitCode !== null || proc.signalCode !== null) resolve()
  else proc.once('exit', () => resolve())
})

afterEach(() => {
  for (const proc of children.splice(0)) proc.kill('SIGKILL')
})

describe('ChromeProvider.sessionState', () => {
  it('reads ended for an instance it has no Chrome for', async () => {
    expect(await new ChromeProvider().sessionState('agent-1')).toBe('ended')
  })

  it('reads a spawned Chrome as running until its process exits (linux, windows)', async () => {
    const provider = new ChromeProvider()
    const proc = child()
    instancesOf(provider).set('agent-1', { process: proc, pid: proc.pid! })
    expect(await provider.sessionState('agent-1')).toBe('running')
    proc.kill('SIGTERM')
    await exited(proc)
    expect(await provider.sessionState('agent-1')).toBe('ended')
  })

  it('reads a Chrome known only by its pid by whether that pid lives (darwin)', async () => {
    const provider = new ChromeProvider()
    const proc = child()
    instancesOf(provider).set('agent-1', { process: null, pid: proc.pid! })
    expect(await provider.sessionState('agent-1')).toBe('running')
    proc.kill('SIGKILL')
    await exited(proc)
    expect(await provider.sessionState('agent-1')).toBe('ended')
  })
})
