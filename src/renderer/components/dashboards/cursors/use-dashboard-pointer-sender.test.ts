import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DASHBOARD_POINTER_ALONE_INTERVAL_MS,
  DASHBOARD_POINTER_ANSWER_INTERVAL_MS,
  DASHBOARD_POINTER_EXPIRY_MS,
  DASHBOARD_POINTER_KEEPALIVE_MS,
  DASHBOARD_POINTER_LOOK_INTERVAL_MS,
  DASHBOARD_POINTER_RATE_LIMIT,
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
  /** A sender that has heard a teammate, so it sends at the usual pace: what most rules here are about. */
  const accompanied = async () => {
    const sender = createDashboardPointerSender(post, TAB)
    sender.heardTeammate()
    await answer()
    sent.length = 0
    return sender
  }
  /** Only the positions that say hello, as `[fx, hello]`. */
  const reports = () => sent.filter(entry => entry.report.kind === 'position').map(entry => [entry.report.anchor?.fx ?? null, entry.report.kind === 'position' && entry.report.hello === true])
  /** Lets `ms` pass with every request answered as it goes, so nothing is left in flight. */
  const pass = async (ms: number) => {
    await answer()
    await vi.advanceTimersByTimeAsync(ms)
    await answer()
    await answer()
  }
  return { post, sent, answer, positions, reports, pass, accompanied }
}

