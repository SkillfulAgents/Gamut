// The workspace's pack: a copy in the store of the files a container had on its disk when it last
// stopped, as one tar compressed with zstd, so that the next start downloads one object instead of
// each file. The files at their paths in the store stay what the workspace is: the pack is only a
// faster way to fill the disk, and a start with no usable pack copies the files one by one.
// AgentDurableObject keeps which pack is current (src/cf/objects/cloudflare-agent.ts).
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'

const ZSTD_LEVEL = 3
// A pack download that sends no bytes for this long is ended. A connection cut on the way can leave
// the reader waiting for minutes (fetch's own body timeout), and the retry waits behind it.
export const PACK_STALL_MS = 30_000

/**
 * What a pack can hold, from the saved entries of a container that saved everything: each entry with
 * what a restore needs, and `packed` unless it is a file this container reads from the store (a cold
 * file: packing it would download it). The agent's object then leaves more files out (packAndSeal).
 * `stale` names the files whose version the store gives only once the container has exited (changes
 * held at the paths of cold files): the next start reads those from the store.
 */
export function packManifest(saved, cold, excluded) {
  const entries = []
  const stale = []
  for (const [rel, entry] of saved) {
    if (excluded.has(rel.split('/')[0])) continue
    if (entry.kind === 'file' && !entry.version) {
      stale.push(rel)
      continue
    }
    const packed = entry.kind !== 'file' || !cold.has(rel)
    entries.push({
      path: rel,
      kind: entry.kind,
      mode: entry.mode ?? null,
      ...(entry.kind === 'file' ? { size: entry.size, mtimeMs: entry.mtimeMs } : {}),
      ...(entry.kind === 'symlink' ? { target: entry.target } : {}),
      ...(entry.version ? { version: entry.version } : {}),
      packed,
    })
  }
  // In path order: a folder comes before what is in it, so unpacking makes it with its own mode.
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { entries, stale }
}

/**
 * The pack of `paths` under `workspace`, as a stream of tar.zst, and `done`, which fails when tar
 * could not read one of them: a pack is used only once `done` has settled without an error.
 */
export function packStream(workspace, paths) {
  // Each path is a name, never an option, and a folder brings only itself: the list names what is packed.
  // posix keeps each file's time to the nanosecond (gnu only whole seconds); atime and ctime are not restored, so not kept.
  const tar = spawn('tar', ['-c', '-f', '-', '-C', workspace, '--format=posix', '--pax-option=delete=atime,delete=ctime', '--null', '--verbatim-files-from', '--no-recursion', '-T', '-'], { stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  tar.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const done = new Promise((resolve, reject) => {
    tar.on('error', reject)
    tar.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited with ${code}: ${stderr.slice(0, 500)}`))))
  })
  tar.stdin.end(paths.map((rel) => `${rel}\0`).join(''))
  const stream = tar.stdout.pipe(zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } }))
  return { stream, done }
}

/**
 * Unpacks a tar.zst `body` (a web stream) into `workspace`, with the modes and times it holds,
 * leaving out `skip` and everything under each of those paths.
 */
export async function unpack(body, workspace, skip, stallMs = PACK_STALL_MS) {
  const args = ['-x', '-f', '-', '-C', workspace, '-p', '--no-same-owner']
  let list = null
  if (skip.length > 0) {
    // tar reads --exclude-from by lines and strips each line's trailing spaces (--null does not change
    // that), so a path that ends in whitespace or holds a line break goes on the command line as it is.
    const odd = (rel) => /\s$|\n/.test(rel)
    list = path.join(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pack-')), 'skip')
    await fs.promises.writeFile(list, skip.filter((rel) => !odd(rel)).map((rel) => `${rel}\n`).join(''))
    args.push('--anchored', '--no-wildcards', '--exclude-from', list, ...skip.filter(odd).map((rel) => `--exclude=${rel}`))
  }
  try {
    const tar = spawn('tar', args, { stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    tar.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const exited = new Promise((resolve, reject) => {
      tar.on('error', reject)
      tar.on('close', resolve)
    })
    let received = 0
    let stall = null
    const counting = new Transform({
      transform(chunk, _encoding, done) {
        received += chunk.length
        stall.refresh()
        done(null, chunk)
      },
      flush(done) {
        clearTimeout(stall)
        done()
      },
      destroy(error, done) {
        clearTimeout(stall)
        done(error)
      },
    })
    stall = setTimeout(() => counting.destroy(new Error(`no bytes of the pack arrived for ${stallMs} ms`)), stallMs)
    try {
      await pipeline(Readable.fromWeb(body), counting, zlib.createZstdDecompress(), tar.stdin)
    } catch (error) {
      // The pipeline says only that a stream closed early; tar's exit says whether tar or the download stopped.
      const code = await exited
      throw new Error(`unpacking stopped after ${received} bytes of the pack (${error.message}); tar exited with ${code}${stderr ? `: ${stderr.slice(0, 500)}` : ''}`, { cause: error })
    }
    const code = await exited
    if (code !== 0) throw new Error(`tar exited with ${code}: ${stderr.slice(0, 500)}`)
  } finally {
    if (list) await fs.promises.rm(path.dirname(list), { recursive: true, force: true })
  }
}
