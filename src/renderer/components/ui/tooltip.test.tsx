// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './tooltip'

afterEach(cleanup)

function renderTooltip(openOnTap: boolean) {
  render(
    <TooltipProvider delayDuration={0}>
      <Tooltip openOnTap={openOnTap}>
        <TooltipTrigger asChild>
          <button type="button">Help</button>
        </TooltipTrigger>
        <TooltipContent>Starred sessions are never deleted.</TooltipContent>
      </Tooltip>
    </TooltipProvider>,
  )
  return screen.getByRole('button', { name: 'Help' })
}

function tap(element: HTMLElement) {
  fireEvent.pointerDown(element, { pointerType: 'touch' })
  fireEvent.pointerUp(element, { pointerType: 'touch' })
  fireEvent.click(element)
}

const isOpen = (trigger: HTMLElement) => trigger.getAttribute('data-state')?.endsWith('open') ?? false

describe('Tooltip', () => {
  it('opens on a tap when asked to, and closes on the next', () => {
    const trigger = renderTooltip(true)

    tap(trigger)
    expect(isOpen(trigger)).toBe(true)
    expect(screen.getAllByText('Starred sessions are never deleted.').length).toBeGreaterThan(0)

    tap(trigger)
    expect(isOpen(trigger)).toBe(false)
  })

  it('stays closed on a tap by default, as Radix does', () => {
    const trigger = renderTooltip(false)

    tap(trigger)
    expect(isOpen(trigger)).toBe(false)
  })

  it('leaves a mouse click to Radix, which closes it', () => {
    const trigger = renderTooltip(true)

    fireEvent.focus(trigger)
    expect(isOpen(trigger)).toBe(true)

    fireEvent.pointerDown(trigger, { pointerType: 'mouse' })
    fireEvent.click(trigger)
    expect(isOpen(trigger)).toBe(false)
  })
})
