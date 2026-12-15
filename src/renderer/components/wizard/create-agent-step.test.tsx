// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { CreateAgentFormProps } from '@renderer/components/agents/create-agent-form'
import type { SignupHandoff } from '@renderer/context/nav-transient-context'

const { track, setHandoff, handoff, formProps, formSubmit, create, rename, setAvatar, remove, start, navigate, importDialog, handOff } = vi.hoisted(() => ({
  track: vi.fn(),
  setHandoff: vi.fn(),
  create: vi.fn(async ({ name }: { name: string }) => ({ name, slug: 'scout', displaySlug: 'scout-id', replayed: false })),
  rename: vi.fn(async () => ({ slug: 'scout', displaySlug: 'scouty-id' })),
  setAvatar: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
  start: vi.fn(),
  navigate: vi.fn(),
  handoff: { current: null as SignupHandoff | null },
  formProps: { current: null as CreateAgentFormProps | null },
  formSubmit: vi.fn(async () => {}),
  importDialog: { current: null as null | { open: boolean; name?: string; onComplete: (agent: { slug: string; displaySlug: string }) => Promise<void> | void } },
  handOff: vi.fn(async ({ openAgent }: { openAgent: () => void }) => { openAgent() }),
}))

vi.mock('@renderer/hooks/use-agents', () => ({
  useCreateAgent: () => ({ mutateAsync: create }),
  useUpdateAgent: () => ({ mutateAsync: rename }),
  useUpdateAgentAvatar: () => ({ mutateAsync: setAvatar }),
  useDeleteAgent: () => ({ mutateAsync: remove }),
  useStartAgent: () => ({ mutate: start }),
}))
vi.mock('@renderer/hooks/use-settings', () => ({ useWarmStartOnTypeEnabled: () => true }))
vi.mock('@renderer/context/analytics-context', () => ({ useAnalyticsTracking: () => ({ track }) }))
vi.mock('@tanstack/react-router', async (original) => ({
  ...await original<typeof import('@tanstack/react-router')>(), useNavigate: () => navigate,
}))
vi.mock('@renderer/components/agents/agent-addons-step', () => ({
  AgentAddonsStep: ({ header }: { header: React.ReactNode }) => <div>{header}</div>,
}))

vi.mock('@renderer/components/agents/import-agent-dialog', () => ({
  ImportAgentDialog: (props: NonNullable<typeof importDialog.current>) => { importDialog.current = props; return null },
}))
vi.mock('@renderer/lib/agent-template-handoff', () => ({ completeAgentTemplateHandoff: handOff }))
vi.mock('@renderer/context/drafts-context', () => ({ useDraftsStore: () => ({ update: vi.fn() }) }))
vi.mock('@renderer/hooks/use-start-onboarding-session', () => ({ useStartOnboardingSession: () => vi.fn() }))

vi.mock('@renderer/context/nav-transient-context', () => ({
  useNavTransient: () => ({ signupHandoff: handoff.current, setSignupHandoff: setHandoff }),
}))
// The form is covered by its own tests; here only what the steps hand it.
vi.mock('@renderer/components/agents/create-agent-form', () => ({
  CreateAgentForm: (props: CreateAgentFormProps) => {
    formProps.current = props
    if (props.submitRef) props.submitRef.current = formSubmit
    // Continue from the bottom row: the form's own check is its concern.
    if (props.continueRef) props.continueRef.current = async () => props.onContinue?.('Prepare a briefing', {})
    return <div data-testid="create-agent-form">{props.header}</div>
  },
}))

import { CreateAgentContinueButton, CreateAgentSkipButton, CreateAgentStep } from './create-agent-step'
import { useCreateAgentFlow, type CreationOptions } from '@renderer/hooks/use-create-agent-flow'
import { UNTITLED_AGENT_NAME } from '@renderer/lib/untitled-agent'

/** The step plus the corner's Skip and the bottom row's Continue, as the create screen and wizard lay them out. */
function Harness(options: CreationOptions) {
  const flow = useCreateAgentFlow(options)
  return (
    <>
      <CreateAgentSkipButton flow={flow} />
      <CreateAgentStep flow={flow} />
      <CreateAgentContinueButton flow={flow} />
    </>
  )
}

