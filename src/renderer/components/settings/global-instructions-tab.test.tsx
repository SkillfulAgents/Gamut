// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const userMock = vi.fn()
const mutateMock = vi.fn()
const saved = vi.hoisted(() => ({ text: 'Be kind' }))

vi.mock('@renderer/context/user-context', () => ({
  useUser: () => userMock(),
}))

vi.mock('@renderer/hooks/use-settings', () => ({
  useGlobalInstructions: () => ({ isLoading: false, data: { globalInstructions: saved.text } }),
  useUpdateSettings: () => ({ mutate: mutateMock, isPending: false, error: null }),
}))

import { GlobalInstructionsTab } from './global-instructions-tab'
import { selectAllMarkdownComposer } from '@renderer/components/messages/markdown-composer-editor'

describe('GlobalInstructionsTab', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    saved.text = 'Be kind'
  })

  it('shows the guidance read-only to a non-admin in auth mode', () => {
    userMock.mockReturnValue({ isAuthMode: true, isAdmin: false })
    render(<GlobalInstructionsTab />)

    const editor = screen.getByRole('textbox', { name: 'Global guidance' })
    expect(editor).toHaveTextContent('Be kind')
    expect(editor).toHaveAttribute('contenteditable', 'false')
    expect(editor).toHaveAttribute('aria-disabled', 'true')
    expect(screen.queryByTestId('global-instructions-save')).not.toBeInTheDocument()
    expect(screen.getByText(/Only admins can edit it/)).toBeInTheDocument()
  })

  it.each([
    ['an admin in auth mode', { isAuthMode: true, isAdmin: true }],
    ['the user of a non-auth install', { isAuthMode: false, isAdmin: false }],
  ])('lets %s edit and save, trimmed', async (_label, user) => {
    userMock.mockReturnValue(user)
    render(<GlobalInstructionsTab />)

    const save = screen.getByTestId('global-instructions-save')
    expect(save).toBeDisabled()

    const typist = userEvent.setup()
    const editor = screen.getByTestId('global-instructions-editor')
    selectAllMarkdownComposer(editor)
    await typist.keyboard('{Backspace}Cite sources  ')
    await typist.click(save)

    expect(mutateMock).toHaveBeenCalledWith({ globalInstructions: 'Cite sources' }, expect.anything())
  })

  it('shows the saved Markdown as rich text, and saves what is typed as Markdown', async () => {
    userMock.mockReturnValue({ isAuthMode: false, isAdmin: false })
    saved.text = '## Tone\n\n- Be **kind**'
    render(<GlobalInstructionsTab />)

    const user = userEvent.setup()
    const editor = screen.getByRole('textbox', { name: 'Global guidance' })
    expect(editor.querySelector('h2')).toHaveTextContent('Tone')
    expect(editor.querySelector('li strong')).toHaveTextContent('kind')
    expect(screen.getByTestId('global-instructions-save')).toBeDisabled()

    selectAllMarkdownComposer(editor)
    await user.keyboard('{Backspace}')
    await user.type(editor, 'Cite **sources**')
    await user.click(screen.getByTestId('global-instructions-save'))

    expect(editor.querySelector('strong')).toHaveTextContent('sources')
    expect(mutateMock).toHaveBeenCalledWith({ globalInstructions: 'Cite **sources**' }, expect.anything())
  })
})
