import { useLayoutEffect, useRef, type RefObject } from 'react'

export const STREAM_READY = 'superagent:html-block-stream-ready'
const UPDATE_MS = 250

/** Send the latest complete snapshot on connection, then coalesce deltas while
 * the fence grows. A finished fence or paused stream has no timer running. */
export function useStreamingHtmlPreview(frame: RefObject<HTMLIFrameElement | null>, nonce: string | undefined, source: string) {
  const latest = useRef(source)
  const port = useRef<MessagePort>()
  const timer = useRef<number>()

  useLayoutEffect(() => {
    if (!nonce) return
    const connect = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return
      if (event.data?.type !== STREAM_READY || event.data.nonce !== nonce || !event.ports[0]) return
      port.current?.close()
      port.current = event.ports[0]
      port.current.postMessage(latest.current)
    }
    window.addEventListener('message', connect)
    return () => {
      window.removeEventListener('message', connect)
      port.current?.close()
      port.current = undefined
      window.clearTimeout(timer.current)
      timer.current = undefined
    }
  }, [frame, nonce])

  useLayoutEffect(() => {
    latest.current = source
    if (!port.current || timer.current !== undefined) return
    timer.current = window.setTimeout(() => {
      timer.current = undefined
      port.current?.postMessage(latest.current)
    }, UPDATE_MS)
  }, [source])
}
