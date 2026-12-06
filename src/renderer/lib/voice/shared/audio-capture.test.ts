import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { acquireMicStream, startAudioCapture } from './audio-capture'
import { setPreferredMicrophoneDeviceId } from './microphone-device'

describe('acquireMicStream', () => {
  const stream = {} as MediaStream
  const getUserMedia = vi.fn(async (_constraints: MediaStreamConstraints) => stream)
  let preferred: string | null

  beforeEach(() => {
    preferred = null
    getUserMedia.mockReset()
    getUserMedia.mockResolvedValue(stream)
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => preferred),
      setItem: vi.fn((_key: string, value: string) => { preferred = value }),
      removeItem: vi.fn(() => { preferred = null }),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('uses the system default when no microphone is saved', async () => {
    await acquireMicStream()

    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
    })
  })

  it('requests the saved microphone exactly', async () => {
    setPreferredMicrophoneDeviceId('studio-mic')

    await acquireMicStream()

    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        deviceId: { exact: 'studio-mic' },
      },
    })
  })

  it.each(['NotFoundError', 'OverconstrainedError'])('falls back to the system default after %s', async (name) => {
    setPreferredMicrophoneDeviceId('missing-mic')
    getUserMedia
      .mockRejectedValueOnce(Object.assign(new Error('gone'), { name }))
      .mockResolvedValueOnce(stream)

    await expect(acquireMicStream()).resolves.toBe(stream)

    expect(getUserMedia).toHaveBeenCalledTimes(2)
    expect(getUserMedia.mock.calls[1][0]).toEqual({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
    })
  })

  it('does not retry a denied permission', async () => {
    setPreferredMicrophoneDeviceId('studio-mic')
    const denied = Object.assign(new Error('denied'), { name: 'NotAllowedError' })
    getUserMedia.mockRejectedValueOnce(denied)

    await expect(acquireMicStream()).rejects.toBe(denied)
    expect(getUserMedia).toHaveBeenCalledTimes(1)
  })
})

