import { describe, it, expect, vi, beforeEach } from 'vitest'

// settings.container.agentImage and resourceLimits.memory are interpolated
// into the shell-string `run` command start() builds. An invalid value must be
// refused before any runtime command that could carry it is executed.

// Record every command string handed to child_process.exec (which
// base-container-client promisifies into execAsync at module load).
const execCommands: string[] = []

vi.mock('child_process', () => {
  // promisify(exec) calls exec(command, options, callback) and resolves with
  // whatever the callback's second arg is. We resolve every command with an
  // { stdout, stderr } object so `const { stdout } = await execAsync(...)`
  // works, pattern-matching the few commands start() actually cares about.
  const exec = (
    command: string,
    optionsOrCb: unknown,
    maybeCb?: (err: Error | null, result?: { stdout: string; stderr: string }) => void
  ) => {
    const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as (
      err: Error | null,
      result?: { stdout: string; stderr: string }
    ) => void
    execCommands.push(command)

    // image inspect → image found (skip build); run → a container id; ps → no
    // used ports; everything else → empty. Only the health check fails.
    cb(null, { stdout: /run\s+-d/.test(command) ? 'fake-container-id' : '', stderr: '' })
    return {}
  }
  return {
    exec,
    execSync: vi.fn(),
    spawn: vi.fn(),
  }
})

vi.mock('net', () => {
  const createServer = vi.fn(() => {
    const listeners = new Map<string, () => void>()
    return {
      once: vi.fn((event: string, callback: () => void) => {
        listeners.set(event, callback)
      }),
      close: vi.fn(),
      listen: vi.fn(() => {
        queueMicrotask(() => listeners.get('listening')?.())
      }),
    }
  })

  return {
    default: { createServer },
    createServer,
  }
})

vi.mock('@shared/lib/error-reporting', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addErrorBreadcrumb: vi.fn(),
}))

vi.mock('@shared/lib/config/settings', () => ({
  getSettings: vi.fn(() => ({
    enableToolSearch: false,
    container: {
      agentImage: 'superagent/agent:test',
      containerRunner: 'docker',
      resourceLimits: { cpu: 2, memory: '2g' },
    },
  })),
}))

vi.mock('@shared/lib/llm-provider', () => ({
  activeLlmProviderFrom: vi.fn(() => ({
    getContainerEnvVars: () => ({}),
    toolSearchEnv: () => 'false',
  })),
}))

vi.mock('@shared/lib/config/data-dir', () => ({
  getAgentWorkspaceDir: vi.fn(() => '/tmp/sup212-workspace'),
}))

vi.mock('fs', () => {
  const noop = vi.fn()
  return {
    default: { mkdirSync: noop, writeFileSync: noop, unlinkSync: noop },
    mkdirSync: noop,
    writeFileSync: noop,
    unlinkSync: noop,
  }
})

import { BaseContainerClient } from './base-container-client'
import type { ContainerConfig, ContainerInfo } from './types'

/**
 * Concrete subclass whose health check always fails immediately (no 60s real
 * wait), and which reports the container as stopped at the start() early-return
 * guard so we proceed into the run+health path instead of short-circuiting.
 */
class TestContainerClient extends BaseContainerClient {
  protected getRunnerCommand(): string {
    return 'docker'
  }
  // Report stopped so start() runs the full path.
  async getInfoFromRuntime(): Promise<ContainerInfo> {
    return { status: 'stopped', port: null }
  }
  // Fail fast so we don't sit in waitForHealthy's 60s loop.
  async waitForHealthy(): Promise<boolean> {
    return false
  }
}

describe('start() refuses container settings that would inject into the run command', () => {
  const settingsWith = (container: { agentImage: string; memory: string }) => ({
    enableToolSearch: false,
    container: {
      agentImage: container.agentImage,
      containerRunner: 'docker',
      resourceLimits: { cpu: 2, memory: container.memory },
    },
  }) as unknown as import('@shared/lib/config/settings').AppSettings

  beforeEach(() => {
    execCommands.length = 0
  })

  it.each([
    { agentImage: 'superagent/agent:test; touch /tmp/pwned', memory: '2g' },
    { agentImage: '$(touch /tmp/pwned)', memory: '2g' },
    { agentImage: 'superagent/agent:test', memory: '2g; touch /tmp/pwned' },
    { agentImage: 'superagent/agent:test', memory: '2g --privileged' },
  ])('refuses %j before running any command that names it', async (container) => {
    const client = new TestContainerClient({ agentId: 'abc123' } as ContainerConfig)
    await expect(client.start({ settings: settingsWith(container) })).rejects.toThrow(/invalid container/i)
    expect(execCommands.some((c) => c.includes('pwned') || c.includes('--privileged'))).toBe(false)
    expect(execCommands.some((c) => /run\s+-d/.test(c))).toBe(false)
  })
})
