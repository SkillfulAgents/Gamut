import { describe, it, expect, vi } from 'vitest'
import { inputManager } from '../input-manager'
import { FILE_REQUEST_NOT_SHOWN, FILE_REQUEST_NOT_SHOWN_TEXT } from '../file-request'

describe('requestFileTool', () => {
  it('tells the agent the person saw nothing when the host answers without a card', async () => {
    const { requestFileTool } = await import('./request-file')
    const toolUseId = `file-test-${Date.now()}`
    inputManager.setCurrentToolUseId(toolUseId)
    const result = (requestFileTool as any).handler({ description: 'a logo image' })

    await vi.waitFor(() => expect(inputManager.hasPending(toolUseId)).toBe(true))
    inputManager.resolve(toolUseId, FILE_REQUEST_NOT_SHOWN)
    expect(await result).toEqual({ content: [{ type: 'text', text: FILE_REQUEST_NOT_SHOWN_TEXT }] })
  })
})
