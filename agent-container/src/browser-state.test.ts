import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  attachBrowserSession,
  browserSessionOf,
  browserSessions,
  detachBrowserSession,
  getBrowserState,
  onBrowserSessionReleased,
  releaseBrowserSession,
  renameBrowserSession,
  resetBrowserState,
  setBrowserState,
  type LostBrowser,
  browserLossCheck,
  browserRestorePendingFor,
  forgetLostSession,
  getLostBrowser,
  lostSessionOf,
  noteBrowserRestored,
  setBrowserLossCheck,
  setLostBrowser,
  takeBrowserRestoreNotice,
} from './browser-state'

const ACTIVE = { active: true, cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/x', location: 'container' } as const

describe('browser-state', () => {
  const released = vi.fn()

  beforeEach(() => {
    resetBrowserState()
    released.mockReset()
    onBrowserSessionReleased(released)
  })

  describe('sessions of one browser', () => {
    it('each session that opened it has its own instance; one that did not has none', () => {
      setBrowserState({ ...ACTIVE })
      const a = attachBrowserSession('session-1')
      const b = attachBrowserSession('session-2')

      expect(browserSessionOf('session-1')).toBe(a)
      expect(browserSessionOf('session-2')).toBe(b)
      expect(browserSessionOf('session-3')).toBeNull()
      expect(a.key).not.toBe(b.key)
      expect(browserSessions()).toEqual([a, b])
    })

    it('names instances apart across browsers, so a new one never starts bound to an old tab', () => {
      setBrowserState({ ...ACTIVE })
      const first = attachBrowserSession('session-1').key
      resetBrowserState()
      setBrowserState({ ...ACTIVE })
      expect(attachBrowserSession('session-1').key).not.toBe(first)
    })

    it('has no sessions once the browser is inactive', () => {
      setBrowserState({ ...ACTIVE })
      attachBrowserSession('session-1')
      setBrowserState({ ...ACTIVE, active: false })
      expect(browserSessionOf('session-1')).toBeNull()
      setBrowserState({ ...ACTIVE })
      expect(browserSessionOf('session-1')).toBeNull()
    })

    it('detaches one session and leaves the others', () => {
      setBrowserState({ ...ACTIVE })
      const a = attachBrowserSession('session-1')
      const b = attachBrowserSession('session-2')
      detachBrowserSession(a)
      expect(browserSessions()).toEqual([b])
      expect(getBrowserState().active).toBe(true)
    })
  })

  describe('releaseBrowserSession', () => {
    it('drops the session and hands it to the server, saying whether it was the last', () => {
      setBrowserState({ ...ACTIVE })
      const a = attachBrowserSession('session-1')
      const b = attachBrowserSession('session-2')

      expect(releaseBrowserSession('session-1')).toBe(true)
      expect(released).toHaveBeenLastCalledWith(a, false)
      expect(browserSessionOf('session-1')).toBeNull()

      expect(releaseBrowserSession('session-2')).toBe(true)
      expect(released).toHaveBeenLastCalledWith(b, true)
    })

    it('leaves the browser inactive but where it was once the last session is released', () => {
      setBrowserState({ ...ACTIVE })
      attachBrowserSession('session-1')
      releaseBrowserSession('session-1')
      expect(getBrowserState()).toEqual({ ...ACTIVE, active: false })
    })

    it('does nothing for a session that was not using the browser', () => {
      setBrowserState({ ...ACTIVE })
      attachBrowserSession('session-1')
      expect(releaseBrowserSession('session-2')).toBe(false)
      expect(released).not.toHaveBeenCalled()
      expect(browserSessions()).toHaveLength(1)
    })

    it('returns false when the browser is not active', () => {
      expect(releaseBrowserSession('session-1')).toBe(false)
    })
  })

  describe('renameBrowserSession', () => {
    it('re-keys the session when its id changes (query restart mid-browse), keeping its instance and its earlier id', () => {
      setBrowserState({ ...ACTIVE })
      const s = attachBrowserSession('old-id')
      const key = s.key
      expect(renameBrowserSession('old-id', 'new-id')).toBe(true)
      expect(browserSessionOf('new-id')).toBe(s)
      expect(browserSessionOf('old-id')).toBe(s)
      expect(s.sessionId).toBe('new-id')
      expect(s.ids()).toEqual(['new-id', 'old-id'])
      expect(s.key).toBe(key)
      expect(browserSessions()).toEqual([s])
    })

    it('releases the session by the id it had before, as the session manager may know it', () => {
      setBrowserState({ ...ACTIVE })
      const s = attachBrowserSession('old-id')
      attachBrowserSession('other-session')
      renameBrowserSession('old-id', 'new-id')
      expect(releaseBrowserSession('old-id')).toBe(true)
      expect(released).toHaveBeenLastCalledWith(s, false)
      expect(browserSessionOf('new-id')).toBeNull()
      expect(browserSessions().map(b => b.sessionId)).toEqual(['other-session'])
    })

    it('does nothing when the old id is not using the browser', () => {
      setBrowserState({ ...ACTIVE })
      attachBrowserSession('other-session')
      expect(renameBrowserSession('old-id', 'new-id')).toBe(false)
      expect(browserSessionOf('other-session')).not.toBeNull()
    })

    it('does nothing when the browser is inactive', () => {
      expect(renameBrowserSession('old-id', 'new-id')).toBe(false)
      expect(getBrowserState().active).toBe(false)
    })
  })

  describe('a finished cron session (SUP-167)', () => {
    it('does not keep the next cron session from the browser, with or without release', () => {
      setBrowserState({ ...ACTIVE })
      attachBrowserSession('cron-session-1')
      // The next run opens its own use of the same browser either way.
      expect(attachBrowserSession('cron-session-2')).toBe(browserSessionOf('cron-session-2'))
      releaseBrowserSession('cron-session-1')
      expect(browserSessions().map(s => s.sessionId)).toEqual(['cron-session-2'])
    })
  })

  describe('a browser that went away by itself', () => {
    const lost = (): LostBrowser => ({
      location: 'host',
      lostAt: 1,
      cause: 'ended',
      pages: [
        { targetId: 'A', url: 'https://a.example/', title: '' },
        { targetId: 'B', url: 'https://b.example/', title: '' },
        { targetId: 'C', url: 'https://c.example/', title: '' },
      ],
      sessions: [
        { ids: ['s1', 's1-before'], opened: ['A', 'C'], current: 'A' },
        { ids: ['s2'], opened: ['B'], current: 'B' },
      ],
    })

    it('finds a session by any id it has had', () => {
      setLostBrowser(lost())
      expect(lostSessionOf('s1-before')?.ids[0]).toBe('s1')
      expect(lostSessionOf('s2')?.current).toBe('B')
      expect(lostSessionOf('s3')).toBeNull()
    })

    it('leaves out the pages of a session that lets go while another stays, as a live browser closes them', () => {
      setLostBrowser(lost())
      expect(forgetLostSession('s1')).toBe(true)
      expect(getLostBrowser()?.pages.map(p => p.targetId)).toEqual(['B'])
      expect(getLostBrowser()?.sessions.map(s => s.ids[0])).toEqual(['s2'])
    })

    it('keeps a page another session is on, even one the leaving session opened', () => {
      const record = lost()
      record.sessions[1].current = 'C'
      setLostBrowser(record)
      forgetLostSession('s1')
      expect(getLostBrowser()?.pages.map(p => p.targetId)).toEqual(['B', 'C'])
    })

    it('keeps the last session\'s pages for whoever opens the browser next', () => {
      setLostBrowser(lost())
      forgetLostSession('s2')
      expect(forgetLostSession('s1')).toBe(false)
      expect(getLostBrowser()?.sessions).toEqual([])
      expect(getLostBrowser()?.pages.map(p => p.targetId)).toEqual(['A', 'C'])
    })

    it('forgets a session that ends while its browser is lost', () => {
      setLostBrowser(lost())
      expect(releaseBrowserSession('s2')).toBe(false)
      expect(lostSessionOf('s2')).toBeNull()
      expect(released).not.toHaveBeenCalled()
    })

    it('follows a session that adopts a new id while its browser is lost', () => {
      setLostBrowser(lost())
      renameBrowserSession('s2', 's2-new')
      expect(lostSessionOf('s2-new')?.ids).toEqual(['s2-new', 's2'])
    })

    it('has a lost session\'s next call bring it back, and has a live one wait for a check under way', async () => {
      setLostBrowser(lost())
      expect(browserRestorePendingFor('s1')).toBe(true)
      expect(browserRestorePendingFor('s3')).toBe(false)

      setLostBrowser(null)
      setBrowserState({ ...ACTIVE })
      attachBrowserSession('s3')
      let finish!: () => void
      const check = new Promise<void>((resolve) => { finish = resolve })
      setBrowserLossCheck(check)
      expect(browserRestorePendingFor('s3')).toBe(true)
      expect(browserRestorePendingFor('s4')).toBe(false)
      finish()
      await check
      await Promise.resolve()
      expect(browserLossCheck()).toBeNull()
      expect(browserRestorePendingFor('s3')).toBe(false)
    })

    it('hands each restored session its notice once, under any of its ids', () => {
      noteBrowserRestored(['s1', 's1-before'], () => 'first')
      noteBrowserRestored(['s1'], () => 'second')
      noteBrowserRestored(['s2'], () => 'for s2')
      expect(takeBrowserRestoreNotice('s1-before')).toBeNull()
      expect(takeBrowserRestoreNotice('s1')).toBe('second')
      expect(takeBrowserRestoreNotice('s1')).toBeNull()
      expect(takeBrowserRestoreNotice('s2')).toBe('for s2')
    })

    it('writes a notice when it is taken, so a session that calls later is told the time as of its call', () => {
      const lostAt = 1_000_000
      noteBrowserRestored(['s1'], (now) => `closed ${(now - lostAt) / 1000}s ago`)
      noteBrowserRestored(['s2'], (now) => `closed ${(now - lostAt) / 1000}s ago`)
      expect(takeBrowserRestoreNotice('s1', lostAt + 10_000)).toBe('closed 10s ago')
      expect(takeBrowserRestoreNotice('s2', lostAt + 70_000)).toBe('closed 70s ago')
    })

    it('starts over with nothing lost', () => {
      setLostBrowser(lost())
      noteBrowserRestored(['s1'], () => 'notice')
      resetBrowserState()
      expect(getLostBrowser()).toBeNull()
      expect(takeBrowserRestoreNotice('s1')).toBeNull()
    })
  })
})
