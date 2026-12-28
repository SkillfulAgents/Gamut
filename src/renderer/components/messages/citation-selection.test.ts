// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { captureExcerpt } from './citation'
import { captureSelection, selectSource } from './citation-selection'

const source = { agentSlug: 'piper', sessionId: 's', messageId: 'm' }
afterEach(() => document.body.replaceChildren())

it('keeps table columns and rows readable and reselects the exact partial cells', () => {
  document.body.innerHTML = `<div data-agent="piper" data-session="s" data-quote-source="m"><table>
    <thead><tr><th>Day</th><th>Count</th></tr></thead>
    <tbody><tr><td><div>Mon<strong>day</strong></div></td><td>10</td></tr><tr><td>Tuesday</td><td>12</td></tr></tbody>
  </table></div>`
  const root = document.body.firstElementChild!
  const first = root.querySelector('th')!.firstChild!
  const last = root.querySelector('tr:last-child td:last-child')!.firstChild!
  const range = document.createRange()
  range.setStart(first, 1)
  range.setEnd(last, 1)
  const quote = captureSelection(source, root, range)!
  expect(quote.text).toBe('ay\tCount\nMonday\t10\nTuesday\t1')
  selectSource(quote)
  const restored = window.getSelection()!.getRangeAt(0)
  expect(restored.startContainer).toBe(first)
  expect(restored.endContainer).toBe(last)
  expect(restored.startOffset).toBe(1)
  expect(restored.endOffset).toBe(1)
})

it('still locates a saved quote made before table separators were added', () => {
  document.body.innerHTML = '<div data-agent="piper" data-session="s" data-quote-source="m"><table><tr><td>Monday</td><td>10</td></tr></table></div>'
  selectSource(captureExcerpt(source, 'Monday10', 0, 8))
  expect(window.getSelection()!.getRangeAt(0).toString()).toBe('Monday10')
})
