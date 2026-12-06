// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

const state = vi.hoisted(() => ({ drives: [] as { id: string; name: string }[], fails: false, hold: null as Promise<void> | null }))
vi.mock('@renderer/context/user-context', () => ({ useUser: () => ({ isAuthMode: true, isAdmin: true }) }))
vi.mock('@renderer/lib/api', () => ({
  apiFetch: async () => {
    await state.hold
    if (state.fails) return Response.json({ error: 'Gamut drives are unavailable. Please try again.' }, { status: 503 })
    return Response.json({ folders: state.drives })
  },
}))
import { TeamBrainDriveScreen } from './team-brain-drive-screen'
import { VolumeDetailsFields, VolumeHostedSetupContext, VolumeSetupFolderContext, type VolumeSetupFolderMode } from '@renderer/components/volumes/volume-setup-layout'
import { Dialog, DialogContent } from '@renderer/components/ui/dialog'

const drive = (n: number, name = `Drive ${n}`) => ({ id: `vol_00000000-0000-0000-0000-00000000000${n}`, name })
const details = { name: 'Team Brain', visibility: 'public' as const }

afterEach(() => { cleanup(); state.drives = []; state.fails = false; state.hold = null })

function wrap(children: ReactNode) {
  return <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <Dialog open><DialogContent aria-describedby={undefined}>{children}</DialogContent></Dialog>
  </QueryClientProvider>
}
function show(onSubmit = vi.fn(async () => {}), mode: VolumeSetupFolderMode | null = null) {
  render(wrap(<VolumeSetupFolderContext.Provider value={mode}>
    <TeamBrainDriveScreen initialConfig={undefined} initialDetails={details} onSubmit={onSubmit} onBack={vi.fn()} onCancel={vi.fn()}
      isSaving={false} error={null} clearError={vi.fn()} attachToAgent />
  </VolumeSetupFolderContext.Provider>))
  return onSubmit
}

describe('Team Brain Gamut drive screen', () => {
  it('shows skeleton rows while the drives load', async () => {
    let release = () => {}
    state.hold = new Promise(resolve => { release = resolve })
    show()
    expect(screen.getByLabelText('Loading your Gamut drives')).toBeInTheDocument()
    expect(screen.queryByLabelText('New drive name')).toBeNull()
    release()
    expect(await screen.findByLabelText('New drive name')).toBeInTheDocument()
  })

  it('shows a failed read with Try again, never as no drives', async () => {
    state.fails = true
    show()
    expect(await screen.findByRole('alert')).toHaveTextContent('Gamut drives are unavailable')
    expect(screen.queryByLabelText('New drive name')).toBeNull()
    expect(screen.getByRole('button', { name: 'Try again' })).toHaveFocus()
    state.fails = false
    state.drives = [drive(1)]
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('radio', { name: 'Drive 1' })).toBeInTheDocument()
  })

  it('with no drives shows only the new drive row, named Team Brain', async () => {
    show()
    expect(await screen.findByLabelText('New drive name')).toHaveValue('Team Brain')
    expect(screen.queryByText('Or use an existing drive')).toBeNull()
    expect(screen.getByRole('button', { name: 'Create drive' })).toBeEnabled()
  })

  it('with drives lists them under the new row and suggests a free name', async () => {
    state.drives = [drive(1, 'Team Brain'), drive(2)]
    show()
    expect(await screen.findByLabelText('New drive name')).toHaveValue('Team Brain 2')
    expect(screen.getByText('Or use an existing drive')).toBeInTheDocument()
    expect(screen.getAllByRole('radio').map(row => row.textContent)).toEqual(['Team Brain', 'Drive 2'])
    expect(screen.queryByLabelText('Filter drives')).toBeNull()
  })

  it('Enter on the new row submits its name for set-up to create', async () => {
    const onSubmit = show()
    const name = await screen.findByLabelText('New drive name')
    await userEvent.clear(name)
    await userEvent.type(name, 'Acme Brain{Enter}')
    expect(onSubmit).toHaveBeenCalledWith({ create: 'Acme Brain' }, details)
  })

  it('a typed name the org already has offers that drive and uses it', async () => {
    state.drives = [drive(1, 'Acme Brain')]
    const onSubmit = show()
    const name = await screen.findByLabelText('New drive name')
    await userEvent.clear(name)
    await userEvent.type(name, 'Acme Brain')
    expect(screen.getByRole('radio', { name: 'Acme Brain' })).toHaveAttribute('aria-checked', 'true')
    // One choice shows as chosen: the listed drive, not the new row too.
    expect(screen.getByTestId('team-brain-new-drive')).not.toHaveClass('border-brand')
    expect(screen.getByRole('button', { name: 'Use drive' })).toBeEnabled()
    await userEvent.keyboard('{Enter}')
    expect(onSubmit).toHaveBeenCalledWith({ volumeId: drive(1).id }, details)
  })

  it('keeps focus in the name while saving', async () => {
    const props = { initialConfig: undefined, initialDetails: details, onSubmit: vi.fn(async () => {}), onBack: vi.fn(), onCancel: vi.fn(), error: null, clearError: vi.fn(), attachToAgent: true }
    const view = render(wrap(<TeamBrainDriveScreen {...props} isSaving={false} />))
    await userEvent.type(await screen.findByLabelText('New drive name'), '{Enter}')
    view.rerender(wrap(<TeamBrainDriveScreen {...props} isSaving />))
    expect(screen.getByLabelText('New drive name')).toHaveFocus()
    expect(screen.getByLabelText('New drive name')).toHaveAttribute('readonly')
  })

  it('a held Enter on a drive is one press: it picks, it does not also save', async () => {
    state.drives = [drive(1)]
    const onSubmit = show()
    const row = await screen.findByRole('radio', { name: 'Drive 1' })
    row.focus()
    await userEvent.keyboard('{Enter}')
    fireEvent.keyDown(row, { key: 'Enter', repeat: true })
    expect(row).toHaveAttribute('aria-checked', 'true')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('past six drives a filter narrows the box', async () => {
    state.drives = [1, 2, 3, 4, 5, 6, 7].map(n => drive(n, n === 3 ? 'Sales Brain' : `Drive ${n}`))
    const onSubmit = show()
    await userEvent.type(await screen.findByLabelText('Filter drives'), 'brain{Enter}')
    // Enter in the filter never saves. With one match it picks it and moves there, so the next Enter uses it.
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.getAllByRole('radio').map(row => row.textContent)).toEqual(['Sales Brain'])
    expect(screen.getByRole('radio', { name: 'Sales Brain' })).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    expect(onSubmit).toHaveBeenCalledWith({ volumeId: drive(3).id }, details)
    await userEvent.clear(screen.getByLabelText('Filter drives'))
    await userEvent.click(screen.getByRole('radio', { name: 'Drive 1' }))
    await userEvent.type(screen.getByLabelText('Filter drives'), 'zzz')
    expect(screen.getByText('No drives match “zzz”.')).toBeInTheDocument()
    // The pick the filter hides cannot be saved.
    expect(screen.getByRole('button', { name: 'Use drive' })).toBeDisabled()
  })
})

