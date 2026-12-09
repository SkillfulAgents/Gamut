// Loads sherpa in an Electron utilityProcess and transcribes one utterance, while watching main's event loop.
const { app, utilityProcess } = require('electron')
const fs = require('fs')
const path = require('path')

if (process.parentPort) {
  try {
    const sherpa = require('sherpa-onnx-node')
    const d = path.join(__dirname, 'models', 'sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11')
    const audio = path.join(__dirname, 'audio')
    const { id, ref } = JSON.parse(fs.readFileSync(path.join(audio, 'refs.json'), 'utf8'))[0]
    const pcm = sherpa.readWave(path.join(audio, `${id}.wav`), false).samples
    const rec = new sherpa.OnlineRecognizer({ featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: { transducer: { encoder: path.join(d, 'encoder.int8.onnx'), decoder: path.join(d, 'decoder.int8.onnx'), joiner: path.join(d, 'joiner.int8.onnx') }, tokens: path.join(d, 'tokens.txt'), numThreads: 4, provider: 'cpu' } })
    const s = rec.createStream()
    const t = performance.now()
    for (let i = 0; i < pcm.length; i += 1280) { s.acceptWaveform({ sampleRate: 16000, samples: pcm.slice(i, i + 1280) }); while (rec.isReady(s)) rec.decode(s) }
    s.acceptWaveform({ sampleRate: 16000, samples: new Float32Array(16000) })
    s.inputFinished()
    while (rec.isReady(s)) rec.decode(s)
    const ms = performance.now() - t
    process.parentPort.postMessage({ arch: process.arch, xRealtime: +((pcm.length / 16) / ms).toFixed(1), text: rec.getResult(s).text, ref })
  } catch (e) { process.parentPort.postMessage({ error: String((e && e.stack) || e) }) }
} else {
  const finish = (code, line) => {
    console.log('ELECTRON', line)
    fs.writeFileSync(path.join(__dirname, 'electron-result.txt'), `${line}\n`)
    app.exit(code)
  }
  setTimeout(() => finish(1, 'timed out after 120 s'), 120_000)
  app.whenReady().then(() => {
    let lag = 0, last = performance.now()
    setInterval(() => { const n = performance.now(); lag = Math.max(lag, n - last - 5); last = n }, 5)
    const child = utilityProcess.fork(__filename, [], { stdio: 'inherit' })
    child.on('message', (m) => finish(m.error ? 1 : 0, JSON.stringify({ electron: process.versions.electron, mainLagMs: Math.round(lag), ...m })))
    child.on('exit', (c) => finish(1, `utilityProcess exited with ${c} before answering`))
  })
}
