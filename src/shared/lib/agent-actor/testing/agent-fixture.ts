import { agentReference } from '../agent-reference'
import type { AgentReference } from '../types'

/** A catalog result for tests that supply their own membership or stub route resolution. */
export function agentFixture(slug: string): AgentReference {
  return agentReference({
    slug, name: slug, createdAt: new Date(0),
    avatar: { color: 'tonal-cobalt', shape: 'circle' },
    placement: { runtime: 'local', workspaceHandle: null },
  })
}

/** Read-only catalog for a test that exercises actors against a fake database or filesystem. */
export async function catalogFixture(...slugs: string[]) {
  const { vi } = await import('vitest')
  const original = await vi.importActual<typeof import('../agent-catalog')>('@shared/lib/agent-actor/agent-catalog')
  const saved = new Map(slugs.map((slug) => [slug, agentFixture(slug)]))
  const get = async (slug: string) => saved.get(slug) ?? null
  return {
    ...original,
    agents: {
      ...original.agents,
      get, resolveRecord: get,
      resolveMany: async (ids: readonly string[]) => new Map(ids.map((slug) => [slug, saved.get(slug) ?? null])),
      list: async () => [...saved.values()],
      getMany: async (ids: string[]) => [...saved.values()].filter((agent) => ids.includes(agent.slug)),
      exists: async (slug: string) => saved.has(slug),
      resolve: async (slug: string) => saved.has(slug) ? slug : null,
      require: async (slug: string) => {
        const agent = saved.get(slug)
        if (!agent) throw new Error(`Agent not found: ${slug}`)
        return agent
      },
    },
  }
}
