import { beforeAll, describe, expect, it, vi } from 'vitest'
import { agentRegistry, initializeAgentRegistry } from '@shared/lib/agent-actor'
import { stopBackgroundServices } from './boot'
import { CloudflareAgentActor } from './objects/cloudflare-agent-actor'

const { listAgents, shutdownServices } = vi.hoisted(() => ({ listAgents: vi.fn(), shutdownServices: vi.fn() }))
vi.mock('../api', () => ({ default: { fetch: vi.fn() } }))
vi.mock('@shared/lib/services/agent-service', () => ({ listAgents }))
vi.mock('@shared/lib/startup', () => ({ shutdownServices }))

describe('stopBackgroundServices', () => {
  // As a boot wires the agents: each is a shim, and making one calls nothing.
  beforeAll(() => initializeAgentRegistry((slug) => new CloudflareAgentActor(slug, { AGENT: {} as never })))

  it('gives the shutdown every agent of the org to stop, not only the ones this isolate has called', async () => {
    listAgents.mockResolvedValue([{ slug: 'sales' }, { slug: 'support' }])
    // The task manager's isolate ran a scheduled task of this agent only.
    agentRegistry.get('sales')
    let held: string[] = []
    shutdownServices.mockImplementation(async () => {
      held = agentRegistry.held().map((actor) => actor.slug).sort()
    })

    await stopBackgroundServices()

    expect(held).toEqual(['sales', 'support'])
  })
})
