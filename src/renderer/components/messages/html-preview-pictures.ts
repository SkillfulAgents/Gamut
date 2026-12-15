import { useEffect, useMemo, useState } from 'react'
import { apiFetch } from '@renderer/lib/api'
import { readWithin } from '@renderer/lib/download'
import { resolveAgentFilePath } from '@renderer/lib/workspace-file-url'
import { describeWorkspaceFile } from '@renderer/lib/workspace-file'

// Matches the cap on pictures sent to chat apps (chat-visuals.ts). A larger one stays hidden.
const MAX_PICTURE_BYTES = 20 * 1024 * 1024
// Bounds what one preview holds in memory. Pictures past it stay hidden.
const MAX_PICTURES = 20
// The preview stays read-only while its pictures load. Past the wait it goes interactive with what has arrived.
// A page with nothing to type into or run loses nothing by waiting, so it waits longer for slow links.
export const PICTURE_WAIT_MS = 3000
export const PLAIN_PAGE_WAIT_MS = 15000
// Bounds the page the app writes, since every copy of a picture carries its full data. Copies past it stay hidden.
const MAX_WRITTEN_CHARS = 50 * 1024 * 1024

const NO_PICTURES: ReadonlyMap<string, string> = new Map()

/** Each `<img src>` in the markup that names one of the agent's pictures, mapped to the API path that serves it. */
export function workspacePictures(source: string, agentSlug: string): Map<string, string> {
  const pictures = new Map<string, string>()
  for (const img of Document.prototype.querySelectorAll.call(new DOMParser().parseFromString(source, 'text/html'), 'img')) {
    const src = img.getAttribute('src') ?? ''
    const filePath = resolveAgentFilePath(src)
    const file = filePath === null ? null : describeWorkspaceFile(filePath, agentSlug)
    if (file?.isImage && file.apiPath) pictures.set(src, `${file.apiPath}?inline=true`)
  }
  return pictures
}

/** The markup with each picture the app loaded written in as data, so the sealed page draws it without a request. */
export function withPictures(source: string, pictures: ReadonlyMap<string, string>): string {
  if (!pictures.size) return source
  const page = new DOMParser().parseFromString(source, 'text/html')
  let written = 0
  for (const img of Document.prototype.querySelectorAll.call(page, 'img')) {
    const data = pictures.get(img.getAttribute('src') ?? '')
    if (!data || written + data.length > MAX_WRITTEN_CHARS) continue
    written += data.length
    img.removeAttribute('srcset')
    for (const candidate of img.closest('picture')?.querySelectorAll('source') ?? []) candidate.remove()
    img.setAttribute('src', data)
  }
  // Authored names can shadow Document properties, so read the root through the prototype.
  return Document.prototype.querySelector.call(page, 'html')!.outerHTML
}

/**
 * The agent's pictures in a settled preview, as data, keyed by `src`. Undefined while they load.
 * Each file is read once, even when several srcs name it.
 */
export function usePreviewPictures(source: string | undefined, agentSlug: string | undefined): ReadonlyMap<string, string> | undefined {
  const wanted = useMemo(() => source && agentSlug ? workspacePictures(source, agentSlug) : NO_PICTURES, [source, agentSlug])
  const waitMs = source && !/<(form|input|textarea|select|script)[\s>]/i.test(source) ? PLAIN_PAGE_WAIT_MS : PICTURE_WAIT_MS
  const [loaded, setLoaded] = useState<{ wanted: ReadonlyMap<string, string>; pictures: ReadonlyMap<string, string> }>()

  useEffect(() => {
    if (!wanted.size) return
    const controller = new AbortController()
    const pictures = new Map<string, string>()
    const finish = () => {
      controller.abort()
      setLoaded({ wanted, pictures: new Map(pictures) })
    }
    const timer = window.setTimeout(finish, waitMs)
    const srcsByPath = new Map<string, string[]>()
    for (const [src, path] of wanted) {
      const srcs = srcsByPath.get(path)
      if (srcs) srcs.push(src)
      else srcsByPath.set(path, [src])
    }
    void Promise.all([...srcsByPath].slice(0, MAX_PICTURES).map(async ([path, srcs]) => {
      const data = await pictureData(path, controller.signal)
      if (data) for (const src of srcs) pictures.set(src, data)
    })).then(() => {
      if (controller.signal.aborted) return
      window.clearTimeout(timer)
      finish()
    })
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [wanted, waitMs])

  if (!wanted.size) return NO_PICTURES
  return loaded?.wanted === wanted ? loaded.pictures : undefined
}

async function pictureData(path: string, signal: AbortSignal): Promise<string | null> {
  try {
    const response = await apiFetch(path, { signal })
    if (!response.ok) return null
    const bytes = await readWithin(response, MAX_PICTURE_BYTES)
    if (!bytes || signal.aborted) return null
    const data = await new Promise<string | null>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
      reader.onerror = () => resolve(null)
      reader.readAsDataURL(new Blob([bytes], { type: response.headers.get('content-type') ?? '' }))
    })
    if (!data || signal.aborted) return null
    // Only bytes that draw as a picture reach the page.
    const image = new Image()
    image.src = data
    await image.decode()
    return data
  } catch {
    return null
  }
}
