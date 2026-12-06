/**
 * Run `npx tsx scripts/validate-model-selection.local.ts` to send three real
 * turns through an isolated local app. Uses ANTHROPIC_API_KEY or the dev
 * install's saved Anthropic key. Requires the configured container runner.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { readInstallSettings } from '../e2e/live/lib/install-settings.mjs'

const assistantEntry = z.object({ type: z.literal('assistant'), message: z.object({ model: z.string() }) })

async function post(url: string, body: object): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`POST ${url} returned ${response.status}: ${await response.text()}`)
  return response.json()
}

async function completedModels(sessionUrl: string): Promise<string[]> {
  const session = await fetch(sessionUrl)
  if (session.status === 404) return []
  assert(session.ok, `Session returned ${session.status}`)
  if (z.object({ isActive: z.boolean() }).parse(await session.json()).isActive) return []
  const log = await fetch(`${sessionUrl}/raw-log`)
  if (log.status === 404) return []
  assert(log.ok, `Transcript returned ${log.status}`)
  return (await log.text()).trim().split('\n').filter(Boolean).flatMap(line => {
    const entry = assistantEntry.safeParse(JSON.parse(line))
    return entry.success ? [entry.data.message.model] : []
  })
}

/** Wait for the completed turn so the next send can choose its own model. */
async function checkTurn(sessionUrl: string, previousCount: number, family: string): Promise<number> {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    const models = await completedModels(sessionUrl)
    if (models.length > previousCount) {
      const model = models[models.length - 1]
      assert(model.toLowerCase().includes(family), `Expected ${family}, got ${model}`)
      console.log(`[validate] ${family} turn used ${model}`)
      return models.length
    }
    await delay(500)
  }
  throw new Error(`Timed out waiting for a new, completed ${family} turn`)
}

async function validateTurns(sessions: string, llmProviderId: string): Promise<void> {
  const haiku = 'claude-haiku-4-5'
  const { id } = z.object({ id: z.string() }).parse(await post(sessions, {
    name: 'Model selection', message: 'Reply with just the word ok.', llmProviderId, model: haiku, effort: 'low',
  }))
  const session = `${sessions}/${encodeURIComponent(id)}`
  let count = await checkTurn(session, 0, 'haiku')
  await post(`${session}/messages`, { content: 'Reply with just the word fine.', llmProviderId, model: 'claude-opus-4-7' })
  count = await checkTurn(session, count, 'opus')
  await post(`${session}/messages`, { content: 'Reply with just the word great.', llmProviderId, model: haiku })
  await checkTurn(session, count, 'haiku')
}

async function main(): Promise<void> {
  const source = join(homedir(), 'Library/Application Support/Superagent-dev')
  const key = process.env.ANTHROPIC_API_KEY || readInstallSettings(source)?.apiKeys?.anthropicApiKey
  assert(typeof key === 'string' && key.length, 'Provide ANTHROPIC_API_KEY or configure Anthropic in the dev install')

  const dataDir = await mkdtemp(join(tmpdir(), 'gamut-model-selection-'))
  process.env.SUPERAGENT_DATA_DIR = dataDir
  process.env.AUTH_MODE = 'false'
  const { openDatabase, closeDatabase } = await import('../src/shared/lib/db')
  try {
    await openDatabase()
    const { initializeLocalApi } = await import('../src/web/initialize-local-api')
    await initializeLocalApi()
    const { mutateSettings } = await import('../src/shared/lib/config/settings')
    await mutateSettings(settings => {
      settings.shareAnalytics = false
      settings.shareErrorReports = false
    })
    const { saveConnection } = await import('../src/shared/lib/llm-provider/connections')
    const llmProviderId = await saveConnection({
      name: 'Model selection validation', provider: 'anthropic', config: { apiKeys: { anthropicApiKey: key } },
    }, { userId: null, admin: true })
    const { prepareProcess } = await import('../src/shared/lib/startup')
    await prepareProcess()
    const { createAgent, deleteAgent } = await import('../src/shared/lib/services/agent-service')
    const { agents } = await import('../src/shared/lib/agent-actor')
    const { slug } = await createAgent({ name: 'Model selection validation' })
    const agent = await agents.require(slug)
    const hostname = await agent.container.hostBridgeIp() ?? '127.0.0.1'
    const { bindServerWithRetry } = await import('../src/shared/lib/server-bind')
    const { default: api } = await import('../src/api')
    const { server, port } = await bindServerWithRetry(api.fetch, { startPort: 0, hostname })
    process.env.PORT = String(port)
    try {
      await validateTurns(`http://${hostname}:${port}/api/agents/${encodeURIComponent(slug)}/sessions`, llmProviderId)
    } finally {
      try {
        await deleteAgent(slug)
      } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      }
    }
  } finally {
    await closeDatabase()
    await rm(dataDir, { force: true, recursive: true })
  }
}

main().catch(error => { console.error('[validate]', error); process.exitCode = 1 })
