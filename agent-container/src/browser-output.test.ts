import { describe, it, expect } from 'vitest'
import { capBrowserOutput, redactCdpUrls, describeExecFailure, withoutInstanceNotices, commandWarnings, cliJsonError, navigationNetError, navigationLoadTimeoutMs, MAX_BROWSER_ERROR_CHARS, MAX_BROWSER_OUTPUT_CHARS, MAX_SNAPSHOT_RAW_CHARS } from './browser-output'
import { SNAPSHOT_SOFT_CAP_CHARS } from './snapshot-format'

describe('navigationLoadTimeoutMs', () => {
  it('reads the deadline reported by the navigation command', () => {
    expect(navigationLoadTimeoutMs("✗ Timed out after 25000ms waiting for load state 'load'")).toBe(25_000)
    expect(navigationLoadTimeoutMs("\u001b[31m✗\u001b[0m Timed out after 1500ms waiting for load state 'load'")).toBe(1500)
  })

  it.each([
    'agent-browser open produced no result within 30000 ms and was stopped.',
    "Timed out after 25000ms waiting for load state 'networkidle'",
    '✗ Navigation failed: net::ERR_TIMED_OUT',
    'The daemon connection timed out',
  ])('preserves other failures: %s', output => {
    expect(navigationLoadTimeoutMs(output)).toBeNull()
  })
})

describe('capBrowserOutput', () => {
  it('passes short output through unchanged', () => {
    expect(capBrowserOutput('✓ Done', MAX_BROWSER_ERROR_CHARS)).toBe('✓ Done')
  })

  it('truncates over-cap output with both sizes in the notice', () => {
    const out = capBrowserOutput('x'.repeat(10_000), 4_000)
    expect(out.length).toBeLessThan(4_100)
    expect(out).toContain('showing 4000 of 10000 chars')
  })
})

describe('redactCdpUrls', () => {
  it('redacts the audited CDP WebSocket leak shape', () => {
    const err =
      'Error: Command failed: agent-browser --cdp ws://192.168.5.2:58686/devtools/browser/b1f5f9c3-1c5a-4e0e wait button[disabled=false]'
    const redacted = redactCdpUrls(err)
    expect(redacted).not.toContain('192.168.5.2')
    expect(redacted).toContain('ws://<redacted>')
    expect(redacted).toContain('wait button[disabled=false]')
  })

  it('redacts wss:// and multiple occurrences', () => {
    const redacted = redactCdpUrls('a wss://h1/x b ws://h2/y c')
    expect(redacted).toBe('a ws://<redacted> b ws://<redacted> c')
  })

  it('leaves text without CDP URLs untouched', () => {
    expect(redactCdpUrls('✗ Wait timed out after 2000ms')).toBe('✗ Wait timed out after 2000ms')
  })

  it('handles a URL cut mid-way by truncation', () => {
    const cut = capBrowserOutput('boom ws://192.168.5.2:58686/devtools/browser/abcdef', 20)
    expect(redactCdpUrls(cut)).not.toContain('192.168.5.2')
  })
})

describe('describeExecFailure', () => {
  const script = '(async () => { const rows = await fetch("/api/rows").then(r => r.json()); return rows.length })()'
  const argvMessage = `Command failed: agent-browser --cdp ws://192.168.5.2:58686/devtools/browser/abc eval ${script}`
  const NOT_KNOWN = 'whether the page-side action completed is not known'

  it('reports the measured duration of an exec-timeout kill, never the argv, and does not claim the page stopped', () => {
    const text = describeExecFailure({ killed: true, signal: 'SIGTERM', code: null, stdout: '', stderr: '', message: argvMessage }, 'eval', 30_012)
    expect(text).toBe(`agent-browser eval produced no result within 30012 ms and was stopped. The CLI call was stopped; ${NOT_KNOWN}.`)
    expect(text).not.toContain('Command failed')
    expect(text).not.toContain('fetch(')
    expect(text).not.toContain('ws://')
  })

  it('reports an external signal as a termination after the measured time, not as a timeout', () => {
    // review: a process killed externally after 13 ms was reported as exceeding 30 seconds
    const text = describeExecFailure({ killed: false, signal: 'SIGTERM', code: null, stdout: '', stderr: '', message: argvMessage }, 'eval', 13)
    expect(text).toBe(`agent-browser eval was terminated by SIGTERM after 13 ms with no output. The CLI call was stopped; ${NOT_KNOWN}.`)
    expect(text).not.toContain('within')
    expect(text).not.toContain('30')
  })

  it('keeps whatever the CLI wrote alongside a kill', () => {
    const text = describeExecFailure({ killed: true, signal: 'SIGTERM', stdout: '⏳ waiting for selector .done', message: argvMessage }, 'wait', 30_004)
    expect(text).toContain('produced no result within 30004 ms')
    expect(text).toContain('⏳ waiting for selector .done')
  })

  it('passes the CLI diagnostics through when they exist', () => {
    expect(describeExecFailure({ code: 1, stdout: '✗ Wait timed out after 25000ms', stderr: '' }, 'wait', 25_070))
      .toBe('✗ Wait timed out after 25000ms')
    expect(describeExecFailure({ code: 1, stdout: '', stderr: '✗ Unknown ref: e31' }, 'click', 40))
      .toBe('✗ Unknown ref: e31')
  })

  it('reports the exit code, not the command line, when nothing was written', () => {
    const text = describeExecFailure({ code: 'ENOENT', message: 'spawn agent-browser ENOENT' }, 'open', 5)
    expect(text).toBe('agent-browser open failed (exit ENOENT) without output.')
    expect(describeExecFailure({ code: 2, stdout: '', stderr: '' }, 'type', 90)).toContain('exit 2')
  })

  it('tells a buffer overflow kill from a timeout kill', () => {
    const text = describeExecFailure({ killed: true, signal: 'SIGTERM', message: 'stdout maxBuffer length exceeded' }, 'snapshot', 1_200)
    expect(text).toContain('exceeded the buffer limit')
    expect(text).toContain('after 1200 ms')
    expect(text).not.toContain('within')
  })
})

