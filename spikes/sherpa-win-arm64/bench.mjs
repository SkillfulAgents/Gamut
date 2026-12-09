// node bench.mjs                              runs every configuration, each in its own process
// node --expose-gc bench.mjs stt <model> <threads>
// node --expose-gc bench.mjs tts <model> <threads>
// node --expose-gc bench.mjs readback
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HERE = import.meta.dirname
const MODELS = path.join(HERE, 'models')
const AUDIO = path.join(HERE, 'audio')
const OUT = path.join(HERE, 'out')
const STT = {
  'nemotron-3.5': 'sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11',
  'nemotron-en': 'sherpa-onnx-nemotron-speech-streaming-en-0.6b-560ms-int8-2026-04-25',
}
const TTS = { supertonic: 'sherpa-onnx-supertonic-3-tts-int8-2026-05-11', pocket: 'sherpa-onnx-pocket-tts-int8-2026-01-26' }
const TEXTS = [
  'Sure, I can do that.',
  'I merged the pull request and the deploy finished about two minutes ago.',
  'The Kubernetes cluster restarted twice overnight, so I opened a ticket and attached the Postgres logs.',
  'Your three o\'clock with Dana moved to Thursday. I updated the calendar invite, replied to the thread in Slack, and left the draft agenda in the shared folder for you to review.',
]
const CHUNK = 1280 // 80 ms at 16 kHz, what a microphone callback would hand over
const MARK = '@@RESULT '

const emit = (o) => fs.writeSync(1, `${MARK}${JSON.stringify(o)}\n`) // synchronous: process.exit() follows
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]) : null }
const peakRssMB = () => Math.round(process.resourceUsage().maxRSS / 1024)
const settle = async () => { globalThis.gc(); await new Promise((r) => setImmediate(r)) }
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\bmister\b/g, 'mr').replace(/\bmissus\b/g, 'mrs').split(/\s+/).filter(Boolean)
function edits(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = cur
  }
  return prev[b.length]
}

const [mode, model, threadsArg] = process.argv.slice(2)
const numThreads = Number(threadsArg)
if (!mode) runAll()
else {
  const require = createRequire(import.meta.url)
  // sherpa's own loader swallows the reason a binary would not load, so ask for the binary itself first.
  if (mode === 'load') require(`sherpa-onnx-${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}/sherpa-onnx.node`)
  const sherpa = require('sherpa-onnx-node')
  if (mode === 'load') emit({ kind: 'load', loaded: true, version: sherpa.version ?? null })
  else if (mode === 'stt') await stt(sherpa)
  else if (mode === 'tts') await tts(sherpa)
  else if (mode === 'readback') await readback(sherpa)
  process.exit(0)
}

function recognizer(sherpa, name, threads) {
  const d = path.join(MODELS, STT[name])
  return new sherpa.OnlineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: { transducer: { encoder: path.join(d, 'encoder.int8.onnx'), decoder: path.join(d, 'decoder.int8.onnx'), joiner: path.join(d, 'joiner.int8.onnx') }, tokens: path.join(d, 'tokens.txt'), numThreads: threads, provider: 'cpu' },
  })
}

/** Streams one utterance in microphone-sized chunks. `steps` are the feeds that ran the model, each owed one 560 ms window. */
function transcribe(rec, pcm, times) {
  const s = rec.createStream()
  for (let i = 0; i < pcm.length; i += CHUNK) {
    const t = performance.now()
    s.acceptWaveform({ sampleRate: 16000, samples: pcm.slice(i, i + CHUNK) })
    let ran = false
    while (rec.isReady(s)) { rec.decode(s); ran = true }
    const ms = performance.now() - t
    times?.feeds.push(ms)
    if (ran) times?.steps.push(ms)
  }
  const t = performance.now()
  s.acceptWaveform({ sampleRate: 16000, samples: new Float32Array(16000) })
  s.inputFinished()
  while (rec.isReady(s)) rec.decode(s)
  times?.finals.push(performance.now() - t)
  return rec.getResult(s).text.trim()
}

