import { describe, expect, it, vi } from 'vitest'
import { attachToOpenBrowser, checkBrowserLoss, LOSS_RECHECK_DELAYS_MS, type LossCheck, type WatchedBrowserKind } from './browser-loss-check'

/** A check whose browser answers as scripted: each look's reconnect and verdict in turn. */
function scripted(kind: WatchedBrowserKind, looks: Array<{ reconnects?: boolean; verdict?: 'gone' | 'alive' | 'unknown' }>, overrides: Partial<LossCheck> = {}) {
  let look = -1
  const check: LossCheck & { slept: number[] } = {
    kind,
    slept: [],
    reconnect: vi.fn(async () => {
      look++
      return looks[look]?.reconnects ?? false
    }),
    verdict: vi.fn(async () => looks[look]?.verdict ?? 'unknown'),
    current: () => true,
    close: vi.fn(async () => {}),
    leaveOpen: vi.fn(),
    sleep: async (ms: number) => { check.slept.push(ms) },
    ...overrides,
  }
  return check
}

describe('checkBrowserLoss', () => {
  it('does nothing more when the watch reconnects: it was the socket, not the browser', async () => {
    const check = scripted('cloud', [{ reconnects: true }])
    expect(await checkBrowserLoss(check)).toBe('reconnected')
    expect(check.verdict).not.toHaveBeenCalled()
    expect(check.close).not.toHaveBeenCalled()
  })

  it('closes at once when whoever can tell says the browser is gone, with the cause for its kind', async () => {
    for (const [kind, cause] of [['cloud', 'ended'], ['container', 'exited'], ['host-chrome', 'exited']] as const) {
      const check = scripted(kind, [{ verdict: 'gone' }])
      expect(await checkBrowserLoss(check)).toBe('closed')
      expect(check.close).toHaveBeenCalledWith(cause)
      expect(check.slept).toEqual([])
    }
  })

  it('looks again on its schedule while the browser may still run, and stops at the first answer', async () => {
    const check = scripted('cloud', [{ verdict: 'alive' }, { verdict: 'unknown' }, { reconnects: true }])
    expect(await checkBrowserLoss(check)).toBe('reconnected')
    expect(check.slept).toEqual(LOSS_RECHECK_DELAYS_MS.slice(1, 3))
    expect(check.close).not.toHaveBeenCalled()
  })

  it('takes a cloud or container browser that stays silent for the whole span as gone', async () => {
    for (const kind of ['cloud', 'container'] as const) {
      const check = scripted(kind, [])
      expect(await checkBrowserLoss(check)).toBe('closed')
      expect(check.close).toHaveBeenCalledWith('unreachable')
      expect(check.slept).toEqual(LOSS_RECHECK_DELAYS_MS.slice(1))
    }
  })

  it('leaves Chrome on the host open when it stays silent: only the host saying it exited closes it', async () => {
    const check = scripted('host-chrome', [{ verdict: 'unknown' }, { verdict: 'alive' }, { verdict: 'unknown' }, { verdict: 'unknown' }])
    expect(await checkBrowserLoss(check)).toBe('left-open')
    expect(check.close).not.toHaveBeenCalled()
    expect(check.leaveOpen).toHaveBeenCalledOnce()
  })

  it('stops, closing nothing, once the browser it is about was closed or replaced meanwhile', async () => {
    let current = true
    const check = scripted('cloud', [{ verdict: 'gone' }], {
      current: () => current,
      verdict: vi.fn(async () => {
        current = false
        return 'gone' as const
      }),
    })
    expect(await checkBrowserLoss(check)).toBe('stale')
    expect(check.close).not.toHaveBeenCalled()
  })
})

describe('attachToOpenBrowser', () => {
  /** Steps that record their order; each attach answers as scripted. */
  function steps(attaches: Array<'ok' | Error>, gone: boolean) {
    const order: string[] = []
    let attach = -1
    return {
      order,
      attach: vi.fn(async () => {
        attach++
        order.push('attach')
        const answer = attaches[attach]
        if (answer instanceof Error) throw answer
        return `session-${attach}`
      }),
      settleLoss: vi.fn(async () => { order.push('settle'); return gone }),
      launch: vi.fn(async () => { order.push('launch') }),
    }
  }

  it('attaches to the open browser without checking it when the attach works', async () => {
    const s = steps(['ok'], false)
    expect(await attachToOpenBrowser(s)).toBe('session-0')
    expect(s.order).toEqual(['attach'])
  })

  it('keeps a browser that still answers, and fails with the attach error', async () => {
    const s = steps([new Error('CDP connection failed')], false)
    await expect(attachToOpenBrowser(s)).rejects.toThrow('CDP connection failed')
    expect(s.order).toEqual(['attach', 'settle'])
  })

  it('replaces a browser that went without the watch seeing it, then attaches to the new one', async () => {
    const s = steps([new Error('CDP WebSocket connect failed: HTTP error: 410 Gone'), 'ok'], true)
    expect(await attachToOpenBrowser(s)).toBe('session-1')
    expect(s.order).toEqual(['attach', 'settle', 'launch', 'attach'])
  })

  it('replaces the browser only once: an attach to the new one that fails is the error', async () => {
    const s = steps([new Error('410 Gone'), new Error('new browser failed')], true)
    await expect(attachToOpenBrowser(s)).rejects.toThrow('new browser failed')
    expect(s.order).toEqual(['attach', 'settle', 'launch', 'attach'])
  })
})
