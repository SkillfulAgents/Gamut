// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { renderWithProviders } from '@renderer/test/test-utils'
import { MessageContextMenu } from './message-context-menu'

const openExternalUrl = vi.hoisted(() => vi.fn())
vi.mock('@renderer/lib/open-external', () => ({ openExternalUrl }))

function renderMenu() {
  renderWithProviders(
    <MessageContextMenu text="reply">
      <div>
        <a href="https://example.com/brief">Creative Brief</a>
        <a href="mailto:a@b.co">Mail</a>
        <span>Plain text</span>
      </div>
    </MessageContextMenu>
  )
}

describe('MessageContextMenu', () => {
  it.each([true, false])('only copies a selection made before right-click (selected first: %s)', selectedFirst => {
    renderMenu()
    const label = screen.getByText('Plain text')
    const selection = window.getSelection()!
    const writeText = vi.fn()
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      selection.removeAllRanges()
      if (selectedFirst) selection.selectAllChildren(label)
      fireEvent.mouseDown(label, { button: 2 })
      // WebKit selects the right-clicked word before dispatching contextmenu.
      if (!selectedFirst) selection.selectAllChildren(label)
      fireEvent.contextMenu(label)
      fireEvent.click(screen.getByRole('menuitem', { name: 'Copy' }))
      expect(writeText).toHaveBeenCalledWith(selectedFirst ? 'Plain text' : 'reply')
    } finally {
      selection.removeAllRanges()
      vi.unstubAllGlobals()
    }
  })

  it.each([
    ['the Markdown of a message', true, '1. **first**\n2. [docs](https://x.co)'],
    ['only the name of a tool call, whatever its card shows', false, 'Bash'],
  ])('copies %s when nothing is selected', (_, rendersText, text) => {
    renderWithProviders(
      <MessageContextMenu text={text} rendersText={rendersText}>
        <div><ol><li><strong>first</strong></li><li>docs</li></ol></div>
      </MessageContextMenu>
    )
    const writeText = vi.fn()
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      window.getSelection()!.removeAllRanges()
      fireEvent.contextMenu(screen.getByText('first'))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Copy' }))
      expect(writeText).toHaveBeenCalledExactlyOnceWith(text)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('opens the right-clicked web link in a new tab', () => {
    renderMenu()
    fireEvent.contextMenu(screen.getByText('Creative Brief'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open link in new tab' }))
    expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/brief')
  })

  it('omits the option when the right-click is not on a web link', () => {
    renderMenu()
    fireEvent.contextMenu(screen.getByText('Plain text'))
    expect(screen.getByRole('menuitem', { name: 'Copy' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Open link in new tab' })).not.toBeInTheDocument()
  })

  it('omits the option for non-web links', () => {
    renderMenu()
    fireEvent.contextMenu(screen.getByText('Mail'))
    expect(screen.queryByRole('menuitem', { name: 'Open link in new tab' })).not.toBeInTheDocument()
  })
})
