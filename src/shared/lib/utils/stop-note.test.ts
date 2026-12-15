import { describe, expect, it } from 'vitest'
import { canCarryStopNote, parseStopNote, prependStopNote } from './stop-note'

const stopped = [{ id: 'call-1', label: 'question "Which\nplan?"' }, { id: 'call-2', label: 'request for the secret API_KEY' }]

describe('stop note', () => {
  it('tells the agent, in front of the message, each request a Stop closed, on one line', () => {
    expect(prependStopNote('\\[Dana]: hi', stopped)).toBe(
      '[Stopped: You were stopped. The user closed these requests: your question "Which plan?" (call call-1), your request for the secret API_KEY (call call-2). Ask again if you still need them.]\n\n\\[Dana]: hi',
    )
  })

  it('lifts the note back off, leaving the message as typed', () => {
    expect(parseStopNote(prependStopNote('hi\n\nthere', stopped))).toEqual({ cleanText: 'hi\n\nthere', stopped: true })
    expect(parseStopNote(prependStopNote('', stopped))).toEqual({ cleanText: '', stopped: true })
  })

  it('leaves a message without the note, or quoting one past its start, as it is', () => {
    expect(parseStopNote('hi')).toEqual({ cleanText: 'hi', stopped: false })
    const quoted = `see ${prependStopNote('x', stopped)}`
    expect(parseStopNote(quoted)).toEqual({ cleanText: quoted, stopped: false })
  })

  it('stays off a slash command and a system notice, whose meaning is at the very start', () => {
    expect(canCarryStopNote('/compact')).toBe(false)
    expect(canCarryStopNote('[SYSTEM] The user switched to voice mode.')).toBe(false)
    expect(canCarryStopNote('hi')).toBe(true)
  })
})
