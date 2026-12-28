// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { MarkdownComposerEditor, selectAllMarkdownComposer } from './markdown-composer-editor'
import { copyChip, serializeMessageCopy, selectedMessageRange, restoreClipboardChips } from './message-clipboard'

function clipboard() {
  const fields = new Map<string, string>()
  return {
    items: [],
    clearData: () => fields.clear(),
    setData: (type: string, value: string) => fields.set(type, value),
    getData: (type: string) => fields.get(type) ?? '',
  }
}

describe('message clipboard', () => {
  it('keeps chip identities in the app format, including when names are identical', () => {
    const draft = 'Ask **[[user:p1|Morgan]]** and [[user:p2|Morgan]] about [[secret:SERVICE_TOKEN|Service]].'
    const editor = (value: string) => <MarkdownComposerEditor value={value} onChange={() => {}} placeholder="Write" dataTestId="editor" />
    const { rerender } = render(editor(draft))
    const input = screen.getByTestId('editor')
    act(() => { selectAllMarkdownComposer(input) })
    const data = clipboard()
    fireEvent.copy(input, { clipboardData: data })
    expect(data.getData('text/plain')).toBe('Ask @Morgan and @Morgan about [Saved key].')
    expect(data.getData('text/html')).not.toMatch(/SERVICE_TOKEN|user:p|data-chip=|secured-secret/)
    expect(data.getData('application/x-gamut-chips')).toContain('[[user:p2|Morgan]]')
    rerender(editor(''))
    fireEvent.paste(input, { clipboardData: data })
    expect(input.querySelector('strong [data-chip]')).toHaveAttribute('data-chip', '[[user:p1|Morgan]]')
    expect(Array.from(input.querySelectorAll('[data-chip]'), el => el.getAttribute('data-chip'))).toEqual([
      '[[user:p1|Morgan]]', '[[user:p2|Morgan]]', '[[secret:SERVICE_TOKEN|Service]]',
    ])
  })

  it('keeps plain paste literal even when both rich formats are available', () => {
    const data = clipboard()
    data.setData('text/plain', '@Sam')
    data.setData('text/html', '<strong><span data-gamut-chip="0">@Sam</span></strong>')
    data.setData('application/x-gamut-chips', '[[user:one|Sam]]')
    render(<MarkdownComposerEditor value="" onChange={() => {}} placeholder="Write" dataTestId="editor" />)
    const input = screen.getByTestId('editor')
    fireEvent.keyDown(input, { key: 'Shift', keyCode: 16, shiftKey: true })
    fireEvent.paste(input, { clipboardData: data })
    expect(input).toHaveTextContent('@Sam')
    expect(input.querySelector('strong,[data-chip]')).toBeNull()
  })

  it.each(['', '[[user:p1|Other]]', '[[user:p1|Sam]] extra', '[[unknown:id|Sam]]', '[[user:p1|Sam]]\n[[user:p2|Sam]]'])(
    'does not turn stripped, mismatched or malformed references into chips (%j)', payload => {
      const html = '<strong><span data-gamut-chip="0">@Sam</span></strong>'
      const data = clipboard()
      data.setData('application/x-gamut-chips', payload)
      expect(restoreClipboardChips(html, data)).toBe(html)
    })

  it('keeps whole chips and surrounding marks, but copies a partial label literally', () => {
    const bubble = document.createElement('div')
    bubble.innerHTML = '<p><em>Ask <span data-chip="[[user:p1|Sam]]">@Sam</span>today</em></p>'
    document.body.append(bubble)
    const range = document.createRange()
    const label = bubble.querySelector('span')!.firstChild!
    const selection = window.getSelection()!
    try {
      range.selectNodeContents(label)
      selection.removeAllRanges()
      selection.addRange(range)
      expect(serializeMessageCopy(bubble, selectedMessageRange(bubble))?.markers).toEqual(['[[user:p1|Sam]]'])
      range.setStart(label, 2)
      range.setEnd(bubble.querySelector('em')!.lastChild!, 3)
      expect(serializeMessageCopy(bubble, selectedMessageRange(bubble))).toMatchObject({ text: 'amtod', markers: [] })
      expect(serializeMessageCopy(bubble, null)?.text).toBe('Ask @Sam today')
    } finally {
      selection.removeAllRanges()
      bubble.remove()
    }
  })

  it('keeps slash arguments inline and copies only semantic markup', () => {
    const bubble = document.createElement('div')
    bubble.innerHTML = '<span data-clipboard-prefix>/deploy</span><div><p class="font"><strong>Ask <span data-chip="[[user:p1|Sam]]"><svg></svg>@Sam</span></strong></p><p>Today<button>Speak</button></p></div>'
    const copy = serializeMessageCopy(bubble, null)!
    expect(copy.text).toBe('/deploy Ask @Sam\nToday')
    expect(copy.html).toBe('<p>/deploy <strong>Ask <span data-gamut-chip="0">@Sam</span></strong></p><p>Today</p>')
    expect(bubble.querySelector('[data-chip]')).toBeTruthy()
  })

  it('copies a linked list as both rich HTML and Markdown without needing a chip or emphasis', () => {
    const bubble = document.createElement('div')
    bubble.innerHTML = '<ol start="3"><li><a class="link" href="https://example.com/guide">Guide</a></li><li>Ship</li></ol>'
    const source = '3. [Guide](https://example.com/guide)\n4. Ship'
    expect(serializeMessageCopy(bubble, null, source)).toEqual({
      text: source,
      html: '<ol start="3"><li><a href="https://example.com/guide">Guide</a></li><li>Ship</li></ol>',
      markers: [],
    })
  })

  it('gives plain-text editors the Markdown of a whole message, and a selection as it reads', () => {
    const bubble = document.createElement('div')
    bubble.innerHTML = '<ol><li><strong>Ask <span data-chip="[[user:p1|Sam]]">@Sam</span></strong></li><li>ship</li></ol>'
    document.body.append(bubble)
    const source = '1. **Ask @Sam**\n2. ship'
    try {
      expect(serializeMessageCopy(bubble, null, source)).toEqual({
        text: source,
        html: '<ol><li><strong>Ask <span data-gamut-chip="0">@Sam</span></strong></li><li>ship</li></ol>',
        markers: ['[[user:p1|Sam]]'],
      })
      const range = document.createRange()
      range.selectNodeContents(bubble.querySelector('strong')!)
      expect(serializeMessageCopy(bubble, range, source)?.text).toBe('Ask @Sam')
    } finally {
      bubble.remove()
    }
  })

  it('falls back to readable text when the browser blocks custom copy', async () => {
    const writeText = vi.fn()
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      await copyChip({ kind: 'user', referent: 'p1', label: 'Sam' })
      expect(writeText).toHaveBeenCalledWith('@Sam')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
