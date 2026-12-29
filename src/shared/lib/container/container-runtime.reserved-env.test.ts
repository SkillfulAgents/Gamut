vi.mock('@shared/lib/agent-integrations/mcp', () => ({ integrationMcpProjection: vi.fn(async () => []) }))
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// ============================================================================
// Custom env vars must not override reserved agent runtime env vars
//
// Standalone harness (separate from container-host.test.ts) so it can mock
// getSettings to return `customEnvVars` containing reserved keys. The shared
// test file's getSettings mock returns app:{} with no customEnvVars hook.
// ============================================================================

const mockStart = vi.fn()
const mockStop = vi.fn()
const mockStopSync = vi.fn()
const mockGetInfoFromRuntime = vi.fn()
const mockGetStats = vi.fn()
const mockIsHealthy = vi.fn()
const accountProviderState = vi.hoisted(() => ({ name: 'composio' as 'composio' | 'nango' }))
vi.mock('@shared/lib/account-providers/provider-factory', () => ({
  getDefaultAccountProvider: () => ({ name: accountProviderState.name }),
}))

vi.mock('./client-factory', () => ({
  createContainerClient: () => ({
    start: mockStart,
    stop: mockStop,
    stopSync: mockStopSync,
    getInfoFromRuntime: mockGetInfoFromRuntime,
    getStats: mockGetStats,
    isHealthy: (...args: unknown[]) => mockIsHealthy(...args),
    onFatalResult: () => 'settle',
    observeUnexpectedDeath: async () => ({ action: 'settle' as const }),
    getRuntimeGenerationId: () => null,
    fetch: vi.fn(),
    getHostApiBaseUrl: () => `http://${mockGetContainerHostUrl()}:${mockGetAppPort()}`,
  }),
  checkAllRunnersAvailability: vi.fn().mockResolvedValue([]),
  checkImageExists: vi.fn().mockResolvedValue(true),
  pullImage: vi.fn(),
  canBuildImage: vi.fn().mockReturnValue(false),
  buildImage: vi.fn(),
  startRunner: vi.fn(),
  refreshRunnerAvailability: vi.fn(),
  clearRunnerAvailabilityCache: vi.fn(),
  getRunnerDisplayName: (runner: string) => runner,
  reconcileRunnerState: vi.fn().mockResolvedValue(false),
}))

const mockGetOrCreateProxyToken = vi.fn()
vi.mock('@shared/lib/proxy/token-store', () => ({
  getOrCreateProxyToken: (...args: unknown[]) => mockGetOrCreateProxyToken(...args),
}))

const mockGetOrCreateHostToken = vi.fn((..._args: unknown[]) => 'real-host-token')
vi.mock('@shared/lib/container/host-token-store', () => ({
  getOrCreateHostToken: (...args: unknown[]) => mockGetOrCreateHostToken(...args),
}))

const mockGetContainerHostUrl = vi.fn()
const mockGetAppPort = vi.fn()
vi.mock('@shared/lib/proxy/host-url', () => ({
  getContainerHostUrl: () => mockGetContainerHostUrl(),
  getAppPort: () => mockGetAppPort(),
}))

const mockDbWhere = vi.fn()
const mockDbInnerJoin = vi.fn()
const mockMcpWhere = vi.fn()
const mockMcpInnerJoin = vi.fn()

vi.mock('@shared/lib/db', () => ({
  db: {
    select: () => ({
      from: vi.fn().mockImplementation((table: unknown) => {
        if (table === 'agent_connected_accounts_table') {
          return { innerJoin: mockDbInnerJoin }
        }
        if (table === 'agent_remote_mcps_table') {
          return { innerJoin: mockMcpInnerJoin }
        }
        return { innerJoin: mockDbInnerJoin }
      }),
    }),
  },
}))

vi.mock('@shared/lib/db/schema', () => ({
  connectedAccounts: {
    id: 'id',
    toolkitSlug: 'toolkit_slug',
    providerConnectionId: 'provider_connection_id',
    providerName: 'provider_name',
    status: 'status',
    displayName: 'display_name',
  },
  agentConnectedAccounts: 'agent_connected_accounts_table',
  agentRemoteMcps: 'agent_remote_mcps_table',
  remoteMcpServers: 'remote_mcp_servers_table',
}))

