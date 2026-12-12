import { z } from 'zod'
import type { VoiceTranscriptEntry } from '@shared/lib/voice/conversation-types'
import type { VoiceAgentEvent, VoiceAgentState, VoiceConversationAdapter, VoiceConversationContext, VoiceConversationEvents, VoiceInputRequest } from '../../contracts/conversation'
import { readAloud } from '../../services/read-aloud'
import { TavusCall } from './call'

const messageSchema = z.object({
  message_type: z.literal('conversation'), event_type: z.string(), conversation_id: z.string(),
  turn_idx: z.number().int().optional(),
  properties: z.object({
    role: z.string().optional(), speech: z.string().optional(), name: z.string().optional(),
    tool_call_id: z.string().min(1).max(200).refine(id => jsonBytes(id) <= 400).optional(), arguments: z.unknown().optional(),
  }),
})
const requestSchema = z.object({ request: z.string().trim().min(1).max(4000) })

// Daily app messages have a 4 KB limit including the JSON envelope and tool id.
const encoder = new TextEncoder()
const jsonBytes = (text: string) => encoder.encode(JSON.stringify(text)).length
function fitMessage(text: string) {
  let body = text.slice(0, 3400)
  while (jsonBytes(body) > 3400) body = body.slice(0, Math.floor(body.length * 0.9))
  return body.length === text.length ? text : body.toWellFormed() + '… [full reply in chat]'
}

export class TavusConversationAdapter implements VoiceConversationAdapter {
  readonly capabilities = { speechSpeed: false, spokenTranscript: true, transcript: 'separate' as const }
  readonly turnPolicy = { retainPausedReplies: true }
  readonly analyser = null
  private state: VoiceAgentState = { active: false, awaiting: false, toolsUsed: false }
  private ready = false
  private closed = false
  private paused = false
  private micMuted = false
  private outputMuted = false
  private userSpeaking = false
  private assistantSpeaking = false
  private videoStream?: MediaStream
  private transcript: VoiceTranscriptEntry[] = []
  private releaseAudio?: () => void
  private seen = new Set<string>()
  private userTurn?: { index?: number }
  private pending?: string
  private reply = ''
  private complete = false
  private resolved?: 'completed' | 'cancelled' | 'error'
  private requests: readonly VoiceInputRequest[] = []
  private announced = new Set<string>()
  private call = new TavusCall({
    onReady: () => { this.ready = true; this.flush(); this.publish() },
    onVideo: stream => { this.videoStream = stream; this.publish() },
    onMessage: (data, id, name) => this.receive(data, id, name),
    onEnded: message => { this.events.onError(message); this.close() },
  })

  constructor(private context: VoiceConversationContext, private events: VoiceConversationEvents) {}

  private readonly onPageHide = () => this.close()

  async start() {
    if (this.closed) return
    window.addEventListener('pagehide', this.onPageHide)
    this.releaseAudio = readAloud.suspend()
    try { await this.call.start(this.context) }
    catch (error) { if (!this.closed) { this.close(); throw error } }
  }

  private receive(data: unknown, conversationId: string, toolName: string) {
    const message = messageSchema.safeParse(data)
    if (!message.success || message.data.conversation_id !== conversationId) return
    const { event_type: event, properties: props, turn_idx: turn } = message.data
    if (event === 'conversation.tool_call') {
      const id = props.tool_call_id
      if (!id || props.name !== toolName || this.seen.has(id)) return
      this.seen.add(id)
      let args = props.arguments
      if (typeof args === 'string') {
        try { args = JSON.parse(args) } catch { args = null }
      }
      const parsed = requestSchema.safeParse(args)
      // Older events omit the turn index. When present, reject stale calls
      // without consuming the latest utterance.
      const matches = this.userTurn && (this.userTurn.index === undefined || turn === undefined || turn === this.userTurn.index)
      if (!parsed.success || !matches || this.paused || this.micMuted || !this.ready) {
        this.result(id, 'Request unavailable. Ask the person to repeat it.', 'error')
        return
      }
      // A greeting, prior history or tool result alone must never initiate work.
      this.userTurn = undefined
      if (this.pending) this.result(this.pending, 'Replaced by a newer request.', 'error')
      this.pending = id
      // The coordinator synchronously resets the previous reply on submission.
      this.events.onCommand({ type: 'submit', text: parsed.data.request }).then(result => {
        if (!result.accepted && this.pending === id) this.finish('error')
      }).catch(() => { if (this.pending === id) this.finish('error') })
      return
    }
    // Tavus also emits a duplicate "replica" event for every PAL utterance.
    if (props.role !== 'user' && props.role !== 'pal') return
    const user = props.role === 'user'
    if (user && (this.paused || this.micMuted)) return
    if (event === 'conversation.utterance' && props.speech?.trim()) {
      // Only a transcribed utterance may authorize work. A speaking indicator
      // can fire for noise and must not grant a second request for the same turn.
      if (user) this.userTurn = { index: turn }
      const piece: VoiceTranscriptEntry = { role: user ? 'user' : 'assistant', text: props.speech.trim() }
      this.transcript = [...this.transcript, piece]
      if (user || !this.outputMuted) this.events.onSpeech?.(piece)
    } else if (event === 'conversation.started_speaking' || event === 'conversation.stopped_speaking') {
      const speaking = event === 'conversation.started_speaking'
      if (user) this.userSpeaking = speaking
      else this.assistantSpeaking = speaking
    }
    this.publish()
  }

