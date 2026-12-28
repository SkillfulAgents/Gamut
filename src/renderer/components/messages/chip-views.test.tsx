// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { UserMessage } from '@shared/lib/user-message'
import type { ChipKind } from '@shared/lib/user-message/chip-kind'
import { formatChipMarker } from '@shared/lib/user-message/chip-marker'
import { serializeMessageCopy } from './message-clipboard'
import { AgentMarkdown } from './agent-markdown'
import { inspectComposerDraft, type ComposerChipKind } from './composer-chips'
import { MarkdownComposerEditor, setMarkdownComposerSelection } from './markdown-composer-editor'

// Add a test-only chip at the two registration points. Exercise the real
// parser, serializer, editor, secret inspection and Markdown renderer.
vi.mock('@shared/lib/user-message/registry', async importOriginal => {
  const registry = await importOriginal<typeof import('@shared/lib/user-message/registry')>()
  const note: ChipKind = {
    accepts: chip => chip.referent === '1',
    presentationString: chip => chip.label,
    clipboardText: chip => 'Note: ' + chip.label,
    literal: { name: 'note', text: chip => chip.label },
    format: {
      read(text, refs) {
        const block = text.match(/\n\nNote: (.+)$/)
        if (!block) return text
        refs.tokens.set('{note}', { kind: 'note', referent: '1', label: block[1] })
        return text.slice(0, block.index)
      },
      writer() {
        let label = ''
        return {
          write(chip) {
            label = chip.label
            return '{note}'
          },
          append: text => label ? text + '\n\nNote: ' + label : text,
        }
      },
    },
  }
  return {
    chipKinds: new Map(registry.chipKinds).set('note', note),
    chipFormats: [...registry.chipFormats, note.format],
  }
})

vi.mock('./chip-views', async importOriginal => {
  const { chipViews } = await importOriginal<typeof import('./chip-views')>()
  const note: ComposerChipKind = {
    render: chip => ['span', { 'data-chip-content': '' }, chip.label],
    Content: ({ chip }) => <span>Draft {chip.label}</span>,
    Sent: ({ chip }) => <mark data-chip={formatChipMarker(chip)}>{chip.label}</mark>,
    activate: element => element.setAttribute('data-activated', 'yes'),
  }
  return { chipViews: new Map(chipViews).set('note', note) }
})

it('round trips a new chip alongside another block and renders its label literally inside emphasis', () => {
  const marker = formatChipMarker({ kind: 'note', referent: '1', label: '*Monday*' })
  const raw = '**Check ' + marker + ' with [[user:sam|Sam]]**'
  const draft = UserMessage.fromDraft(raw)
  const sent = draft.toAgentText({})
  expect(sent).toBe('**Check {note} with @Sam**\n\nNote: *Monday*\n\n[Mentioned:]\n- @Sam: teammate (user id sam)')
  const message = UserMessage.fromAgentText(sent)
  expect(message.presentationString).toBe('**Check *Monday* with @Sam**')
  expect(message.presentationString).toBe(draft.presentationString)
  expect(message.toDraft(String)).toBe(raw)
  const { container } = render(<AgentMarkdown mode="settled" text="**Check {note}**" inlineParts={message.sends[0].inline} />)
  expect(container.querySelector('strong mark')).toHaveTextContent('*Monday*')
  expect(container.querySelector('em')).toBeNull()
  expect(serializeMessageCopy(container, null)).toMatchObject({
    text: 'Check Note: *Monday*',
    markers: [marker],
  })
})

it('selects and activates the new chip, copies readable text and flags keys anywhere in its label', () => {
  const key = ['sk-', 'TestOnly0123456789ABCDE+fGHIjklmnop'].join('')
  const label = 'Copied example ' + key
  const marker = formatChipMarker({ kind: 'note', referent: '1', label })
  const { potentialSecrets } = inspectComposerDraft(marker)
  expect(potentialSecrets[0]).toMatchObject({ value: key, start: 0, end: marker.length, chip: { name: 'note', marker } })
  render(<MarkdownComposerEditor value={marker} placeholder="Write a message" dataTestId="editor" onChange={() => {}} potentialSecrets={potentialSecrets} />)
  const editor = screen.getByTestId('editor')
  expect(screen.getByTestId('potential-secret')).toHaveTextContent('Draft ' + label)
  act(() => { setMarkdownComposerSelection(editor, 1, 2) })
  const clipboardData = { clearData: vi.fn(), setData: vi.fn() }
  fireEvent.copy(editor, { clipboardData })
  expect(clipboardData.setData).toHaveBeenCalledWith('text/plain', 'Note: ' + label)
  fireEvent.keyDown(editor, { key: 'Enter' })
  expect(editor.querySelector('[data-chip-selected]')).toHaveAttribute('data-activated', 'yes')
  // The key is still down: its repeats must reach neither the editor nor what the chip opened.
  fireEvent.keyDown(editor, { key: 'Shift' })
  fireEvent.keyUp(editor, { key: 'Shift' })
  const onKeyDown = vi.fn()
  editor.addEventListener('keydown', onKeyDown)
  fireEvent.keyDown(editor, { key: 'Enter', repeat: true })
  expect(onKeyDown).not.toHaveBeenCalled()
  fireEvent.keyUp(editor, { key: 'Enter' })
  fireEvent.keyDown(editor, { key: 'Enter', repeat: true })
  expect(onKeyDown).toHaveBeenCalledOnce()
})
