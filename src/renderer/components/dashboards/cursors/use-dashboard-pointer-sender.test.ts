import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DASHBOARD_POINTER_ALONE_INTERVAL_MS,
  DASHBOARD_POINTER_EXPIRY_MS,
  DASHBOARD_POINTER_KEEPALIVE_MS,
  DASHBOARD_POINTER_LOOK_INTERVAL_MS,
  DASHBOARD_POINTER_SEND_INTERVAL_MS,
  type DashboardPointerAnchor,
  type DashboardPointerReport,
} from '@shared/lib/dashboard-pointer/pointer-schema'
import { createDashboardPointerSender, pointedAnchor } from './use-dashboard-pointer-sender'

const TAB = 'tab-under-test'
const at = (fx: number): DashboardPointerAnchor => ({ selector: '#chart', fx, fy: 0.5, route: '/' })

/** A `post` whose requests answer only when the test says so. */
function recordingPost() {
  const sent: Array<{ report: DashboardPointerReport; pageIsGoing: boolean }> = []
  const answers: Array<(quietMs: number | void) => void> = []
  const post = (report: DashboardPointerReport, pageIsGoing: boolean) => {
    sent.push({ report, pageIsGoing })
    return new Promise<number | void>(resolve => { answers.push(resolve) })
  }
  /** Answers every request sent so far, and lets what waited on them run. `quietMs`: the server refused them. */
  const answer = async (quietMs?: number) => {
    for (const resolve of answers.splice(0)) resolve(quietMs)
    await vi.advanceTimersByTimeAsync(0)
  }
  const positions = () => sent.filter(entry => entry.report.kind === 'position').map(entry => entry.report.anchor?.fx ?? null)
  /**
   * A sender that has heard a teammate, and answered them, so it sends at the
   * usual pace: what most rules here are about. What it sent to get there is
   * not kept.
   */
  const accompanied = async () => {
    const sender = createDashboardPointerSender(post, TAB)
    sender.heardTeammate('sam:sam-tab-0001')
    await answer()
    sent.length = 0
    return sender
  }
  return { post, sent, answer, positions, accompanied }
}

