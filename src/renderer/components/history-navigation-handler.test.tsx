// @vitest-environment jsdom
import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HistoryNavigationHandler } from './history-navigation-handler'

const mockIsElectron = vi.hoisted(() => vi.fn(() => false))
const mockGetPlatform = vi.hoisted(() => vi.fn(() => 'darwin'))
const mockBack = vi.hoisted(() => vi.fn())
const mockForward = vi.hoisted(() => vi.fn())

vi.mock('@renderer/lib/env', () => ({
  isElectron: mockIsElectron,
  getPlatform: mockGetPlatform,
}))

vi.mock('@renderer/router/use-history-navigation', () => ({
  useHistoryNavigation: () => ({
    back: mockBack,
    forward: mockForward,
    canGoBack: true,
    canGoForward: true,
  }),
}))

function dispatchKeyboardEvent(init: KeyboardEventInit) {
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...init,
  })
  window.dispatchEvent(event)
  return event
}

function dispatchMouseEvent(type: 'mousedown' | 'mouseup' | 'auxclick', button: number) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button,
  })
  window.dispatchEvent(event)
  return event
}

// Every event Chromium delivers for one press of a mouse button, in order.
// Electron 45 was measured sending all three for the Back and Forward buttons.
function pressMouseButton(button: number) {
  return {
    mousedown: dispatchMouseEvent('mousedown', button),
    mouseup: dispatchMouseEvent('mouseup', button),
    auxclick: dispatchMouseEvent('auxclick', button),
  }
}

