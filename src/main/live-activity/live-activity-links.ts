/** Links from the Live Activity other than its rows', which are ordinary agent links. */
export type LiveActivityLink = { kind: 'compose' } | { kind: 'open' } | { kind: 'fixture'; name: string }

export interface LiveActivityAttributes {
  openURL: string
  composeURL: string
}

export function liveActivityAttributes(scheme: string): LiveActivityAttributes {
  return { openURL: `${scheme}://open`, composeURL: `${scheme}://quick-dispatch` }
}

export function parseLiveActivityLink(url: string, scheme: string): LiveActivityLink | null {
  const { openURL, composeURL } = liveActivityAttributes(scheme)
  if (url === composeURL) return { kind: 'compose' }
  if (url === openURL) return { kind: 'open' }
  const fixture = `${scheme}://live-activity-fixture/`
  return url.startsWith(fixture) ? { kind: 'fixture', name: url.slice(fixture.length) } : null
}
