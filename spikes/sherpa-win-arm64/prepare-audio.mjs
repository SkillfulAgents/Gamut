// Linux only: picks evenly spaced LibriSpeech test-clean utterances and writes them as 16 kHz mono WAV,
// so the benchmark runners need no FLAC decoder.
// usage: node prepare-audio.mjs <LibriSpeech/test-clean dir> <out dir> <count>
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
const [root, out, count] = process.argv.slice(2)
const N = Number(count)
const all = []
for (const sp of fs.readdirSync(root).sort()) {
  for (const ch of fs.readdirSync(`${root}/${sp}`).sort()) {
    const dir = `${root}/${sp}/${ch}`
    for (const line of fs.readFileSync(`${dir}/${sp}-${ch}.trans.txt`, 'utf8').trim().split('\n')) {
      const i = line.indexOf(' ')
      all.push({ id: line.slice(0, i), flac: `${dir}/${line.slice(0, i)}.flac`, ref: line.slice(i + 1) })
    }
  }
}
fs.mkdirSync(out, { recursive: true })
const utts = Array.from({ length: N }, (_, i) => all[Math.floor((i * all.length) / N)])
for (const u of utts) execFileSync('flac', ['-d', '-s', '-f', '-o', `${out}/${u.id}.wav`, u.flac])
fs.writeFileSync(`${out}/refs.json`, JSON.stringify(utts.map(({ id, ref }) => ({ id, ref })), null, 1))
console.log(`${utts.length} utterances of ${all.length}`)
