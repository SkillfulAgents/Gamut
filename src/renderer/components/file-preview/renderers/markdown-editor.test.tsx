// @vitest-environment jsdom
import { useEffect } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { FilePreviewProvider, useFilePreview } from '@renderer/context/file-preview-context'
import { FileRenderer } from './file-renderer'

vi.mock('@renderer/router/use-route-location', () => ({ useRouteLocation: () => ({ view: { kind: 'session', id: '1' } }) }))
vi.mock('@tanstack/react-router', async importOriginal => ({
  ...await importOriginal<typeof import('@tanstack/react-router')>(), useBlocker: vi.fn(),
}))

const path = '/workspace/file.md'
const url = '/api/agents/a/files/file.md?inline=true'
const prefix = '---\r\ntitle: Test\r\n---\r\n'
const text = prefix + '__First__\n\nHello\n'

function Preview() {
  const { openFile, openTabs } = useFilePreview()
  useEffect(() => { openFile(path, 'a') }, [openFile])
  return openTabs.length ? <FileRenderer filePath={path} fileUrl={url} agentSlug="a" pdfPage={1} onPdfPageChange={() => {}} /> : null
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('saves once after 600 ms, keeps the draft on conflict and uses the reported version for Keep mine', async () => {
  const client = new QueryClient()
  const request = vi.fn()
    .mockResolvedValueOnce(new Response(text, { headers: { ETag: '"one"', 'X-File-Editable': '1' } }))
    .mockResolvedValueOnce(new Response(null, { status: 412, headers: { ETag: '"two"' } }))
    .mockResolvedValueOnce(new Response(null, { headers: { ETag: '"three"' } }))
  vi.stubGlobal('fetch', request)
  render(<QueryClientProvider client={client}><FilePreviewProvider><Preview /></FilePreviewProvider></QueryClientProvider>)
  const editor = await screen.findByRole('textbox', { name: 'Markdown editor' }, { timeout: 8000 })
  expect(editor.querySelector('p:last-child')).toHaveAttribute('data-comment-lines', '6-6')
  vi.useFakeTimers()
  const type = async (value: string) => {
    await act(async () => {
      editor.querySelector('p:last-child')!.firstChild!.nodeValue = value
      fireEvent.input(editor)
      await vi.advanceTimersByTimeAsync(0)
    })
  }
  await type('Hello!')
  await act(() => vi.advanceTimersByTimeAsync(350))
  await type('Hello!!')
  await act(() => vi.advanceTimersByTimeAsync(599))
  expect(request).toHaveBeenCalledTimes(1)
  await act(() => vi.advanceTimersByTimeAsync(1))
  const body = text.replace('Hello', 'Hello!!')
  expect(request).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenLastCalledWith('/api/agents/a/files/file.md', {
    method: 'PUT', headers: { 'If-Match': '"one"' }, body,
  })
  expect(editor).toHaveTextContent('Hello!!')
  expect(screen.getByRole('alert')).toHaveTextContent('This file changed since you opened it. Your draft has been kept.')
  await act(async () => { fireEvent.click(screen.getByText('Keep mine')) })
  expect(request).toHaveBeenLastCalledWith('/api/agents/a/files/file.md', {
    method: 'PUT', headers: { 'If-Match': '"two"' }, body,
  })
  expect(client.getQueryData(['file-content', url])).toMatchObject({ text: body, etag: '"three"' })
  expect(screen.queryByRole('alert')).toBeNull()
})

it('keeps the same editor and uses the next version after a successful save', async () => {
  const client = new QueryClient()
  const request = vi.fn()
    .mockResolvedValueOnce(new Response(text, { headers: { ETag: '"base"', 'X-File-Editable': '1' } }))
    .mockResolvedValueOnce(new Response(null, { headers: { ETag: '"saved"' } }))
    .mockResolvedValueOnce(new Response(null, { headers: { ETag: '"next"' } }))
  vi.stubGlobal('fetch', request)
  render(<QueryClientProvider client={client}><FilePreviewProvider><Preview /></FilePreviewProvider></QueryClientProvider>)
  const editor = await screen.findByRole('textbox', { name: 'Markdown editor' })
  vi.useFakeTimers()
  for (const value of ['New', 'Newer']) {
    await act(async () => {
      editor.querySelector('p:last-child')!.firstChild!.nodeValue = value
      fireEvent.input(editor)
      await vi.advanceTimersByTimeAsync(610)
    })
    expect(screen.getByRole('textbox')).toBe(editor)
  }
  expect(request).toHaveBeenLastCalledWith('/api/agents/a/files/file.md', {
    method: 'PUT', headers: { 'If-Match': '"saved"' }, body: text.replace('Hello', 'Newer'),
  })
})

it('maps list items and table rows and opens a relative file only on modifier click', async () => {
  const body = '[Next](next.md)\n\n- First\n- Second\n\n| A | B |\n| - | - |\n| x | y |\n'
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { ETag: '"1"', 'X-File-Editable': '1' } })))
  function Tabs() {
    const { openTabs } = useFilePreview()
    return <output>{openTabs.map(tab => tab.displayName).join(',')}</output>
  }
  render(<QueryClientProvider client={new QueryClient()}><FilePreviewProvider><Preview /><Tabs /></FilePreviewProvider></QueryClientProvider>)
  const editor = await screen.findByRole('textbox', { name: 'Markdown editor' })
  expect(editor.querySelector('li')).toHaveAttribute('data-comment-lines', '3-3')
  expect(editor.querySelector('tr:last-child td')).toHaveAttribute('data-comment-lines', '8-8')
  fireEvent.click(screen.getByText('Next'))
  expect(screen.getByRole('status')).toHaveTextContent(/^file.md$/)
  fireEvent.click(screen.getByText('Next'), { metaKey: true })
  expect(screen.getByRole('status')).toHaveTextContent('file.md,next.md')
})

