import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootPerfApp, expectWithinBudget, measure, type PerfApp } from './harness'

describe('thread badges on session open', () => {
  let perf: PerfApp
  let url: string

  beforeAll(async () => {
    perf = await bootPerfApp('small')
    const { db } = await import('@shared/lib/db')
    const { sessionThreadReplies, sessionThreads } = await import('@shared/lib/db/schema')
    const { agents } = await import('@shared/lib/agent-actor')
    const agentSlug = perf.seeded.agentSlugs[0]!
    const sessionId = perf.seeded.latestVisibleByAgent[agentSlug]!
    const agent = await agents.require(agentSlug)
    url = `/api/agents/${agentSlug}/sessions/${sessionId}/threads`
    // Include real child index entries so a regression to reading individual
    // transcripts or session files scales with the number of discussions.
    for (let i = 0; i < 200; i++) {
      const key = { agentSlug, sessionId, discussionId: randomUUID() }
      const anchorMessageUuid = randomUUID()
      const childId = randomUUID()
      const createdAt = new Date()
      await db.insert(sessionThreads).values({ ...key, anchorMessageUuid, childId, createdAt })
      await db.insert(sessionThreadReplies).values(Array.from({ length: 25 }, () => ({
        ...key, id: randomUUID(), text: 'Reply', createdAt,
      })))
      await agent.sessions.updateMetadata(childId, {
        sideChat: { parentSessionId: sessionId, discussionId: key.discussionId, anchorMessageUuid, pending: false },
        sideChatActivity: { replyCount: 1, lastMessageUuid: randomUUID(), preview: 'Answer', lastActivity: createdAt.toISOString() },
      })
    }
    await perf.request('/api/agents')
  })

  afterAll(async () => { await perf?.dispose() })

  it('loads 200 threads with 5,000 human replies without reading transcripts', async () => {
    const { result, measurement } = await measure(() => perf.request(url))
    expect(result.status).toBe(200)
    const { threads } = await result.json()
    expect(threads).toHaveLength(200)
    for (const thread of threads) expect(thread.replyCount).toBe(26)
    expectWithinBudget('small: GET threads (200 threads, 5000 replies)', measurement, {
      totalOps: 1,
      ops: { realpath: 1, stat: 0, readFile: 0 },
      bytesRead: 0,
      wallMs: 150,
    })
  })
})