describe('dashboard pointer sender', () => {
  it('keeps the fast pace past expiry while a viewer watches without moving', async () => {
    const moves = vi.fn().mockResolvedValue(undefined)
    const mover = createDashboardPointerSender(moves, TAB)
    const viewer = createDashboardPointerSender(async () => { mover.heardTeammate() }, 'viewer-tab')
    viewer.hello()
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_EXPIRY_MS + 1)
    mover.position(at(0.1))
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
    mover.position(at(0.2))
    expect(moves).toHaveBeenCalledTimes(2)
    viewer.dispose()
    mover.dispose()
  })

  it('stays under the server limit across repeated frame crossings and clears the last arrow', async () => {
    const { accompanied, sent, answer } = recordingPost()
    const sender = await accompanied()
    for (let i = 0; i < 200; i++) {
      if (i % 2 === 0) sender.position(at(i / 200))
      else sender.leave()
      await answer()
      await vi.advanceTimersByTimeAsync(50)
    }
    expect(sent.length).toBeLessThanOrEqual(DASHBOARD_POINTER_RATE_LIMIT)
    await answer()
    await vi.advanceTimersByTimeAsync(300)
    expect(sent.at(-1)?.report.anchor).toBeNull()
  })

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

  it('sends a look at once when nothing is in flight, and at its turn behind a request that is', async () => {
    const { post, sent, answer } = recordingPost()
    const sender = createDashboardPointerSender(post, TAB)
    sender.heardTeammate()
    expect(sender.look(at(0.6))).toBe(true)
    expect(sent.map(entry => entry.report)).toEqual([{ kind: 'look', tabId: TAB, anchor: at(0.6) }])
    await answer()

    // Behind a position still on its way: one request at a time.
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_LOOK_INTERVAL_MS)
    sender.position(at(0.1))
    expect(sender.look(at(0.7))).toBe(true)
    expect(sent.map(entry => entry.report.kind)).toEqual(['look', 'position'])
    await answer()
    expect(sent.map(entry => [entry.report.kind, entry.report.anchor?.fx ?? null])).toEqual([['look', 0.6], ['position', 0.1], ['look', 0.7]])
  })

  it('sends a look, the "left" after it and the position after that in the order they happened', async () => {
    const { post, sent, answer } = recordingPost()
    const sender = createDashboardPointerSender(post, TAB)
    sender.position(at(0.1))
    // All three while the first request is in flight: a look that landed after its "left" would put the arrow back.
    sender.position(at(0.15))
    expect(sender.look(at(0.2))).toBe(true)
    sender.leave()
    await answer()
    await answer()
    await answer()
    // The move from before the look is older than it and is not sent after it.
    expect(sent.map(entry => [entry.report.kind, entry.report.anchor?.fx ?? null])).toEqual([['position', 0.1], ['look', 0.2], ['position', null]])
    // The keepalive now repeats "no cursor", not the look's spot.
    sent.length = 0
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_KEEPALIVE_MS)
    expect(sent.map(entry => entry.report.anchor)).toEqual([null])
  })

  it('drops a look that was waiting when the position before it is refused, and does not let the older spot overwrite it later', async () => {
    const { post, sent, answer } = recordingPost()
    const sender = createDashboardPointerSender(post, TAB)
    sender.heardTeammate()
    sender.position(at(0.1))
    expect(sender.look(at(0.2))).toBe(true)
    // The server refuses the position: nothing but "left" goes during the quiet, the look included.
    await answer(3_000)
    await vi.advanceTimersByTimeAsync(2_999)
    expect(sent.map(entry => entry.report.kind)).toEqual(['position'])
    // After it, what was not heard is said once, and nothing older follows it.
    await vi.advanceTimersByTimeAsync(1)
    await answer()
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS * 3)
    expect(sent.map(entry => [entry.report.kind, entry.report.anchor?.fx ?? null])).toEqual([['position', 0.1], ['position', 0.1]])
  })

  it('repeats the spot of a look, not the one before it, when a repeat was asked for while the look waited', async () => {
    const { post, sent, answer } = recordingPost()
    const sender = createDashboardPointerSender(post, TAB)
    sender.position(at(0.1))
    sender.look(at(0.2))
    // A hello (or a keepalive, or an answer) asked for while both are still to go.
    sender.hello()
    await answer()
    await answer()
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
    expect(sent.map(entry => [entry.report.kind, entry.report.anchor?.fx ?? null])).toEqual([['position', 0.1], ['look', 0.2], ['position', 0.2]])
  })

  it('does not send a "left" that was waiting from before a look: the pointer is there now', async () => {
    const { post, sent, answer } = recordingPost()
    const sender = createDashboardPointerSender(post, TAB)
    sender.position(at(0.1))
    sender.leave()
    expect(sender.look(at(0.2))).toBe(true)
    await answer()
    await answer()
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS * 3)
    expect(sent.map(entry => [entry.report.kind, entry.report.anchor?.fx ?? null])).toEqual([['position', 0.1], ['look', 0.2]])
  })

  it('sends a look at once past a move that is waiting out the slow pace, and not that older move after it', async () => {
    const { post, sent, answer } = recordingPost()
    const sender = createDashboardPointerSender(post, TAB)
    sender.position(at(0.1))
    await answer()
    sender.position(at(0.15))
    expect(sender.look(at(0.2))).toBe(true)
    await answer()
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_ALONE_INTERVAL_MS * 2)
    expect(sent.filter(entry => entry.report.anchor !== null).map(entry => [entry.report.kind, entry.report.anchor?.fx])).toEqual([['position', 0.1], ['look', 0.2]])
  })

  it('keeps a look that is waiting when a newer position arrives, and sends the position after it', async () => {
    const { post, sent, answer } = recordingPost()
    const sender = createDashboardPointerSender(post, TAB)
    sender.heardTeammate()
    sender.position(at(0.1))
    sender.look(at(0.2))
    sender.position(at(0.3))
    await answer()
    await answer()
    await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
    expect(sent.map(entry => [entry.report.kind, entry.report.anchor?.fx ?? null])).toEqual([['position', 0.1], ['look', 0.2], ['position', 0.3]])
  })

  it('sends a look at most once an interval, and says whether it sent it', async () => {
    const { sent, answer, accompanied } = recordingPost()
    const sender = await accompanied()
    expect(sender.look(at(0.1))).toBe(true)
    expect(sender.look(at(0.2))).toBe(false)
    await answer()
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
      // The look at once; "left" the moment the look has answered, with no interval between them.
      expect(sent.map(entry => [entry.report.kind, entry.report.anchor?.fx ?? null])).toEqual([['position', 0.1], ['look', 0.2]])
      await answer()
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

      sender.heardTeammate()
      // The waiting move goes at once, and is what the newcomer is told: nothing is said twice.
      expect(positions()).toEqual([0.1, 0.2])
      await answer()
      sender.position(at(0.3))
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
      expect(positions()).toEqual([0.1, 0.2, 0.3])
    })

    it('is alone again once no teammate has been heard for as long as a cursor lasts, however many came and went', async () => {
      const { post, positions, pass } = recordingPost()
      const sender = createDashboardPointerSender(post, TAB)
      const moves = () => positions().filter(fx => fx !== null)
      /** Two moves a send interval apart: both go at the usual pace, only the first when alone. */
      const twoMoves = async (first: number) => {
        // Clear of the last keepalive, which counts toward the slow pace as any report does.
        await pass(DASHBOARD_POINTER_ALONE_INTERVAL_MS)
        const before = moves().length
        sender.position(at(first))
        await pass(DASHBOARD_POINTER_SEND_INTERVAL_MS)
        sender.position(at(first + 0.01))
        await pass(DASHBOARD_POINTER_SEND_INTERVAL_MS)
        return moves().slice(before)
      }
      sender.heardTeammate()
      await pass(DASHBOARD_POINTER_EXPIRY_MS / 2)
      sender.heardTeammate()
      await pass(DASHBOARD_POINTER_EXPIRY_MS / 2 - 1_000)
      // Sam is heard again just before he would have run out: he is now the one heard last.
      sender.heardTeammate()
      // Nora runs out; Sam, heard after her, has not.
      await pass(DASHBOARD_POINTER_EXPIRY_MS / 2 + 5_000)
      expect(await twoMoves(0.1)).toEqual([0.1, 0.11])

      await pass(DASHBOARD_POINTER_EXPIRY_MS)
      expect(await twoMoves(0.3)).toEqual([0.3])
    })

    it('does not make a hello wait out the slow pace: the move that is waiting carries it, at the usual interval', async () => {
      const { post, answer, reports } = recordingPost()
      const sender = createDashboardPointerSender(post, TAB)
      sender.position(at(0.1))
      await answer()
      // Alone, with the pointer moving: the next move is seconds away.
      sender.position(at(0.2))
      // The stream opens. Until the others answer, their cursors are missing here and this one jumps for them.
      sender.hello()
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
      expect(reports()).toEqual([[0.1, false], [0.2, true]])
      // Still alone after it: the slow pace again.
      await answer()
      sender.position(at(0.3))
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_ALONE_INTERVAL_MS - DASHBOARD_POINTER_SEND_INTERVAL_MS - 1)
      expect(reports()).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS + 1)
      expect(reports().at(-1)).toEqual([0.3, false])
    })
  })

  describe('hello and its answers', () => {
    it('says hello with what the others last heard, "no cursor" when there is none, marked as a hello', async () => {
      const { post, answer, reports } = recordingPost()
      const sender = createDashboardPointerSender(post, TAB)
      sender.hello()
      expect(reports()).toEqual([[null, true]])
      await answer()
      // Alone, the move after it keeps the slow pace: the hello was a report like any other.
      sender.position(at(0.1))
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_ALONE_INTERVAL_MS)
      await answer()
      // A repeat keeps to the usual pace, alone or not: it is one request.
      sender.hello()
      expect(reports()).toEqual([[null, true], [0.1, false]])
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
      expect(reports()).toEqual([[null, true], [0.1, false], [0.1, true]])
    })

    it('puts the hello on a newer move when that is what goes, and once only', async () => {
      const { answer, reports, accompanied } = recordingPost()
      const sender = await accompanied()
      sender.position(at(0.1))
      // In flight: the hello waits, and the pointer moves meanwhile.
      sender.hello()
      sender.position(at(0.2))
      await answer()
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
      await answer()
      sender.position(at(0.3))
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
      expect(reports()).toEqual([[0.1, false], [0.2, true], [0.3, false]])
    })

    it('says hello again after the quiet when the server refused it', async () => {
      const { post, answer, reports } = recordingPost()
      const sender = createDashboardPointerSender(post, TAB)
      sender.position(at(0.1))
      await answer()
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
      sender.hello()
      await answer(3_000)
      // A refused repeat is not retried by itself; the next report, here a move, carries the hello.
      await vi.advanceTimersByTimeAsync(3_000)
      expect(reports()).toEqual([[0.1, false], [0.1, true]])
      sender.position(at(0.2))
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_ALONE_INTERVAL_MS)
      expect(reports()).toEqual([[0.1, false], [0.1, true], [0.2, true]])
    })

    it("answers a teammate's hello with what it last said, not a hello of its own, and nothing for a plain report", async () => {
      const { post, answer, reports } = recordingPost()
      const sender = createDashboardPointerSender(post, TAB)
      sender.heardTeammate()
      sender.heardTeammate()
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_ANSWER_INTERVAL_MS)
      expect(reports()).toEqual([])
      // No pointer on the dashboard: the answer is "no cursor", which tells them someone is here.
      sender.heardTeammate(true)
      expect(reports()).toEqual([[null, false]])
      await answer()
      sender.position(at(0.1))
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_ANSWER_INTERVAL_MS)
      await answer()
      sender.heardTeammate(true)
      expect(reports()).toEqual([[null, false], [0.1, false], [0.1, false]])
    })

    it('answers hellos at most once an interval, a later one at the end of it and not dropped', async () => {
      const { answer, positions, accompanied } = recordingPost()
      const sender = await accompanied()
      sender.position(at(0.1))
      await answer()
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
      sender.heardTeammate(true)
      expect(positions()).toEqual([0.1, 0.1])
      await answer()
      // A member's browser decides how often it says hello, and under which tab ids.
      for (let i = 0; i < 20; i++) sender.heardTeammate(true)
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_ANSWER_INTERVAL_MS - 1)
      expect(positions()).toEqual([0.1, 0.1])
      await vi.advanceTimersByTimeAsync(1)
      expect(positions()).toEqual([0.1, 0.1, 0.1])
      await answer()
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_ANSWER_INTERVAL_MS * 3)
      expect(positions()).toEqual([0.1, 0.1, 0.1])
    })

    it('sends an answer asked for while a request is in flight once that request is done', async () => {
      const { answer, positions, accompanied } = recordingPost()
      const sender = await accompanied()
      sender.position(at(0.1))
      sender.heardTeammate(true)
      expect(positions()).toEqual([0.1])
      await answer()
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
      expect(positions()).toEqual([0.1, 0.1])
    })

    it('two tabs: one says hello, the other answers, and that is all', async () => {
      const a = recordingPost()
      const b = recordingPost()
      const first = createDashboardPointerSender(a.post, 'tab-a-0001')
      const second = createDashboardPointerSender(b.post, 'tab-b-0001')
      /** What each has posted reaches the other's stream. */
      const deliver = async () => {
        let delivered = 0
        for (const [from, to] of [[a, second], [b, first]] as const) {
          for (const { report } of from.sent.splice(0)) {
            to.heardTeammate(report.kind === 'position' && report.hello === true)
            delivered++
          }
          await from.answer()
        }
        // A repeat takes its turn at the usual pace.
        await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)
        return delivered
      }
      second.position(at(0.5))
      await b.answer()
      b.sent.length = 0
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS)

      first.hello()
      // A's hello and B's answer to it (sent at once, so in the same round), and then nothing more.
      expect([await deliver(), await deliver(), await deliver()]).toEqual([2, 0, 0])
    })
  })

  describe('a refused repeat', () => {
    it('is not retried after the quiet: the next keepalive brings it, and "left" does not wait for either', async () => {
      const { post, answer, positions } = recordingPost()
      const sender = createDashboardPointerSender(post, TAB)
      sender.position(at(0.1))
      await answer()
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_KEEPALIVE_MS)
      expect(positions()).toEqual([0.1, 0.1])
      await answer(3_000)
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_KEEPALIVE_MS - 1)
      expect(positions()).toEqual([0.1, 0.1])
      await vi.advanceTimersByTimeAsync(1)
      expect(positions()).toEqual([0.1, 0.1, 0.1])
      // Refused again, and the pointer leaves during the quiet.
      await answer(3_000)
      sender.leave()
      expect(positions()).toEqual([0.1, 0.1, 0.1, null])
    })

    it('holds the next "no cursor" for the quiet when it was the one refused', async () => {
      const { post, answer, positions } = recordingPost()
      const sender = createDashboardPointerSender(post, TAB)
      sender.hello()
      await answer(30_000)
      // The keepalive comes due inside the quiet and waits it out.
      await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_KEEPALIVE_MS + 1_000)
      expect(positions()).toEqual([null])
      await vi.advanceTimersByTimeAsync(30_000 - DASHBOARD_POINTER_KEEPALIVE_MS - 1_000)
      expect(positions()).toEqual([null, null])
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