it('flushes on tab switch, keeps a conflicted draft, and asks before deleting its parent', async () => {
  const client = new QueryClient()
  const request = vi.fn()
    .mockResolvedValueOnce(new Response(text, { headers: { ETag: '"base"', 'X-File-Editable': '1' } }))
    .mockResolvedValueOnce(new Response(null, { status: 412, headers: { ETag: '"agent"' } }))
  vi.stubGlobal('fetch', request)
  const finish = vi.fn()
  function Drawer() {
    const { openFile, openTabs, activeTabIndex, setActiveTab, finishDrafts } = useFilePreview()
    useEffect(() => { openFile(path, 'a') }, [openFile])
    return <>
      <button onClick={() => openFile('/workspace/b.md', 'a')}>Switch</button>
      <button onClick={() => setActiveTab(0)}>Return</button>
      <button onClick={() => void finishDrafts('/workspace', 'a').then(finish)}>Delete parent</button>
      {openTabs.length > 0 && activeTabIndex === 0 && (
        <FileRenderer filePath={path} fileUrl={url} agentSlug="a" pdfPage={1} onPdfPageChange={() => {}} />
      )}
    </>
  }
  render(<QueryClientProvider client={client}><FilePreviewProvider><Drawer /></FilePreviewProvider></QueryClientProvider>)
  const editor = await screen.findByRole('textbox', { name: 'Markdown editor' })
  await act(async () => {
    editor.querySelector('p:last-child')!.firstChild!.nodeValue = 'Draft'
    fireEvent.input(editor)
  })
  await act(async () => { fireEvent.click(screen.getByText('Switch')) })
  expect(request).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByText('Return'))
  expect(await screen.findByRole('textbox', { name: 'Markdown editor' })).toHaveTextContent('Draft')
  expect(screen.getByText('Keep mine')).toBeVisible()
  fireEvent.click(screen.getByText('Delete parent'))
  expect(await screen.findByRole('alertdialog')).toHaveTextContent('Discard unsaved changes?')
  await act(async () => { fireEvent.click(screen.getByText('Keep editing')) })
  expect(finish).toHaveBeenCalledWith(false)
  expect(screen.getByRole('textbox')).toHaveTextContent('Draft')
})

it('keeps a code block and its copy button stable while idle', async () => {
  const body = 'Intro\n\n```ts\nconst x = 1\n```\n'
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { ETag: '"1"', 'X-File-Editable': '1' } })))
  render(<QueryClientProvider client={new QueryClient()}><FilePreviewProvider><Preview /></FilePreviewProvider></QueryClientProvider>)
  const editor = await screen.findByRole('textbox', { name: 'Markdown editor' })
  await act(() => new Promise(resolve => setTimeout(resolve, 50)))
  const block = editor.querySelector('pre')
  await act(() => new Promise(resolve => setTimeout(resolve, 200)))
  expect(editor.querySelector('pre')).toBe(block)
  expect(block!.querySelector('button')).not.toBeNull()
})