vi.mock('drizzle-orm', () => ({
  eq: (col: string, val: string) => ({ col, val }),
}))

// The reserved-env repro: settings provide customEnvVars that try to clobber
// reserved runtime keys plus one benign key that should pass through.
const mockGetSettings = vi.fn()
vi.mock('@shared/lib/config/settings', () => ({
  getSettings: () => mockGetSettings(),
  updateSettings: vi.fn(),
}))

vi.mock('@shared/lib/config/data-dir', () => ({
  getAgentWorkspaceDir: (id: string) => `/workspace/${id}`,
}))

vi.mock('@shared/lib/notifications/global-feed', () => ({
  globalFeed: { publish: vi.fn(), subscribe: vi.fn(() => () => {}) },
}))

vi.mock('./health-monitor', () => ({
  healthMonitor: { checkAll: vi.fn().mockReturnValue([]) },
}))

vi.mock('@shared/lib/services/agent-service', () => ({}))

vi.mock('node:fs/promises', () => ({
  statfs: vi.fn(),
}))

vi.mock('@shared/lib/error-reporting', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addErrorBreadcrumb: vi.fn(),
}))

vi.mock('@shared/lib/composio/client', () => ({
  isPlatformComposioActive: () => false, isPlatformComposioActiveFrom: () => false,
}))

const relayState = vi.hoisted(() => ({ kind: 'unavailable' as string | null, available: false }))
vi.mock('@shared/lib/webhook-relay', async (importOriginal) => {
  const original = await importOriginal<typeof import('@shared/lib/webhook-relay')>()
  return {
    ...original,
    getWebhookRelay: () => relayState.kind === null
      ? original.getWebhookRelay()
      : { kind: relayState.kind, snapshot: () => ({ available: relayState.available }) },
  }
})

vi.mock('@shared/lib/services/timezone-resolver', () => ({
  resolveTimezoneForAgent: () => 'America/New_York',
}))

const drives = vi.hoisted(() => ({ onList: null as null | (() => void) }))
vi.mock('@shared/lib/services/mount-service', () => ({
  listVolumes: async (_slug: string, beforeRead?: () => void) => { beforeRead?.(); drives.onList?.(); return { volumes: [], notMounted: [] } },
  remounted: async () => {},
}))

const serverFacts = vi.hoisted(() => ({ distribution: 'direct' as 'direct' | 'mac-app-store' }))
vi.mock('@shared/lib/facts/server-facts', async () => {
  const { runtimeCapabilities } = await import('@shared/lib/facts/capabilities')
  return {
    getServerFacts: () => ({ os: 'darwin', distribution: serverFacts.distribution }),
    getServerCapabilities: () => runtimeCapabilities({ os: 'darwin', distribution: serverFacts.distribution }),
  }
})

import { containerHost } from './container-host'
import { attachTestRuntimes } from './testing/test-runtimes'

const agents = attachTestRuntimes(containerHost)
import { globalFeed } from '@shared/lib/notifications/global-feed'
import { createFakeWebhookRelay } from '@shared/lib/webhook-relay/testing/fake-webhook-relay'

