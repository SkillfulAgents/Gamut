// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { renderWithProviders } from '@renderer/test/test-utils'
import { sessionDraftKey, useDraftsStore } from '@renderer/context/drafts-context'
import { MessageContextMenu, ReactionHint, ReactionSelectionBar } from './message-context-menu'

const openExternalUrl = vi.hoisted(() => vi.fn())
vi.mock('@renderer/lib/open-external', () => ({ openExternalUrl }))
const track = vi.hoisted(() => vi.fn())
vi.mock('@renderer/context/analytics-context', () => ({ useAnalyticsTracking: () => ({ track }) }))
const focusSessionComposer = vi.hoisted(() => vi.fn())
vi.mock('./composer-focus', () => ({ focusSessionComposer }))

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

describe('MessageContextMenu reactions', () => {
  let draft = () => ''
  function DraftProbe() {
    const store = useDraftsStore()
    draft = () => store.get(sessionDraftKey('s1'))?.text ?? ''
    return null
  }
  function renderReply(reactSessionId?: string) {
    renderWithProviders(
      <>
        <DraftProbe />
        <MessageContextMenu text="reply" reactSessionId={reactSessionId}>
          <div data-reactions>
            <p>Ready to submit.</p>
            <pre>npm test</pre>
          </div>
        </MessageContextMenu>
      </>
    )
  }

  it('queues one line per reaction on the item it was opened on, and sends nothing', () => {
    renderReply('s1')
    fireEvent.contextMenu(screen.getByText('Ready to submit.'))
    fireEvent.click(screen.getByRole('menuitem', { name: '🤔 Expand on this' }))
    fireEvent.contextMenu(screen.getByText('Ready to submit.'))
    fireEvent.click(screen.getByRole('menuitem', { name: '🤔 Expand on this' }))
    expect(draft()).toBe('🤔 Expand on this: "Ready to submit."\n\n🤔 Expand on this: "Ready to submit."')
    expect(track).toHaveBeenCalledWith('reply_reaction_added', { emoji: '🤔', from: 'menu' })
  })

  it('Reply quotes the item, keeps the space after the arrow and moves to the composer', async () => {
    renderReply('s1')
    fireEvent.contextMenu(screen.getByText('Ready to submit.'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reply' }))
    expect(draft()).toBe('"Ready to submit." -> ')
    await waitFor(() => expect(focusSessionComposer).toHaveBeenCalledWith('s1'))
  })

  it('offers neither off an item', () => {
    renderReply('s1')
    fireEvent.contextMenu(screen.getByText('npm test'))
    expect(screen.queryByRole('group', { name: 'React' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Reply' })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Copy' })).toBeInTheDocument()
  })

  it('stays the usual menu when reactions are off', () => {
    renderReply()
    fireEvent.contextMenu(screen.getByText('Ready to submit.'))
    expect(screen.queryByRole('group', { name: 'React' })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Copy' })).toBeInTheDocument()
  })
})

describe('ReactionHint', () => {
  it('sits on the hovered item only, and a reaction from it quotes that item', () => {
    let draft = () => ''
    function DraftProbe() {
      const store = useDraftsStore()
      draft = () => store.get(sessionDraftKey('s1'))?.text ?? ''
      return null
    }
    renderWithProviders(
      <>
        <DraftProbe />
        <MessageContextMenu text="reply" reactSessionId="s1">
          <div data-reactions>
            <p>One</p>
            <p>Two</p>
            <pre>npm test</pre>
            <ReactionHint />
          </div>
        </MessageContextMenu>
      </>
    )
    expect(screen.queryByTestId('reaction-hint')).not.toBeInTheDocument()
    fireEvent.mouseMove(screen.getByText('npm test'))
    expect(screen.queryByTestId('reaction-hint')).not.toBeInTheDocument()
    fireEvent.mouseMove(screen.getByText('Two'))
    fireEvent.click(screen.getByTestId('reaction-hint'))
    fireEvent.click(screen.getByRole('menuitem', { name: '👍 Yes / agreed' }))
    expect(draft()).toBe('👍 Yes / agreed: "Two"')
  })
})

describe('ReactionSelectionBar', () => {
  let draft = () => ''
  function DraftProbe() {
    const store = useDraftsStore()
    draft = () => store.get(sessionDraftKey('s1'))?.text ?? ''
    return null
  }
  function select(start: Node, from: number, end: Node, to: number) {
    const range = document.createRange()
    range.setStart(start, from)
    range.setEnd(end, to)
    // jsdom has no layout: the selection's last line box.
    range.getClientRects = () => Object.assign([new DOMRect(10, 10, 60, 16)], { item: () => null })
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
  }
  const bar = () => screen.queryByRole('toolbar', { name: 'React to selection' })
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
  function renderList() {
    renderWithProviders(
      <>
        <DraftProbe />
        <p>Outside the reply</p>
        <div data-reactions>
          <p>Another list reply</p>
        </div>
        <div>
          <ReactionSelectionBar sessionId="s1" />
          <div style={{ position: 'relative' }}>
            <div data-reactions>
              <p>Prod still uses the managed app.</p>
              <p>   </p>
              <button type="button">Copy code</button>
            </div>
          </div>
        </div>
      </>
    )
  }
  function dragSelect(press: Element, start: Node, from: number, end: Node, to: number) {
    fireEvent.mouseDown(press)
    select(start, from, end, to)
    fireEvent.mouseUp(press)
  }
  const reply = () => screen.getByText('Prod still uses the managed app.')

  it('comes up when text in a reply is selected, and a reaction quotes the selection', async () => {
    renderList()
    dragSelect(reply(), reply().firstChild!, 5, reply().firstChild!, 22)
    fireEvent.click(await screen.findByRole('button', { name: '🤔 Expand on this' }))
    expect(draft()).toBe('🤔 Expand on this: "still uses the ma"')
    expect(window.getSelection()!.isCollapsed).toBe(true)
    expect(bar()).not.toBeInTheDocument()
  })

  it('Reply quotes the selection and moves to the composer', async () => {
    renderList()
    dragSelect(reply(), reply().firstChild!, 0, reply().firstChild!, 4)
    fireEvent.click(await screen.findByRole('button', { name: 'Reply' }))
    expect(draft()).toBe('"Prod" -> ')
    await waitFor(() => expect(focusSessionComposer).toHaveBeenCalledWith('s1'))
  })

  it('stays away for a selection outside the reply, reaching out of it, blank, begun on a button, or in another list', async () => {
    renderList()
    const outside = screen.getByText('Outside the reply')
    dragSelect(outside, outside.firstChild!, 0, outside.firstChild!, 7)
    await frame()
    expect(bar()).not.toBeInTheDocument()
    dragSelect(reply(), outside.firstChild!, 3, reply().firstChild!, 4)
    await frame()
    expect(bar()).not.toBeInTheDocument()
    const blank = reply().nextElementSibling!.firstChild!
    dragSelect(reply(), blank, 0, blank, 2)
    await frame()
    expect(bar()).not.toBeInTheDocument()
    dragSelect(screen.getByRole('button', { name: 'Copy code' }), reply().firstChild!, 0, reply().firstChild!, 4)
    await frame()
    expect(bar()).not.toBeInTheDocument()
    const other = screen.getByText('Another list reply')
    dragSelect(other, other.firstChild!, 0, other.firstChild!, 7)
    await frame()
    expect(bar()).not.toBeInTheDocument()
  })

  it('closes on Escape and when the selection changes', async () => {
    renderList()
    dragSelect(reply(), reply().firstChild!, 0, reply().firstChild!, 4)
    await screen.findByRole('toolbar', { name: 'React to selection' })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(bar()).not.toBeInTheDocument()

    dragSelect(reply(), reply().firstChild!, 0, reply().firstChild!, 4)
    await screen.findByRole('toolbar', { name: 'React to selection' })
    select(reply().firstChild!, 0, reply().firstChild!, 10)
    fireEvent(document, new Event('selectionchange'))
    expect(bar()).not.toBeInTheDocument()
  })
})
