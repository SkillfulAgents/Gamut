import { beforeEach, describe, expect, it, vi } from 'vitest'

const startScriptProcess = vi.hoisted(() => vi.fn())
vi.mock('./script-process', async (importOriginal) => {
  const original = await importOriginal<typeof import('./script-process')>()
  return { ...original, startScriptProcess: startScriptProcess.mockImplementation(original.startScriptProcess) }
})

import { startHostScript } from './script'

describe('startHostScript', () => {
  beforeEach(() => {
    startScriptProcess.mockClear()
  })

  it.each([
    ['shell', 'echo ok\n\necho two', '/bin/zsh', ['-c', 'echo ok\n\necho two']],
    // The blank line inside the text is part of it.
    ['applescript', 'return "one\n\ntwo"', 'osascript', ['-e', 'return "one\n\ntwo"']],
    ['powershell', '$PSVersionTable', 'powershell.exe', ['-Command', '$PSVersionTable']],
  ])('hands a %s script to its interpreter as it is', (scriptType, script, command, args) => {
    startScriptProcess.mockReturnValueOnce({})
    startHostScript(script, scriptType)
    expect(startScriptProcess).toHaveBeenCalledWith(command, args)
  })
})

// The interpreters themselves, where they are: macOS.
describe.runIf(process.platform === 'darwin')('startHostScript on this Mac', () => {
  const run = async (script: string, scriptType: string) => {
    const running = startHostScript(script, scriptType)
    return { exitCode: await running.ended, ...running.output() }
  }

  it('runs a multi-line shell script under zsh', async () => {
    await expect(run('x="a  b"\n\n# a comment\necho "$x" \'$HOME\' "$ZSH_NAME"', 'shell'))
      .resolves.toEqual({ exitCode: 0, stdout: 'a  b $HOME zsh\n', stderr: '' })
  })

  // What the agent is told about zsh.
  it('takes a wildcard that matches nothing as an error', async () => {
    const command = await run('rm -f /nowhere-at-all/*.txt\necho after', 'shell')
    expect(command).toMatchObject({ exitCode: 0, stdout: 'after\n' })
    expect(command.stderr).toContain('no matches found')

    const loop = await run('for f in /nowhere-at-all/*.txt; do echo never; done\necho after', 'shell')
    expect(loop).toMatchObject({ exitCode: 1, stdout: '' })

    await expect(run('for f in /nowhere-at-all/*.txt(N); do echo never; done\necho after', 'shell'))
      .resolves.toEqual({ exitCode: 0, stdout: 'after\n', stderr: '' })
  })

  it('keeps the blank lines of an AppleScript', async () => {
    await expect(run('set x to 1\n\n-- a comment\nset y to x + ¬\n  1\nreturn "one\n\n" & y', 'applescript'))
      .resolves.toEqual({ exitCode: 0, stdout: 'one\n\n2\n', stderr: '' })
  })
})