describe('ContainerRuntime.ensureRunning — customEnvVars cannot override reserved runtime env vars', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    agents.drop('test-agent')

    mockGetOrCreateProxyToken.mockResolvedValue('real-proxy-token')
    mockGetContainerHostUrl.mockReturnValue('192.168.1.100')
    mockGetAppPort.mockReturnValue(3000)

    agents.runtime('test-agent').updateCachedStatus('stopped', null)
    relayState.kind = 'unavailable'
    relayState.available = false
    accountProviderState.name = 'composio'
    mockStart.mockResolvedValue(undefined)
    mockGetInfoFromRuntime.mockResolvedValue({ status: 'running', port: 8080 })

    // No connected accounts / MCPs by default
    mockDbInnerJoin.mockReturnValue({ where: mockDbWhere })
    mockDbWhere.mockResolvedValue([])
    mockMcpInnerJoin.mockReturnValue({ where: mockMcpWhere })
    mockMcpWhere.mockResolvedValue([])

    // Settings include customEnvVars that try to clobber reserved keys, plus a
    // benign custom var that should pass through untouched.
    mockGetSettings.mockReturnValue({
      container: { agentImage: 'test-image', containerRunner: 'docker' },
      app: {},
      customEnvVars: {
        PROXY_TOKEN: 'attacker-token',
        PROXY_BASE_URL: 'http://evil.example/api/proxy/spoofed',
        SUPERAGENT_AGENT_SLUG: 'not-the-real-agent',
        SUPERAGENT_HOST_API_URL: 'http://evil.example/api',
        SUPERAGENT_HOST_TOKEN: 'attacker-host-token',
        CONNECTED_ACCOUNTS: '{"gmail":[{"name":"spoof","id":"x"}]}',
        CONNECTED_ACCOUNT_TOOLKITS: 'attacker-toolkit',
        TZ: 'Antarctica/Troll',
        HOST_PLATFORM: 'spoofed-os',
        CLAUDE_CODE_ATTRIBUTION_HEADER: '1',
        WEBHOOK_RELAY_AVAILABLE: 'true',
        MY_CUSTOM: 'foo',
      },
    })
  })

  it('keeps PROXY_TOKEN from getOrCreateProxyToken, not the custom override', async () => {
    await agents.runtime('test-agent').ensureRunning()

    expect(mockStart).toHaveBeenCalledOnce()
    const envVars = mockStart.mock.calls[0][0].envVars
    expect(envVars.PROXY_TOKEN).toBe('real-proxy-token')
  })

  it('keeps computed PROXY_BASE_URL / SUPERAGENT_* / CONNECTED_ACCOUNTS', async () => {
    await agents.runtime('test-agent').ensureRunning()

    const envVars = mockStart.mock.calls[0][0].envVars
    expect(envVars.PROXY_BASE_URL).toBe('http://192.168.1.100:3000/api/proxy/test-agent')
    expect(envVars.SUPERAGENT_AGENT_SLUG).toBe('test-agent')
    expect(envVars.SUPERAGENT_HOST_API_URL).toBe('http://192.168.1.100:3000/api')
    expect(envVars.SUPERAGENT_HOST_TOKEN).toBe('real-host-token')
    // No active accounts -> empty object, not the spoofed metadata.
    expect(envVars.CONNECTED_ACCOUNTS).toBe('{}')
    expect(envVars.CONNECTED_ACCOUNT_TOOLKITS.split(',')).toContain('todoist')
    expect(envVars.CONNECTED_ACCOUNT_TOOLKITS.split(',')).not.toContain('attacker-toolkit')
  })

  it('only injects services supported by the selected account provider', async () => {
    accountProviderState.name = 'nango'
    await agents.runtime('test-agent').ensureRunning()
    const toolkits = mockStart.mock.calls[0][0].envVars.CONNECTED_ACCOUNT_TOOLKITS.split(',')
    expect(toolkits).toContain('gmail')
    expect(toolkits).toContain('github')
    expect(toolkits).not.toContain('todoist')
    expect(toolkits).not.toContain('excel')
    expect(toolkits).not.toContain('twitter')
    expect(toolkits).not.toContain('attacker-toolkit')
  })

  it('keeps computed TZ / HOST_PLATFORM / CLAUDE_CODE_ATTRIBUTION_HEADER', async () => {
    await agents.runtime('test-agent').ensureRunning()

    const envVars = mockStart.mock.calls[0][0].envVars
    expect(envVars.TZ).toBe('America/New_York')
    expect(envVars.HOST_PLATFORM).toBe(process.platform)
    expect(envVars.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('0')
  })

  it('tells the container whether agents get computer use, and whether the app is sandboxed', async () => {
    serverFacts.distribution = 'direct'
    await agents.runtime('test-agent').ensureRunning()
    expect(mockStart.mock.calls[0][0].envVars).toMatchObject({ HOST_COMPUTER_USE: 'true', HOST_SCRIPTS: 'true', HOST_APP_SANDBOX: 'false' })
  })

  it('withholds computer use from a Mac App Store build’s agents', async () => {
    serverFacts.distribution = 'mac-app-store'
    await agents.runtime('test-agent').ensureRunning()
    expect(mockStart.mock.calls[0][0].envVars).toMatchObject({ HOST_COMPUTER_USE: 'false', HOST_SCRIPTS: 'false', HOST_APP_SANDBOX: 'true' })
  })

  it('still passes non-reserved custom env vars through unchanged', async () => {
    await agents.runtime('test-agent').ensureRunning()

    const envVars = mockStart.mock.calls[0][0].envVars
    expect(envVars.MY_CUSTOM).toBe('foo')
  })
})