function renderInElectronWithNativeCommands() {
  vi.stubGlobal('__WEB__', false)
  mockIsElectron.mockReturnValue(true)
  let nativeCallback: ((command: 'back' | 'forward') => void) | null = null
  const unsubscribe = vi.fn()
  window.electronAPI = {
    onHistoryNavigationCommand: vi.fn((callback) => {
      nativeCallback = callback
      return unsubscribe
    }),
  } as unknown as typeof window.electronAPI
  const rendered = render(<HistoryNavigationHandler />)
  return {
    ...rendered,
    unsubscribe,
    sendNativeCommand: (command: 'back' | 'forward') => act(() => nativeCallback?.(command)),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('__WEB__', true)
  mockIsElectron.mockReturnValue(false)
  mockGetPlatform.mockReturnValue('darwin')
  delete window.electronAPI
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('HistoryNavigationHandler', () => {
  it('does not handle browser web shortcuts', () => {
    render(<HistoryNavigationHandler />)

    dispatchKeyboardEvent({ key: '[', code: 'BracketLeft', metaKey: true })
    dispatchMouseEvent('mousedown', 3)

    expect(mockBack).not.toHaveBeenCalled()
    expect(mockForward).not.toHaveBeenCalled()
  })

  it('handles Electron keyboard shortcuts', () => {
    vi.stubGlobal('__WEB__', false)
    mockIsElectron.mockReturnValue(true)
    render(<HistoryNavigationHandler />)

    const backEvent = dispatchKeyboardEvent({ key: '[', code: 'BracketLeft', metaKey: true })
    const forwardEvent = dispatchKeyboardEvent({ key: ']', code: 'BracketRight', metaKey: true })

    expect(backEvent.defaultPrevented).toBe(true)
    expect(forwardEvent.defaultPrevented).toBe(true)
    expect(mockBack).toHaveBeenCalledTimes(1)
    expect(mockForward).toHaveBeenCalledTimes(1)
  })

  it('handles Electron Alt+Arrow shortcuts', () => {
    vi.stubGlobal('__WEB__', false)
    mockIsElectron.mockReturnValue(true)
    mockGetPlatform.mockReturnValue('win32')
    render(<HistoryNavigationHandler />)

    dispatchKeyboardEvent({ key: 'ArrowLeft', altKey: true })
    dispatchKeyboardEvent({ key: 'ArrowRight', altKey: true })

    expect(mockBack).toHaveBeenCalledTimes(1)
    expect(mockForward).toHaveBeenCalledTimes(1)
  })

  it('ignores Alt+Arrow on macOS so Option+Arrow word-jump still works', () => {
    vi.stubGlobal('__WEB__', false)
    mockIsElectron.mockReturnValue(true)
    mockGetPlatform.mockReturnValue('darwin')
    render(<HistoryNavigationHandler />)

    const backEvent = dispatchKeyboardEvent({ key: 'ArrowLeft', altKey: true })
    const forwardEvent = dispatchKeyboardEvent({ key: 'ArrowRight', altKey: true })

    expect(backEvent.defaultPrevented).toBe(false)
    expect(forwardEvent.defaultPrevented).toBe(false)
    expect(mockBack).not.toHaveBeenCalled()
    expect(mockForward).not.toHaveBeenCalled()
  })

  it('moves one step for one press of a mouse Back or Forward button', () => {
    vi.stubGlobal('__WEB__', false)
    mockIsElectron.mockReturnValue(true)
    render(<HistoryNavigationHandler />)

    const backPress = pressMouseButton(3)
    expect(mockBack).toHaveBeenCalledTimes(1)
    expect(mockForward).not.toHaveBeenCalled()

    const forwardPress = pressMouseButton(4)
    expect(mockBack).toHaveBeenCalledTimes(1)
    expect(mockForward).toHaveBeenCalledTimes(1)

    // Chromium takes its own history step on release unless mouseup is cancelled.
    expect(backPress.mouseup.defaultPrevented).toBe(true)
    expect(forwardPress.mouseup.defaultPrevented).toBe(true)
  })

  it('waits for the release of a mouse Back button, like a browser', () => {
    vi.stubGlobal('__WEB__', false)
    mockIsElectron.mockReturnValue(true)
    render(<HistoryNavigationHandler />)

    dispatchMouseEvent('mousedown', 3)
    expect(mockBack).not.toHaveBeenCalled()

    dispatchMouseEvent('mouseup', 3)
    expect(mockBack).toHaveBeenCalledTimes(1)
  })

  it('leaves the other mouse buttons alone', () => {
    vi.stubGlobal('__WEB__', false)
    mockIsElectron.mockReturnValue(true)
    render(<HistoryNavigationHandler />)

    for (const button of [0, 1, 2]) {
      const press = pressMouseButton(button)
      expect(press.mousedown.defaultPrevented).toBe(false)
      expect(press.mouseup.defaultPrevented).toBe(false)
    }

    expect(mockBack).not.toHaveBeenCalled()
    expect(mockForward).not.toHaveBeenCalled()
  })

  // Windows and Linux report a mouse Back press a second time, as the window's
  // app command. Where it lands among the page's mouse events is not fixed.
  it.each([
    ['before the press reaches the page', ['native', 'mousedown', 'mouseup', 'auxclick']],
    ['while the button is held', ['mousedown', 'native', 'mouseup', 'auxclick']],
    ['after the release', ['mousedown', 'mouseup', 'auxclick', 'native']],
  ] as const)('moves one step when the app command for the same press arrives %s', (_when, order) => {
    const { sendNativeCommand } = renderInElectronWithNativeCommands()

    for (const step of order) {
      if (step === 'native') sendNativeCommand('back')
      else dispatchMouseEvent(step, 3)
    }

    expect(mockBack).toHaveBeenCalledTimes(1)
    expect(mockForward).not.toHaveBeenCalled()
  })

  it('counts two quick presses as two steps even when each is also an app command', () => {
    const { sendNativeCommand } = renderInElectronWithNativeCommands()

    pressMouseButton(3)
    sendNativeCommand('back')
    pressMouseButton(3)
    sendNativeCommand('back')

    expect(mockBack).toHaveBeenCalledTimes(2)
  })

  it('counts two quick presses as two steps when each app command arrives first', () => {
    const { sendNativeCommand } = renderInElectronWithNativeCommands()

    sendNativeCommand('back')
    pressMouseButton(3)
    sendNativeCommand('back')
    pressMouseButton(3)

    expect(mockBack).toHaveBeenCalledTimes(2)
  })

  it('counts two quick app commands with no mouse press as two steps', () => {
    const { sendNativeCommand } = renderInElectronWithNativeCommands()

    // A keyboard's Browser Back key, pressed twice.
    sendNativeCommand('back')
    sendNativeCommand('back')

    expect(mockBack).toHaveBeenCalledTimes(2)
  })

  it('follows an app command after a press whose release went to another window', () => {
    const { sendNativeCommand } = renderInElectronWithNativeCommands()

    dispatchMouseEvent('mousedown', 3)
    window.dispatchEvent(new Event('blur'))
    sendNativeCommand('back')

    expect(mockBack).toHaveBeenCalledTimes(1)
  })

  it('still follows an app command for the other direction right after a mouse press', () => {
    const { sendNativeCommand } = renderInElectronWithNativeCommands()

    pressMouseButton(3)
    sendNativeCommand('forward')

    expect(mockBack).toHaveBeenCalledTimes(1)
    expect(mockForward).toHaveBeenCalledTimes(1)
  })

  it('follows a later app command once the mouse press is over', () => {
    vi.useFakeTimers()
    try {
      const { sendNativeCommand } = renderInElectronWithNativeCommands()

      pressMouseButton(3)
      vi.advanceTimersByTime(1000)
      // A keyboard's Browser Back key: an app command with no mouse press.
      sendNativeCommand('back')

      expect(mockBack).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('handles native app-command events forwarded by preload', () => {
    const { sendNativeCommand, unmount, unsubscribe } = renderInElectronWithNativeCommands()

    sendNativeCommand('back')
    sendNativeCommand('forward')

    expect(mockBack).toHaveBeenCalledTimes(1)
    expect(mockForward).toHaveBeenCalledTimes(1)

    unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })
})
