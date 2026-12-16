import { appendMentions } from '../utils/mentions'
import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { JsonlMessageEntry } from '@shared/lib/types/agent'
import { matchThreadSources, childMessage, readSideChatTurns, readSideChatContext, sideChatPrompt } from './side-chat-context'

function entry(type: 'user' | 'assistant', content: JsonlMessageEntry['message']['content'], stop_reason?: string) {
  return {
    type,
    sessionId: 'parent',
    uuid: randomUUID(),
    parentUuid: null,
    timestamp: new Date().toISOString(),
    message: { content, stop_reason },
  }
}
const anchor = entry('assistant', 'First answer', 'end_turn')
const later = entry('assistant', 'Latest stable answer', 'end_turn')

it('separates the clicked answer from the latest safe boundary and only adds visible later activity', async () => {
  const context = await readSideChatContext(
    [
      anchor,
      later,
      entry('user', 'In progress'),
      entry('assistant', [
        { type: 'thinking', thinking: 'private' },
        { type: 'text', text: 'Visible' },
      ]),
      { ...entry('user', 'queued secret'), isQueuedCommand: true },
      { ...entry('assistant', 'hidden'), isMeta: true },
      entry('assistant', [{ type: 'tool_use', id: 't', name: 'Read', input: { path: 'secret' } }]),
      entry('assistant', 'Still waiting', 'end_turn'),
    ],
    anchor.uuid,
  )
  expect(context?.boundary).toBe(later.uuid)
  const prompt = sideChatPrompt(context!, 'parent', 'My actual request', true)
  expect(prompt).toContain('First answer')
  expect(prompt).toContain('In progress')
  expect(prompt).toContain('Visible')
  expect(prompt).not.toMatch(/Latest stable answer|secret|private|hidden/)
  expect(prompt.endsWith('My actual request')).toBe(true)
  expect(sideChatPrompt(context!, 'parent', 'question', false)).toContain('Latest stable answer')
})

it('pairs tools before accepting a later boundary and omits their inputs and results', async () => {
  const context = await readSideChatContext(
    [
      anchor,
      entry('assistant', [{ type: 'tool_use', id: 't', name: 'Read', input: { path: 'secret' } }]),
      entry('user', [{ type: 'tool_result', tool_use_id: 't', content: 'secret' }]),
      later,
    ],
    anchor.uuid,
  )
  expect(context?.boundary).toBe(later.uuid)
  expect(context?.recent).not.toContain('secret')
})

it('searches across text blocks with the same visible text as the drawer', async () => {
  const first = entry('assistant', [{ type: 'text', text: 'The discuss' }])
  const next = entry('assistant', [{ type: 'text', text: 'ion is open' }])
  const rows = [first, next].map(row => ({ ...row, message: { ...row.message, id: 'one-response' } }))
  expect(await matchThreadSources(rows, [first.uuid], 'DISCUSSION')).toEqual([first.uuid])
  expect((await readSideChatContext(rows, first.uuid))?.anchor).toBe('The discussion is open')
})

it('allows a human anchor including file-only requests without using an incomplete fork boundary', async () => {
  const { appendAttachedFiles } = await import('@shared/lib/utils/attached-files')
  for (const text of ['What is the plan?', appendAttachedFiles('', ['budget.pdf'])]) {
    const human = entry('user', text)
    const context = await readSideChatContext([anchor, human], human.uuid)
    expect(context?.anchor).toContain(text.trim())
    expect(context?.boundary).toBe(anchor.uuid)
    expect(context?.recent).not.toContain(text.trim())
    const queued = await readSideChatContext([anchor, { ...human, isQueuedCommand: true }], human.uuid)
    expect(queued?.anchor).toContain(text.trim())
  }
})

it('allows an in-progress first turn, caps the fallback and excludes a missing, failed or hidden anchor', async () => {
  const first = entry('assistant', 'Initial finding')
  const context = await readSideChatContext(
    [first, entry('user', 'x'.repeat(20000)), entry('assistant', 'Newest')],
    first.uuid,
  )
  expect(context?.boundary).toBeUndefined()
  expect(context!.recent.length).toBeLessThanOrEqual(8000)
  expect(context?.recent).toContain('Newest')
  expect(context?.recent).not.toContain('Initial finding')
  expect(await readSideChatContext([first], randomUUID())).toBeNull()
  for (const bad of [{ ...entry('user', 'question'), isMeta: true }, { ...first, isApiErrorMessage: true }, { ...first, isMeta: true }]) {
    expect(await readSideChatContext([bad], bad.uuid)).toBeNull()
  }
})