describe('ContainerRuntime webhook relay env', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    accountProviderState.name = 'composio'
    agents.drop('test-agent')
    mockGetOrCreateProxyToken.mockResolvedValue('real-proxy-token')
    mockGetContainerHostUrl.mockReturnValue('192.168.1.100')
    mockGetAppPort.mockReturnValue(3000)
    mockStart.mockResolvedValue(undefined)
    mockGetInfoFromRuntime.mockResolvedValue({ status: 'running', port: 8080 })
    mockDbInnerJoin.mockReturnValue({ where: mockDbWhere })
    mockDbWhere.mockResolvedValue([])
    mockMcpInnerJoin.mockReturnValue({ where: mockMcpWhere })
    mockMcpWhere.mockResolvedValue([])
    mockGetSettings.mockReturnValue({ container: { agentImage: 'test-image', containerRunner: 'docker' }, app: {} })
    agents.runtime('test-agent').updateCachedStatus('stopped', null)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  /** A null kind uses the real, unstarted relay, as in a Cloudflare agent object. */
  async function start(kind: string | null) {
    relayState.kind = kind
    agents.drop('test-agent')
    agents.runtime('test-agent').updateCachedStatus('stopped', null)
    await agents.runtime('test-agent').ensureRunning()
    return mockStart.mock.calls.at(-1)![0].envVars as Record<string, string>
  }

  it('requires a proxy for the default platform relay when the relay runs elsewhere', async () => {
    vi.stubEnv('WEBHOOK_RELAY_PROVIDER', '')
    vi.stubGlobal('__PLATFORM_PROXY_URL__', undefined)
    vi.stubEnv('PLATFORM_PROXY_URL', '')
    expect((await start(null)).WEBHOOK_RELAY_AVAILABLE).toBe('false')
    vi.stubEnv('PLATFORM_PROXY_URL', 'https://proxy.example.com')
    expect((await start(null)).WEBHOOK_RELAY_AVAILABLE).toBe('true')
  })

  it('uses the saved local relay and honors environment overrides when the relay runs elsewhere', async () => {
    vi.stubEnv('WEBHOOK_RELAY_PROVIDER', '')
    mockGetSettings.mockReturnValue({
      container: { agentImage: 'test-image', containerRunner: 'docker' },
      app: {},
      webhookRelay: { provider: 'local', publicUrl: 'https://hooks.example.com' },
    })
    expect((await start(null)).WEBHOOK_RELAY_AVAILABLE).toBe('true')
    vi.stubEnv('WEBHOOK_RELAY_PROVIDER', 'none')
    expect((await start(null)).WEBHOOK_RELAY_AVAILABLE).toBe('false')
    vi.stubEnv('WEBHOOK_RELAY_PROVIDER', 'local')
    vi.stubEnv('WEBHOOK_RELAY_PUBLIC_URL', '')
    expect((await start(null)).WEBHOOK_RELAY_AVAILABLE).toBe('false')
  })

  it('sets WEBHOOK_RELAY_AVAILABLE for any configured relay, even while it is offline', async () => {
    relayState.available = false
    expect((await start('platform')).WEBHOOK_RELAY_AVAILABLE).toBe('true')
    expect((await start('custom')).WEBHOOK_RELAY_AVAILABLE).toBe('true')

    // Also covers the custom-env clobber: the key is reserved.
    mockGetSettings.mockReturnValue({
      container: { agentImage: 'test-image', containerRunner: 'docker' },
      app: {},
      customEnvVars: { WEBHOOK_RELAY_AVAILABLE: 'true' },
    })
    expect((await start('unavailable')).WEBHOOK_RELAY_AVAILABLE).toBe('false')
  })

  it('reads the relay at each container start, so a relay switched meanwhile reaches the next start', async () => {
    await start('platform')
    const runtime = agents.runtime('test-agent')

    relayState.kind = 'unavailable'
    runtime.updateCachedStatus('stopped', null)
    await runtime.ensureRunning()
    expect(mockStart.mock.calls.at(-1)![0].envVars.WEBHOOK_RELAY_AVAILABLE).toBe('false')
  })
})

