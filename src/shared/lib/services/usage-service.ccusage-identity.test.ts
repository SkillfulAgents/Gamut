import { describe, expect, it, vi } from 'vitest'
import { InMemoryFileOps } from '../agent-actor/testing/in-memory-file-ops'
import { referenceTotals } from './testing/ccusage-reference'
import { loadDailyUsageData, loadSessionUsageTotals } from './usage-service'

vi.mock('../config/settings', () => ({ getSettings: async () => ({}) }))

type Line = Record<string, unknown> | string

const model = 'claude-sonnet-4-6'
const time = (i: number) => new Date(Date.UTC(2026, 4, 22, 12, 0, i)).toISOString()
const text = { type: 'text', text: 'synthetic' }
const tool = (id: string) => ({ type: 'tool_use', id, input: { uuid: 'unrelated', id: 'foreign' } })
const result = (id: string) => ({ type: 'tool_result', tool_use_id: id, content: '"}]} { "type": "text" }' })

function block(uuid: string, parentUuid: string | null, at: number, {
  id = 'gateway', sessionId = 'a', requestId = undefined as string | undefined,
  usage = {} as Record<string, unknown>, content = [text] as unknown[],
} = {}) {
  return {
    type: 'assistant', uuid, parentUuid, sessionId, timestamp: time(at), requestId,
    message: { id, model, content, usage: { input_tokens: 100, output_tokens: 25, ...usage } },
  }
}

function reply(uuid: string, parentUuid: string, content: unknown) {
  return { type: 'user', uuid, parentUuid, sessionId: 'a', message: { role: 'user', content } }
}

function linkless(at: number) {
  return { timestamp: time(at), message: { id: 'gateway', model, usage: { input_tokens: 100, output_tokens: 25 } } }
}

const progress = (inner: unknown) => ({ type: 'progress', sessionId: 'a', data: { type: 'agent_progress', message: inner } })

async function transcripts(files: Record<string, Line[]>) {
  const workspace = new InMemoryFileOps()
  for (const [name, rows] of Object.entries(files)) {
    const text = rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n')
    await workspace.putDoc('logs/' + name, text + '\n')
  }
  return workspace
}

async function verify(rows: Line[], tokens: number, cost?: number, usageIncomplete = false) {
  const files = await transcripts({ 'a.jsonl': rows })
  const totals = await loadSessionUsageTotals({ files, transcript: 'logs/a.jsonl' })
  expect(totals).toEqual({
    totalTokens: tokens, usageIncomplete, priceMissing: false,
    totalCost: cost === undefined ? expect.any(Number) : expect.closeTo(cost, 10),
  })
  const daily = await loadDailyUsageData({ files, dir: 'logs' })
  expect(daily.reduce((n, d) => n + d.inputTokens + d.outputTokens + d.cacheCreationTokens + d.cacheReadTokens, 0)).toBe(tokens)
  expect(daily.reduce((n, d) => n + d.totalCost, 0)).toBeCloseTo(totals.totalCost, 10)
}