beforeEach(() => {
  handoff.current = null
  formProps.current = null
  importDialog.current = null
  vi.clearAllMocks()
})

async function toAddons() {
  render(<Harness />)
  await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
  await userEvent.click(screen.getByTestId('create-agent-continue'))
}

describe('CreateAgentStep', () => {
  it('skips the creation event when the named agent was already created by the first request', async () => {
    create.mockResolvedValueOnce({ name: 'Scout', slug: 'scout', displaySlug: 'scout-id', replayed: true })
    await toAddons()
    expect(track).not.toHaveBeenCalled()
  })

  it('reports a create that failed, and no creation', async () => {
    create.mockRejectedValueOnce(new Error('offline'))
    render(<Harness surface="home" />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
    await waitFor(() => expect(track).toHaveBeenCalledWith('agent_creation_failed', { creation_method: 'new', reason_code: 'request_failed', surface: 'home' }))
    expect(track).toHaveBeenCalledTimes(1)
  })

  it('reports a finished creation that skipped the first job', async () => {
    render(<Harness surface="nav" />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
    await userEvent.click(screen.getByTestId('create-agent-skip'))
    await waitFor(() => expect(track).toHaveBeenCalledWith('agent_creation_finished', { skipped_first_job: true, dream_selected: false, surface: 'nav' }))
  })

  it('asks for a name first, with Next ready before one is typed', () => {
    render(<Harness />)
    expect(screen.getByRole('heading', { name: 'Name your first AI teammate' })).toBeInTheDocument()
    expect(screen.queryByTestId('create-agent-form')).toBeNull()
    expect(screen.getByTestId('agent-identity-continue')).toBeEnabled()
  })

  it('offers Import beside the orb on the name step, and no template browser', async () => {
    render(<Harness />)
    expect(screen.queryByRole('button', { name: 'Browse Templates' })).toBeNull()
    expect(importDialog.current?.open).toBe(false)
    await userEvent.click(screen.getByTestId('create-agent-import'))
    expect(importDialog.current?.open).toBe(true)
  })

  it('continues on Enter with an empty name as the untitled agent, never importing, and its first job renames it', async () => {
    render(<Harness />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), '{Enter}')
    expect(importDialog.current?.open).toBe(false)
    expect(create).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: UNTITLED_AGENT_NAME }))
    expect(formProps.current?.existingAgent).toMatchObject({ slug: 'scout', name: UNTITLED_AGENT_NAME })
  })

  it('imports under the typed name, or the package’s own name when none was typed, making no empty agent', async () => {
    render(<Harness />)
    expect(importDialog.current?.name).toBeUndefined()
    await userEvent.type(screen.getByTestId('agent-identity-name'), '  Scout  ')
    expect(importDialog.current?.name).toBe('Scout')

    await act(async () => { await importDialog.current?.onComplete({ slug: 'imported', displaySlug: 'imported-id' }) })
    expect(create).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    expect(track).toHaveBeenCalledWith('agent_created', expect.objectContaining({ source: 'import' }))
    expect(navigate).toHaveBeenCalledWith({ to: '/agents/$slug', params: { slug: 'imported-id' } })
    // The job form never mounted to consume a signup's prompt: it does not carry over to the next agent.
    expect(setHandoff).toHaveBeenCalledWith(null)
  })

  it('puts an agent imported after going back in the named one’s place: its orb, its section, and the empty one deleted', async () => {
    const onIdentityCreated = vi.fn()
    render(<Harness onIdentityCreated={onIdentityCreated} />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout')
    await userEvent.click(screen.getByRole('button', { name: 'Hexagon' }))
    await userEvent.click(screen.getByTestId('agent-identity-continue'))
    await userEvent.click(screen.getByTestId('agent-identity-edit'))
    onIdentityCreated.mockClear()

    await act(async () => { await importDialog.current?.onComplete({ slug: 'imported', displaySlug: 'imported-id' }) })
    expect(setAvatar).toHaveBeenCalledWith({ slug: 'imported', avatar: expect.objectContaining({ shape: 'hexagon' }) })
    expect(onIdentityCreated).toHaveBeenCalledWith(expect.objectContaining({ slug: 'imported' }))
    expect(remove).toHaveBeenCalledWith('scout')
  })

  it('still opens an imported agent when the empty one cannot be deleted', async () => {
    remove.mockRejectedValueOnce(new Error('container is busy'))
    render(<Harness />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
    await userEvent.click(screen.getByTestId('agent-identity-edit'))
    await act(async () => { await importDialog.current?.onComplete({ slug: 'imported', displaySlug: 'imported-id' }) })
    expect(remove).toHaveBeenCalledWith('scout')
    expect(navigate).toHaveBeenCalledWith({ to: '/agents/$slug', params: { slug: 'imported-id' } })
  })

  it('offers Skip on the job step only', async () => {
    render(<Harness />)
    expect(screen.queryByTestId('create-agent-skip')).toBeNull()
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
    expect(screen.getByTestId('create-agent-skip')).toHaveTextContent('Skip')
    await userEvent.click(screen.getByTestId('create-agent-continue'))
    expect(screen.queryByTestId('create-agent-skip')).toBeNull()
  })

  it('offers Continue only on the name step', async () => {
    render(<Harness />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout')
    await userEvent.click(screen.getByTestId('agent-identity-continue'))
    expect(screen.queryByTestId('agent-identity-continue')).toBeNull()
  })

  it('hands the trimmed name and the picked orb to the describe step', async () => {
    render(<Harness />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), '  Scout  ')
    await userEvent.click(screen.getByRole('button', { name: 'Hexagon' }))
    await userEvent.click(screen.getByTestId('agent-identity-continue'))

    expect(screen.getByRole('heading', { name: 'Hey there! I’m Scout. What job will you give me?' })).toBeInTheDocument()
    expect(screen.getByTestId('agent-identity-name-label')).toHaveTextContent('Scout')
    expect(create).toHaveBeenCalledWith({ name: 'Scout', avatar: expect.objectContaining({ shape: 'hexagon' }), requestId: expect.any(String) })
  })

  it('goes back to the name step from the describe step without unmounting the form', async () => {
    render(<Harness />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
    await userEvent.click(screen.getByTestId('agent-identity-edit'))

    expect(screen.getByTestId('agent-identity-name')).toHaveValue('Scout')
    // Hidden, not gone: a prompt typed there survives the trip back.
    expect(screen.getByTestId('create-agent-form')).not.toBeVisible()

    await userEvent.type(screen.getByTestId('agent-identity-name'), 'y{Enter}')
    expect(rename).toHaveBeenCalledWith({ slug: 'scout', name: 'Scouty' })
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('opens on the describe step, unnamed, for a template handoff', () => {
    handoff.current = { template_slug: 'sales-assistant' }
    render(<Harness />)
    expect(screen.getByTestId('create-agent-form')).toBeVisible()
    expect(formProps.current?.existingAgent).toBeUndefined()
    expect(screen.getByRole('heading', { name: 'Describe your first AI teammate' })).toBeInTheDocument()
  })

  it('still asks for a name when the handoff carries a prompt', () => {
    handoff.current = { prompt: 'Draft my weekly update', template_slug: 'sales-assistant' }
    render(<Harness />)
    expect(screen.getByTestId('agent-identity-step')).toBeInTheDocument()
  })

  it('goes from the job step to add-ons, and creates from there', async () => {
    await toAddons()
    expect(screen.getByRole('heading', { name: 'Want to give me any add-ons? You can always modify later.' })).toBeInTheDocument()
    // The job step's form stays mounted: it holds the prompt the create sends.
    expect(screen.getByTestId('create-agent-form')).not.toBeVisible()

    await userEvent.click(screen.getByTestId('create-agent-finish'))
    expect(formSubmit).toHaveBeenCalledTimes(1)
  })

  it('starts the named agent in the background and skips straight to its empty home', async () => {
    render(<Harness />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
    expect(start).toHaveBeenCalledWith({ slug: 'scout', source: 'warm-start' })
    await userEvent.click(screen.getByTestId('create-agent-skip'))
    expect(navigate).toHaveBeenCalledWith({ to: '/agents/$slug', params: { slug: 'scout-id' }, replace: true })
    expect(formSubmit).not.toHaveBeenCalled()
    expect(create).toHaveBeenCalledTimes(1)
  })
})
