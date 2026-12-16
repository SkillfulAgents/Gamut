// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { DraftsProvider, useDraftsStore, type DraftsStore } from '@renderer/context/drafts-context'
import { useThreadReplyAttachments } from './use-thread-reply-attachments'

const upload = vi.hoisted(() => vi.fn())
vi.mock('./use-messages', () => ({
  useUploadFile: () => ({ mutateAsync: upload }),
  useUploadFolder: () => ({ mutateAsync: vi.fn() }),
}))
vi.mock('@renderer/lib/error-reporting', () => ({ captureRendererException: vi.fn() }))
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  upload.mockReset()
})

const file = (name: string) => ({ file: new File(['text'], name, { type: 'text/plain' }) })
function fixture() {
  let attachments!: ReturnType<typeof useThreadReplyAttachments>
  let store!: DraftsStore
  function Drawer() {
    attachments = useThreadReplyAttachments('agent', 'main', 'draft')
    store = useDraftsStore()
    return null
  }
  let key = 0
  const tree = () => (
    <DraftsProvider>
      <Drawer key={key} />
    </DraftsProvider>
  )
  const view = render(tree())
  return {
    get files() {
      return attachments
    },
    store,
    reopen() {
      key++
      view.rerender(tree())
    },
  }
}

it('applies a late acceptance to the remounted drawer and keeps only the new file', async () => {
  upload.mockResolvedValueOnce({ path: '/a.txt' }).mockResolvedValueOnce({ path: '/b.txt' })
  const drawer = fixture()
  act(() => drawer.files.addFiles([file('a.txt')]))
  await waitFor(() => expect(drawer.files.uploadedPaths()).toEqual(['/a.txt']))
  const sent = drawer.files.attachments[0].id
  drawer.reopen()
  act(() => drawer.files.addFiles([file('b.txt')]))
  await waitFor(() => expect(drawer.files.uploadedPaths()).toEqual(['/a.txt', '/b.txt']))
  // The initiating component has unmounted. Only the store receives its acknowledgment.
  act(() =>
    drawer.store.update('draft', { attachments: drawer.store.get('draft')?.attachments?.filter((a) => a.id !== sent) }),
  )
  expect(drawer.files.uploadedPaths()).toEqual(['/b.txt'])
  drawer.reopen()
  expect(drawer.files.uploadedPaths()).toEqual(['/b.txt'])
  expect(upload).toHaveBeenCalledTimes(2)
})

it('resumes an interrupted upload and keeps a failed chip until explicitly retried', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  upload
    .mockImplementationOnce(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        }),
    )
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce({ path: '/a.txt' })
  const drawer = fixture()
  act(() => drawer.files.addFiles([file('a.txt')]))
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(1))
  drawer.reopen()
  await waitFor(() => expect(drawer.files.failed).toBe(true))
  drawer.reopen()
  expect(upload).toHaveBeenCalledTimes(2)
  expect(drawer.files.failed).toBe(true)
  act(() => drawer.files.retryAttachment(drawer.files.attachments[0].id))
  await waitFor(() => expect(drawer.files.uploadedPaths()).toEqual(['/a.txt']))
  expect(drawer.files.failed).toBe(false)
  expect(upload).toHaveBeenCalledTimes(3)
})