describe('CCUsage 20.1.4 response identity (#1799, #2255)', () => {
  const first = block('one', null, 1)
  const toolCall = block('one', null, 1, { content: [tool('x'), tool('y')] })
  const last = block('two', 'link', 2)
  const sameTime = block('rewrite', null, 1)
  const later = block('two', 'one', 2)
  const answered = reply('link', 'one', [result('x')])
  const replay = { ...first, isSidechain: true }
  const explicit = block('two', null, 2, { requestId: 'req' })

  // Every distinct response in this table costs $0.000675. Deliberately
  // reuse ids, contents and token counts so none alone can prove identity.
  const cases: [string, Line[], number][] = [
    ['same-timestamp rewrite', [first, sameTime], 1],
    ['linkless writes at different times', [linkless(1), linkless(2)], 2],
    ['two roots with different timestamps', [first, block('two', null, 2)], 2],
    ['same timestamp in different sessions', [first, block('two', null, 1, { sessionId: 'b' })], 2],
    ['same raw parent in different sessions', [
      first, block('two', 'one', 2, { sessionId: 'b' }), block('three', 'one', 3, { sessionId: 'b' }),
    ], 3],
    ['sidechain in another session', [replay, { ...explicit, sessionId: 'b' }], 2],
    ['copy of same explicit request across sessions', [explicit, { ...explicit, sessionId: 'b' }], 1],
    ['explicit and requestless UUIDs at the same time', [explicit, block('other', null, 2)], 2],
    ['matching parent through a discarded cross-session copy', [replay, { ...explicit, sessionId: 'b' }, explicit], 1],
    ['parent before cross-session copy and replay', [explicit, { ...explicit, sessionId: 'b' }, replay], 1],
    ['sidechain rewrite, parent and linkless rewrite', [replay, explicit, sameTime], 1],
    ['repeated tool identifiers in separate sessions', [
      toolCall, block('one', null, 1, { id: 'other', sessionId: 'b', content: [tool('x')] }), answered, last,
    ], 2],
    ['direct parent', [first, later], 1],
    ['whitespace in a block', [first, JSON.stringify(later).replace('"usage":', '"usage" : ')], 1],
    ['unrelated intervening response', [
      first, block('link', 'one', 2, { id: 'other' }), block('three', 'link', 3),
    ], 3],
    ['system and progress links', [
      first, { type: 'system', uuid: 's', parentUuid: 'one' },
      { type: 'progress', uuid: 'link', parentUuid: 's' }, last,
    ], 1],
    ['user prompt', [first, reply('link', 'one', 'next question'), last], 2],
    ['escaped user prompt', [first, JSON.stringify(reply('link', 'one', 'next')).replace('"user"', '"\\u0075ser"'), last], 2],
    ['own tool result with escaped payload', [toolCall, answered, last], 1],
    ['parallel tool results', [toolCall, reply('link', 'one', [result('x'), result('y')]), last], 1],
    ['nested metadata on own tool result', [toolCall, {
      ...answered, toolUseResult: { usage: { input_tokens: 8_000, output_tokens: 500 } },
    }, last], 1],
    ['tool introduced by later block', [
      first, block('call', 'one', 2, { content: [tool('x')] }),
      reply('link', 'call', [result('x')]), block('end', 'link', 3),
    ], 1],
    ['id only in tool input', [toolCall, reply('link', 'one', [result('foreign')]), last], 2],
    ['tool result and prompt together', [toolCall, reply('link', 'one', [result('x'), text]), last], 2],
    ['tool result owned by a previous response', [
      toolCall, block('call', null, 2), reply('link', 'call', [result('x')]), block('end', 'link', 3),
    ], 3],
    ['same-time rewrite has a child', [first, sameTime, block('two', 'rewrite', 2)], 1],
    ['same-time rewrite joins two groups', [first, block('alternate', null, 2), later], 1],
    ['linkless copy of a later block', [first, later, linkless(2)], 1],
    ['linkless copy of a prior block', [first, later, linkless(1)], 1],
  ]

  it.each(cases)('%s', async (_name, lines, count) => {
    expect(await referenceTotals(lines)).toEqual({ tokens: count * 125, cost: expect.closeTo(count * 0.000675, 10) })
    await verify(lines, count * 125, count * 0.000675)
  })

  it.each(['msg_01Example', 'resp_abcdef', 'proxy', 'gateway', 'a:b:c'])(
    'uses provenance regardless of message id format (%s)', async id => {
      const start = block('one', null, 1, { id })
      const end = block('two', 'one', 2, { id, usage: { output_tokens: 250 } })
      await verify([start, end], 350, 0.00405)
    },
  )

  it.each(['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'])(
    'a change in %s starts another request even with a tool link', async counter => {
      const changed = block('two', 'link', 2, { usage: { [counter]: 150 } })
      await verify([toolCall, answered, changed], counter === 'input_tokens' ? 300 : 400)
    },
  )

  it('ignores nested UUIDs and unparseable links', async () => {
    const badLink = '{"parentUuid":"one","type":"attachment","uuid":"link","cut{"type":"system","uuid":"s"}'
    await verify([toolCall, badLink, last], 250, 0.00135, true)
  })

  it('uses the serialized session or the file path as a fallback for a missing request id', async () => {
    const files = await transcripts({
      'one.jsonl': [linkless(1), first], 'two.jsonl': [linkless(1), first],
    })
    expect(await loadDailyUsageData({ files, dir: 'logs' })).toMatchObject([{ inputTokens: 300, outputTokens: 75 }])
  })
})