it('saves to the new path after a rename', async () => {
  const request = vi.fn(async (_url: string, init?: RequestInit) => new Response(init?.method === 'PUT' ? null : text, {
    headers: { ETag: init?.method === 'PUT' ? '"2"' : '"1"', 'X-File-Editable': '1' },
  }))
  vi.stubGlobal('fetch', request)
  function Drawer() {
    const { openFile, openTabs, renameFilePath } = useFilePreview()
    useEffect(() => { openFile(path, 'a') }, [openFile])
    const tab = openTabs[0]
    return <>
      <button onClick={() => renameFilePath(path, '/workspace/new.md', 'a')}>Rename</button>
      {tab?.kind === 'file' && <FileRenderer filePath={tab.filePath} fileUrl={tab.filePath + tab.version} agentSlug="a" pdfPage={1} onPdfPageChange={() => {}} />}
    </>
  }
  render(<QueryClientProvider client={new QueryClient()}><FilePreviewProvider><Drawer /></FilePreviewProvider></QueryClientProvider>)
  const before = await screen.findByRole('textbox', { name: 'Markdown editor' })
  fireEvent.click(screen.getByText('Rename'))
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Markdown editor' })).not.toBe(before))
  const editor = screen.getByRole('textbox', { name: 'Markdown editor' })
  await act(async () => {
    editor.querySelector('p:last-child')!.firstChild!.nodeValue = 'Moved'
    fireEvent.input(editor)
  })
  await waitFor(() => expect(request).toHaveBeenCalledWith('/api/agents/a/files/new.md', expect.objectContaining({ method: 'PUT' })), { timeout: 2000 })
})

it('sends nothing when typing is undone before the save', async () => {
  const request = vi.fn(async () => new Response(text, { headers: { ETag: '"1"', 'X-File-Editable': '1' } }))
  vi.stubGlobal('fetch', request)
  render(<QueryClientProvider client={new QueryClient()}><FilePreviewProvider><Preview /></FilePreviewProvider></QueryClientProvider>)
  const editor = await screen.findByRole('textbox', { name: 'Markdown editor' })
  vi.useFakeTimers()
  for (const value of ['Hello!', 'Hello']) {
    await act(async () => {
      editor.querySelector('p:last-child')!.firstChild!.nodeValue = value
      fireEvent.input(editor)
      await vi.advanceTimersByTimeAsync(0)
    })
  }
  await act(() => vi.advanceTimersByTimeAsync(700))
  expect(request).toHaveBeenCalledTimes(1)
})

it('saves again once a file that was too large is shortened', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(new Response(text, { headers: { ETag: '"1"', 'X-File-Editable': '1' } }))
    .mockResolvedValueOnce(Response.json({ error: 'File is too large' }, { status: 413 }))
    .mockResolvedValueOnce(new Response(null, { headers: { ETag: '"2"' } }))
  vi.stubGlobal('fetch', request)
  render(<QueryClientProvider client={new QueryClient()}><FilePreviewProvider><Preview /></FilePreviewProvider></QueryClientProvider>)
  const editor = await screen.findByRole('textbox', { name: 'Markdown editor' })
  vi.useFakeTimers()
  const type = (value: string) => act(async () => {
    editor.querySelector('p:last-child')!.firstChild!.nodeValue = value
    fireEvent.input(editor)
    await vi.advanceTimersByTimeAsync(610)
  })
  await type('Too long')
  expect(screen.getByRole('alert')).toHaveTextContent('File is too large')
  await type('Short')
  expect(request).toHaveBeenCalledTimes(3)
  expect(screen.queryByRole('alert')).toBeNull()
})

