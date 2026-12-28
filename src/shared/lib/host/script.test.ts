import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScriptExitCode, ScriptProcess } from './script-process'

const startScriptProcess = vi.hoisted(() => vi.fn())
vi.mock('./script-process', async (importOriginal) => {
  const original = await importOriginal<typeof import('./script-process')>()
  startScriptProcess.mockImplementation(original.startScriptProcess)
  return { ...original, startScriptProcess }
})

import { runHostScript } from './script'

/** A script that ends when told to. */
function fakeProcess(output = { stdout: '', stderr: '' }) {
  let end!: (exitCode: ScriptExitCode) => void
  const ended = new Promise<ScriptExitCode>((resolve) => { end = resolve })
  const stop = vi.fn(async () => end('SIGTERM'))
  const process: ScriptProcess = { ended, output: () => output, stop }
  startScriptProcess.mockReturnValueOnce(process)
  return { end, stop }
}

describe('runHostScript', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    startScriptProcess.mockClear()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['shell', 'echo ok\n\necho two', '/bin/zsh', ['-c', 'echo ok\n\necho two']],
    // The blank line inside the text is part of it.
    ['applescript', 'return "one\n\ntwo"', 'osascript', ['-e', 'return "one\n\ntwo"']],
    ['powershell', '$PSVersionTable', 'powershell.exe', ['-Command', '$PSVersionTable']],
  ])('hands a %s script to its interpreter as it is', async (scriptType, script, command, args) => {
    fakeProcess().end(0)
    await runHostScript(script, scriptType)
    expect(startScriptProcess).toHaveBeenCalledWith(command, args)
  })

  it('reports a failing script with its exit code and output rather than throwing', async () => {
    fakeProcess({ stdout: 'partial', stderr: 'boom' }).end(2)
    await expect(runHostScript('exit 2', 'shell')).resolves.toEqual({ exitCode: 2, stdout: 'partial', stderr: 'boom' })
  })

  it('stops a script at 30 seconds, and says so', async () => {
    const { stop } = fakeProcess({ stdout: 'so far', stderr: '' })
    const result = runHostScript('sleep 60', 'shell')
    await vi.advanceTimersByTimeAsync(29_999)
    expect(stop).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(stop).toHaveBeenCalledTimes(1)
    await expect(result).resolves.toEqual({ exitCode: 'timed_out', timedOutAfterMs: 30_000, stdout: 'so far', stderr: '' })
  })

  it('leaves no timer behind when the script ends in time', async () => {
    const { end } = fakeProcess()
    const result = runHostScript('true', 'shell')
    end(0)
    await result
    expect(vi.getTimerCount()).toBe(0)
  })
})

// The interpreters themselves, where they are: macOS.
describe.runIf(process.platform === 'darwin')('runHostScript on this Mac', () => {
  it('runs a multi-line shell script under zsh', async () => {
    await expect(runHostScript('x="a  b"\n\n# a comment\necho "$x" \'$HOME\' "$ZSH_NAME"', 'shell'))
      .resolves.toEqual({ exitCode: 0, stdout: 'a  b $HOME zsh\n', stderr: '' })
  })

  // What the agent is told about zsh.
  it('takes a wildcard that matches nothing as an error', async () => {
    const command = await runHostScript('rm -f /nowhere-at-all/*.txt\necho after', 'shell')
    expect(command).toMatchObject({ exitCode: 0, stdout: 'after\n' })
    expect(command.stderr).toContain('no matches found')

    const loop = await runHostScript('for f in /nowhere-at-all/*.txt; do echo never; done\necho after', 'shell')
    expect(loop).toMatchObject({ exitCode: 1, stdout: '' })

    await expect(runHostScript('for f in /nowhere-at-all/*.txt(N); do echo never; done\necho after', 'shell'))
      .resolves.toEqual({ exitCode: 0, stdout: 'after\n', stderr: '' })
  })

  it('keeps the blank lines of an AppleScript', async () => {
    await expect(runHostScript('set x to 1\n\n-- a comment\nset y to x + ¬\n  1\nreturn "one\n\n" & y', 'applescript'))
      .resolves.toEqual({ exitCode: 0, stdout: 'one\n\n2\n', stderr: '' })
  })
})
