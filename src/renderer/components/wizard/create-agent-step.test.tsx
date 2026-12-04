// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { CreateAgentFormProps } from '@renderer/components/agents/create-agent-form'
import type { SignupHandoff } from '@renderer/context/nav-transient-context'

const { track, addons, handoff, formProps, formSubmit, create, rename, setAvatar, remove, start, navigate } = vi.hoisted(() => ({
  track: vi.fn(),
  addons: { current: null as null | { onBusyChange: (busy: boolean) => void } },
  create: vi.fn(async ({ name }: { name: string }) => ({ name, slug: 'scout', displaySlug: 'scout-id', replayed: false })),
  rename: vi.fn(async () => ({ slug: 'scout', displaySlug: 'scouty-id' })),
  setAvatar: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
  start: vi.fn(),
  navigate: vi.fn(),
  handoff: { current: null as SignupHandoff | null },
  formProps: { current: null as CreateAgentFormProps | null },
  formSubmit: vi.fn(async () => {}),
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
  AgentAddonsStep: (props: { header: React.ReactNode; onBusyChange: (busy: boolean) => void }) => { addons.current = props; return <div>{props.header}</div> },
}))

vi.mock('@renderer/context/nav-transient-context', () => ({
  useNavTransient: () => ({ signupHandoff: handoff.current }),
}))
// The form is covered by its own tests; here only what the steps hand it.
vi.mock('@renderer/components/agents/create-agent-form', () => ({
  CreateAgentForm: (props: CreateAgentFormProps) => {
    formProps.current = props
    if (props.submitRef) props.submitRef.current = formSubmit
    return <div data-testid="create-agent-form">{props.header}</div>
  },
}))

import { CreateAgentContinueButton, CreateAgentSkipButton, CreateAgentStep } from './create-agent-step'
import { useCreateAgentFlow, type CreationOptions } from '@renderer/hooks/use-create-agent-flow'
import type { CreationDraft } from '@renderer/components/agents/creation-draft'

/** The step plus the corner's Skip and the bottom row's Back and forward button, as the create screen and wizard lay them out. */
function Harness(options: CreationOptions) {
  const flow = useCreateAgentFlow(options)
  return (
    <>
      <CreateAgentSkipButton flow={flow} />
      <CreateAgentStep flow={flow} />
      <button type="button" onClick={() => flow.back()}>Back</button>
      <CreateAgentContinueButton flow={flow} />
    </>
  )
}

beforeEach(() => {
  handoff.current = null
  formProps.current = null
  vi.clearAllMocks()
})

async function toAddons(options: CreationOptions = {}) {
  render(<Harness {...options} />)
  await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
  await screen.findByTestId('create-agent-continue')
}

async function toJob(options: CreationOptions = {}) {
  await toAddons(options)
  await userEvent.click(screen.getByTestId('create-agent-continue'))
  await screen.findByTestId('create-agent-finish')
}

const draft = (stage: CreationDraft['stage'], extra: Partial<CreationDraft> = {}): CreationDraft => ({
  sessionRequestId: 'session-request', identity: { name: 'Scout', avatar: { color: 'tonal-blue', shape: 'circle' } }, stage, prompt: '', ...extra,
})