describe('CCUsage fork and wrapper admission (#977, #2744)', () => {
  const own = block('own', null, 1)
  const inherited = {
    ...block('copy', null, 2, {
      id: 'inherited', usage: {
        iterations: [{ type: 'advisor_message', model, input_tokens: 200, output_tokens: 1 }],
        server_tool_use: { web_search_requests: 5 },
      },
    }),
    forkedFrom: { sessionId: 'parent', messageUuid: 'source' },
  }

  it('drops copied parent requests, advisors and searches with or without the source', async () => {
    await verify([inherited, own], 125, 0.000675)
    await verify([inherited], 0, 0)
    await verify([{ ...inherited, sessionId: undefined }], 0, 0)
    const files = await transcripts({
      'parent.jsonl': [{ ...inherited, sessionId: 'parent', forkedFrom: undefined }],
      'a.jsonl': [inherited, own],
    })
    expect(await loadDailyUsageData({ files, dir: 'logs' })).toMatchObject([{ inputTokens: 400, outputTokens: 51 }])
  })

  it('uses the outer progress provenance to identify copied rows', async () => {
    await verify([{ ...progress(own), forkedFrom: inherited.forkedFrom }], 0, 0)
  })

  it.each([null, false, [], 'bad', {}, { sessionId: '' }, { sessionId: 7 }, { sessionId: 'a' }])(
    'retains self and malformed fork metadata %j', async forkedFrom => {
      await verify([{ ...own, forkedFrom }], 125, 0.000675)
    },
  )

  it('counts agent progress with null outer timestamp and unrelated outer metadata', async () => {
    await verify([{ ...progress(own), timestamp: null, version: 123, requestId: null, advisorModel: false }], 125, 0.000675)
  })

  it('ignores unused inner session and version metadata on a progress record', async () => {
    const rows = [progress({ ...own, version: 7, sessionId: null, forkedFrom: { sessionId: 'other' } })]
    expect((await referenceTotals(rows)).tokens).toBe(125)
    await verify(rows, 125, 0.000675)
  })

  it('marks invalid usage inside a valid progress envelope incomplete', async () => {
    const invalid = block('bad', null, 1, { usage: { output_tokens: -1 } })
    await verify([progress(invalid), own], 125, 0.000675, true)
  })

  it('accepts older wrappers without the optional event types', async () => {
    await verify([{ data: { message: own } }], 125, 0.000675)
  })

  it('prefers direct usage when a second nested message also exists', async () => {
    await verify([{ ...progress(inherited), ...own }], 125, 0.000675)
  })

  it('keeps separately identified progress requests that explicitly declare main-thread use', async () => {
    const a = { ...own, requestId: 'first', isSidechain: false }
    const b = { ...own, requestId: 'second', isSidechain: false }
    await verify([a, progress(b)], 250, 0.00135)
  })

  it('decodes escaped accounting keys without treating tool payloads as usage', async () => {
    const escaped = JSON.stringify(own).replaceAll('_tokens', '_to\\u006bens').replace('usage', 'usag\\u0065')
    await verify([escaped, { type: 'user', input: { input_tokens: 100000 } }], 125, 0.000675)
  })

  it.each([{ sessionId: '' }, { version: 'bad' }, { timestamp: '2026-02-30T12:00:00Z' }])(
    'flags invalid identity or timestamp %j', async invalid => {
      await verify([{ ...own, ...invalid }], 0, 0, true)
    },
  )
})