it('saves a shortened file when the refusal of the longer one arrives late', async () => {
  let refuse!: (response: Response) => void
  const request = vi.fn()
    .mockResolvedValueOnce(new Response(text, { headers: { ETag: '"1"', 'X-File-Editable': '1' } }))
    .mockReturnValueOnce(new Promise(resolve => { refuse = resolve }))
    .mockResolvedValueOnce(new Response(null, { headers: { ETag: '"2"' } }))
  vi.stubGlobal('fetch', request)
  render(<QueryClientProvider client={new QueryClient()}><FilePreviewProvider><Preview /></FilePreviewProvider></QueryClientProvider>)
  const editor = await screen.findByRole('textbox', { name: 'Markdown editor' })
  vi.useFakeTimers()
  for (const value of ['Too long', 'Short']) {
    await act(async () => {
      editor.querySelector('p:last-child')!.firstChild!.nodeValue = value
      fireEvent.input(editor)
      await vi.advanceTimersByTimeAsync(610)
    })
  }
  await act(async () => {
    refuse(Response.json({ error: 'File is too large' }, { status: 413 }))
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(request).toHaveBeenCalledTimes(3)
  expect(request.mock.lastCall![1].body).toBe(text.replace('Hello', 'Short'))
  expect(screen.queryByRole('alert')).toBeNull()
})

it('keeps unsaved typing and shows the notice when the file changes underneath it', async () => {
  const request = vi.fn(async (_url: string, _init?: RequestInit) => new Response(text, { headers: { ETag: '"1"', 'X-File-Editable': '1' } }))
  vi.stubGlobal('fetch', request)
  function Drawer() {
    const { reloadIfChanged } = useFilePreview()
    return <><button onClick={() => reloadIfChanged(path, 'a', '"2"')}>Poll</button><Preview /></>
  }
  render(<QueryClientProvider client={new QueryClient()}><FilePreviewProvider><Drawer /></FilePreviewProvider></QueryClientProvider>)
  const editor = await screen.findByRole('textbox', { name: 'Markdown editor' })
  vi.useFakeTimers()
  await act(async () => {
    editor.querySelector('p:last-child')!.firstChild!.nodeValue = 'Mine'
    fireEvent.input(editor)
    await vi.advanceTimersByTimeAsync(0)
  })
  fireEvent.click(screen.getByText('Poll'))
  await act(() => vi.advanceTimersByTimeAsync(700))
  expect(screen.getByRole('alert')).toHaveTextContent('This file changed since you opened it')
  expect(screen.getByRole('textbox', { name: 'Markdown editor' })).toHaveTextContent('Mine')
  expect(request.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)
})

async function openEditor(body: string) {
  const request = vi.fn(async (_url: string, init?: RequestInit) => new Response(init?.method === 'PUT' ? null : body, {
    headers: { ETag: init?.method === 'PUT' ? '"2"' : '"1"', 'X-File-Editable': '1' },
  }))
  vi.stubGlobal('fetch', request)
  render(<QueryClientProvider client={new QueryClient()}><FilePreviewProvider><Preview /></FilePreviewProvider></QueryClientProvider>)
  const editor = await screen.findByRole('textbox', { name: 'Markdown editor' })
  vi.useFakeTimers()
  const settle = () => act(() => vi.advanceTimersByTimeAsync(700))
  const type = async (block: string, value: string) => {
    editor.querySelector(block)!.firstChild!.nodeValue = value
    fireEvent.input(editor)
    await settle()
  }
  const saved = () => request.mock.calls.filter(([, init]) => init?.method === 'PUT').at(-1)?.[1]?.body
  return { editor, settle, type, saved }
}

it('saves a typed link the way it was typed', async () => {
  const { type, saved } = await openEditor('Hello\n')
  await type('p', 'See https://example.com/_a_?x=1&y=2, www.example.com and me@example.com, 2 * 3')
  expect(saved()).toBe('See https://example.com/_a_?x=1&y=2, www.example.com and me@example.com, 2 \\* 3\n')
})

it.each([
  ['a line break', 'Hello\\\nNext\n', 'https\\://example.com/a\\\nNext\n'],
  ['bold text', 'Hello**bold**\n', 'https\\://example.com/a**bold**\n'],
])('keeps %s right after a link out of the link', async (_name, body, expected) => {
  const { type, saved } = await openEditor(body)
  await type('p', 'https://example.com/a')
  expect(saved()).toBe(expected)
})

it('keeps the nested items of a task whose text was cleared', async () => {
  const { type, saved } = await openEditor('- [x] Parent\n  - Child\n')
  await type('li p', '')
  expect(saved()).toBe('-\n  - Child\n')
})

it('keeps an item an item while the one nested under it is empty', async () => {
  const { type, saved } = await openEditor('- Parent\n  - Child\n')
  await type('li li p', '')
  expect(saved()).toBe('- Parent\n\n  -\n')
  await type('li p', '')
  expect(saved()).toBe('-\n  -\n')
})

it('ticks a task on click', async () => {
  const { settle, saved } = await openEditor('- [ ] Ship\n- [x] Test\n')
  fireEvent.click(screen.getByRole('checkbox', { name: 'Ship' }))
  await settle()
  expect(saved()).toBe('- [x] Ship\n- [x] Test\n')
})

it('keeps an empty line out of the file and the line numbers right after it', async () => {
  const { editor, settle, type, saved } = await openEditor('One\n\nTwo\n')
  editor.focus()
  getSelection()!.collapse(editor.querySelector('p')!.firstChild, 3)
  fireEvent(document, new Event('selectionchange'))
  fireEvent.keyDown(editor, { key: 'Enter', keyCode: 13 })
  await settle()
  expect(editor.querySelectorAll('p')).toHaveLength(3)
  expect(saved()).toBeUndefined()
  await type('p:last-child', 'Two!')
  expect(saved()).toBe('One\n\nTwo!\n')
  expect(editor.querySelector('p:last-child')).toHaveAttribute('data-comment-lines', '3-3')
})

it.each([
  ['a table', '| A | B |\n|---|---|\n| x | y |\n'],
  ['a code block', '```ts\nconst x = 1\n```\n'],
  ['a divider', 'One\n\n---\n'],
])('leaves room to type after %s at the end', async (_name, body) => {
  const { editor, settle, saved } = await openEditor(body)
  const last = editor.lastElementChild!
  expect(last.tagName).toBe('P')
  await settle()
  expect(saved()).toBeUndefined()
  last.replaceChildren('After')
  fireEvent.input(editor)
  await settle()
  expect(saved()).toBe(`${body}\nAfter\n`)
})

it('starts a typed list without spacing between a parent and its children', async () => {
  const { editor, type } = await openEditor('\\-\n')
  await type('p', '- ')
  expect(editor.querySelector('li')).toHaveAttribute('data-spread', 'false')
})

it('keeps Cmd+B from reaching the sidebar shortcut', async () => {
  const { editor } = await openEditor('Hello\n')
  const shortcut = vi.fn()
  window.addEventListener('keydown', shortcut)
  fireEvent.keyDown(editor, { key: 'b', metaKey: true })
  fireEvent.keyDown(editor, { key: 'k', metaKey: true })
  window.removeEventListener('keydown', shortcut)
  expect(shortcut.mock.calls.map(([event]) => event.key)).toEqual(['k'])
})

it('counts a file that ends in a table as untouched when it opens', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('| A |\n|---|\n', { headers: { ETag: '"1"', 'X-File-Editable': '1' } })))
  function Drawer() {
    const { reloadIfChanged } = useFilePreview()
    return <><button onClick={() => reloadIfChanged(path, 'a', '"2"')}>Poll</button><Preview /></>
  }
  render(<QueryClientProvider client={new QueryClient()}><FilePreviewProvider><Drawer /></FilePreviewProvider></QueryClientProvider>)
  await screen.findByRole('textbox', { name: 'Markdown editor' })
  fireEvent.click(screen.getByText('Poll'))
  expect(screen.queryByRole('alert')).toBeNull()
})

it.each([
  ['a file without the edit flag', 'Plain\n', {}],
  ['a diagram', '```mermaid\nflowchart LR\n  A --> B\n```\n', { 'X-File-Editable': '1' }],
  ['an image', '![Chart](chart.png)\n', { 'X-File-Editable': '1' }],
])('leaves %s in the reader and saves nothing', async (_name, body, flag) => {
  const request = vi.fn(async (_url: string, _init?: RequestInit) => new Response(body, { headers: { ETag: '"1"', ...flag } }))
  vi.stubGlobal('fetch', request)
  render(<QueryClientProvider client={new QueryClient()}><FilePreviewProvider><Preview /></FilePreviewProvider></QueryClientProvider>)
  await screen.findByTestId('markdown-renderer')
  await act(() => new Promise(resolve => setTimeout(resolve, 700)))
  expect(screen.queryByRole('textbox', { name: 'Markdown editor' })).toBeNull()
  expect(request.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)
})
