// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CsvRenderer } from './csv-renderer'

vi.mock('@renderer/context/file-preview-context', () => ({
  useFilePreview: () => ({ commentsFor: () => [], addComment: vi.fn(), commentsEnabled: true }),
}))
vi.mock('@renderer/hooks/use-voice-input', () => ({
  useVoiceInput: () => ({ isRecording: false, isConnecting: false, isFinalizing: false, isSupported: true, error: null, clearError: () => {}, startRecording: async () => {}, stopRecording: async () => undefined }),
  useIsVoiceConfigured: () => true,
}))
vi.mock('@renderer/components/ui/voice-input-button', () => ({ VoiceInputButton: () => null, VoiceInputError: () => null }))

const CSV = 'business_name,domain,final_url\nSalon NV,salonnvhair.com,https://www.salonnvhair.com/\n'
const BOX = 'Add your comment...'

function show() {
  render(<CsvRenderer data={{ text: CSV, truncated: false }} filePath="/leads.csv" agentSlug="test-agent" />)
}

/** Selects `node`'s text the way a drag does: press, selection, release, then the click that ends it. */
function dragSelect(node: Node, clicked: Element) {
  fireEvent.mouseDown(clicked)
  const range = document.createRange()
  range.selectNodeContents(node)
  window.getSelection()!.removeAllRanges()
  window.getSelection()!.addRange(range)
  fireEvent.mouseUp(clicked)
  return fireEvent.click(clicked)
}

// The chip opens a frame after mouseup: let it render before checking.
const frame = () => act(() => new Promise(resolve => requestAnimationFrame(resolve)))

afterEach(() => window.getSelection()?.removeAllRanges())

describe('CsvRenderer', () => {
  it('makes header and cell text selectable, and links only real URLs', () => {
    show()
    expect(screen.getByText('business_name')).toHaveClass('select-text')
    expect(screen.getByText('Salon NV')).toHaveClass('select-text')

    const link = screen.getByRole('link', { name: 'https://www.salonnvhair.com/' })
    expect(link).toHaveAttribute('href', 'https://www.salonnvhair.com/')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('draggable', 'false')
    expect(link.closest('td')).toHaveClass('select-text')
    // A bare domain is not a URL.
    expect(screen.getAllByRole('link')).toHaveLength(1)
  })

  it('opens a link on a click instead of a comment', () => {
    show()
    const link = screen.getByRole('link')
    // The default action is the navigation: not prevented.
    expect(fireEvent.click(link)).toBe(true)
    expect(screen.queryByPlaceholderText(BOX)).toBeNull()

    // A click on the rest of a cell still comments on it.
    fireEvent.click(screen.getByText('Salon NV'))
    expect(screen.getByPlaceholderText(BOX)).toBeVisible()
  })

  it('leaves text dragged across in a cell selected to copy, offering the chip, and does not follow a link dragged across', async () => {
    // jsdom has no layout for ranges.
    Object.defineProperty(Range.prototype, 'getClientRects', { value: () => [], configurable: true })
    show()
    const link = screen.getByRole('link')
    expect(dragSelect(link, link)).toBe(false)
    expect(window.getSelection()!.toString()).toBe('https://www.salonnvhair.com/')
    expect(screen.queryByPlaceholderText(BOX)).toBeNull()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Comment' })).toBeVisible())

    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
    expect(screen.getByText('At cell 1:final_url (col 3, value: "https://www.salonnvhair.com/")')).toBeVisible()
  })

  it('offers no chip for a selection across cells', async () => {
    Object.defineProperty(Range.prototype, 'getClientRects', { value: () => [], configurable: true })
    show()
    dragSelect(screen.getByText('Salon NV').closest('tr')!, screen.getByText('Salon NV').closest('tr')!)
    await frame()
    expect(window.getSelection()!.toString()).toContain('salonnvhair.com')
    expect(screen.queryByRole('button', { name: 'Comment' })).toBeNull()
    expect(screen.queryByPlaceholderText(BOX)).toBeNull()
  })
})
