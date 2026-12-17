import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'events'
import { createServer, type Server } from 'node:http'
import { connect as connectTcp, type AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'

let upstreamPort = 0
const lastTarget = vi.hoisted(() => ({ headers: {} as Record<string, string> }))

vi.mock('@shared/lib/agent-actor', () => ({
  agents: {
    resolveRecord: async (slug: string) => ({
      slug,
      container: {
        webSocketTarget: async (path: string, options: { headers: Record<string, string> }) => {
          lastTarget.headers = options.headers
          return { url: `ws://127.0.0.1:${upstreamPort}${path}`, headers: {} }
        },
      },
    }),
  },
}))
vi.mock('./agent-websocket-auth', () => ({ authenticateAgentWebSocket: async () => true }))
// Only `good` is a valid pass, and it opens agent-1's open-slide until `PASS_EXPIRES_AT`.
const PASS_EXPIRES_AT = 4_000_000_000_000
const passErrors = vi.hoisted(() => ({ SignedFileUrlError: class SignedFileUrlError extends Error {} }))
vi.mock('@shared/lib/signed-file-urls/signed-file-urls', () => passErrors)
vi.mock('@shared/lib/dashboard-pass/dashboard-pass', () => ({
  authorizeDashboardPass: async (token: string) => {
    if (token !== 'good') throw new passErrors.SignedFileUrlError('Invalid or expired dashboard pass')
    return { pass: { u: 'alice', s: 's', a: 'agent-1', d: 'open-slide', w: 0 } }
  },
  dashboardPassExpiresAt: () => PASS_EXPIRES_AT,
}))
const captureException = vi.hoisted(() => vi.fn())
vi.mock('@shared/lib/error-reporting', () => ({ captureException }))

import {
  admitArtifactStream,
  artifactUpstreamOpened,
  artifactWebSocketForwardHeaders,
  bridgeArtifactStream,
  parseArtifactWebSocketRoute,
  setupArtifactStreamProxy,
  type AdmittedArtifactStream,
} from './artifact-stream-proxy'

function request(headers: Record<string, string>) {
  return {
    headers,
    socket: Object.assign(new EventEmitter(), {
      encrypted: false,
      remoteAddress: '127.0.0.1',
    }),
  } as any
}

describe('artifact WebSocket route', () => {
  it('maps the public dashboard path to the container proxy path', () => {
    expect(
      parseArtifactWebSocketRoute('/api/agents/agent-1/artifacts/open-slide/__vite_hmr'),
    ).toEqual({
      routeAgentId: 'agent-1',
      artifactSlug: 'open-slide',
      publicBasePath: '/api/agents/agent-1/artifacts/open-slide/',
      containerPath: '/artifacts/open-slide/__vite_hmr',
    })
  })

  it('rejects malformed and invalid artifact paths', () => {
    expect(parseArtifactWebSocketRoute('/api/agents/a/browser/stream')).toBeNull()
    expect(parseArtifactWebSocketRoute('/api/agents/a/artifacts/../hmr')).toBeNull()
    expect(parseArtifactWebSocketRoute('/api/agents/a/artifacts/OpenSlide/hmr')).toBeNull()
  })
})

describe('artifact WebSocket under a dashboard pass', () => {
  it('admits on the pass alone, only for its own dashboard, and closes at the pass\'s expiry', async () => {
    const route = (pass: string, slug = 'open-slide') => parseArtifactWebSocketRoute(`/api/d/${pass}/api/agents/agent-1/artifacts/${slug}/__vite_hmr`)!
    expect(route('good')).toMatchObject({ pass: 'good', publicBasePath: '/api/agents/agent-1/artifacts/open-slide/' })

    // The viewer's sign-in would pass (the mock), but a socket under a pass is admitted on the pass only.
    expect(await admitArtifactStream(route('forged'), '', request({}))).toEqual({ status: 403 })
    expect(await admitArtifactStream(route('good', 'other-board'), '', request({}))).toEqual({ status: 403 })
    expect(await admitArtifactStream(route('good'), '', request({ cookie: 'dash=1' }))).toMatchObject({ closeAt: PASS_EXPIRES_AT })
    expect(lastTarget.headers).not.toHaveProperty('cookie')
  })

  it('admits a socket without a pass only when sign-in is off', async () => {
    const plain = parseArtifactWebSocketRoute('/api/agents/agent-1/artifacts/open-slide/__vite_hmr')!
    expect(await admitArtifactStream(plain, '', request({}))).toMatchObject({ agentSlug: 'agent-1' })
    vi.stubEnv('AUTH_MODE', 'true')
    try {
      expect(await admitArtifactStream(plain, '', request({}))).toEqual({ status: 403 })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('closes both sockets when the pass expires', () => {
    vi.useFakeTimers()
    try {
      const socket = () => Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, close: vi.fn(), send: vi.fn() }) as any
      const client = socket()
      const upstream = socket()
      bridgeArtifactStream(client, upstream, parseArtifactWebSocketRoute('/api/agents/agent-1/artifacts/open-slide/')!, Date.now() + 1000)
      vi.advanceTimersByTime(999)
      expect(client.close).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(client.close).toHaveBeenCalledWith(1000, undefined)
      expect(upstream.close).toHaveBeenCalledWith(1000, undefined)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('artifact WebSocket forwarding headers', () => {
  it('adds the mount contract and strips handshake/host-auth internals', () => {
    const result = artifactWebSocketForwardHeaders(
      request({
        host: 'gamut.example',
        origin: 'https://gamut.example',
        cookie: 'dashboard=abc',
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': 'secret',
        'x-superagent-host-token': 'do-not-forward',
      }),
      '/api/agents/a/artifacts/slides/',
    )

    expect(result['x-forwarded-prefix']).toBe('/api/agents/a/artifacts/slides')
    expect(result['x-forwarded-host']).toBe('gamut.example')
    expect(result['x-forwarded-proto']).toBe('https')
    expect(result['x-forwarded-for']).toBe('127.0.0.1')
    expect(result.cookie).toBe('dashboard=abc')
    expect(result).not.toHaveProperty('sec-websocket-key')
    expect(result).not.toHaveProperty('x-superagent-host-token')
  })
})

describe('artifact WebSocket proxy', () => {
  let proxy: Server
  let dashboard: WebSocketServer
  const clients: WebSocket[] = []
  const dashboardSockets: WebSocket[] = []

  beforeAll(async () => {
    dashboard = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    // Like Vite's HMR server, the dashboard speaks first, often in the same read as its handshake.
    dashboard.on('connection', (socket) => {
      dashboardSockets.push(socket)
      socket.send('connected')
    })
    await new Promise((resolve) => dashboard.once('listening', resolve))
    upstreamPort = (dashboard.address() as AddressInfo).port

    proxy = createServer()
    setupArtifactStreamProxy(proxy as never)
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  })

  afterAll(async () => {
    clients.forEach((client) => client.terminate())
    dashboard.clients.forEach((client) => client.terminate())
    await new Promise((resolve) => proxy.close(resolve))
    await new Promise((resolve) => dashboard.close(resolve))
  })

  it('relays the message the dashboard sends as it accepts the socket', async () => {
    const { port } = proxy.address() as AddressInfo
    const client = new WebSocket(`ws://127.0.0.1:${port}/api/agents/agent-1/artifacts/open-slide/__vite_hmr`)
    clients.push(client)
    const first = new Promise<string>((resolve, reject) => {
      client.once('message', (data) => resolve(data.toString()))
      client.once('error', reject)
    })
    await expect(first).resolves.toBe('connected')
  })

  it('closes the dashboard socket when the browser handshake is refused after the dashboard opened', async () => {
    const { port } = proxy.address() as AddressInfo
    const opened = dashboardSockets.length
    // No Sec-WebSocket-Key: ws answers 400 and never hands the socket over.
    const tcp = connectTcp(port, '127.0.0.1')
    tcp.write(
      'GET /api/agents/agent-1/artifacts/open-slide/__vite_hmr HTTP/1.1\r\n'
      + 'Host: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\r\n',
    )
    const response = await new Promise<string>((resolve) => tcp.once('data', (data) => resolve(data.toString())))
    expect(response).toMatch(/^HTTP\/1\.1 400/)
    await vi.waitFor(() => {
      expect(dashboardSockets).toHaveLength(opened + 1)
      expect(dashboardSockets[opened].readyState).toBe(WebSocket.CLOSED)
    })
    tcp.destroy()
  })
})

describe('artifactUpstreamOpened', () => {
  const admitted = {
    agentSlug: 'agent-1',
    route: parseArtifactWebSocketRoute('/api/agents/agent-1/artifacts/open-slide/__vite_hmr')!,
    target: { url: '', headers: {} },
  } as AdmittedArtifactStream
  let refusing: Server

  beforeAll(async () => {
    // Answers every upgrade with a plain 404, as a dashboard with no socket at that path does.
    refusing = createServer((_req, res) => res.writeHead(404).end())
    refusing.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n'))
    await new Promise<void>((resolve) => refusing.listen(0, '127.0.0.1', resolve))
  })

  afterAll(async () => {
    await new Promise((resolve) => refusing.close(resolve))
  })

  it('resolves false and reports when the dashboard refuses the upgrade', async () => {
    captureException.mockClear()
    const onOpen = vi.fn()
    const upstream = new WebSocket(`ws://127.0.0.1:${(refusing.address() as AddressInfo).port}/hmr`)
    await expect(artifactUpstreamOpened(upstream, admitted, onOpen)).resolves.toBe(false)
    expect(onOpen).not.toHaveBeenCalled()
    expect(captureException).toHaveBeenCalledOnce()
  })

  it('resolves false and reports when the dashboard socket errors', async () => {
    captureException.mockClear()
    const closed = createServer()
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
    const { port } = closed.address() as AddressInfo
    await new Promise((resolve) => closed.close(resolve))
    const onOpen = vi.fn()
    await expect(artifactUpstreamOpened(new WebSocket(`ws://127.0.0.1:${port}/hmr`), admitted, onOpen)).resolves.toBe(false)
    expect(onOpen).not.toHaveBeenCalled()
    expect(captureException).toHaveBeenCalledOnce()
  })

  it('resolves false with no report when the browser goes away while it connects', async () => {
    captureException.mockClear()
    const hanging = createServer()
    hanging.on('upgrade', () => {})
    await new Promise<void>((resolve) => hanging.listen(0, '127.0.0.1', resolve))
    const browserGone = new AbortController()
    const onOpen = vi.fn()
    const upstream = new WebSocket(`ws://127.0.0.1:${(hanging.address() as AddressInfo).port}/hmr`)
    const opened = artifactUpstreamOpened(upstream, admitted, onOpen, browserGone.signal)
    browserGone.abort()
    await expect(opened).resolves.toBe(false)
    await vi.waitFor(() => expect(upstream.readyState).toBe(WebSocket.CLOSED))
    expect(onOpen).not.toHaveBeenCalled()
    expect(captureException).not.toHaveBeenCalled()
    hanging.closeAllConnections()
    await new Promise((resolve) => hanging.close(resolve))
  })
})
