import { describe, expect, it } from 'vitest'
import { liveActivityAttributes, parseLiveActivityLink } from './live-activity-links'

describe('parseLiveActivityLink', () => {
  it('reads back the links the activity carries', () => {
    const { openURL, composeURL } = liveActivityAttributes('superagent')
    expect(parseLiveActivityLink(openURL, 'superagent')).toEqual({ kind: 'open' })
    expect(parseLiveActivityLink(composeURL, 'superagent')).toEqual({ kind: 'compose' })
    expect(parseLiveActivityLink('superagent://live-activity-fixture/many', 'superagent')).toEqual({ kind: 'fixture', name: 'many' })
  })

  it('leaves every other link to its own handler', () => {
    for (const url of ['superagent://agent/a/sessions/b', 'superagent://oauth-callback?x=1', 'superagent://open/else', 'superagent-dev://open']) {
      expect(parseLiveActivityLink(url, 'superagent'), url).toBeNull()
    }
  })
})