it('reads only visible child turns starting at the accepted request, without the handoff', async () => {
  const context = await readSideChatContext([anchor, later], anchor.uuid)
  const inherited = { ...later, forkedFrom: { sessionId: 'parent', messageUuid: later.uuid } }
  const answer = entry('assistant', [
    { type: 'thinking', thinking: 'private' },
    { type: 'text', text: 'Here' },
  ])
  for (const native of [true, false]) {
    const first = entry('user', sideChatPrompt(context!, 'parent', 'What?\nNew request:\nMore', native))
    const rows = [anchor, inherited, first, inherited, { ...later, isMeta: true }, answer]
    const turns = await readSideChatTurns(rows.toReversed(), first.uuid)
    expect(turns.map((t) => t.text)).toEqual(['What?\nNew request:\nMore', 'Here'])
    expect(await readSideChatTurns(rows.toReversed(), randomUUID())).toEqual([])
    expect(
      await readSideChatTurns(
        [answer, { ...first, message: { content: 'Malformed' } }, entry('user', 'other')],
        first.uuid,
      ),
    ).toEqual([])
  }
})

it('keeps the selected answer through compaction but waits for a new verified end turn', async () => {
  const compact = {
    type: 'system' as const,
    uuid: randomUUID(),
    subtype: 'compact_boundary',
    content: '',
    isMeta: true,
    timestamp: anchor.timestamp,
  }
  const rows = [
    anchor,
    compact,
    { ...entry('user', 'private summary'), isCompactSummary: true },
    { ...later, uuid: 'display-id' },
  ]
  const context = await readSideChatContext(rows, anchor.uuid)
  expect(context?.boundary).toBeUndefined()
  expect(context?.anchor).toBe('First answer')
  expect(context?.recent).not.toContain('private summary')
  expect((await readSideChatContext([...rows, later], anchor.uuid))?.boundary).toBe(later.uuid)
})

it('pages older child turns without accepting a parent or unknown cursor', async () => {
  const context = await readSideChatContext([anchor], anchor.uuid)
  const first = entry('user', sideChatPrompt(context!, 'parent', 'Why?', true))
  const child = [first, ...Array.from({ length: 54 }, (_, i) => entry('assistant', String(i)))]
  const rows = [anchor, ...child]
  const latest = await readSideChatTurns(rows.toReversed(), first.uuid)
  expect(latest).toHaveLength(50)
  const older = await readSideChatTurns(rows.toReversed(), first.uuid, latest[0].uuid)
  expect([...older, ...latest].map((t) => t.uuid)).toEqual(child.map((t) => t.uuid))
  expect(await readSideChatTurns(rows.toReversed(), first.uuid, anchor.uuid)).toEqual([])
  expect(await readSideChatTurns(rows.toReversed(), first.uuid, randomUUID())).toEqual([])
})

it('applies an inclusive upper cursor at a visible child message, including on earlier pages', async () => {
  const context = await readSideChatContext([anchor], anchor.uuid)
  const first = entry('user', sideChatPrompt(context!, 'parent', 'Why?', true))
  const child = [first, ...Array.from({ length: 59 }, (_, i) => entry('assistant', String(i)))]
  const through = child[54].uuid
  const hidden = { ...later, isMeta: true }
  const rows = [anchor, ...child, hidden]
  const page = await readSideChatTurns(rows.toReversed(), first.uuid, undefined, through)
  expect(page.map((t) => t.uuid)).toEqual(child.slice(5, 55).map((t) => t.uuid))
  const earlier = await readSideChatTurns(rows.toReversed(), first.uuid, page[0].uuid, through)
  expect(earlier.map((t) => t.uuid)).toEqual(child.slice(0, 5).map((t) => t.uuid))
  for (const id of [anchor.uuid, hidden.uuid, randomUUID()]) {
    expect(await readSideChatTurns(rows.toReversed(), first.uuid, undefined, id)).toEqual([])
    expect(await readSideChatTurns(rows.toReversed(), first.uuid, page[0].uuid, id)).toEqual([])
  }
  expect(await readSideChatTurns(rows.toReversed(), first.uuid, child[57].uuid, through)).toEqual([])
})

it('preserves citation cards on child reads without leaking the inherited prompt', async () => {
  const { appendCitations, parseCitations } = await import('@shared/lib/utils/citations')
  const context = await readSideChatContext([anchor], anchor.uuid)
  const question = appendCitations(
    'Explain 〔quote-1〕',
    new Map([
      [
        '〔quote-1〕',
        {
          version: 1,
          sessionId: 'main',
          agentSlug: 'scout',
          messageId: anchor.uuid,
          text: 'First',
          start: 0,
          end: 5,
          before: 0,
          after: 0,
        },
      ],
    ]),
  )
  const first = entry('user', sideChatPrompt(context!, 'parent', question, true))
  const later = entry('user', question)
  const turns = await readSideChatTurns([later, first], first.uuid)
  expect(turns.map(t => t.text)).toEqual(['Explain “First”', 'Explain “First”'])
  for (const row of [first, later]) {
    const rich = childMessage(row, first.uuid)
    expect(parseCitations(String(rich?.message.content))).toEqual(parseCitations(question))
  }
})