describe('Reused gateway IDs and partial snapshots', () => {
  const a = block('a', null, 0, { requestId: 'a' })
  const b = block('b', null, 1, { requestId: 'b', usage: { output_tokens: 26 } })
  const replay = { ...block('copy', null, 2, { requestId: 'b', usage: { output_tokens: 27 } }), isSidechain: true }
  const copies = { a, b, replay }
  const orders = [
    ['a', 'b', 'replay'], ['a', 'replay', 'b'], ['b', 'a', 'replay'],
    ['b', 'replay', 'a'], ['replay', 'a', 'b'], ['replay', 'b', 'a'],
  ] as const

  it.each(orders)('keeps both real requests in order %s, %s, %s', async (...order) => {
    await verify(order.map(key => copies[key]), 251, 0.001365)
  })

  it('does not merge an unrelated legacy request into a UUID-bearing response', async () => {
    await verify([b, linkless(3)], 251, 0.001365)
    await verify([linkless(3), b], 251, 0.001365)
  })

  it('keeps independent serialized requests even when their message and prompt match', async () => {
    const rows = [{ ...linkless(1), sessionId: 'a', requestId: 'r' },
      { ...linkless(2), sessionId: 'a', message: { ...linkless(2).message, usage: { input_tokens: 100, output_tokens: 26 } } }]
    expect((await referenceTotals(rows)).tokens).toBe(251)
    await verify(rows, 251, 0.001365)
  })

  it('does not guess when a legacy partial fits multiple explicit requests', async () => {
    const left = { ...linkless(1), requestId: 'a' }
    const right = { ...linkless(2), requestId: 'b' }
    const last = { ...linkless(3), message: { ...linkless(3).message, usage: { input_tokens: 100, output_tokens: 30 } } }
    await verify([left, right, last], 380, 0.0021)
    await verify([last, right, left], 380, 0.0021)
  })

  it('uses a positive duration split over an SDK-padded one even when output grows', async () => {
    const partial = block('first', null, 1, { requestId: 'a', usage: {
      cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 100 },
    } })
    const padded = block('second', 'first', 2, { requestId: 'a', usage: {
      output_tokens: 30, cache_creation_input_tokens: 100,
      cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
    } })
    await verify([partial, padded], 230, 0.00135)
    await verify([padded, partial], 230, 0.00135)
  })

  it('does not rank equal totals by their estimated price', async () => {
    const moreInput = block('more-in', null, 2, { requestId: 'a', usage: { input_tokens: 125, output_tokens: 0 } })
    await verify([moreInput, a], 125, 0.000375)
    await verify([a, moreInput], 125, 0.000675)
    await verify([a, { ...moreInput, costUSD: 99 }], 125, 0.000375)
    await verify([{ ...a, costUSD: 0 }, { ...moreInput, costUSD: 99 }], 125, 0.000675)
  })
})

describe('Gamut session ownership', () => {
  const hourly = {
    cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 100 },
  }

  it('prices one-hour writes identically across sessions that reuse a message ID', async () => {
    const files = await transcripts({
      'a.jsonl': [block('m', null, 1, { usage: hourly })],
      'b.jsonl': [block('m', null, 1, { sessionId: 'b', usage: hourly })],
    })
    const a = await loadSessionUsageTotals({ files, transcript: 'logs/a.jsonl' })
    const b = await loadSessionUsageTotals({ files, transcript: 'logs/b.jsonl' })
    expect(a.totalCost).toBeCloseTo(0.001275, 10)
    expect(b.totalCost).toBeCloseTo(0.001275, 10)
    expect(await loadDailyUsageData({ files, dir: 'logs' })).toMatchObject([{
      inputTokens: 200, cacheCreationTokens: 200, totalCost: expect.closeTo(a.totalCost + b.totalCost, 10),
    }])
  })

  it('keeps hourly writes from a workflow with a different serialized session ID', async () => {
    const files = await transcripts({
      'a/subagents/workflows/run/agent-x.jsonl': [block('m', null, 1, { sessionId: 'nested', usage: hourly })],
    })
    expect(await loadDailyUsageData({ files, dir: 'logs' })).toMatchObject([{
      cacheCreationTokens: 100, totalCost: expect.closeTo(0.001275, 10),
    }])
  })

  it('flags an incomplete report if a potential copy cannot be checked against the index', async () => {
    const files = await transcripts({
      'a/subagents/agent-x.jsonl': [block('m', null, 1, { sessionId: 'other' })],
    })
    const loadForkMetadata = async () => { throw new Error('index unavailable') }
    expect(await loadSessionUsageTotals({ files, loadForkMetadata, transcript: 'logs/a.jsonl' }))
      .toMatchObject({ usageIncomplete: true, totalTokens: 125 })
  })

  it.each([false, true])('excludes inherited subagent files from a fork (source present=%s)', async present => {
    const child = block('s', null, 1, { requestId: 'subagent', sessionId: 'source', usage: hourly })
    const files = await transcripts({
      ...(present ? { 'source/subagents/agent-x.jsonl': [child] } : {}),
      'a.jsonl': [block('new', null, 2, { requestId: 'new' })],
      'a/subagents/agent-x.jsonl': [child],
      'a/subagents/agent-y.jsonl': [block('n', null, 3, { id: 'new-child' })],
    })
    const loadForkMetadata = async () => ({ a: { forkedFromSessionId: 'source' } })
    expect(await loadSessionUsageTotals({ files, loadForkMetadata, transcript: 'logs/a.jsonl' })).toEqual({
      totalTokens: 250, totalCost: 0.00135, usageIncomplete: false, priceMissing: false,
    })
    expect(await loadDailyUsageData({ files, dir: 'logs', loadForkMetadata })).toMatchObject([{
      inputTokens: present ? 300 : 200, totalCost: present ? 0.002625 : 0.00135,
    }])
  })
})
