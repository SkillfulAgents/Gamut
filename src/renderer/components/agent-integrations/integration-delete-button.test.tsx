// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { IntegrationDeleteButton } from './integration-delete-button'
import { makeChatIntegration as makeIntegration } from './test-factories'

const deleteAsync = vi.fn().mockResolvedValue({ id: 'int-1', agentSlug: 'a' })
vi.mock('sonner', () => ({ toast: { warning: vi.fn() } }))
vi.mock('@renderer/hooks/use-agent-integrations', () => ({
  useDeleteAgentIntegration: () => ({ mutateAsync: deleteAsync, isPending: false }),
}))

describe('IntegrationDeleteButton', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it.each([undefined, 'Check the app in Teams admin center.'])('deletes and reports the provider cleanup warning when present', async warning => {
    deleteAsync.mockResolvedValueOnce({ id: 'int-1', agentSlug: 'a', warning })
    const user = userEvent.setup()
    const onDeleted = vi.fn()
    render(<IntegrationDeleteButton integration={makeIntegration()} onDeleted={onDeleted} />)
    await user.click(screen.getByRole('button', { name: 'Delete integration' }))
    await user.click(screen.getByRole('button', { name: 'Delete Integration' }))
    expect(deleteAsync).toHaveBeenCalledWith({ id: 'int-1', agentSlug: 'a' })
    expect(onDeleted).toHaveBeenCalled()
    if (warning) expect(toast.warning).toHaveBeenCalledWith('Integration disconnected', { description: warning })
    else expect(toast.warning).not.toHaveBeenCalled()
  })
})