describe('startAudioCapture', () => {
  class FakeNode {
    connections: unknown[] = []
    connect(target: unknown) { this.connections.push(target) }
    disconnect = vi.fn()
  }
  class FakeWorkletNode extends FakeNode {
    port: { onmessage: ((e: { data: Float32Array }) => void) | null } = { onmessage: null }
    static instances: FakeWorkletNode[] = []
    constructor(public ctx: unknown, public name: string) {
      super()
      FakeWorkletNode.instances.push(this)
    }
  }
  class FakeProcessor extends FakeNode {
    onaudioprocess: ((e: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null = null
  }
  function fakeContext(options: { worklet?: 'ok' | 'fails' | 'absent' } = {}) {
    const processors: FakeProcessor[] = []
    const ctx = {
      sampleRate: 16000,
      state: 'running',
      destination: { id: 'destination' },
      resume: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      createMediaStreamSource: () => new FakeNode(),
      createAnalyser: () => ({ fftSize: 0, smoothingTimeConstant: 0 }),
      createScriptProcessor: () => {
        const p = new FakeProcessor()
        processors.push(p)
        return p
      },
      audioWorklet: options.worklet === 'absent' ? undefined : {
        addModule: vi.fn(async () => {
          if (options.worklet === 'fails') throw new Error('no worklets here')
        }),
      },
    }
    return { ctx, processors }
  }
  const stream = { getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream
  const sink = () => ({ sendAudio: vi.fn() })

  beforeEach(() => {
    FakeWorkletNode.instances = []
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode)
    vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:worklet') })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('captures through an AudioWorklet, handing each chunk to the sink as 16-bit PCM', async () => {
    const { ctx, processors } = fakeContext({ worklet: 'ok' })
    vi.stubGlobal('AudioContext', function FakeAudioContext() { return ctx } as unknown as typeof AudioContext)
    const a = sink()
    const handle = await startAudioCapture(a, stream)
    expect(handle.captureKind).toBe('worklet')
    expect(processors).toHaveLength(0)
    const node = FakeWorkletNode.instances[0]
    expect(node.name).toBe('pcm-capture')
    expect(node.connections).toContain(ctx.destination)
    node.port.onmessage?.({ data: Float32Array.from([0, 0.5, -0.5, 1]) })
    expect(a.sendAudio).toHaveBeenCalledTimes(1)
    const pcm = new Int16Array(a.sendAudio.mock.calls[0][0] as ArrayBuffer)
    expect(Array.from(pcm)).toEqual([0, 16383, -16384, 32767])

    // A reconnected adapter takes over the same mic; null drops the audio.
    const b = sink()
    handle.setSink(b)
    node.port.onmessage?.({ data: Float32Array.from([0.25]) })
    expect(a.sendAudio).toHaveBeenCalledTimes(1)
    expect(b.sendAudio).toHaveBeenCalledTimes(1)
    handle.setSink(null)
    node.port.onmessage?.({ data: Float32Array.from([0.25]) })
    expect(b.sendAudio).toHaveBeenCalledTimes(1)

    handle.cleanup()
    expect(node.disconnect).toHaveBeenCalled()
    expect(ctx.close).toHaveBeenCalled()
  })

  it('falls back to a ScriptProcessor where the worklet cannot be loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { ctx, processors } = fakeContext({ worklet: 'fails' })
    vi.stubGlobal('AudioContext', function FakeAudioContext() { return ctx } as unknown as typeof AudioContext)
    const a = sink()
    const handle = await startAudioCapture(a, stream)
    expect(handle.captureKind).toBe('script-processor')
    expect(FakeWorkletNode.instances).toHaveLength(0)
    expect(processors).toHaveLength(1)
    processors[0].onaudioprocess?.({ inputBuffer: { getChannelData: () => Float32Array.from([1]) } })
    expect(a.sendAudio).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('falls back to a ScriptProcessor where there is no worklet API at all', async () => {
    const { ctx, processors } = fakeContext({ worklet: 'absent' })
    vi.stubGlobal('AudioContext', function FakeAudioContext() { return ctx } as unknown as typeof AudioContext)
    await startAudioCapture(sink(), stream)
    expect(processors).toHaveLength(1)
  })

  it('signals once the microphone delivers sound, not while it gives digital silence', async () => {
    const { ctx } = fakeContext({ worklet: 'ok' })
    vi.stubGlobal('AudioContext', function FakeAudioContext() { return ctx } as unknown as typeof AudioContext)
    const a = sink()
    const handle = await startAudioCapture(a, stream)
    let heard = false
    void handle.signal.then(() => { heard = true })
    const node = FakeWorkletNode.instances[0]

    // Safari's voice processing starting up: an open track of exact zeros, still passed on.
    node.port.onmessage?.({ data: new Float32Array(2048) })
    node.port.onmessage?.({ data: Float32Array.from([0, 1e-7, -1e-7, 0]) })
    await Promise.resolve()
    expect(heard).toBe(false)
    expect(a.sendAudio).toHaveBeenCalledTimes(2)

    // A quiet room's noise floor is enough.
    node.port.onmessage?.({ data: Float32Array.from([0, -0.0004, 0.0002]) })
    await handle.signal
    expect(heard).toBe(true)
  })

  it('signals through the ScriptProcessor fallback too', async () => {
    const { ctx, processors } = fakeContext({ worklet: 'absent' })
    vi.stubGlobal('AudioContext', function FakeAudioContext() { return ctx } as unknown as typeof AudioContext)
    const handle = await startAudioCapture(sink(), stream)
    processors[0].onaudioprocess?.({ inputBuffer: { getChannelData: () => Float32Array.from([0.01]) } })
    await expect(handle.signal).resolves.toBeUndefined()
  })

  it('builds the audio graph while the microphone is still opening', async () => {
    const { ctx } = fakeContext({ worklet: 'ok' })
    vi.stubGlobal('AudioContext', function FakeAudioContext() { return ctx } as unknown as typeof AudioContext)
    let open!: (mic: MediaStream) => void
    const opening = new Promise<MediaStream>((resolve) => { open = resolve })
    const started = startAudioCapture(sink(), opening)
    await vi.waitFor(() => expect(FakeWorkletNode.instances).toHaveLength(1))
    // The worklet is loaded and waiting; only the microphone is outstanding.
    expect(ctx.audioWorklet?.addModule).toHaveBeenCalled()
    open(stream)
    expect((await started).stream).toBe(stream)
  })

  it('closes the context it made when the microphone is refused', async () => {
    const { ctx } = fakeContext({ worklet: 'ok' })
    vi.stubGlobal('AudioContext', function FakeAudioContext() { return ctx } as unknown as typeof AudioContext)
    const denied = Object.assign(new Error('denied'), { name: 'NotAllowedError' })
    await expect(startAudioCapture(sink(), Promise.reject(denied))).rejects.toBe(denied)
    expect(ctx.close).toHaveBeenCalled()
  })
})
