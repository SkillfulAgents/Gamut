// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { PICTURE_WAIT_MS, PLAIN_PAGE_WAIT_MS, usePreviewPictures, withPictures, workspacePictures } from './html-preview-pictures'

const apiFetch = vi.fn()
vi.mock('@renderer/lib/api', () => ({ apiFetch: (path: string, init?: RequestInit) => apiFetch(path, init) }))

const picture = (body: BodyInit | null = 'png') => new Response(body, { headers: { 'content-type': 'image/png' } })

describe('preview pictures', () => {
  afterEach(() => {
    apiFetch.mockReset()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('fetches only pictures in the agent’s own files', () => {
    const source = '<img src="/workspace/a.jpg"><img src="/workspace/../etc/b.png"><img src="/workspace/notes.txt"><img src="/tmp/c.png"><img src="data:image/png;base64,AA">'
    expect([...workspacePictures(source, 'tokyo')]).toEqual([['/workspace/a.jpg', '/api/agents/tokyo/files/a.jpg?inline=true']])
  })

  it('writes loaded pictures in as data and leaves the rest of the markup alone', () => {
    const source = '<picture><source srcset="/workspace/a.webp"><img src="/workspace/a.jpg" srcset="/workspace/a@2x.jpg"></picture><img src="/workspace/b.jpg"><p>Hi</p><style>p{color:red}</style><script>go()</script>'
    const page = new DOMParser().parseFromString(withPictures(source, new Map([['/workspace/a.jpg', 'data:image/png;base64,cG5n']])), 'text/html')
    expect(page.querySelector('source')).toBeNull()
    expect(page.images[0].getAttribute('src')).toBe('data:image/png;base64,cG5n')
    expect(page.images[0].hasAttribute('srcset')).toBe(false)
    expect(page.images[1].getAttribute('src')).toBe('/workspace/b.jpg')
    expect([page.querySelector('style')?.textContent, page.querySelector('script')?.textContent]).toEqual(['p{color:red}', 'go()'])
    expect(withPictures(source, new Map())).toBe(source)
  })

  it('stops writing pictures in once the page would pass 50 MB', () => {
    const big = `data:image/png;base64,${'A'.repeat(30 * 1024 * 1024)}`
    const page = new DOMParser().parseFromString(withPictures('<img src="/workspace/a.png"><img src="/workspace/a.png">', new Map([['/workspace/a.png', big]])), 'text/html')
    expect(page.images[0].getAttribute('src')).toBe(big)
    expect(page.images[1].getAttribute('src')).toBe('/workspace/a.png')
  })

  it('loads each file once, keeps only what draws within 20 MB, and reads at most 20 files', async () => {
    let megabytes = 0
    const cancelled = vi.fn()
    const endless = new ReadableStream({ pull: (c) => { megabytes++; c.enqueue(new Uint8Array(1024 * 1024)) }, cancel: cancelled })
    apiFetch.mockImplementation(async (path: string) => path.includes('gone') ? new Response(null, { status: 404 })
      : picture(path.includes('big') ? endless : path.includes('notes') ? 'txt' : 'png'))
    vi.stubGlobal('Image', class { src = ''; decode = async () => { if (this.src.endsWith('dHh0')) throw new Error('not a picture') } })
    const named = ['/workspace/tower.png', 'file:///workspace/tower.png', '/workspace/gone.jpg', '/workspace/notes.png', '/workspace/big.png']
    const filler = Array.from({ length: 20 }, (_, i) => `/workspace/${i}.png`)
    const source = [...named, ...filler].map((src) => `<img src="${src}">`).join('')

    const { result } = renderHook(() => usePreviewPictures(source, 'tokyo'))
    expect(result.current).toBeUndefined()
    await waitFor(() => expect(result.current).toBeDefined())

    expect(apiFetch).toHaveBeenCalledTimes(20)
    expect(cancelled).toHaveBeenCalled()
    expect(megabytes).toBeLessThanOrEqual(22)
    expect(result.current?.get('/workspace/tower.png')).toBe('data:image/png;base64,cG5n')
    expect(result.current?.get('file:///workspace/tower.png')).toBe('data:image/png;base64,cG5n')
    expect([...result.current!.keys()].filter((src) => !src.includes('tower'))).toEqual(filler.slice(0, 16))
  })

  it.each([
    ['a page with a field', '<input>', PICTURE_WAIT_MS],
    ['a plain page', '', PLAIN_PAGE_WAIT_MS],
  ])('stops waiting for %s with what has arrived', async (_, extra, waitMs) => {
    vi.useFakeTimers()
    apiFetch.mockImplementation(async (path: string, init?: RequestInit) => path.includes('slow')
      ? new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
      : picture())
    vi.stubGlobal('Image', class { src = ''; decode = async () => {} })
    const { result } = renderHook(() => usePreviewPictures(`<img src="/workspace/fast.png"><img src="/workspace/slow.png">${extra}`, 'tokyo'))
    await vi.advanceTimersByTimeAsync(waitMs - 1)
    expect(result.current).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect([...result.current!.keys()]).toEqual(['/workspace/fast.png'])
  })

  it('needs no wait when the markup names none of the agent’s pictures', () => {
    const { result } = renderHook(() => usePreviewPictures('<img src="https://example.com/x.png"><p>Hi</p>', 'tokyo'))
    expect(result.current?.size).toBe(0)
    expect(apiFetch).not.toHaveBeenCalled()
  })
})
