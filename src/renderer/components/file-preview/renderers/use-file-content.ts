import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { HttpError, isRetryableRequestError, readHttpError } from '@renderer/lib/http-error'

/**
 * Hard cap on how much text we pull into the renderer. Measured in UTF-16 code
 * units (string length), which is what the previous inline fetches used.
 */
export const MAX_CONTENT_CHARS = 5_000_000

export interface FileContent {
  text: string
  etag?: string
  editable?: boolean
  /** True when the file exceeded MAX_CONTENT_CHARS and `text` is a prefix. */
  truncated: boolean
}

/** What a preview says when its file did not load: the server's reason when it gave one. */
export function fileLoadErrorText(error: unknown, fallback = 'Failed to load file'): string {
  return error instanceof HttpError ? error.message : fallback
}

/** A refused or missing file is the app working as intended, so it reads as a notice, not an error. */
export function fileLoadErrorTone(error: unknown): string {
  return error instanceof HttpError && (error.status === 403 || error.status === 404) ? 'text-muted-foreground' : 'text-destructive'
}

/**
 * Loader for text-like file previews. FileRenderer calls it once per open file and
 * hands the text to the text, CSV, or markdown renderer. The truncation marker is
 * returned as a flag instead of being appended to the text, so a renderer can show
 * a banner without polluting parsed content.
 */
export function useFileContent(url: string) {
  return useQuery<FileContent>({
    queryKey: ['file-content', url],
    queryFn: async ({ signal }) => {
      const res = await fetch(url, { signal })
      if (!res.ok) throw await readHttpError(res, 'Failed to load file')
      const etag = res.headers.get('etag') ?? undefined
      const editable = !!etag && res.headers.get('X-File-Editable') === '1'
      const text = editable ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(await res.arrayBuffer()) : await res.text()
      if (text.length > MAX_CONTENT_CHARS) {
        return { text: text.slice(0, MAX_CONTENT_CHARS), truncated: true, etag, editable }
      }
      return { text, truncated: false, etag, editable }
    },
    staleTime: 30_000,
    // A refusal or a missing file answers the same way again: show it at once.
    retry: (count, error) => isRetryableRequestError(error) && count < 3,
    // A reload is a new URL for the same file. The text on screen stays until the
    // new text arrives, so a reload neither flashes a spinner nor loses the scroll
    // position. The loader is keyed by its file, so one file's text never stands in for another's.
    placeholderData: keepPreviousData,
    // Each reload leaves the previous URL's text behind; do not keep it the default five minutes.
    gcTime: 30_000,
  })
}