async function stt(sherpa) {
  const utts = JSON.parse(fs.readFileSync(path.join(AUDIO, 'refs.json'), 'utf8'))
  for (const u of utts) u.pcm = Float32Array.from(sherpa.readWave(path.join(AUDIO, `${u.id}.wav`), false).samples)
  const t0 = performance.now()
  const rec = recognizer(sherpa, model, numThreads)
  const loadMs = Math.round(performance.now() - t0)
  transcribe(rec, utts[0].pcm) // warm-up, not counted
  await settle()
  const times = { feeds: [], steps: [], finals: [] }
  let errs = 0, words = 0, audio = 0, wall = 0, maxRss = 0
  const cpu0 = process.cpuUsage()
  for (const u of utts) {
    const t = performance.now()
    const hyp = transcribe(rec, u.pcm, times)
    wall += (performance.now() - t) / 1000
    const r = norm(u.ref)
    errs += edits(r, norm(hyp)); words += r.length; audio += u.pcm.length / 16000
    maxRss = Math.max(maxRss, process.memoryUsage().rss)
    await settle()
  }
  const cpu = process.cpuUsage(cpu0)
  emit({
    kind: 'stt', model, numThreads, utts: utts.length, audioS: Math.round(audio), loadMs,
    xRealtime: +(audio / wall).toFixed(1), werPct: +((100 * errs) / words).toFixed(2),
    coresWhileLive: +((cpu.user + cpu.system) / 1e6 / audio).toFixed(2),
    feedP50: pct(times.feeds, .5), feedP95: pct(times.feeds, .95), feedMax: pct(times.feeds, 1),
    stepP50: pct(times.steps, .5), stepP95: pct(times.steps, .95),
    finalP50: pct(times.finals, .5), finalP95: pct(times.finals, .95),
    maxRssMB: Math.round(maxRss / 1048576), peakRssMB: peakRssMB(),
  })
}

async function tts(sherpa) {
  const d = path.join(MODELS, TTS[model])
  const f = (n) => path.join(d, n)
  let config, generationConfig
  if (model === 'supertonic') {
    config = { supertonic: { durationPredictor: f('duration_predictor.int8.onnx'), textEncoder: f('text_encoder.int8.onnx'), vectorEstimator: f('vector_estimator.int8.onnx'), vocoder: f('vocoder.int8.onnx'), ttsJson: f('tts.json'), unicodeIndexer: f('unicode_indexer.bin'), voiceStyle: f('voice.bin') } }
    generationConfig = new sherpa.GenerationConfig({ sid: 6, speed: 1.1, numSteps: 8, extra: { lang: 'en' } })
  } else {
    config = { pocket: { lmFlow: f('lm_flow.int8.onnx'), lmMain: f('lm_main.int8.onnx'), encoder: f('encoder.onnx'), decoder: f('decoder.int8.onnx'), textConditioner: f('text_conditioner.onnx'), vocabJson: f('vocab.json'), tokenScoresJson: f('token_scores.json') } }
    const ref = sherpa.readWave(f(path.join('test_wavs', 'bria.wav')), false)
    generationConfig = new sherpa.GenerationConfig({ speed: 1, referenceAudio: ref.samples, referenceSampleRate: ref.sampleRate, numSteps: 1 })
  }
  const t0 = performance.now()
  const engine = await sherpa.OfflineTts.createAsync({ model: { ...config, numThreads, provider: 'cpu' }, maxNumSentences: 1 })
  const loadMs = Math.round(performance.now() - t0)
  const speak = async (text) => {
    const t = performance.now()
    let first = null
    const a = await engine.generateAsync({ text, sid: 0, speed: 1, enableExternalBuffer: false, generationConfig, onProgress: () => { first ??= performance.now() - t; return 1 } })
    return { a, first, ms: performance.now() - t }
  }
  await speak('Warm up.')
  fs.mkdirSync(OUT, { recursive: true })
  const lines = []
  for (const [i, text] of TEXTS.entries()) {
    const { a, first, ms } = await speak(text)
    const s = a.samples.length / a.sampleRate
    if (i === 2) sherpa.writeWave(path.join(OUT, `${model}-${numThreads}.wav`), { samples: a.samples, sampleRate: a.sampleRate })
    lines.push({ chars: text.length, audioS: +s.toFixed(2), firstAudioMs: first === null ? null : Math.round(first), genMs: Math.round(ms), xRealtime: +((s * 1000) / ms).toFixed(1) })
  }
  emit({ kind: 'tts', model, numThreads, loadMs, peakRssMB: peakRssMB(), lines })
}

