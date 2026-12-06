// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Moon, Sun } from 'lucide-react'
import { SegmentedControl } from './segmented-control'

afterEach(cleanup)

describe('SegmentedControl', () => {
  it('is one choice among its segments, with the chosen one checked', () => {
    const onChange = vi.fn()
    render(
      <SegmentedControl
        aria-label="Notifications"
        value="on"
        options={[{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }]}
        onChange={onChange}
      />,
    )

    expect(screen.getByRole('radiogroup', { name: 'Notifications' })).toBeTruthy()
    expect(screen.getByRole('radio', { name: 'On' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Off' })).toHaveAttribute('aria-checked', 'false')

    fireEvent.click(screen.getByRole('radio', { name: 'Off' }))
    expect(onChange).toHaveBeenCalledWith('off')
  })

  it('names an icon segment, which shows no text of its own', () => {
    render(
      <SegmentedControl
        aria-label="Appearance"
        value="light"
        options={[
          { value: 'light', label: 'Light', icon: Sun, ariaLabel: 'Light theme' },
          { value: 'dark', label: 'Dark', icon: Moon },
        ]}
        onChange={() => {}}
      />,
    )

    expect(screen.getByRole('radio', { name: 'Light theme' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Dark' })).toBeTruthy()
    expect(screen.queryByText('Light')).toBeNull()
  })

  it('takes no clicks while disabled', () => {
    const onChange = vi.fn()
    render(
      <SegmentedControl
        aria-label="Notifications"
        value="on"
        options={[{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }]}
        onChange={onChange}
        disabled
      />,
    )

    fireEvent.click(screen.getByRole('radio', { name: 'Off' }))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('calls nothing when the chosen segment is chosen again', () => {
    const onChange = vi.fn()
    render(
      <SegmentedControl
        aria-label="Notifications"
        value="on"
        options={[{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }]}
        onChange={onChange}
      />,
    )

    fireEvent.click(screen.getByRole('radio', { name: 'On' }))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('is one Tab stop, the chosen segment, and the arrow keys move the choice', () => {
    const onChange = vi.fn()
    render(
      <SegmentedControl
        aria-label="Usage period"
        value="7"
        options={[{ value: '7', label: '7d' }, { value: '30', label: '30d' }, { value: '90', label: '90d' }]}
        onChange={onChange}
      />,
    )

    const [week, month, quarter] = screen.getAllByRole('radio')
    expect([week.tabIndex, month.tabIndex, quarter.tabIndex]).toEqual([0, -1, -1])

    fireEvent.keyDown(week, { key: 'ArrowRight' })
    expect(onChange).toHaveBeenLastCalledWith('30')
    expect(document.activeElement).toBe(month)

    fireEvent.keyDown(week, { key: 'ArrowLeft' })
    expect(onChange).toHaveBeenLastCalledWith('90')
    expect(document.activeElement).toBe(quarter)

    fireEvent.keyDown(quarter, { key: 'Home' })
    expect(document.activeElement).toBe(week)
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('can take its name from a label on the page, and a test id per segment', () => {
    render(
      <>
        <span id="reach-label">Who can reach it</span>
        <SegmentedControl
          aria-labelledby="reach-label"
          value="local"
          options={[
            { value: 'local', label: 'This computer', testId: 'reach-local' },
            { value: 'network', label: 'Your network', testId: 'reach-network' },
          ]}
          onChange={() => {}}
        />
      </>,
    )

    expect(screen.getByRole('radiogroup', { name: 'Who can reach it' })).toBeTruthy()
    expect(screen.getByTestId('reach-network')).toHaveAttribute('aria-checked', 'false')
  })
})