describe('A drive set-up hosted by Team Brain', () => {
  it('asks for no drive name', () => {
    const fields = (hosted: boolean) => render(wrap(
      <VolumeHostedSetupContext.Provider value={hosted ? { GamutDriveScreen: TeamBrainDriveScreen } : null}>
        <VolumeDetailsFields value={details} onChange={vi.fn()} disabled={false}>{null}</VolumeDetailsFields>
      </VolumeHostedSetupContext.Provider>,
    ))
    const general = fields(false)
    expect(within(document.body).getByLabelText('Name')).toHaveValue('Team Brain')
    general.unmount()
    fields(true)
    expect(within(document.body).queryByLabelText('Name')).toBeNull()
  })
})

describe('Team Brain Gamut drive screen, after set-up’s first question', () => {
  it('after "create a new Team Brain" opens on the new drive, with the org’s drives still below it', async () => {
    state.drives = [drive(1)]
    const onSubmit = show(undefined, 'new')
    expect(await screen.findByLabelText('New drive name')).toHaveValue('Team Brain')
    expect(screen.getByRole('heading', { name: 'Create a Gamut drive' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Drive 1' })).toHaveAttribute('aria-checked', 'false')
    await userEvent.click(screen.getByRole('button', { name: 'Create drive' }))
    expect(onSubmit).toHaveBeenCalledWith({ create: 'Team Brain' }, details)
  })

  it('after "the company already keeps it somewhere" lists the org’s drives alone, none chosen', async () => {
    state.drives = [drive(1), drive(2)]
    const onSubmit = show(undefined, 'existing')
    expect(await screen.findByRole('radio', { name: 'Drive 1' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('heading', { name: 'Choose a Gamut drive' })).toBeInTheDocument()
    expect(screen.queryByLabelText('New drive name')).toBeNull()
    expect(screen.queryByText('Or use an existing drive')).toBeNull()
    expect(screen.getByRole('button', { name: 'Use drive' })).toBeDisabled()
    await userEvent.click(screen.getByRole('radio', { name: 'Drive 2' }))
    await userEvent.click(screen.getByRole('button', { name: 'Use drive' }))
    expect(onSubmit).toHaveBeenCalledWith({ volumeId: drive(2).id }, details)
  })

  it('still offers a new drive to an org with none, the only way on', async () => {
    const onSubmit = show(undefined, 'existing')
    expect(await screen.findByLabelText('New drive name')).toHaveValue('Team Brain')
    await userEvent.click(screen.getByRole('button', { name: 'Create drive' }))
    expect(onSubmit).toHaveBeenCalledWith({ create: 'Team Brain' }, details)
  })
})
