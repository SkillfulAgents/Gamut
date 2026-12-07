import { describe, it, expect } from 'vitest'
import { hasRuledProviderData, providerDataDisconnectNotice, providerDataRetentionRule, sessionMaxInactiveDays, withProviderDataRead } from './rules'

describe('provider data retention rules', () => {
  it('has the YouTube rule: 30 days while connected, 7 after a disconnect', () => {
    expect(providerDataRetentionRule('youtube')).toMatchObject({ maxInactiveDays: 30, afterDisconnectDays: 7 })
    expect(providerDataRetentionRule('gmail')).toBeUndefined()
    // Not a prototype key mistaken for a rule.
    expect(providerDataRetentionRule('constructor')).toBeUndefined()
  })

  const youtube = { youtube: { accountIds: ['yt-1'] } }
  const connected = new Set(['yt-1'])
  const gone = new Set<string>()

  it.each([
    ['no setting, connected', undefined, youtube, connected, 30],
    ['Never, connected', 0, youtube, connected, 30],
    ['90, connected', 90, youtube, connected, 30],
    ['10, connected', 10, youtube, connected, 10],
    ['no setting, disconnected', undefined, youtube, gone, 7],
    ['90, disconnected', 90, youtube, gone, 7],
    ['5, disconnected', 5, youtube, gone, 5],
    ['unmarked session', 90, undefined, connected, 90],
    ['unmarked session, no setting', undefined, undefined, connected, undefined],
    ['rule-less toolkit only', undefined, { gmail: { accountIds: ['g'] } }, gone, undefined],
  ] as const)('%s', (_label, configured, providerData, connectedIds, expected) => {
    expect(sessionMaxInactiveDays(configured, providerData, connectedIds)).toBe(expected)
  })

  it('counts a session as connected while any one of the accounts it read from is still connected', () => {
    expect(sessionMaxInactiveDays(undefined, { youtube: { accountIds: ['old', 'yt-1'] } }, connected)).toBe(30)
  })

  it('tells sessions the sweep must look at even with auto-delete off', () => {
    expect(hasRuledProviderData(youtube)).toBe(true)
    expect(hasRuledProviderData({ gmail: { accountIds: ['g'] } })).toBe(false)
    expect(hasRuledProviderData(undefined)).toBe(false)
  })
})

describe('withProviderDataRead', () => {
  it('adds an account once, keeping what is there', () => {
    const first = withProviderDataRead(undefined, 'youtube', 'yt-1')
    expect(first).toEqual({ youtube: { accountIds: ['yt-1'] } })
    expect(withProviderDataRead(first!, 'youtube', 'yt-1')).toBeNull()
    expect(withProviderDataRead(first!, 'youtube', 'yt-2')).toEqual({ youtube: { accountIds: ['yt-1', 'yt-2'] } })
    expect(first).toEqual({ youtube: { accountIds: ['yt-1'] } })
  })
})

describe('providerDataDisconnectNotice', () => {
  it('says what deleting a YouTube account does to the sessions that used it', () => {
    expect(providerDataDisconnectNotice('youtube')).toBe(
      "Sessions that used this YouTube account will be deleted after 7 days without activity, as YouTube's policies require.",
    )
  })

  it('has nothing to say for a toolkit without a rule, or none', () => {
    expect(providerDataDisconnectNotice('github')).toBeUndefined()
    expect(providerDataDisconnectNotice(undefined)).toBeUndefined()
  })
})
