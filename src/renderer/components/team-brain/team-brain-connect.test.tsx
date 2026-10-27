// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HowStep } from './team-brain-connect'
import type { CloudTeamBrainLookup } from '@renderer/hooks/use-cloud-team-brain'

const { openSettings, switchTo } = vi.hoisted(() => ({ openSettings: vi.fn(), switchTo: vi.fn() }))
vi.mock('@renderer/context/dialog-context', () => ({ useDialogs: () => ({ openSettings }) }))
vi.mock('@renderer/hooks/use-target-switch', () => ({ useTargetSwitch: () => ({ switchTo, switching: false }) }))

afterEach(cleanup)

function show(state: 'signed-out' | 'no-brain' | 'unreachable' | 'unavailable' | 'unsupported') {
  const lookup: CloudTeamBrainLookup = { state, checkAgain: vi.fn(), platformPage: null }
  const leave = vi.fn()
  render(<HowStep lookup={lookup} path={null} onChoose={vi.fn()} onLeave={leave} next={{ label: 'Next', onClick: vi.fn() }} />)
  expect(screen.getByTestId('team-brain-how-cloud')).toBeDisabled()
  expect(screen.getByTestId('team-brain-next')).toBeDisabled()
  expect(screen.getByTestId('team-brain-how-here')).toBeEnabled()
  return { leave, lookup }
}

describe('desktop connection states', () => {
  it('leaves setup for the account screen', async () => {
    const { leave } = show('signed-out')
    await userEvent.click(screen.getByTestId('team-brain-how-sign-in'))
    expect(leave).toHaveBeenCalled()
    expect(openSettings).toHaveBeenCalledWith('platform')
  })

  it.each(['unsupported', 'unavailable', 'no-brain'] as const)('offers the cloud workspace for %s', async state => {
    show(state)
    await userEvent.click(screen.getByTestId('team-brain-how-switch'))
    expect(switchTo).toHaveBeenCalledWith('cloud')
  })

  it('retries an unreachable workspace', async () => {
    const { lookup } = show('unreachable')
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(lookup.checkAgain).toHaveBeenCalled()
  })
})
