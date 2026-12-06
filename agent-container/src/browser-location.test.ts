import { describe, expect, it } from 'vitest'
import {
  browserOpenLocationError,
  isLoopbackBrowserUrl,
  requiresBrowserLocationSwitch,
  resolveBrowserRuntimeLocation,
} from './browser-location'

describe('resolveBrowserRuntimeLocation', () => {
  it('uses the configured host provider when no browser is live', () => {
    expect(resolveBrowserRuntimeLocation(undefined, null, true)).toBe('host')
  })

  it('falls back to bundled Chromium when no host provider is configured', () => {
    expect(resolveBrowserRuntimeLocation(undefined, null, false)).toBe('container')
  })

  it('keeps an existing container browser when location is omitted', () => {
    expect(resolveBrowserRuntimeLocation(undefined, 'container', true)).toBe('container')
  })

  it('keeps an existing host browser when location is omitted', () => {
    expect(resolveBrowserRuntimeLocation(undefined, 'host', true)).toBe('host')
  })

  it('forces bundled Chromium even when a host provider is configured', () => {
    expect(resolveBrowserRuntimeLocation('container', 'host', true)).toBe('container')
  })

  it('switches back to the configured host only when explicitly requested', () => {
    expect(resolveBrowserRuntimeLocation('configured', 'container', true)).toBe('host')
  })
})

describe('requiresBrowserLocationSwitch', () => {
  it('switches only when a live browser is in a different location', () => {
    expect(requiresBrowserLocationSwitch('host', 'container')).toBe(true)
    expect(requiresBrowserLocationSwitch('container', 'container')).toBe(false)
    expect(requiresBrowserLocationSwitch(null, 'host')).toBe(false)
  })
})

describe('isLoopbackBrowserUrl', () => {
  it.each([
    'http://localhost:3000',
    'https://127.0.0.1/app',
    'http://0.0.0.0:5173',
    'http://[::1]:8080',
  ])('recognizes %s', (url) => {
    expect(isLoopbackBrowserUrl(url)).toBe(true)
  })

  it('does not treat external or malformed URLs as loopback', () => {
    expect(isLoopbackBrowserUrl('https://example.com')).toBe(false)
    expect(isLoopbackBrowserUrl('not a url')).toBe(false)
  })
})

describe('browserOpenLocationError', () => {
  it('refuses an omitted-location loopback open that would target the host', () => {
    expect(browserOpenLocationError('http://localhost:5000', undefined, 'host')).toContain('loopback')
  })

  it.each([
    'file:///workspace/uploads/bakery/v5a/index.html',
    'file://localhost/work%73pace/My%20Site/index.html?preview=1#menu',
    'file:////workspace/site/index.html',
    'file:///workspace',
  ])('directs an implicit host open of %s to the same file in container Chromium', url => {
    expect(browserOpenLocationError(url, undefined, 'host')).toContain('same file URL with location="container"')
  })

  it.each(['http://localhost:5000', 'file:///workspace/site/index.html'])('allows %s in the container and honors an explicit provider', url => {
    expect(browserOpenLocationError(url, undefined, 'container')).toBeNull()
    expect(browserOpenLocationError(url, 'container', 'container')).toBeNull()
    expect(browserOpenLocationError(url, 'configured', 'host')).toBeNull()
  })

  it.each([
    'https://example.com/workspace/site.html',
    'file:///workspace-backup/site.html',
    'file:///workspace/../Users/alice/site.html',
    'file://fileserver/workspace/site.html',
    'file:///work%ZZspace/site.html',
    'not a url',
  ])('leaves other URLs to the configured provider: %s', url => {
    expect(browserOpenLocationError(url, undefined, 'host')).toBeNull()
  })
})
