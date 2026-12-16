import { useEffect, useRef, type RefObject } from 'react'
import type { ThreadTarget } from '@shared/lib/notifications/notification-destination'

export function atThreadEnd(scroller: HTMLElement) {
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 8
}

// The notification can beat the new row to the screen. Only suppress the
// alert when following the live end of this exact discussion. The observer
// below still owns the read receipt once the reply actually appears.
export function isViewingThread(target: ThreadTarget, sessionId: string, openSessionId: string | null) {
  const tray = document.querySelector<HTMLElement>('[data-active-discussion]')
  if (!tray?.clientHeight || !atThreadEnd(tray)) return false
  return target.kind === 'agent'
    ? target.parentSessionId === openSessionId && tray.dataset.childSession === sessionId
    : sessionId === openSessionId && tray.dataset.activeDiscussion === target.parentMessageUuid
}

// A drawer can mount behind another tab or while locating an older reply.
// Acknowledge only when the latest row actually reaches the foreground.
export function useVisibleThreadRead(
  container: RefObject<HTMLElement | null>,
  latest: string | undefined,
  mark: (id: string) => Promise<unknown>,
) {
  const write = useRef(mark)
  write.current = mark
  const read = useRef<string>()
  useEffect(() => {
    const root = container.current
    if (!root || !latest || read.current === latest) return
    let visible = false
    const acknowledge = () => {
      if (!visible || document.hidden || !document.hasFocus() || read.current === latest) return
      read.current = latest
      void write.current(latest).catch(() => {
        if (read.current === latest) read.current = undefined
      })
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting
      acknowledge()
    })
    const locate = () => {
      const row = root.querySelector('[data-message-id="' + CSS.escape(latest) + '"]')
      if (row) {
        watch.disconnect()
        observer.observe(row)
      }
    }
    const watch = new MutationObserver(locate)
    watch.observe(root, { subtree: true, childList: true })
    locate()
    document.addEventListener('visibilitychange', acknowledge)
    window.addEventListener('focus', acknowledge)
    return () => {
      observer.disconnect()
      watch.disconnect()
      window.removeEventListener('focus', acknowledge)
      document.removeEventListener('visibilitychange', acknowledge)
    }
  }, [container, latest])
}
