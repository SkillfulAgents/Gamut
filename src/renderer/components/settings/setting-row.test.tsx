// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { SettingRow, SettingsCard, SettingsSection } from './setting-row'

afterEach(cleanup)

describe('SettingRow', () => {
  it('is a label and its control, with no second line and no help icon by default', () => {
    render(<SettingRow name="Share Error Reports" htmlFor="reports" right={<input id="reports" type="checkbox" />} />)

    expect(screen.getByLabelText('Share Error Reports')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('puts what the label cannot carry behind a help icon that does not act on the control', () => {
    const onChange = vi.fn()
    render(
      <SettingRow
        name="Auto-Delete Inactive Sessions"
        help="Starred sessions are never deleted."
        htmlFor="auto-delete"
        right={<input id="auto-delete" type="checkbox" onChange={onChange} />}
      />,
    )

    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'About Auto-Delete Inactive Sessions' }))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('gives the help icon its help as its description, for a screen reader that never sees the tooltip', () => {
    render(<SettingRow name="Keep Awake" help="Stops your Mac from sleeping." right={null} />)

    expect(screen.getByRole('button', { name: 'About Keep Awake' })).toHaveAccessibleDescription('Stops your Mac from sleeping.')
  })

  it('opens the help from the label as well as from the icon', async () => {
    render(<SettingRow name="Keep Awake" help="Stops your Mac from sleeping." right={null} />)

    const icon = screen.getByRole('button', { name: 'About Keep Awake' })
    const trigger = icon.parentElement!
    expect(trigger.contains(screen.getByText('Keep Awake'))).toBe(true)

    fireEvent.focus(icon)
    expect((await screen.findAllByText('Stops your Mac from sleeping.')).length).toBeGreaterThan(0)
  })

  it('opens the help on a tap, since a touch screen has no hover', async () => {
    render(<SettingRow name="Keep Awake" help="Stops your Mac from sleeping." right={null} />)

    const icon = screen.getByRole('button', { name: 'About Keep Awake' })
    fireEvent.pointerDown(icon, { pointerType: 'touch' })
    fireEvent.click(icon)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Stops your Mac from sleeping.')
  })

  it('leaves a tap on a control\'s label to the control', () => {
    const onChange = vi.fn()
    render(
      <SettingRow
        name="Keep Awake"
        help="Stops your Mac from sleeping."
        htmlFor="keep-awake"
        right={<input id="keep-awake" type="checkbox" onChange={onChange} />}
      />,
    )

    const label = screen.getByText('Keep Awake')
    fireEvent.pointerDown(label, { pointerType: 'touch' })
    fireEvent.click(label)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('shows live status and whatever the row adds underneath', () => {
    render(
      <SettingRow name="Software Updates" status="Version 1.2.3 is available" right={null}>
        <p>Restart to finish</p>
      </SettingRow>,
    )

    expect(screen.getByText('Version 1.2.3 is available')).toBeTruthy()
    expect(screen.getByText('Restart to finish')).toBeTruthy()
  })
})

describe('SettingsSection and SettingsCard', () => {
  it('heads a group with its title and holds its card of rows', () => {
    render(
      <SettingsSection title="Privacy" data-testid="privacy">
        <SettingsCard data-testid="privacy-card">
          <SettingRow name="Share error reports" right={null} />
        </SettingsCard>
      </SettingsSection>,
    )

    expect(screen.getByRole('heading', { level: 3, name: 'Privacy' })).toBeTruthy()
    expect(screen.getByTestId('privacy').contains(screen.getByTestId('privacy-card'))).toBe(true)
    expect(screen.getByTestId('privacy-card').textContent).toBe('Share error reports')
  })

  it('puts its actions on the heading\'s line', () => {
    render(<SettingsSection title="Paired devices" actions={<button type="button">Refresh</button>} />)

    const heading = screen.getByRole('heading', { name: 'Paired devices' })
    expect(heading.parentElement!.contains(screen.getByRole('button', { name: 'Refresh' }))).toBe(true)
  })

  it('draws no heading for a section without a title', () => {
    render(<SettingsSection><SettingsCard /></SettingsSection>)

    expect(screen.queryByRole('heading')).toBeNull()
  })
})