  acceptAgentEvent(event: VoiceAgentEvent) {
    if (this.closed) return
    switch (event.type) {
      case 'state':
        this.state = event.state
        // Older agent streams have no explicit turn outcome.
        if (!this.resolved && this.complete && !this.busy) this.finish('completed')
        break
      case 'reset':
        this.resetReply()
        break
      case 'reply':
        this.reply = event.text
        this.complete = event.complete
        break
      case 'turn-ended': this.finish(event.outcome); break
      case 'error': this.finish('error'); break
      case 'input-requests': this.requests = event.requests; this.flush(); break
    }
    this.publish()
  }

  private result(id: string, output: string, status: 'success' | 'error') {
    this.call.send('tool_result', { tool_call_id: id, output: fitMessage(output), status })
  }

  private resetReply() {
    this.reply = ''
    this.complete = false
    this.resolved = undefined
  }

  private finish(outcome: 'completed' | 'cancelled' | 'error') {
    this.resolved = outcome
    this.flush()
  }

  private flush() {
    if (!this.ready || this.closed) return
    for (const request of this.requests) {
      if (this.announced.has(request.id)) continue
      this.announced.add(request.id)
      this.echo(request.message)
    }
    if (!this.resolved || this.paused) return
    if (this.pending) {
      if (this.resolved === 'completed') this.result(this.pending, this.reply.trim() || 'The agent finished without a written reply.', 'success')
      else this.result(this.pending, this.resolved === 'cancelled' ? 'Request cancelled.' : 'The agent could not complete the request.', 'error')
      this.pending = undefined
    } else if (this.resolved === 'completed' && this.reply.trim()) {
      // A turn handed off from chat can finish without a Tavus tool call.
      this.echo(this.reply)
    }
    this.resetReply()
  }

  private echo(text: string) {
    this.call.send('echo', { modality: 'text', text: fitMessage(text), done: true })
  }

  appendInstructions(text: string) {
    if (this.ready && text.trim()) this.call.send('append_llm_context', { context: fitMessage(text) })
  }

  setPaused(paused: boolean) {
    this.paused = paused
    this.call.setMicrophoneMuted(paused || this.micMuted)
    if (paused) { this.userTurn = undefined; this.userSpeaking = false }
    else this.flush()
    this.publish()
  }
  setMicrophoneMuted(muted: boolean) {
    this.micMuted = muted
    this.call.setMicrophoneMuted(this.paused || muted)
    if (muted) { this.userTurn = undefined; this.userSpeaking = false }
    this.publish()
  }
  setOutputMuted(muted: boolean) {
    this.outputMuted = muted
    this.call.setOutputMuted(muted)
  }
  pressMic() {
    if (!this.ready || this.paused || this.closed) return
    this.userTurn = undefined
    this.call.send('interrupt')
    if (this.pending) this.finish('cancelled')
    if (this.state.active || this.state.awaiting) void this.events.onCommand({ type: 'cancel' })
  }
  close() {
    if (this.closed) return
    this.closed = true
    window.removeEventListener('pagehide', this.onPageHide)
    this.ready = false
    this.videoStream = undefined
    this.assistantSpeaking = this.userSpeaking = false
    this.call.close()
    this.releaseAudio?.()
    this.publish()
  }

  private get busy() { return this.state.active || this.state.awaiting || !!this.state.background }
  private publish() {
    this.events.onSnapshot({
      phase: this.assistantSpeaking ? 'speaking' : !this.ready || this.busy ? 'thinking' : 'listening',
      ready: this.ready, userSpeaking: this.userSpeaking, assistantSpeaking: this.assistantSpeaking,
      transcript: this.transcript, utterance: '', videoStream: this.videoStream,
      hold: { allowed: this.ready && !this.paused && this.busy, delayMs: 700 },
    })
  }
}
