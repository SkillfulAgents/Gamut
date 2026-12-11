// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TeamsSetupGuide } from './teams-setup-guide'

function motion(reduce: boolean) {
  vi.stubGlobal('matchMedia', () => ({
    matches: reduce, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }))
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const tick = () => act(() => vi.advanceTimersToNextTimer())

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('plays once when opened and lets the reader pause, step and replay', () => {
  motion(false)
  render(<TeamsSetupGuide kind="install" />)
  expect(screen.queryByRole('group')).not.toBeInTheDocument()
  click('Teams installation walkthrough')
  tick()
  expect(screen.getByText(/gear on the right/)).toBeVisible()
  click('Pause guide')
  act(() => vi.advanceTimersByTime(60_000))
  expect(screen.getByText('Step 2 of 6')).toBeVisible()
  click('Next guide step')
  expect(screen.getByText(/Check More options/)).toBeVisible()
  click('Play guide')
  tick()
  tick()
  tick()
  expect(screen.getByText('Step 6 of 6')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Next guide step' })).toBeDisabled()
  click('Replay guide')
  expect(screen.getByText('Step 1 of 6')).toBeVisible()
  click('Teams installation walkthrough')
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps the first frame still for reduced motion and supports manual navigation', () => {
  motion(true)
  render(<TeamsSetupGuide kind="bot-id" />)
  click('Bot ID walkthrough')
  expect(screen.getByRole('button', { name: 'Play guide' })).toBeVisible()
  expect(vi.getTimerCount()).toBe(0)
  click('Next guide step')
  expect(screen.getByText(/next to your bot’s name/)).toBeVisible()
  click('Previous guide step')
  expect(screen.getByText(/breadcrumb above Configure/)).toBeVisible()
})

it('pauses when the user switches to the Microsoft window', () => {
  motion(false)
  render(<TeamsSetupGuide kind="tenant" />)
  click('Tenant ID walkthrough')
  fireEvent(window, new Event('blur'))
  expect(screen.getByRole('button', { name: 'Play guide' })).toBeVisible()
  expect(vi.getTimerCount()).toBe(0)
})
