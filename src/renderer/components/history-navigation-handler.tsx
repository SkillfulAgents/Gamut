import { useEffect } from 'react'
import { isElectron, getPlatform } from '@renderer/lib/env'
import { useHistoryNavigation } from '@renderer/router/use-history-navigation'

type HistoryNavigationCommand = 'back' | 'forward'

function isBracketKey(event: KeyboardEvent, bracket: '[' | ']'): boolean {
  const code = bracket === '[' ? 'BracketLeft' : 'BracketRight'
  return event.key === bracket || event.code === code
}

function getKeyboardNavigationCommand(event: KeyboardEvent): HistoryNavigationCommand | null {
  if (event.defaultPrevented || event.repeat) return null

  const bracketModifier =
    getPlatform() === 'darwin'
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey

  if (bracketModifier && !event.altKey && !event.shiftKey) {
    if (isBracketKey(event, '[')) return 'back'
    if (isBracketKey(event, ']')) return 'forward'
  }

  // Alt+Arrow is the native back/forward gesture on Windows/Linux (word-jump
  // there is Ctrl+Arrow, so no conflict). On macOS, Option+Arrow is reserved
  // for word-jump in text fields and was never a nav gesture — Mac uses
  // Cmd+[ / Cmd+] instead — so we skip it there to avoid hijacking editing.
  if (
    getPlatform() !== 'darwin' &&
    event.altKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey
  ) {
    if (event.key === 'ArrowLeft') return 'back'
    if (event.key === 'ArrowRight') return 'forward'
  }

  return null
}

function getMouseNavigationCommand(event: MouseEvent): HistoryNavigationCommand | null {
  if (event.defaultPrevented) return null
  if (event.button === 3) return 'back'
  if (event.button === 4) return 'forward'
  return null
}

/**
 * How long after the app has counted a press a second report of that same
 * press can still arrive. The reports are milliseconds apart; this only has to
 * be shorter than the gap between two deliberate presses.
 */
const SAME_PRESS_WINDOW_MS = 500

/**
 * App-local browser-style history shortcuts for Electron. Mounted at the root
 * so it survives the shell/settings route switch and drives TanStack history
 * rather than Electron's document navigation stack.
 *
 * One press of a mouse Back or Forward button is reported up to three ways,
 * and must move exactly one step (SUP-2118: it used to move three):
 * - the page's `mousedown`, `mouseup` and `auxclick`, on every platform. The
 *   press is counted here, on release, as a browser does;
 * - Chromium's own history step on release, cancelled only by `preventDefault`
 *   on `mouseup`;
 * - on Windows and Linux, the window's app command, forwarded by main. It can
 *   land before, between or after the mouse events, so it is dropped when it
 *   belongs to a press the mouse events count. It still acts alone for a
 *   keyboard's Browser Back and Forward keys, which send no mouse event.
 */
export function HistoryNavigationHandler() {
  const { back, forward } = useHistoryNavigation()

  useEffect(() => {
    if (__WEB__ || !isElectron()) return

    const dispatch = (command: HistoryNavigationCommand) => {
      if (command === 'back') back()
      else forward()
    }

    // A mouse press and its app command pair up one to one, so each side
    // remembers a count the other has not yet matched and clears it when it is.
    const neverCounted = (): Record<HistoryNavigationCommand, number> => ({
      back: Number.NEGATIVE_INFINITY,
      forward: Number.NEGATIVE_INFINITY,
    })
    const mousePressCountedAt = neverCounted()
    const appCommandCountedAt = neverCounted()
    const takeRecentCount = (
      countedAt: Record<HistoryNavigationCommand, number>,
      command: HistoryNavigationCommand
    ) => {
      const isRecent = performance.now() - countedAt[command] < SAME_PRESS_WINDOW_MS
      countedAt[command] = Number.NEGATIVE_INFINITY
      return isRecent
    }

    // The mouse button that is down now, and whether its app command got in
    // first and already counted the press.
    let heldMouseCommand: HistoryNavigationCommand | null = null
    let heldPressAlreadyCounted = false

    const handleKeyDown = (event: KeyboardEvent) => {
      const command = getKeyboardNavigationCommand(event)
      if (!command) return
      event.preventDefault()
      dispatch(command)
    }

    const handleMouseDown = (event: MouseEvent) => {
      const command = getMouseNavigationCommand(event)
      if (!command) return
      event.preventDefault()
      heldMouseCommand = command
      heldPressAlreadyCounted = takeRecentCount(appCommandCountedAt, command)
    }

    const handleMouseUp = (event: MouseEvent) => {
      const command = getMouseNavigationCommand(event)
      if (!command) return
      // Without this Chromium takes a history step of its own.
      event.preventDefault()
      const alreadyCounted = heldMouseCommand === command && heldPressAlreadyCounted
      heldMouseCommand = null
      heldPressAlreadyCounted = false
      if (alreadyCounted) return
      mousePressCountedAt[command] = performance.now()
      dispatch(command)
    }

    const handleNativeCommand = (command: HistoryNavigationCommand) => {
      // The held press is counted on its release; a press just released was.
      if (heldMouseCommand === command) return
      if (takeRecentCount(mousePressCountedAt, command)) return
      appCommandCountedAt[command] = performance.now()
      dispatch(command)
    }

    // A release that happens in another window never reaches this one. Forget
    // the press, or it would swallow app commands until the next mouse press.
    const handleWindowBlur = () => {
      heldMouseCommand = null
      heldPressAlreadyCounted = false
    }

    const unsubscribeNativeCommand = window.electronAPI?.onHistoryNavigationCommand?.(handleNativeCommand)

    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('mousedown', handleMouseDown, true)
    window.addEventListener('mouseup', handleMouseUp, true)
    window.addEventListener('blur', handleWindowBlur)

    return () => {
      unsubscribeNativeCommand?.()
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('mousedown', handleMouseDown, true)
      window.removeEventListener('mouseup', handleMouseUp, true)
      window.removeEventListener('blur', handleWindowBlur)
    }
  }, [back, forward])

  return null
}