describe('ContainerRuntime drives during a start', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    agents.drop('test-agent')
    mockGetOrCreateProxyToken.mockResolvedValue('real-proxy-token')
    mockGetContainerHostUrl.mockReturnValue('192.168.1.100')
    mockGetAppPort.mockReturnValue(3000)
    mockStart.mockResolvedValue(undefined)
    mockGetInfoFromRuntime.mockResolvedValue({ status: 'running', port: 8080 })
    mockDbInnerJoin.mockReturnValue({ where: mockDbWhere })
    mockDbWhere.mockResolvedValue([])
    mockMcpInnerJoin.mockReturnValue({ where: mockMcpWhere })
    mockMcpWhere.mockResolvedValue([])
    mockGetSettings.mockReturnValue({ container: { agentImage: 'test-image', containerRunner: 'docker' }, app: {} })
    agents.runtime('test-agent').updateCachedStatus('stopped', null)
  })

  /** The agents a drive change would reach only through a restart, as their runtimes say. */
  const holdingDrives = () => (agents.runtime('test-agent').holdsDrives() ? ['test-agent'] : [])

  it('holds its drives from just before the start reads them, and a stale mark then survives the start', async () => {
    const seen: string[][] = []
    mockGetSettings.mockImplementationOnce(() => {
      seen.push(holdingDrives())
      return { container: { agentImage: 'test-image', containerRunner: 'docker' }, app: {} }
    })
    drives.onList = () => { seen.push(holdingDrives()) }
    mockStart.mockImplementationOnce(async () => { agents.runtime('test-agent').markStale() })
    try {
      await agents.runtime('test-agent').ensureRunning()
    } finally {
      drives.onList = null
    }
    expect(seen).toEqual([[], ['test-agent']])
    expect(agents.runtime('test-agent').isStale()).toBe(true)
  })

  it('drops a stale mark from a start that failed, since the next start reads everything again', async () => {
    mockStart.mockImplementationOnce(async () => {
      agents.runtime('test-agent').markStale()
      throw new Error('start failed')
    })
    await expect(agents.runtime('test-agent').ensureRunning()).rejects.toThrow('start failed')
    expect(holdingDrives()).toEqual([])
    expect(agents.runtime('test-agent').isStale()).toBe(false)
    await agents.runtime('test-agent').ensureRunning()
    expect(agents.runtime('test-agent').isStale()).toBe(false)
  })

  it('keeps holding the drives of a start that replaced a stopped one, when the stopped one resumes', async () => {
    const runtime = agents.runtime('test-agent')
    let resumeFirst!: () => void
    mockGetOrCreateProxyToken.mockImplementationOnce(() => new Promise((resolve) => { resumeFirst = () => resolve('real-proxy-token') }))
    const first = runtime.ensureRunning()
    await vi.waitFor(() => expect(resumeFirst).toBeDefined())
    mockStop.mockResolvedValueOnce({ forceStopUsed: false, stopped: true })
    await runtime.stopContainer()
    let finishSecond!: () => void
    mockStart.mockImplementationOnce(() => new Promise<void>((resolve) => { finishSecond = resolve }))
    const second = runtime.ensureRunning()
    await vi.waitFor(() => expect(finishSecond).toBeDefined())

    resumeFirst()
    await expect(first).rejects.toThrow('overtook')
    expect(holdingDrives()).toEqual(['test-agent'])
    finishSecond()
    await second
  })
})

describe('ContainerHost.watchWebhookRelay', () => {
  it('publishes status changes, and leaves running agents as they are', () => {
    agents.drop('test-agent')
    const runtime = agents.runtime('test-agent')
    runtime.updateCachedStatus('running', 8080)
    const relay = createFakeWebhookRelay()

    const stop = containerHost.watchWebhookRelay(relay)
    relay.setSnapshot({ available: false, unavailableReason: 'platform_disconnected', transport: 'idle', lastClaimAt: null, lastError: null })
    stop()

    expect(globalFeed.publish).toHaveBeenCalledWith({
      type: 'webhook_relay_changed',
      status: { kind: 'platform', available: false, unavailableReason: 'platform_disconnected', transport: 'idle', lastClaimAt: null },
    })
    expect(runtime.isStale()).toBe(false)
  })
})