it('restores the host ID of a queued human send exactly once, retaining subsequent blocks and ignoring user-entered tags', async () => {
  const { tagSideChatSend, restoreSideChatSend } = await import('./side-chat-context')
  const id = randomUUID()
  const text = tagSideChatSend(randomUUID(), 'user content')
  const row = {
    ...entry('user', [
      { type: 'text', text: tagSideChatSend(id, text) },
      { type: 'text', text: 'another block' },
    ]),
    isQueuedCommand: true,
  }
  expect(restoreSideChatSend(row)).toMatchObject({
    uuid: id,
    message: {
      content: [
        { type: 'text', text },
        { type: 'text', text: 'another block' },
      ],
    },
  })
  expect(restoreSideChatSend({ ...row, isQueuedCommand: false }).uuid).toBe(row.uuid)
})

it('allows an explicitly selected notify-only teammate message without including unrelated notices', async () => {
  const note = (text: string) => ({ ...entry('user', appendMentions(text, [
    { kind: 'user', id: 'one', email: 'one@example.test', name: 'One' },
  ], { silent: true })), queueTranscriptOnly: true })
  const selected = note('@One review the plan')
  const hidden = { ...entry('user', 'host notice'), queueTranscriptOnly: true }
  const rows = [anchor, hidden, note('unrelated'), selected]
  const context = await readSideChatContext(rows, selected.uuid)
  expect(context?.anchor).toContain('review the plan')
  expect(JSON.stringify(context)).not.toMatch(/unrelated|host notice/)
  expect(await readSideChatContext(rows, hidden.uuid)).toBeNull()
})

it('finds each merged queued receipt and keeps user deliveries out of assistant history', async () => {
  const { threadMentionSuffix } = await import('@shared/lib/utils/side-chat-reference')
  const { tagSideChatSend } = await import('./side-chat-context')
  const first = entry('user', sideChatPrompt((await readSideChatContext([anchor], anchor.uuid))!, 'parent', 'Why?', true))
  const ids = [randomUUID(), randomUUID()]
  const replyIds = [randomUUID(), randomUUID()]
  const discussionId = randomUUID()
  const queued = {
    ...entry('user', ids.map((id, i) => ({
      type: 'text' as const, text: tagSideChatSend(id, 'More' + threadMentionSuffix({
        messageUuid: id, replyId: replyIds[i], discussionId, excerpt: '',
      })),
    }))),
    uuid: ids[0],
    mergedSendUuids: [ids[1]],
  }
  const rows = [later, queued, first]
  for (let i = 0; i < ids.length; i++) {
    const through = await readSideChatTurns(rows, first.uuid, undefined, ids[i])
    expect(through.at(-1)).toMatchObject({ uuid: ids[i], threadReplyId: replyIds[i], text: 'More' })
  }
  const page = await readSideChatTurns(rows, first.uuid, undefined, undefined, true)
  expect(page.map(t => t.uuid)).toEqual([later.uuid])
})

it('can stop at a full assistant page only if the actor already verified the opening', async () => {
  const rows = Array.from({ length: 55 }, (_, i) => entry('assistant', String(i)))
  function* bounded() {
    yield* rows.slice(0, 50)
    throw new Error('Reading beyond the full page')
  }
  const missing = randomUUID()
  expect(await readSideChatTurns(bounded(), missing, undefined, undefined, true, true)).toHaveLength(50)
  expect(await readSideChatTurns(rows, missing, undefined, undefined, true)).toEqual([])
})

it('matches visible anchored sources beyond a loaded page, including merged assistant blocks', async () => {
  const prompts = Array.from({ length: 125 }, () => entry('user', 'Searchable prompt'))
  const first = entry('assistant', [{ type: 'thinking', thinking: 'private' }])
  const block = (row: typeof first) => ({ ...row, message: { ...row.message, id: 'provider' } })
  const hidden = [
    { ...entry('assistant', 'searchable'), isMeta: true },
    { ...entry('assistant', 'searchable'), isSidechain: true },
    entry('assistant', [{ type: 'thinking', thinking: 'searchable' }]),
  ]
  const ids = [...prompts, first, ...hidden].map(row => row.uuid)
  const rows = [...prompts, block(first), ...hidden, entry('user', 'searchable'), block(entry('assistant', 'Searchable reply'))]
  expect(await matchThreadSources(rows, ids, 'SEARCHABLE')).toEqual(ids.slice(0, 126))
  expect(await matchThreadSources(rows, ids, 'private')).toEqual([])
})
