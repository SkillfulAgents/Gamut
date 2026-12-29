import { describe, expect, it } from 'vitest'
import { spliceChangedBlocks, unescapeLinks } from './markdown-splice'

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

describe('unescapeLinks', () => {
  it.each([
    ['a link', 'See https\\://example.com/\\_a\\_?x=1\\&y=2, then', 'See https://example.com/_a_?x=1&y=2, then'],
    ['a www address and an email', 'www\\.example.com me\\@example.com', 'www.example.com me@example.com'],
    ['a typed backslash', 'https\\://example.com/a\\\\\\_b', 'https://example.com/a\\_b'],
    ['a typed backslash before an at sign', 'https\\://example.com/a\\\\\\@b', 'https://example.com/a\\@b'],
  ])('writes %s as typed', (_name, text, expected) => {
    expect(unescapeLinks(text)).toBe(expected)
  })

  it.each([
    ['a wildcard host', 'allow https\\://\\*.example.com/\\* here', '', ''],
    ['a placeholder host', 'https\\://{host}/\\_a\\_/x', '', ''],
    ['a placeholder in the path', 'GET https\\://example.com/\\<id> now', '', ''],
    ['a character reference', 'https\\://example.com/\\&copy;', '', ''],
    ['a pipe in a table cell', 'https\\://example.com/a\\|b', ' ', ' '],
    ['a line break after it', 'https\\://example.com', '', '\\'],
    ['bold text after it', 'https\\://example.com', '', '*'],
    ['inline code before it', 'www\\.example.com/\\_a\\_', '`', ''],
    ['text that is not a link', '\\*a\\* 1\\. b', '', ''],
  ])('keeps the escapes of %s', (_name, text, before, after) => {
    expect(unescapeLinks(text, before, after)).toBe(text)
  })
})