describe('CreateAgentStep', () => {
  it('skips the creation event when the named agent was already created by the first request', async () => {
    create.mockResolvedValueOnce({ name: 'Scout', slug: 'scout', displaySlug: 'scout-id', replayed: true })
    await toAddons()
    expect(track).not.toHaveBeenCalled()
  })

  it('reports a create that failed, and no creation, staying on the name step', async () => {
    create.mockRejectedValueOnce(new Error('offline'))
    render(<Harness surface="home" />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
    await waitFor(() => expect(track).toHaveBeenCalledWith('agent_creation_failed', { creation_method: 'new', reason_code: 'request_failed', surface: 'home' }))
    expect(track).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('agent-identity-name')).toHaveValue('Scout')
    expect(screen.getByTestId('agent-identity-continue')).toBeEnabled()
  })

  it('asks for a name, then creates the trimmed name and picked orb, holding the step until the agent exists', async () => {
    let created!: (agent: { name: string; slug: string; displaySlug: string; replayed: boolean }) => void
    create.mockImplementationOnce(() => new Promise((resolve) => { created = resolve }))
    render(<Harness />)
    expect(screen.getByRole('heading', { name: 'Name your first AI teammate' })).toBeInTheDocument()
    expect(screen.queryByTestId('create-agent-form')).toBeNull()
    expect(screen.getByTestId('agent-identity-continue')).toBeDisabled()
    await userEvent.type(screen.getByTestId('agent-identity-name'), '   ')
    expect(screen.getByTestId('agent-identity-continue')).toBeDisabled()
    await userEvent.type(screen.getByTestId('agent-identity-name'), '  Scout  ')
    await userEvent.click(screen.getByRole('button', { name: 'Hexagon' }))
    await userEvent.click(screen.getByTestId('agent-identity-continue'))
    expect(create).toHaveBeenCalledWith({ name: 'Scout', avatar: expect.objectContaining({ shape: 'hexagon' }), requestId: expect.any(String) })
    expect(screen.getByTestId('agent-identity-continue')).toBeDisabled()
    expect(screen.getByTestId('agent-identity-continue')).toHaveTextContent('Creating…')
    expect(screen.queryByTestId('create-agent-continue')).toBeNull()
    // An edit made while it is created is not what it was created with.
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'y')

    await act(async () => { created({ name: 'Scout', slug: 'scout', displaySlug: 'scout-id', replayed: false }) })
    expect(screen.getByRole('heading', { name: 'Want to give me any add-ons? You can always modify later.' })).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('create-agent-continue'))
    expect(screen.getByTestId('agent-identity-name-label')).toHaveTextContent(/^Scout$/)
  })

  it('asks only for a name and an orb on the name step', () => {
    render(<Harness />)
    expect(screen.queryByRole('button', { name: 'Browse Templates' })).toBeNull()
    expect(screen.queryByRole('button', { name: /import an agent/i })).toBeNull()
  })

  it('offers an import on the job step, under the chosen name', async () => {
    await toJob()
    expect(formProps.current?.importAs?.name).toBe('Scout')
  })

  it('puts an imported agent in the named one’s place: its orb, its section, and the empty one deleted', async () => {
    const onIdentityCreated = vi.fn()
    render(<Harness onIdentityCreated={onIdentityCreated} />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout')
    await userEvent.click(screen.getByRole('button', { name: 'Hexagon' }))
    await userEvent.click(screen.getByTestId('agent-identity-continue'))
    await userEvent.click(await screen.findByTestId('create-agent-continue'))
    onIdentityCreated.mockClear()

    await act(async () => { await formProps.current?.importAs?.onImported({ slug: 'imported' }) })
    expect(setAvatar).toHaveBeenCalledWith({ slug: 'imported', avatar: expect.objectContaining({ shape: 'hexagon' }) })
    expect(onIdentityCreated).toHaveBeenCalledWith({ slug: 'imported' })
    expect(remove).toHaveBeenCalledWith('scout')
  })

  it('still hands over an imported agent when the empty one cannot be deleted', async () => {
    remove.mockRejectedValueOnce(new Error('container is busy'))
    await toJob()
    await act(async () => { await formProps.current?.importAs?.onImported({ slug: 'imported' }) })
    expect(remove).toHaveBeenCalledWith('scout')
  })

  it('goes name, add-ons, job, and creates from the job step', async () => {
    await toAddons()
    expect(screen.getByRole('heading', { name: 'Want to give me any add-ons? You can always modify later.' })).toBeInTheDocument()
    expect(screen.queryByTestId('create-agent-form')).toBeNull()
    expect(screen.queryByTestId('create-agent-skip')).toBeNull()
    // Focus lands on Next once per visit, so Enter takes the add-ons as they are, and a switch toggled after keeps its own.
    const next = screen.getByTestId('create-agent-continue')
    await waitFor(() => expect(next).toHaveFocus())
    screen.getByRole('button', { name: 'Back' }).focus()
    act(() => addons.current?.onBusyChange(true))
    act(() => addons.current?.onBusyChange(false))
    expect(next).not.toHaveFocus()
    next.focus()
    await userEvent.keyboard('{Enter}')

    expect(screen.getByRole('heading', { name: 'Hey there! I’m Scout. What job will you give me?' })).toBeInTheDocument()
    expect(screen.getByTestId('create-agent-skip')).toHaveTextContent('Skip')
    expect(formProps.current?.active).toBe(true)

    // Create, and the form's own sends (Cmd+Enter, the mic), are one action.
    await userEvent.click(screen.getByTestId('create-agent-finish'))
    await act(async () => { formProps.current?.onCreate?.() })
    expect(formSubmit).toHaveBeenCalledTimes(2)
  })

  it('holds Create while an attachment uploads', async () => {
    await toJob()
    act(() => formProps.current?.onUploadingChange?.(true))
    expect(screen.getByTestId('create-agent-finish')).toBeDisabled()
    act(() => formProps.current?.onUploadingChange?.(false))
    expect(screen.getByTestId('create-agent-finish')).toBeEnabled()
  })

  it('goes back from the job step to add-ons, or by the orb to the name, keeping what was typed and the form mounted', async () => {
    const save = vi.fn(async (_draft: CreationDraft) => {})
    await toJob({ saveOnboardingDraft: save })
    act(() => formProps.current?.onPromptChange?.('Prepare a briefing'))
    // It moves once the save answers, and Create stays Create meanwhile: nothing is being created.
    let saved!: () => void
    save.mockImplementationOnce(() => new Promise<void>((resolve) => { saved = resolve }))
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'addons', prompt: 'Prepare a briefing' }))
    expect(screen.getByTestId('create-agent-finish')).toHaveTextContent('Create')
    expect(screen.queryByTestId('create-agent-continue')).toBeNull()
    await act(async () => { saved() })
    expect(screen.getByTestId('create-agent-continue')).toBeInTheDocument()
    // Hidden, not gone: a prompt typed there survives the trip back.
    expect(screen.getByTestId('create-agent-form')).not.toBeVisible()
    expect(formProps.current?.active).toBe(false)

    await userEvent.click(screen.getByTestId('create-agent-continue'))
    // A failed save still moves: the step's own draft holds the job.
    save.mockRejectedValueOnce(new Error('offline'))
    await userEvent.click(screen.getByTestId('agent-identity-edit'))
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'name', prompt: 'Prepare a briefing' }))
    expect(screen.getByTestId('agent-identity-name')).toHaveValue('Scout')
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'y{Enter}')
    expect(rename).toHaveBeenCalledWith({ slug: 'scout', name: 'Scouty' })
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('opens on the job step, unnamed, for a template handoff, and goes back to the name', async () => {
    handoff.current = { template_slug: 'sales-assistant' }
    render(<Harness />)
    expect(screen.getByTestId('create-agent-form')).toBeVisible()
    expect(formProps.current?.existingAgent).toBeUndefined()
    // Unnamed, the form keeps its roster, whose last tile is the import.
    expect(formProps.current?.importAs).toBeUndefined()
    expect(screen.getByRole('heading', { name: 'Describe your first AI teammate' })).toBeInTheDocument()
    // Its field holds focus back while a template is offered, and its own Create makes the agent.
    expect(formProps.current?.active).toBe(false)
    expect(formProps.current?.onCreate).toBeUndefined()
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByTestId('agent-identity-step')).toBeInTheDocument()
  })

  it('still asks for a name when the handoff carries a prompt', () => {
    handoff.current = { prompt: 'Draft my weekly update', template_slug: 'sales-assistant' }
    render(<Harness />)
    expect(screen.getByTestId('agent-identity-step')).toBeInTheDocument()
  })

  it('starts the agent on entering the job step, not before, and Skip goes to its empty home', async () => {
    await toAddons({ surface: 'nav' })
    expect(start).not.toHaveBeenCalled()
    await userEvent.click(screen.getByTestId('create-agent-continue'))
    expect(start).toHaveBeenCalledWith({ slug: 'scout', source: 'warm-start' })
    await userEvent.click(screen.getByTestId('create-agent-skip'))
    expect(navigate).toHaveBeenCalledWith({ to: '/agents/$slug', params: { slug: 'scout-id' }, replace: true })
    expect(formSubmit).not.toHaveBeenCalled()
    expect(create).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(track).toHaveBeenCalledWith('agent_creation_finished', { skipped_first_job: true, dream_selected: false, surface: 'nav' }))
  })

  it('starts an agent restored on the job step', () => {
    render(<Harness onboardingDraft={draft('describe', { agent: { slug: 'scout', displaySlug: 'scout-id' } })} saveOnboardingDraft={vi.fn(async () => {})} />)
    expect(start).toHaveBeenCalledWith({ slug: 'scout', source: 'warm-start' })
  })

  it('replays an unanswered create on its saved request from the name step, whichever step the draft names', async () => {
    render(<Harness onboardingDraft={draft('describe', { requestId: 'request-1' })} saveOnboardingDraft={vi.fn(async () => {})} />)
    expect(screen.getByTestId('agent-identity-continue')).toHaveTextContent('Creating…')
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'request-1' })))
    expect(await screen.findByTestId('create-agent-continue')).toBeInTheDocument()
    expect(start).not.toHaveBeenCalled()
  })
})
