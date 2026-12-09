// Downloads the pinned model archives, checks their sha256 and unpacks them into ./models.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const BASE = 'https://github.com/k2-fsa/sherpa-onnx/releases/download'
const ARCHIVES = [
  ['asr-models', 'sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11', 'c6bf5e0df765f9d5b43bc9e0536d4b4b3e7d40bdf5ecf13e45f134c51c05ae3a'],
  ['asr-models', 'sherpa-onnx-nemotron-speech-streaming-en-0.6b-560ms-int8-2026-04-25', '78e2b79fcf7271553a74402a76b771b09ea40117a39566a79f52235b23db6358'],
  ['tts-models', 'sherpa-onnx-supertonic-3-tts-int8-2026-05-11', '82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427'],
  ['tts-models', 'sherpa-onnx-pocket-tts-int8-2026-01-26', 'f4da7c7bd465f7b91e89191487fe90504396a51d6f0bcf94d0787633e2657293'],
]
const dir = path.join(import.meta.dirname, 'models')
fs.mkdirSync(dir, { recursive: true })
// Windows' own tar is bsdtar and reads bz2; a GNU tar from Git would take "D:" in a path for a host.
const tar = process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : 'tar'

await Promise.all(ARCHIVES.map(async ([tag, name, sha256]) => {
  const file = path.join(dir, `${name}.tar.bz2`)
  const t = Date.now()
  const res = await fetch(`${BASE}/${tag}/${name}.tar.bz2`)
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`)
  const hash = createHash('sha256')
  await pipeline(Readable.fromWeb(res.body), async function* (chunks) { for await (const c of chunks) { hash.update(c); yield c } }, fs.createWriteStream(file))
  const got = hash.digest('hex')
  if (got !== sha256) throw new Error(`${name}: sha256 ${got}, expected ${sha256}`)
  console.log(name, `${Math.round(fs.statSync(file).size / 1e6)} MB in ${((Date.now() - t) / 1000).toFixed(0)} s`)
}))
for (const [, name] of ARCHIVES) {
  execFileSync(tar, ['-xjf', `${name}.tar.bz2`], { cwd: dir, stdio: 'inherit' })
  fs.rmSync(path.join(dir, `${name}.tar.bz2`))
}
console.log(fs.readdirSync(dir).join('\n'))
