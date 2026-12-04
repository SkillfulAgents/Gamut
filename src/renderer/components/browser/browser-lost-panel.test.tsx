// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { BrowserLost } from '@shared/lib/browser-lost'
import { BrowserLostPanel } from './browser-lost-panel'

const h = vi.hoisted(() => ({ canUse: true }))
vi.mock('@renderer/context/user-context', () => ({ useUser: () => ({ canUseAgent: () => h.canUse }) }))
vi.mock('@renderer/hooks/use-browser-restore', () => ({
  useBrowserRestore: () => ({ restore: vi.fn(), dismiss: vi.fn(), pending: null, error: null }),
}))

const lostAgo = (cause: BrowserLost['cause'], tabs: number): BrowserLost => ({ cause, tabs, lostAt: new Date(Date.now() - 3 * 60_000).toISOString() })
const text = () => screen.getByTestId('browser-lost-panel').textContent ?? ''

afterEach(() => {
  cleanup()
  h.canUse = true
})

describe('BrowserLostPanel', () => {
  it('says the provider ended the session, and that typed text does not come back with the reopened tabs', () => {
    render(<BrowserLostPanel agentSlug="a" sessionId="s" lost={lostAgo('ended', 2)} />)
    expect(text()).toContain('The browser closed')
    expect(text()).toContain("The browser provider ended this browser's session 3 minutes ago.")
    expect(text()).toContain('Its 2 tabs can be reopened where they were; anything typed into a page is not kept.')
  })

  it('says a container browser quit', () => {
    render(<BrowserLostPanel agentSlug="a" sessionId="s" lost={lostAgo('exited', 1)} />)
    expect(text()).toContain('The browser quit 3 minutes ago.')
    expect(text()).toContain('Its tab can be reopened where it was')
  })

  it('does not promise typed text is gone for a browser that only stopped answering: it may come back as it was', () => {
    render(<BrowserLostPanel agentSlug="a" sessionId="s" lost={lostAgo('unreachable', 2)} />)
    expect(text()).toContain('Lost connection to the browser')
    expect(text()).toContain('It stopped responding 3 minutes ago.')
    expect(text()).not.toContain('closed')
    expect(text()).toContain('If it is still running, Restore reaches it as it was; otherwise its 2 tabs are reopened where they were, without anything typed into them.')
    expect(text()).not.toContain('is not kept')
  })

  it('offers Restore and Close only to someone who can use the agent', () => {
    h.canUse = false
    render(<BrowserLostPanel agentSlug="a" sessionId="s" lost={lostAgo('ended', 1)} />)
    expect(screen.queryByTestId('browser-lost-restore')).toBeNull()
    expect(screen.queryByTestId('browser-lost-close')).toBeNull()
    expect(text()).not.toContain('The agent reopens it by itself')
  })
})
