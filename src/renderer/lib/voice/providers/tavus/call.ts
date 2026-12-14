import type { DailyCall } from '@daily-co/daily-js'
import { apiFetch } from '@renderer/lib/api'
import type { LiveSessionAnswer } from '@shared/lib/voice/live-types'
import { acquireMicStream } from '../../shared/audio-capture'
import type { VoiceConversationContext } from '../../contracts/conversation'

interface CallEvents {
  onReady(): void
  onVideo(stream?: MediaStream): void
  onMessage(data: unknown, conversationId: string, toolName: string): void
  onEnded(message: string): void
}

/** One private Daily room. The PAL is the only other participant. */
export class TavusCall {
  private call?: DailyCall
  private handle?: string
  private conversationId?: string
  private microphone?: MediaStreamTrack
  private audio = new Audio()
  private video?: MediaStreamTrack
  private muted = false
  private closed = false
  private startup?: ReturnType<typeof setTimeout>

  constructor(private events: CallEvents) {}

  async start({ agentSlug, sessionId, history }: VoiceConversationContext) {
    const { default: Daily } = await import('@daily-co/daily-js')
    if (this.closed) return
    const stream = await acquireMicStream()
    if (this.closed) { stream.getTracks().forEach(track => track.stop()); return }
    const [mic] = stream.getAudioTracks()
    if (!mic) throw new Error('Could not start your microphone.')
    this.microphone = mic
    mic.enabled = !this.muted
    const call = Daily.createCallObject({ audioSource: mic, videoSource: false, startVideoOff: true, allowMultipleCallInstances: true })
    this.call = call

    // Allow an in-flight creation to finish so even a late handle is released.
    const response = await apiFetch(`/api/voice/live/agents/${encodeURIComponent(agentSlug)}/session`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transport: 'daily', sessionId, history }),
    })
    const answer = await response.json() as LiveSessionAnswer & { handle: string; error?: string }
    if (!response.ok) throw new Error(answer.error || 'Could not start Tavus.')
    this.handle = answer.handle
    if (this.closed) { this.release(); return }
    if (!this.handle || answer.transport?.type !== 'daily') throw new Error('Invalid Tavus room.')
    const { url, token, toolName } = answer.transport
    this.conversationId = answer.session.id
    const ended = () => { if (!this.closed) this.events.onEnded('The Tavus call ended. Re-enter voice mode to reconnect.') }
    call.on('left-meeting', ended)
    call.on('participant-left', ended)
    call.on('error', ended)
    call.on('app-message', event => {
      if (!event || this.closed) return
      const sender = call.participants()[event.fromId]
      if (sender && !sender.local) this.events.onMessage(event.data, answer.session.id, toolName)
    })
    call.on('track-started', event => {
      if (this.closed || !event?.participant || event.participant.local) return
      const stream = new MediaStream([event.track])
      if (event.type === 'video') {
        this.video = event.track
        this.events.onVideo(stream)
      } else if (event.type === 'audio') {
        this.audio.srcObject = stream
        this.audio.play().catch(() => {
          if (!this.closed && this.audio.srcObject === stream) this.events.onEnded('Could not play Tavus audio. Re-enter voice mode to retry.')
        })
        clearTimeout(this.startup)
        this.events.onReady()
      }
    })
    call.on('track-stopped', event => {
      if (!this.closed && event && event.track === this.video) {
        this.video = undefined
        this.events.onVideo()
      }
    })
    this.startup = setTimeout(() => this.events.onEnded('Tavus did not connect. Re-enter voice mode to retry.'), 45_000)
    try {
      await call.join({ url, token })
      if (!this.closed) this.setMicrophoneMuted(this.muted)
    } catch {
      if (!this.closed) throw new Error('Could not join the Tavus room.')
    }
  }

  setMicrophoneMuted(muted: boolean) {
    this.muted = muted
    if (this.microphone) this.microphone.enabled = !muted
  }
  setOutputMuted(muted: boolean) { this.audio.muted = muted }

  send(event: string, properties?: Record<string, unknown>) {
    if (this.closed || !this.conversationId) return
    try {
      this.call?.sendAppMessage({
        message_type: 'conversation', conversation_id: this.conversationId,
        event_type: 'conversation.' + event, properties,
      }, '*')
    } catch {
      this.events.onEnded('Could not send a message to Tavus. Re-enter voice mode to reconnect.')
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.startup)
    this.microphone?.stop()
    this.audio.pause()
    this.audio.srcObject = null
    this.release()
    this.call?.destroy().catch(() => {})
  }

  private release() {
    if (!this.handle) return
    apiFetch('/api/voice/live/session/' + encodeURIComponent(this.handle), { method: 'DELETE', keepalive: true }).catch(() => {})
    this.handle = undefined
  }
}