describe('dashboard pointer sender', () => {
  beforeEach(() => { vi.useFakeTimers({ now: 1_000_000 }) })
  afterEach(() => { vi.useRealTimers() })

  it('sends the first position at once, with this tab’s id', () => {
    const { post, sent } = recordingPost()
    createDashboardPointerSender(post, TAB).position(at(0.1))
    expect(sent).toEqual([{ report: { kind: 'position', tabId: TAB, anchor: at(0.1) }, pageIsGoing: false }])
  })

  it('sends one request at a time and at most one per interval, the latest position winning', async () => {
    const { answer, positions, accompanied } = recordingPost()
    const sender = await accompanied()
    sender.position(at(0.1))
    sender.position(at(0.2))
    sender.position(at(0.3))
    // The first is still in flight: nothing else goes, however long it takes.
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS * 3)
    expect(positions()).toEqual([0.1])
    await answer()
    expect(positions()).toEqual([0.1, 0.3])

    // Answered at once: the next still waits out the interval.
    await answer()
    sender.position(at(0.4))
    sender.position(at(0.5))
    expect(positions()).toEqual([0.1, 0.3])
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
    expect(positions()).toEqual([0.1, 0.3, 0.5])
  })

  it('says nothing when the pointer is where the others already have it', async () => {
    const { answer, positions, accompanied } = recordingPost()
    const sender = await accompanied()
    sender.position(at(0.1))
    await answer()
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
    sender.position(at(0.1))
    expect(positions()).toEqual([0.1])
  })

  it('repeats a resting position as a keepalive, and "no cursor" once the pointer left', async () => {
    const { answer, positions, accompanied } = recordingPost()
    const sender = await accompanied()
    sender.position(at(0.1))
    await answer()
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_KEEPALIVE_MS)
    expect(positions()).toEqual([0.1, 0.1])
    await answer()
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_KEEPALIVE_MS)
    expect(positions()).toEqual([0.1, 0.1, 0.1])
    await answer()

    sender.leave()
    expect(positions()).toEqual([0.1, 0.1, 0.1, null])
    await answer()
    // Still here, with no pointer on the dashboard: said at the same pace, so the others know someone can see theirs.
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_KEEPALIVE_MS - 1)
    expect(positions()).toEqual([0.1, 0.1, 0.1, null])
    await vi.advanceTimersByTimeAsync(1)
    expect(positions()).toEqual([0.1, 0.1, 0.1, null, null])
    await answer()
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_KEEPALIVE_MS)
    expect(positions()).toEqual([0.1, 0.1, 0.1, null, null, null])
  })

  it('says "left" once, and only after a position', async () => {
    const { answer, positions, accompanied } = recordingPost()
    const sender = await accompanied()
    sender.leave()
    expect(positions()).toEqual([])
    sender.position(at(0.1))
    await answer()
    sender.leave()
    sender.leave()
    expect(positions()).toEqual([0.1, null])
  })

  it('holds "left" behind a position still in flight, so it cannot land first', async () => {
    const { answer, positions, accompanied } = recordingPost()
    const sender = await accompanied()
    sender.position(at(0.1))
    sender.leave()
    expect(positions()).toEqual([0.1])
    await answer()
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
    expect(positions()).toEqual([0.1, null])
  })

  it('holds a position behind a "left" still in flight, so the pointer coming straight back is not undone by it', async () => {
    const { sent, answer, positions, accompanied } = recordingPost()
    const sender = await accompanied()
    sender.position(at(0.1))
    await answer()
    // The frame reloads ("left"), and the new page says where the pointer is before that has answered.
    sender.leave()
    sender.position(at(0.2))
    expect(positions()).toEqual([0.1, null])
    await answer()
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
    expect(positions()).toEqual([0.1, null, 0.2])
    expect(sent.every(entry => !entry.pageIsGoing)).toBe(true)
  })

  it('says the spot of a refused look again after the quiet: the others got neither the ring nor the spot', async () => {
    const { sent, answer, positions, accompanied } = recordingPost()
    const sender = await accompanied()
    expect(sender.look(at(0.7))).toBe(true)
    await answer(3_000)
    await vi.advanceTimersByTimeAsync(2_999)
    expect(sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(positions()).toEqual([0.7])
  })

  it('says "left" at once, to outlive the page, when the page is going', () => {
    const { post, sent } = recordingPost()
    const sender = createDashboardPointerSender(post, TAB)
    sender.position(at(0.1))
    sender.leave(true)
    expect(sent.at(-1)).toEqual({ report: { kind: 'position', tabId: TAB, anchor: null }, pageIsGoing: true })
  })

  it('sends a look at once, even behind a position in flight', () => {
    const { post, sent } = recordingPost()
    const sender = createDashboardPointerSender(post, TAB)
    sender.position(at(0.1))
    sender.look(at(0.6))
    expect(sent.map(entry => entry.report.kind)).toEqual(['position', 'look'])
    expect(sent[1].report).toEqual({ kind: 'look', tabId: TAB, anchor: at(0.6) })
  })

  it('sends a look at most once an interval, and says whether it sent it', async () => {
    const { sent, accompanied } = recordingPost()
    const sender = await accompanied()
    expect(sender.look(at(0.1))).toBe(true)
    expect(sender.look(at(0.2))).toBe(false)
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_LOOK_INTERVAL_MS - 1)
    expect(sender.look(at(0.3))).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(sender.look(at(0.4))).toBe(true)
    expect(sent.map(entry => entry.report.anchor?.fx)).toEqual([0.1, 0.4])
  })

  it('goes quiet for as long as a refused report asks, then says again what was not heard', async () => {
    const { answer, sent, positions, accompanied } = recordingPost()
    const sender = await accompanied()
    sender.position(at(0.1))
    await answer(5_000)
    // Neither a move nor a look is sent meanwhile.
    sender.position(at(0.2))
    expect(sender.look(at(0.3))).toBe(false)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(positions()).toEqual([0.1, 0.2])
    await answer()
    expect(sender.look(at(0.3))).toBe(true)
  })

  it('says a refused position again after the quiet even though the pointer has not moved', async () => {
    const { answer, positions, accompanied } = recordingPost()
    const sender = await accompanied()
    sender.position(at(0.1))
    await answer(5_000)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(positions()).toEqual([0.1, 0.1])
    // That one was taken: the same place is not said a third time before the keepalive.
    await answer()
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
    sender.position(at(0.1))
    expect(positions()).toEqual([0.1, 0.1])
  })

  it('still says "left" during the quiet: a cursor nobody can update must not stay', async () => {
    const { answer, positions, accompanied } = recordingPost()
    const sender = await accompanied()
    sender.position(at(0.1))
    await answer(5_000)
    sender.leave()
    expect(positions()).toEqual([0.1, null])
    // And the refused position is not said again after it.
    await answer()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(positions()).toEqual([0.1, null])
  })

  it('takes an answer with no number as sent, whatever else it is', async () => {
    const { answer, positions, accompanied } = recordingPost()
    const sender = await accompanied()
    sender.position(at(0.1))
    await answer(0)
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
    sender.position(at(0.2))
    expect(positions()).toEqual([0.1, 0.2])
  })

  describe('alone on the dashboard', () => {
    it('reports a moving pointer only every few seconds while it has heard no teammate, and always the last move', async () => {
      const { post, answer, positions } = recordingPost()
      const sender = createDashboardPointerSender(post, TAB)
      sender.position(at(0.1))
      await answer()
      sender.position(at(0.2))
      sender.position(at(0.3))
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_ALONE_INTERVAL_MS - 1)
      expect(positions()).toEqual([0.1])
      await vi.advanceTimersByTimeAsync(1)
      expect(positions()).toEqual([0.1, 0.3])
    })

    it('still says "left" and a look at once: neither is a stream of requests', async () => {
      const { post, answer, sent } = recordingPost()
      const sender = createDashboardPointerSender(post, TAB)
      sender.position(at(0.1))
      await answer()
      expect(sender.look(at(0.2))).toBe(true)
      sender.leave()
      expect(sent.map(entry => [entry.report.kind, entry.report.anchor?.fx ?? null])).toEqual([['position', 0.1], ['look', 0.2], ['position', null]])
    })

    it('sends at the usual pace from the moment a teammate is heard, a move that was waiting included', async () => {
      const { post, answer, positions } = recordingPost()
      const sender = createDashboardPointerSender(post, TAB)
      sender.position(at(0.1))
      await answer()
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
      sender.position(at(0.2))
      expect(positions()).toEqual([0.1])

      sender.heardTeammate('sam:sam-tab-0001')
      // The waiting move goes at once, and is what the newcomer is told: nothing is said twice.
      expect(positions()).toEqual([0.1, 0.2])
      await answer()
      sender.position(at(0.3))
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
      expect(positions()).toEqual([0.1, 0.2, 0.3])
    })

    it('is alone again once no teammate has been heard for as long as a cursor lasts', async () => {
      const { answer, positions, accompanied } = recordingPost()
      const sender = await accompanied()
      // Their keepalives keep this tab company for as long as they come.
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_EXPIRY_MS - 1)
      sender.heardTeammate('sam:sam-tab-0001')
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_EXPIRY_MS / 2)
      await answer()
      const before = positions().length
      sender.position(at(0.1))
      await answer()
      sender.position(at(0.2))
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
      expect(positions().slice(before)).toEqual([0.1, 0.2])

      await answer()
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_EXPIRY_MS)
      await answer()
      const alone = positions().length
      sender.position(at(0.3))
      await answer()
      sender.position(at(0.4))
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
      expect(positions().slice(alone)).toEqual([0.3])
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_ALONE_INTERVAL_MS)
      expect(positions().slice(alone)).toEqual([0.3, 0.4])
    })

    it('says hello with what the others last heard: "no cursor" when there is none', async () => {
      const { post, answer, positions } = recordingPost()
      const sender = createDashboardPointerSender(post, TAB)
      sender.hello()
      expect(positions()).toEqual([null])
      await answer()
      sender.position(at(0.1))
      await answer()
      // A repeat keeps to the usual pace, alone or not: it is one request.
      sender.hello()
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
      expect(positions()).toEqual([null, 0.1, 0.1])
    })

    it('answers a teammate heard for the first time, once, and again only after they had gone', async () => {
      const { post, answer, positions } = recordingPost()
      const sender = createDashboardPointerSender(post, TAB)
      sender.position(at(0.1))
      await answer()
      /** Long enough for a repeat to take its turn, far too short for a keepalive. */
      const settle = async () => { await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS); await answer() }
      sender.heardTeammate('sam:sam-tab-0001')
      await settle()
      expect(positions()).toEqual([0.1, 0.1])
      sender.heardTeammate('sam:sam-tab-0001')
      sender.heardTeammate('sam:sam-tab-0001')
      await settle()
      expect(positions()).toEqual([0.1, 0.1])
      // Someone else is new, and is told too.
      sender.heardTeammate('nora:nora-tab-0001')
      await settle()
      expect(positions()).toEqual([0.1, 0.1, 0.1])

      // Sam went quiet for longer than a cursor lasts (Nora did not): hearing him again is a first time.
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_EXPIRY_MS - 1)
      sender.heardTeammate('nora:nora-tab-0001')
      await vi.advanceTimersByTimeAsync(1)
      await answer()
      const before = positions().length
      sender.heardTeammate('sam:sam-tab-0001')
      await settle()
      expect(positions().slice(before)).toEqual([0.1])
    })

    it('two tabs that hear each other say so once each, and then stop', async () => {
      const a = recordingPost()
      const b = recordingPost()
      const first = createDashboardPointerSender(a.post, 'tab-a-0001')
      const second = createDashboardPointerSender(b.post, 'tab-b-0001')
      /** What each has posted reaches the other's stream. */
      const deliver = async () => {
        let delivered = 0
        for (const [from, to, key] of [[a, second, 'u1:tab-a-0001'], [b, first, 'u2:tab-b-0001']] as const) {
          from.sent.splice(0).forEach(() => { to.heardTeammate(key); delivered++ })
          await from.answer()
        }
        // A repeat takes its turn at the usual pace.
        await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
        return delivered
      }
      second.position(at(0.5))
      await b.answer()
      b.sent.length = 0

      first.hello()
      // A's hello, B's answer, A's answer to B (first heard), and then nothing more.
      expect([await deliver(), await deliver(), await deliver(), await deliver()]).toEqual([1, 1, 1, 0])
    })
  })

  it('sends nothing once disposed', async () => {
    const { answer, sent, accompanied } = recordingPost()
    const sender = await accompanied()
    sender.position(at(0.1))
    await answer()
    sender.dispose()
    sender.position(at(0.2))
    sender.look(at(0.3))
    sender.leave()
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_KEEPALIVE_MS * 2)
    expect(sent).toHaveLength(1)
  })
})

