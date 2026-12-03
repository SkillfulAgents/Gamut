// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileRenderer } from './file-renderer'

const { preview } = vi.hoisted(() => ({
  preview: { edits: undefined as unknown, recordShownText: vi.fn() },
}))

vi.mock('@renderer/context/file-preview-context', () => ({
  useFilePreview: () => ({
    commentsFor: () => [], addComment: vi.fn(), commentsEnabled: true,
    editsFor: () => preview.edits, recordShownText: preview.recordShownText,
  }),
}))
vi.mock('@renderer/hooks/use-voice-input', () => ({ useVoiceInput: () => ({}) }))
vi.mock('@renderer/components/ui/voice-input-button', () => ({ VoiceInputButton: () => null, VoiceInputError: () => null }))

function show(filePath: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })
  render(
    <QueryClientProvider client={client}>
      <FileRenderer filePath={filePath} fileUrl={`/api/agents/a/files${filePath}`} agentSlug="a" pdfPage={1} onPdfPageChange={() => {}} />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
  preview.edits = undefined
  preview.recordShownText.mockClear()
})

describe('FileRenderer', () => {
  it.each(['/gone.txt', '/gone.csv', '/gone.md'])('says once why %s did not load', async (filePath) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'File not found' }), { status: 404 })))
    show(filePath)
    expect(await screen.findByText('File not found')).toBeVisible()
    expect(screen.getAllByText('File not found')).toHaveLength(1)
    expect(preview.recordShownText).not.toHaveBeenCalled()
  })

  it('records a file with edits as emptied when it stops loading', async () => {
    preview.edits = { now: '# Draft', before: null, show: false, fresh: false }
    let answer = (_: Response) => {}
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { answer = resolve })))
    show('/draft.md')
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    expect(preview.recordShownText).not.toHaveBeenCalled()
    answer(new Response(JSON.stringify({ error: 'File not found' }), { status: 404 }))
    await waitFor(() => expect(preview.recordShownText).toHaveBeenCalledWith('/draft.md', 'a', ''))
  })
})
