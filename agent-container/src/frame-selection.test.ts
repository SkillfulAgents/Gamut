import { describe, it, expect } from 'vitest'
import { frameTargetOf, nextFramePath, describeFramePath, runFrameBatch, isFrameRef } from './frame-selection'

describe('frameTargetOf', () => {
  it('reads the one target of a frame command, past its options', () => {
    expect(frameTargetOf(['frame', 'iframe[title="Pay"]'])).toBe('iframe[title="Pay"]')
    expect(frameTargetOf(['FRAME', '--', '#pay'])).toBe('#pay')
    // Review of #2261: `--json` was recorded as the target.
    expect(frameTargetOf(['frame', '--json', '#outer'])).toBe('#outer')
    expect(frameTargetOf(['frame', 'main'])).toBe('main')
  })

  it('is null for another command, or a frame command without exactly one target', () => {
    expect(frameTargetOf(['click', '@e1'])).toBeNull()
    expect(frameTargetOf(['frame'])).toBeNull()
    expect(frameTargetOf(['frame', '--json'])).toBeNull()
    expect(frameTargetOf(['frame', '#a', '#b'])).toBeNull()
  })
})

describe('nextFramePath', () => {
  it('goes one frame deeper for a selector, starts again for a ref, and empties for main', () => {
    // As the CLI resolves them (probed on 0.45): a selector inside the
    // selected frame, a ref anywhere on the page.
    expect(nextFramePath([], '#outer')).toEqual(['#outer'])
    expect(nextFramePath(['#outer'], 'iframe.x')).toEqual(['#outer', 'iframe.x'])
    expect(nextFramePath(['#outer', 'iframe.x'], '@e5')).toEqual(['@e5'])
    expect(nextFramePath(['@e5'], 'iframe.y')).toEqual(['@e5', 'iframe.y'])
    expect(nextFramePath(['#outer'], 'main')).toEqual([])
  })

  it('takes refs with or without the @', () => {
    expect(isFrameRef('@e12')).toBe(true)
    expect(isFrameRef('e12')).toBe(true)
    expect(isFrameRef('#e12')).toBe(false)
  })

  it('describes a path outermost first', () => {
    expect(describeFramePath(['#outer', 'iframe.x'])).toBe('#outer › iframe.x')
  })
})

describe('runFrameBatch', () => {
  function runner(fail: string[] = [], out: (cmds: string[]) => string = (cmds) => cmds.map(() => '✓ Done').join('\n\n')) {
    const calls: string[][] = []
    const run = async (args: string[]) => {
      calls.push(args)
      const cmds = args.slice(1).filter(a => !a.startsWith('-'))
      const failed = cmds.some(c => fail.includes(c))
      return { exitCode: failed ? 1 : 0, stdout: out(cmds), ...(failed && { warnings: ['slow page'] }) }
    }
    return { calls, run }
  }

  it('runs each frame command on its own, in order, the others in batches between', async () => {
    const { calls, run } = runner()
    const r = await runFrameBatch([], ['batch', 'get title', 'frame #outer', 'fill #card 4242', 'get value #card', 'frame main', 'get url'], run)
    expect(calls).toEqual([
      ['batch', 'get title'],
      ['batch', 'frame #outer'],
      ['batch', 'fill #card 4242', 'get value #card'],
      ['batch', 'frame main'],
      ['batch', 'get url'],
    ])
    expect(r.path).toEqual([])
    expect(r.result.exitCode).toBe(0)
    expect(r.result.stdout).toBe('✓ Done\n\n✓ Done\n\n✓ Done\n\n✓ Done\n\n✓ Done\n\n✓ Done')
  })

  it('keeps a selection that ran when a later command fails', async () => {
    // Review of #2261: `batch "frame #outer" "get text #missing"` left the CLI
    // in #outer and the harness on the top frame.
    const { run } = runner(['get text #missing'])
    const r = await runFrameBatch([], ['batch', 'frame #outer', 'get text #missing'], run)
    expect(r.path).toEqual(['#outer'])
    expect(r.result.exitCode).toBe(1)
    expect(r.result.warnings).toEqual(['slow page'])
  })

  it('follows nesting, and leaves the path where a failed selection left it', async () => {
    const { run } = runner(['frame #nope'])
    const r = await runFrameBatch(['#outer'], ['batch', 'frame iframe.x', 'frame #nope', 'get title'], run)
    expect(r.path).toEqual(['#outer', 'iframe.x'])
    expect(r.result.exitCode).toBe(1)
  })

  it('stops at the first failure with --bail, putting the option on every part', async () => {
    const { calls, run } = runner(['get text #missing'])
    const r = await runFrameBatch([], ['batch', '--bail', 'get text #missing', 'frame #outer'], run)
    expect(calls).toEqual([['batch', '--bail', 'get text #missing']])
    expect(r.path).toEqual([])
  })

  it('joins --json results into one array, counting indexes from the batch\'s start', async () => {
    const { run } = runner([], (cmds) => JSON.stringify(cmds.map((_, index) => ({ index, success: true }))))
    const r = await runFrameBatch([], ['batch', '--json', '--omit-command', 'get title', 'frame #outer', 'get url'], run)
    expect(JSON.parse(r.result.stdout)).toEqual([{ index: 0, success: true }, { index: 1, success: true }, { index: 2, success: true }])
    expect(r.path).toEqual(['#outer'])
  })
})
