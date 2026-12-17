import { createHash } from 'node:crypto'
import { deflateSync, inflateSync } from 'node:zlib'
import { z } from 'zod'
import { objectSha, type GitObject, type GitType } from './objects'
import type { StoredObject } from './store'

const TYPES: Record<number, GitType> = { 1: 'commit', 2: 'tree', 3: 'blob', 4: 'tag' }
const CODES: Record<GitType, number> = { commit: 1, tree: 2, blob: 3, tag: 4 }
const OFS_DELTA = 6
const REF_DELTA = 7

export interface PackLimits { objects: number; objectBytes: number; totalBytes: number }

export class PackError extends Error {}

function entryHeader(code: number, size: number): Buffer {
  const bytes = [(code << 4) | (size & 0x0f)]
  for (size = Math.floor(size / 16); size > 0; size = Math.floor(size / 128)) {
    bytes[bytes.length - 1] |= 0x80
    bytes.push(size & 0x7f)
  }
  return Buffer.from(bytes)
}

/** A pack of whole objects, each already deflated: no deltas, which costs bytes and saves host CPU. Written as the objects arrive, so it can stream. */
export async function* writePack(count: number, objects: AsyncIterable<StoredObject> | Iterable<StoredObject>): AsyncGenerator<Buffer> {
  const hash = createHash('sha1')
  const hashed = (chunk: Buffer) => (hash.update(chunk), chunk)
  const head = Buffer.alloc(12)
  head.write('PACK')
  head.writeUInt32BE(2, 4)
  head.writeUInt32BE(count, 8)
  yield hashed(head)
  for await (const object of objects) {
    yield hashed(entryHeader(CODES[object.type], object.size))
    yield hashed(object.deflated)
  }
  yield hash.digest()
}

export const deflate = (body: Buffer) => deflateSync(body)

/** Node's `inflateSync` with `info: true`, which its types do not describe. */
const inflateInfoSchema = z.object({ buffer: z.instanceof(Buffer), engine: z.object({ bytesWritten: z.number() }) })

function inflateAt(pack: Buffer, at: number, size: number, limits: PackLimits): { body: Buffer; next: number } {
  if (size > limits.objectBytes) throw new PackError(`an object is over ${limits.objectBytes} bytes`)
  // The pack does not record compressed lengths: zlib reports how much input the stream used.
  const result: unknown = inflateSync(pack.subarray(at, pack.length - 20), { info: true, maxOutputLength: Math.max(size, 1) })
  const inflated = inflateInfoSchema.safeParse(result)
  if (!inflated.success) throw new PackError('zlib here does not report how much input it used')
  const { buffer, engine } = inflated.data
  if (buffer.length !== size) throw new PackError('an object does not match its size')
  return { body: buffer, next: at + engine.bytesWritten }
}

function varint(delta: Buffer, at: number): [number, number] {
  let value = 0
  let shift = 0
  for (;;) {
    const byte = delta[at++]
    if (byte === undefined) throw new PackError('a delta is truncated')
    value += (byte & 0x7f) * 2 ** shift
    shift += 7
    if (!(byte & 0x80)) return [value, at]
  }
}

function applyDelta(base: Buffer, delta: Buffer, limits: PackLimits): Buffer {
  let [size, at] = varint(delta, 0)
  if (size !== base.length) throw new PackError('a delta does not match its base')
  ;[size, at] = varint(delta, at)
  if (size > limits.objectBytes) throw new PackError(`an object is over ${limits.objectBytes} bytes`)
  const out = Buffer.alloc(size)
  let written = 0
  while (at < delta.length) {
    const op = delta[at++]
    if (op & 0x80) {
      let offset = 0
      let length = 0
      for (let bit = 0; bit < 4; bit++) if (op & (1 << bit)) offset += delta[at++] * 2 ** (8 * bit)
      for (let bit = 0; bit < 3; bit++) if (op & (0x10 << bit)) length += delta[at++] << (8 * bit)
      if (length === 0) length = 0x10000
      if (offset + length > base.length || written + length > size) throw new PackError('a delta copies out of range')
      base.copy(out, written, offset, offset + length)
      written += length
    } else if (op) {
      if (written + op > size || at + op > delta.length) throw new PackError('a delta inserts out of range')
      delta.copy(out, written, at, at + op)
      written += op
      at += op
    } else {
      throw new PackError('a delta has a reserved instruction')
    }
  }
  if (written !== size) throw new PackError('a delta is truncated')
  return out
}

/**
 * Every object in a pack, deltas resolved. A thin pack's bases come from `base`, the objects the host
 * already has. Limits apply before each inflate, so a hostile pack costs no more than they allow.
 */
export async function readPack(pack: Buffer, base: (sha: string) => Promise<GitObject | null>, limits: PackLimits): Promise<Map<string, GitObject>> {
  if (pack.length < 32 || pack.toString('latin1', 0, 4) !== 'PACK' || ![2, 3].includes(pack.readUInt32BE(4))) throw new PackError('not a pack')
  if (!createHash('sha1').update(pack.subarray(0, -20)).digest().equals(pack.subarray(-20))) throw new PackError('the pack checksum is wrong')
  const count = pack.readUInt32BE(8)
  if (count > limits.objects) throw new PackError(`the push has more than ${limits.objects} objects`)
  const byOffset = new Map<number, GitObject>()
  const objects = new Map<string, GitObject>()
  let total = 0
  const keep = (offset: number, object: GitObject) => {
    total += object.body.length
    if (total > limits.totalBytes) throw new PackError(`the push is over ${limits.totalBytes} bytes`)
    byOffset.set(offset, object)
    objects.set(objectSha(object), object)
  }
  let at = 12
  for (let index = 0; index < count; index++) {
    const start = at
    let byte = pack[at++]
    const code = (byte >> 4) & 7
    let size = byte & 0x0f
    for (let shift = 4; byte & 0x80; shift += 7) {
      byte = pack[at++]
      size += (byte & 0x7f) * 2 ** shift
    }
    if (code === OFS_DELTA) {
      byte = pack[at++]
      let distance = byte & 0x7f
      while (byte & 0x80) {
        byte = pack[at++]
        distance = (distance + 1) * 128 + (byte & 0x7f)
      }
      const from = byOffset.get(start - distance)
      if (!from) throw new PackError('a delta names a base outside the pack')
      const delta = inflateAt(pack, at, size, limits)
      at = delta.next
      keep(start, { type: from.type, body: applyDelta(from.body, delta.body, limits) })
    } else if (code === REF_DELTA) {
      const sha = pack.toString('hex', at, at + 20)
      at += 20
      const delta = inflateAt(pack, at, size, limits)
      at = delta.next
      const from = objects.get(sha) ?? await base(sha)
      if (!from) throw new PackError(`a delta names a missing base ${sha}`)
      keep(start, { type: from.type, body: applyDelta(from.body, delta.body, limits) })
    } else {
      const type = TYPES[code]
      if (!type) throw new PackError('an object has an unknown type')
      const inflated = inflateAt(pack, at, size, limits)
      at = inflated.next
      keep(start, { type, body: inflated.body })
    }
  }
  if (at !== pack.length - 20) throw new PackError('the pack has trailing bytes')
  return objects
}