async function readback(sherpa) {
  const rec = recognizer(sherpa, 'nemotron-en', Math.min(4, os.cpus().length))
  for (const file of fs.readdirSync(OUT).filter((f) => f.endsWith('.wav')).sort()) {
    const w = sherpa.readWave(path.join(OUT, file), false)
    const pcm = w.sampleRate === 16000 ? w.samples : new sherpa.LinearResampler(w.sampleRate, 16000).flush(w.samples)
    // Half a second of quiet first: real microphone audio never starts on the first phoneme.
    const padded = new Float32Array(pcm.length + 8000)
    padded.set(pcm, 8000)
    const text = transcribe(rec, padded)
    emit({ kind: 'readback', file, wordErrors: edits(norm(TEXTS[2]), norm(text)), text })
    await settle()
  }
}

function runAll() {
  const machine = {
    runner: process.env.RUNNER_LABEL ?? os.hostname(), platform: process.platform, arch: process.arch, expectedArch: process.env.EXPECT_ARCH ?? null,
    cpu: os.cpus()[0]?.model.trim(), processorId: process.env.PROCESSOR_IDENTIFIER ?? null, cores: os.cpus().length,
    memGB: Math.round(os.totalmem() / 2 ** 30), os: `${os.type()} ${os.release()}`, node: process.version,
  }
  console.log('MACHINE', JSON.stringify(machine))
  if (machine.expectedArch && machine.arch !== machine.expectedArch) throw new Error(`Node is ${machine.arch}, not ${machine.expectedArch}: this would measure emulation`)
  const results = [], failures = []
  const child = (...args) => {
    const r = spawnSync(process.execPath, ['--expose-gc', path.join(HERE, 'bench.mjs'), ...args], { encoding: 'utf8', timeout: 8 * 60_000, maxBuffer: 1 << 28 })
    const found = (r.stdout ?? '').split(/\r?\n/).filter((l) => l.startsWith(MARK)).map((l) => JSON.parse(l.slice(MARK.length)))
    for (const f of found) { console.log(JSON.stringify(f)); results.push(f) }
    if (r.status !== 0 || found.length === 0) {
      const failure = { args: args.join(' '), status: r.status, signal: r.signal, error: r.error?.message, stderr: (r.stderr ?? '').slice(-1500) }
      console.log('FAILED', JSON.stringify(failure, null, 1)); failures.push(failure)
    }
    return found
  }
  if (child('load').length) {
    for (const m of Object.keys(STT)) for (const t of [2, 4]) child('stt', m, String(t))
    for (const m of Object.keys(TTS)) for (const t of [2, 4]) child('tts', m, String(t))
    if (fs.existsSync(OUT)) child('readback')
  }
  fs.writeFileSync(path.join(HERE, 'results.json'), JSON.stringify({ machine, results, failures }, null, 1))
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary({ machine, results, failures }))
  process.exit(failures.length ? 1 : 0)
}

function summary({ machine: m, results, failures }) {
  const of = (k) => results.filter((r) => r.kind === k)
  return [
    `## ${m.runner}: ${m.cpu} (${m.cores} cores, ${m.memGB} GB), ${m.platform} ${m.arch}, Node ${m.node}`, '',
    '| STT | threads | x realtime | WER % | 560 ms step p50/p95 ms | feed p50/p95/max ms | finalize p50/p95 ms | load ms | peak MB |', '|---|---|---|---|---|---|---|---|---|',
    ...of('stt').map((r) => `| ${r.model} | ${r.numThreads} | ${r.xRealtime} | ${r.werPct} | ${r.stepP50}/${r.stepP95} | ${r.feedP50}/${r.feedP95}/${r.feedMax} | ${r.finalP50}/${r.finalP95} | ${r.loadMs} | ${r.peakRssMB} |`), '',
    '| TTS | threads | x realtime per sentence | first audio ms per sentence | load ms | peak MB |', '|---|---|---|---|---|---|',
    ...of('tts').map((r) => `| ${r.model} | ${r.numThreads} | ${r.lines.map((l) => l.xRealtime).join(' / ')} | ${r.lines.map((l) => l.firstAudioMs).join(' / ')} | ${r.loadMs} | ${r.peakRssMB} |`), '',
    ...of('readback').map((r) => `- read back ${r.file}: ${r.wordErrors} word errors: ${r.text}`), '',
    ...(failures.length ? ['**Failed:** ' + failures.map((f) => `${f.args} (status ${f.status})`).join(', '), ''] : []),
  ].join('\n')
}
