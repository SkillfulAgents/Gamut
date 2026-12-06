import { fileURLToPath } from 'node:url'

export const BROWSER_OPEN_LOCATIONS = ['configured', 'container'] as const

/** Location requested by the model when opening a browser. */
export type BrowserOpenLocation = typeof BROWSER_OPEN_LOCATIONS[number]

/** Location of the Chromium process that is actually active. */
export type BrowserRuntimeLocation = 'host' | 'container'

/**
 * Resolve the model-facing location onto the browser process we should use.
 * An omitted location keeps a live browser where it is; with no live browser,
 * it falls back to the configured provider. Explicit values always win.
 */
export function resolveBrowserRuntimeLocation(
  requested: BrowserOpenLocation | undefined,
  current: BrowserRuntimeLocation | null = null,
  hostBrowserConfigured: boolean = !!process.env.AGENT_BROWSER_USE_HOST,
): BrowserRuntimeLocation {
  if (requested === undefined && current !== null) return current
  return requested === 'container' || !hostBrowserConfigured ? 'container' : 'host'
}

/** Whether an open request must tear down the current provider before launch. */
export function requiresBrowserLocationSwitch(
  current: BrowserRuntimeLocation | null,
  requested: BrowserRuntimeLocation,
): boolean {
  return current !== null && current !== requested
}

/** URLs that normally refer to a service in the browser's own network namespace. */
export function isLoopbackBrowserUrl(url: string | URL): boolean {
  const hostname = (typeof url === 'string' ? URL.parse(url) : url)?.hostname.toLowerCase()
  return hostname === 'localhost'
    || hostname === '127.0.0.1'
    || hostname === '0.0.0.0'
    || hostname === '[::1]'
}

/** Explain an ambiguous open before it navigates or changes a live browser. */
export function browserOpenLocationError(
  url: string,
  requested: BrowserOpenLocation | undefined,
  resolved: BrowserRuntimeLocation,
): string | null {
  if (requested !== undefined || resolved !== 'host') return null
  const target = URL.parse(url)
  if (!target) return null
  if (isLoopbackBrowserUrl(target)) {
    return 'This loopback URL would open on the host machine because no browser location was specified. ' +
      'Retry with location="container" for a service inside the agent container, or explicitly pass ' +
      'location="configured" to open the host browser\'s loopback interface. The current browser was left unchanged.'
  }

  if (target.protocol !== 'file:' || target.host) return null
  try {
    const path = fileURLToPath(target, { windows: false })
    if (!/^\/+workspace(?:\/|$)/.test(path)) return null
  } catch {
    return null
  }
  return 'The configured browser resolves file URLs on its own filesystem. ' +
    'Retry the same file URL with location="container" to open the agent\'s workspace file directly.'
}
