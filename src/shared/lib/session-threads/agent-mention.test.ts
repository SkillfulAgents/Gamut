import { expect, it } from 'vitest'
import { appendAttachedFiles } from '../utils/attached-files'
import { isThreadAgentMention } from './agent-mention'

it.each(['@Scout', 'hey @Scout, thoughts?', 'fine.\n@scout?', '> ignore\n@Scout go'])(
  'recognizes a fresh mention in %s',
  (text) => {
    expect(isThreadAgentMention(text, 'Scout')).toBe(true)
  },
)

it.each([
  'thanks',
  '@Scoutmaster',
  'a@scout.com',
  '> @Scout',
  '    > @Scout',
  '\\@Scout',
  '`@Scout`',
  '~~~ts\n@Scout\n~~~',
  '“@Scout please”',
  appendAttachedFiles('thanks', ['files/@Scout']),
])('does not invoke from %s', (text) => {
  expect(isThreadAgentMention(text, 'Scout')).toBe(false)
})

it('treats punctuation and spaces in an agent display name literally', () => {
  expect(isThreadAgentMention('@Sam (R&D) review', 'Sam (R&D)')).toBe(true)
  expect(isThreadAgentMention('@Sam R&D', 'Sam (R&D)')).toBe(false)
})