describe('output caps', () => {
  it('keeps every browser result under the SDK tool-result limit, and above the snapshot soft cap', () => {
    // ~25k tokens fires around 62k chars of token-dense CLI text; the exec cap
    // must stay below that or a capped result still hard-errors at the SDK.
    expect(MAX_BROWSER_OUTPUT_CHARS).toBeLessThanOrEqual(60_000)
    expect(MAX_BROWSER_OUTPUT_CHARS).toBeGreaterThan(SNAPSHOT_SOFT_CAP_CHARS)
    expect(MAX_SNAPSHOT_RAW_CHARS).toBeGreaterThan(MAX_BROWSER_OUTPUT_CHARS)
  })
})

describe('the CLI\'s stderr', () => {
  // Lines agent-browser 0.45.0 writes (output.rs settings_notices,
  // print_lifecycle_note, print_warning), as seen from an attached instance.
  const settingNotice = '⚠ pin-tab: false → true (--pin-tab), applied'
  const lifecycle = '[agent-browser] launched browser'
  const truncated = '⚠ value_truncated: <input type="text"> accepts at most 3 characters (maxlength) but 6 were given'

  it('drops the instance\'s setting notices and lifecycle notes, keeping everything else', () => {
    expect(withoutInstanceNotices(`${lifecycle}\n${settingNotice}\n✗ Unknown ref: e31`)).toBe('✗ Unknown ref: e31')
    expect(withoutInstanceNotices('⚠ browser: relaunched (--relaunch)\n⚠ user-agent: default → Mozilla/5.0 (X11), like Gecko, relaunched browser')).toBe('')
    expect(withoutInstanceNotices(truncated)).toBe(truncated)
  })

  it('reads the command\'s warnings without the instance notices or the indicator', () => {
    expect(commandWarnings(`${lifecycle}\n${truncated}`)).toEqual([
      'value_truncated: <input type="text"> accepts at most 3 characters (maxlength) but 6 were given',
    ])
    expect(commandWarnings('⚠ value snapped to the step: the field holds a different value than requested\n')).toEqual([
      'value snapped to the step: the field holds a different value than requested',
    ])
    expect(commandWarnings(`${settingNotice}\n${lifecycle}`)).toEqual([])
    expect(commandWarnings('')).toEqual([])
  })

  it('keeps a warning\'s continuation lines with it and ignores colour codes', () => {
    expect(commandWarnings('\x1b[33m⚠\x1b[0m first\n  detail\n⚠ second')).toEqual(['first\n  detail', 'second'])
  })

  it('leaves the instance notices out of a failure\'s text', () => {
    expect(describeExecFailure({ code: 1, stdout: '', stderr: `${lifecycle}\n${settingNotice}\n✗ option_not_found: No option matched ["Gamma"]` }, 'select', 30))
      .toBe('✗ option_not_found: No option matched ["Gamma"]')
    expect(describeExecFailure({ code: 1, stdout: '', stderr: lifecycle }, 'click', 30)).toBe('agent-browser click failed (exit 1) without output.')
  })
})

describe('navigationNetError', () => {
  it('names the net error of a navigation Chrome answered with its error page, and nothing else', () => {
    expect(navigationNetError('✗ Navigation failed: net::ERR_CONNECTION_REFUSED')).toBe('ERR_CONNECTION_REFUSED')
    expect(navigationNetError('✗ Navigation failed: net::ERR_NAME_NOT_RESOLVED')).toBe('ERR_NAME_NOT_RESOLVED')
    expect(navigationNetError('✗ Navigation failed: net::ERR_CERT_DATE_INVALID')).toBe('ERR_CERT_DATE_INVALID')
    expect(navigationNetError('agent-browser open produced no result within 30005 ms and was stopped.')).toBeNull()
    expect(navigationNetError('✗ Daemon failed to start')).toBeNull()
  })
})

describe('cliJsonError', () => {
  it('unwraps a --json failure envelope and passes anything else through', () => {
    expect(cliJsonError('{"success":false,"data":null,"error":"Browser not launched"}')).toBe('Browser not launched')
    expect(cliJsonError('✗ Element not found')).toBe('✗ Element not found')
    expect(cliJsonError('{"success":true,"data":{}}')).toBe('{"success":true,"data":{}}')
  })
})
