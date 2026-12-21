// @vitest-environment jsdom
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithProviders as render } from '@renderer/test/test-utils'
import type { DashboardHeaderRegistration } from '@renderer/context/dashboard-header-context'

type Actions = NonNullable<DashboardHeaderRegistration['actions']>

const mocks = vi.hoisted(() => ({ actions: null as unknown }))

vi.mock('@renderer/context/dashboard-header-context', () => ({
  useDashboardHeader: () => ({ agentSlug: 'agent-a', dashboardSlug: 'revenue', dashboardName: 'Revenue', actions: mocks.actions }),
}))

import { DashboardHeaderActions } from './dashboard-header-actions'

function actions(over: Partial<Actions> = {}): Actions {
  return { onOpenExternal: vi.fn(), onRefresh: vi.fn(), onAddToDock: vi.fn(), refreshState: 'idle', ...over }
}
function show(given: Actions) {
  mocks.actions = given
  render(<DashboardHeaderActions agentSlug="agent-a" dashboardSlug="revenue" />)
  return given
}
const menu = () => screen.getByTestId('dashboard-more-menu')
/** A row of the open menu, by its words. */
function row(name: string): HTMLButtonElement {
  const found = Array.from(screen.getByTestId('dashboard-more-menu-content').querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent?.trim() === name)
  if (!found) throw new Error(`no row "${name}" in the menu`)
  return found
}
const hasRow = (name: string) => Array.from(screen.getByTestId('dashboard-more-menu-content').querySelectorAll('button')).some((button) => button.textContent?.trim() === name)

beforeEach(() => { mocks.actions = null })

// jsdom applies no stylesheet, so which of the two is on screen is told by the classes: the buttons
// are there from `lg` up, and the menu that holds them below it.
describe('the dashboard header in a narrow window', () => {
  it('moves every button but the comment into one menu, and takes none away', async () => {
    const given = show(actions({ comment: { kind: 'comment', onToggle: vi.fn(), state: 'idle' } }))
    for (const label of ['Add dashboard to Dock', 'Open dashboard in new window', 'Refresh dashboard']) {
      expect(screen.getByRole('button', { name: label }).className).toMatch(/\bhidden\b.*\blg:inline-flex\b/)
    }
    expect(screen.getByRole('button', { name: 'Add comment' }).className).not.toMatch(/\bhidden\b/)
    expect(menu().className).toContain('lg:hidden')

    await userEvent.click(menu())
    await userEvent.click(row('Open in new window'))
    expect(given.onOpenExternal).toHaveBeenCalledTimes(1)
    // An action closes the menu it was picked from.
    expect(screen.queryByTestId('dashboard-more-menu-content')).toBeNull()

    await userEvent.click(menu())
    await userEvent.click(row('Add to Dock'))
    await userEvent.click(menu())
    await userEvent.click(row('Refresh dashboard'))
    expect(given.onAddToDock).toHaveBeenCalledTimes(1)
    expect(given.onRefresh).toHaveBeenCalledTimes(1)
  })

  it('keeps the switch that hides the agent within reach, so what was hidden can be shown again', async () => {
    const onToggle = vi.fn()
    show(actions({ agentOnDashboard: { hidden: true, onToggle } }))
    // The eye is one of the buttons that give way.
    expect(screen.getByTestId('dashboard-show-menu').className).toMatch(/\bhidden\b.*\blg:inline-flex\b/)

    await userEvent.click(menu())
    const agentSwitch = screen.getByTestId('dashboard-show-agent-switch')
    expect(agentSwitch.getAttribute('aria-checked')).toBe('false')
    await userEvent.click(agentSwitch)
    expect(onToggle).toHaveBeenCalledTimes(1)
    // A switch is flipped in place: the menu stays for the next one.
    expect(screen.getByTestId('dashboard-more-menu-content')).toBeTruthy()
  })

  it('offers no switch while nothing is drawn over the dashboard, and no Dock where there is none', async () => {
    show(actions({ onAddToDock: undefined }))
    await userEvent.click(menu())
    expect(screen.queryByTestId('dashboard-show-agent-switch')).toBeNull()
    expect(hasRow('Add to Dock')).toBe(false)
    expect(hasRow('Open in new window')).toBe(true)
  })

  it('does not start a second refresh from the menu while one runs', async () => {
    const given = show(actions({ refreshState: 'refreshing' }))
    await userEvent.click(menu())
    const refresh = row('Refreshing dashboard')
    expect(refresh.disabled).toBe(true)
    await userEvent.click(refresh)
    expect(given.onRefresh).not.toHaveBeenCalled()
  })
})