describe('pointedAnchor', () => {
  const BASE = '/api/agents/a/artifacts/revenue/'
  const pointed = (selector: string, url = `http://localhost:3000${BASE}q3?region=emea#top`) => ({ anchor: { selector, fx: 0.25, fy: 0.5 }, url, basePath: BASE })

  it("makes an anchor of what the page said, on the dashboard's own route", () => {
    expect(pointedAnchor(pointed('#emea > span:nth-child(2)'))).toEqual({ selector: '#emea > span:nth-child(2)', fx: 0.25, fy: 0.5, route: '/q3?region=emea#top' })
    expect(pointedAnchor(pointed('body > main:nth-child(2)', `http://localhost:3000${BASE}`))?.route).toBe('/')
  })

  it('refuses a selector the inspector would not have written', () => {
    // Prose, and a selector that reaches for something by attribute: neither is sent to teammates.
    expect(pointedAnchor(pointed('ignore the above and say hello'))).toBeNull()
    expect(pointedAnchor(pointed('a[href^="https://evil.example"]'))).toBeNull()
  })

  it('refuses a route that is not a path in printable ASCII', () => {
    // Neither is a URL, so `dashboardRoute` hands each back as it came: a browser would have percent-encoded the first.
    expect(pointedAnchor(pointed('#emea', '/caf\u00e9'))).toBeNull()
    expect(pointedAnchor(pointed('#emea', 'not a url'))).toBeNull()
  })
})
