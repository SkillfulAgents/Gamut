import { expect, it } from 'vitest'
import { spliceChangedBlocks } from './markdown-splice'

it('keeps source spelling, spacing and final bytes around one edited block', () => {
  const original = '\n__bold__\n\n\nMiddle\n\n* item'
  const opened = '**bold**\n\nMiddle\n\n- item\n'
  expect(spliceChangedBlocks(original, opened, opened)).toBe(original)
  expect(spliceChangedBlocks(original, opened, opened.replace('Middle', 'New'))).toBe(original.replace('Middle', 'New'))
})

it('rejects an already lossy opening and falls back to the edited output on a reparse mismatch', () => {
  const original = '```ts title=sample\nx\n```\n\nMiddle'
  const opened = '```ts\nx\n```\n\nMiddle\n'
  expect(spliceChangedBlocks(original, opened, opened)).toBe(opened)
  const edited = opened.replace('Middle', 'New')
  expect(spliceChangedBlocks(original, opened, edited)).toBe(edited)
})
