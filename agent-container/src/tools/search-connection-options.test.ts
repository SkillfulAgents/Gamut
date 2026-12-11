import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { createUserInputMcpServer } from '../mcp-server'

const toolName = 'search_connection_options'
let client: Client
async function search(args: Record<string, unknown> = {}) {
  const result = await client.request({ method: 'tools/call', params: { name: toolName, arguments: args } }, CallToolResultSchema)
  const [content] = result.content
  if (content?.type !== 'text') throw new Error('Expected a text result from connection search')
  return { text: content.text, isError: result.isError }
}

const slack = {
  service: 'slack', displayName: 'Slack', category: 'Communication',
  accounts: [
    { toolkit: 'slack', displayName: 'Slack', description: 'Team communication platform', assigned: 'active' },
    { toolkit: 'slackbot', displayName: 'Slack Bot', description: 'Workspace search and history with messaging as a Slack bot' },
  ],
  mcps: [],
  integrations: [{ provider: 'slack', name: 'Slack', guide: 'Required:\n- botToken' }],
  guidance: 'Talking with people as the agent → the integration.',
}

function hostReturns(body: unknown) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(body))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

beforeEach(async () => {
  vi.stubEnv('SUPERAGENT_HOST_API_URL', 'https://host/api')
  vi.stubEnv('PROXY_TOKEN', 'token')
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await createUserInputMcpServer().instance.connect(serverTransport)
  client = new Client({ name: 'connection-search-test', version: '1' })
  await client.connect(clientTransport)
})
afterEach(async () => {
  await client.close()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('search_connection_options', () => {
  it('advertises query as its only parameter and allows an empty argument object', async () => {
    const { tools } = await client.listTools()
    const schema = tools.find((tool) => tool.name === toolName)?.inputSchema
    expect(Object.keys(schema?.properties ?? {})).toEqual(['query'])
    expect(schema?.additionalProperties).toBe(false)
    expect(schema?.required ?? []).toEqual([])
  })

  it.each([
    { args: { search: 'quickbooks' }, problem: 'Unexpected parameter `search`' },
    { args: { toolkit: 'plaid' }, problem: 'Unexpected parameter `toolkit`' },
    { args: { query: 'plaid', max_results: 2 }, problem: 'Unexpected parameter `max_results`' },
    { args: { query: ['plaid'] }, problem: 'The query must be a string' },
    { args: { query: null }, problem: 'The query must be a string' },
    { args: { query: '   ' }, problem: 'The query is empty' },
  ])('returns a correction for $args before consulting the catalog', async ({ args, problem }) => {
    const fetch = hostReturns({ total: 0, services: [] })
    const result = await search(args)
    expect(result.isError).toBe(true)
    expect(result.text).toContain(problem)
    expect(result.text).toContain('in `query`')
    expect(result.text).toContain('{} for the category index')
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['QuickBooks', 'Plaid'])('accepts a corrected query for %s in the same session', async (displayName) => {
    const slug = displayName.toLowerCase()
    const account = { toolkit: slug, displayName, description: 'Finance account' }
    const fetch = hostReturns({ total: 300, services: [
      { service: slug, displayName, category: 'Finance', accounts: [account], mcps: [], integrations: [] },
    ] })
    expect((await search({ service: slug })).isError).toBe(true)
    const result = await search({ query: slug })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith('https://host/api/x-agent/connections/search', expect.objectContaining({ body: JSON.stringify({ search: slug }) }))
    expect(result.isError).toBeUndefined()
    expect(result.text).toContain(`Connect: request_connected_account toolkit "${slug}"`)
  })

  it('asks the host and shows a service\'s ways in together, with what the agent has and the guidance', async () => {
    const fetch = hostReturns({ total: 300, services: [slack] })
    const result = await search({ query: 'slack' })

    expect(fetch).toHaveBeenCalledWith('https://host/api/x-agent/connections/search', expect.objectContaining({ body: JSON.stringify({ search: 'slack' }) }))
    expect(result.isError).toBeUndefined()
    const { text } = result
    expect(text).toContain('## Slack\n')
    expect(text).toContain('- Account `slack` — Team communication platform. [assigned]\n')
    expect(text).toContain('- Account `slackbot` (Slack Bot) — Workspace search and history with messaging as a Slack bot. Connect: request_connected_account toolkit "slackbot".')
    // Slack's guide is a manifest and a page of steps: a separate read.
    expect(text).toContain('- Integration `slack` (Slack) — the agent\'s own identity. Set up: list_available_integration_providers with provider "slack".')
    expect(text).toContain('Guidance: Talking with people as the agent → the integration.')
    expect(text).not.toContain('[setup required]')
  })

  it('says why an integration cannot be set up here, inlines a one-line guide, and flags MCPs needing their own OAuth app', async () => {
    hostReturns({ total: 300, services: [{
      service: 'zoom', displayName: 'Zoom', category: 'Communication',
      accounts: [],
      mcps: [{ slug: 'zoom', displayName: 'Zoom', description: 'Meetings', url: 'https://mcp.zoom.example/mcp', authType: 'oauth', setupRequired: true, assigned: 'auth_required' }],
      integrations: [
        { provider: 'recall', name: 'Meetings', guide: 'Nothing to set up: joining a meeting with join_meeting creates this integration when the agent has none.' },
        { provider: 'linear', name: 'Linear', unavailable: 'Needs a webhook relay, which this host does not have.' },
      ],
    }] })
    const { text } = await search({ query: 'zoom' })

    expect(text).toContain('- MCP Zoom (https://mcp.zoom.example/mcp) [oauth] [setup required] — Meetings. [assigned, needs reconnecting]\n')
    expect(text).toContain('(Meetings) — the agent\'s own identity. Nothing to set up: joining a meeting with join_meeting creates this integration when the agent has none.')
    expect(text).toContain('(Linear) — the agent\'s own identity. Not available: Needs a webhook relay, which this host does not have.')
    // Already assigned, so the user has nothing to register.
    expect(text).not.toContain('rejects dynamic client registration')
  })

  it('answers no term with the host\'s category index', async () => {
    const fetch = hostReturns({ total: 2, index: [{ category: 'Communication', services: 1 }, { category: 'Design', services: 1 }] })
    const { text } = await search()

    expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ body: JSON.stringify({ search: '' }) }))
    expect(text).toContain('2 services, by category:\n\n- Communication (1)\n- Design (1)')
    expect(text).toContain('{"query":"Finance"}')
  })

  it('points past the partial MCP directory when nothing matches', async () => {
    hostReturns({ total: 300, services: [] })
    expect((await search({ query: 'nothing' })).text).toContain('No services found matching "nothing"')
  })

  it('reports a host failure as an error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Unauthorized' }, { status: 401 })))
    expect(await search({ query: 'slack' })).toEqual({ isError: true, text: 'Failed to search connection options: Unauthorized' })
  })
})
