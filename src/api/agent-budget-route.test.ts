import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { backgroundSettled } from '@shared/lib/background'
import { agents } from '@shared/lib/db/schema'

let handle: TestDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return handle.db } }))

import app from './index'
import { clearAgentBudgetLimits, getSettings, mutateSettings } from '@shared/lib/config/settings'

describe('/api/agents/:id/budget', () => {
  beforeEach(async () => {
    handle = await createTestDatabase()
    await handle.db.insert(agents).values([
      { slug: 'helper', name: 'Helper', createdAt: new Date() },
      { slug: 'other', name: 'Other', createdAt: new Date() },
    ])
  })
  afterEach(async () => {
    await backgroundSettled()
    await handle.close()
  })

  const put = (slug: string, body: unknown) => app.request(`/api/agents/${slug}/budget`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const noSpend = { day: 0, week: 0, '30d': 0 }

  it('PUT sets one window\'s limit and null removes it, leaving other agents alone', async () => {
    expect(await (await app.request('/api/agents/helper/budget')).json()).toEqual({ spend: noSpend, limits: {} })

    expect(await (await put('helper', { window: 'day', limitUsd: 20 })).json()).toEqual({ limits: { day: 20 } })
    await put('helper', { window: '30d', limitUsd: 300 })
    await put('other', { window: 'week', limitUsd: 50 })
    expect(await (await app.request('/api/agents/helper/budget')).json()).toEqual({ spend: noSpend, limits: { day: 20, '30d': 300 } })

    await put('helper', { window: 'day', limitUsd: null })
    expect((await (await put('helper', { window: '30d', limitUsd: null })).json()).limits).toEqual({})
    expect((await getSettings()).agentBudgetLimits).toEqual({ other: { week: 50 } })
  })

  it('rejects an unknown window, a non-positive or sub-cent amount and extra keys', async () => {
    expect((await put('helper', { window: 'month', limitUsd: 20 })).status).toBe(400)
    expect((await put('helper', { window: 'day', limitUsd: 0 })).status).toBe(400)
    expect((await put('helper', { window: 'day', limitUsd: 1.005 })).status).toBe(400)
    expect((await put('helper', { window: 'day', limitUsd: 5, note: 'x' })).status).toBe(400)
    expect((await getSettings()).agentBudgetLimits).toBeUndefined()
  })

  it('drops a deleted agent\'s limits, and ignores a stored value it cannot read without lifting the rest', async () => {
    await put('helper', { window: 'day', limitUsd: 20 })
    await put('other', { window: 'week', limitUsd: 50 })
    await clearAgentBudgetLimits('helper')
    expect((await getSettings()).agentBudgetLimits).toEqual({ other: { week: 50 } })

    await mutateSettings((s) => { s.agentBudgetLimits = { other: { week: -1, day: 5 } } })
    expect((await getSettings()).agentBudgetLimits).toEqual({ other: { day: 5 } })
  })
})
