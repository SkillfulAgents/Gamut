import { gunzipSync, inflateSync } from 'node:zlib'
import pLimit from 'p-limit'
import { captureException } from '@shared/lib/error-reporting'
import { decodeCommit, decodeTree } from './objects'
import { readPack, writePack, PackError, type PackLimits } from './pack'
import { DELIM, FLUSH, line, pkt, readPackets } from './pkt'
import type { GitStore, StoredObject } from './store'

/** One drive as a git repository with a single branch. */
export interface GitRepo {
  branch: string
  store: GitStore
  /** The head clients see: the ref listing runs the freshness check, a fetch does not. Null while the first copy is made. */
  head(options: { check: boolean }): Promise<string | null>
  /** Publishes `next` on top of `previous`, the head the pusher saw. Null on success, else the refusal shown to the pusher. */
  publish(previous: string, next: string): Promise<string | null>
}

const PREPARING = 'This drive is still copying from GitHub. Try again in a minute.'
const ZERO = '0'.repeat(40)
export const PUSH_LIMITS: PackLimits = { objects: 50_000, objectBytes: 16_000_000, totalBytes: 16_000_000 }
/** Side-band data packets carry at most 65,515 bytes after the length and the band byte. */
const BAND = 65_515
const FETCH_READS = 32
/** Blob bytes a fetch keeps from reading its wants; past this, a blob is read again when the pack reaches it. */
const HELD_BYTES = 16_000_000

const respond = (type: string, body: Buffer[] | ReadableStream<Uint8Array>) => new Response(Array.isArray(body) ? Buffer.concat(body) : body, {
  headers: { 'Content-Type': `application/x-${type}`, 'Cache-Control': 'no-cache' },
})

/** v2 for fetches, which ArtifactFS asks for. v0 for pushes, which git still speaks for receive-pack. */
export async function infoRefs(repo: GitRepo, service: string): Promise<Response> {
  if (service === 'git-upload-pack') {
    return respond('git-upload-pack-advertisement', [
      pkt('version 2\n'), pkt('agent=gamut\n'), pkt('ls-refs=unborn\n'), pkt('fetch=filter\n'), pkt('object-format=sha1\n'), FLUSH,
    ])
  }
  const head = await repo.head({ check: true })
  const caps = 'report-status ofs-delta agent=gamut'
  return respond('git-receive-pack-advertisement', [
    pkt('# service=git-receive-pack\n'), FLUSH,
    pkt(head ? `${head} refs/heads/${repo.branch}\0${caps}\n` : `${ZERO} capabilities^{}\0${caps}\n`), FLUSH,
  ])
}

/** Git gzips a request over 1 KB, as when a checkout fetches many files at once. */
export function requestBody(body: Buffer, encoding: string | undefined, maxBytes: number): Buffer {
  return encoding === 'gzip' ? gunzipSync(body, { maxOutputLength: maxBytes }) : body
}

export async function uploadPack(repo: GitRepo, body: Buffer): Promise<Response> {
  const lines = readPackets(body).packets.map(line)
  const command = lines.find(value => value?.startsWith('command='))?.slice('command='.length)
  const args = lines.slice(lines.indexOf(null) + 1).filter((value): value is string => !!value)
  if (command === 'ls-refs') return lsRefs(repo, args)
  if (command === 'fetch') return fetch(repo, args)
  return respond('git-upload-pack-result', [pkt(`ERR unknown command ${command}\n`), FLUSH])
}

async function lsRefs(repo: GitRepo, args: string[]): Promise<Response> {
  const head = await repo.head({ check: true })
  if (!head) return respond('git-upload-pack-result', [pkt(`ERR ${PREPARING}\n`), FLUSH])
  const prefixes = args.filter(arg => arg.startsWith('ref-prefix ')).map(arg => arg.slice('ref-prefix '.length))
  const symrefs = args.includes('symrefs')
  const refs = [
    { name: 'HEAD', text: `${head} HEAD${symrefs ? ` symref-target:refs/heads/${repo.branch}` : ''}` },
    { name: `refs/heads/${repo.branch}`, text: `${head} refs/heads/${repo.branch}` },
  ].filter(ref => !prefixes.length || prefixes.some(prefix => ref.name.startsWith(prefix)))
  return respond('git-upload-pack-result', [...refs.map(ref => pkt(`${ref.text}\n`)), FLUSH])
}

/** What a fetch sends: new commits back to what the client has, each tree diffed against its first parent's. */
async function fetch(repo: GitRepo, args: string[]): Promise<Response> {
  if (!await repo.head({ check: false })) return respond('git-upload-pack-result', [pkt(`ERR ${PREPARING}\n`), FLUSH])
  const wants = args.filter(arg => arg.startsWith('want ')).map(arg => arg.slice(5))
  const haves = args.filter(arg => arg.startsWith('have ')).map(arg => arg.slice(5))
  const blobs = !args.some(arg => arg.startsWith('filter blob:none'))
  // Each object is its own blob-store read, so reads run side by side: one at a time, a cloud host serves about ten a second.
  const limit = pLimit(FETCH_READS)
  const fetchObject = (sha: string) => {
    const object = limit(async () => {
      const stored = await repo.store.raw(sha)
      if (!stored) throw new Error(`missing object ${sha}`)
      return stored
    })
    // A failed read is reported once by its caller, not again as unhandled by the siblings still in flight.
    object.catch(() => {})
    return object
  }
  const loaded = new Map<string, Promise<StoredObject>>()
  const load = (sha: string) => {
    let object = loaded.get(sha)
    if (!object) loaded.set(sha, object = fetchObject(sha))
    return object
  }
  const read = async (sha: string) => {
    const object = await load(sha)
    return { ...object, body: () => inflateSync(object.deflated) }
  }
  const common = (await Promise.all(haves.map(async sha => (await repo.store.raw(sha))?.type === 'commit' ? sha : null))).filter(sha => sha !== null)
  const send = new Set<string>()
  const known = new Set(common)

  // A walk sends only what differs from its base, so a tree met again against another base (a revert) is walked again.
  const walked = new Set<string>()
  const walkTree = async (sha: string, base: string | null): Promise<void> => {
    if (sha === base || walked.has(sha) || walked.has(`${sha} ${base}`)) return
    walked.add(base ? `${sha} ${base}` : sha)
    send.add(sha)
    const entries = decodeTree((await read(sha)).body())
    const before = new Map(base ? decodeTree((await read(base)).body()).map(entry => [entry.name, entry]) : [])
    const subtrees: Promise<void>[] = []
    for (const entry of entries) {
      const old = before.get(entry.name)
      if (entry.mode === '40000') subtrees.push(walkTree(entry.sha, old?.mode === '40000' ? old.sha : null))
      else if (blobs && entry.mode !== '160000' && old?.sha !== entry.sha) send.add(entry.sha)
    }
    await Promise.all(subtrees)
  }

  try {
    const commits: string[] = []
    const types = new Map<string, StoredObject['type']>()
    let held = 0
    await Promise.all(wants.map(async sha => {
      const object = await load(sha)
      types.set(sha, object.type)
      if (object.type === 'blob' && (held += object.deflated.length) > HELD_BYTES) loaded.delete(sha)
    }))
    for (const want of wants) {
      if (types.get(want) !== 'commit') {
        if (types.get(want) === 'tree') await walkTree(want, null)
        else send.add(want)
        continue
      }
      const queue = [want]
      while (queue.length) {
        const sha = queue.shift()!
        if (known.has(sha)) continue
        known.add(sha)
        commits.push(sha)
        queue.push(...decodeCommit((await read(sha)).body()).parents)
      }
    }
    for (const sha of commits) {
      send.add(sha)
      const commit = decodeCommit((await read(sha)).body())
      const parent = commit.parents[0] ? decodeCommit((await read(commit.parents[0])).body()).tree : null
      await walkTree(commit.tree, parent)
    }
  } catch (error) {
    limit.clearQueue()
    return respond('git-upload-pack-result', [pkt(`ERR ${error instanceof Error ? error.message : 'fetch failed'}\n`), FLUSH])
  }

  // The pack streams out as objects are read, so a fetch holds a window of reads rather than every file it sends.
  const order = [...send]
  const take = (sha: string) => {
    const object = loaded.get(sha) ?? fetchObject(sha)
    loaded.delete(sha)
    return object
  }
  async function* objects() {
    const ahead = order.slice(0, FETCH_READS).map(take)
    for (let at = ahead.length; ahead.length; at++) {
      const object = await ahead.shift()!
      if (at < order.length) ahead.push(take(order[at]))
      yield object
    }
  }
  const pack = writePack(order.length, objects())
  const head: Buffer[] = args.includes('done') ? [] : [
    pkt('acknowledgments\n'), ...(common.length ? common.map(sha => pkt(`ACK ${sha}\n`)) : [pkt('NAK\n')]), pkt('ready\n'), DELIM,
  ]
  return respond('git-upload-pack-result', new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of [...head, pkt('packfile\n')]) controller.enqueue(chunk)
    },
    async pull(controller) {
      try {
        const { done, value } = await pack.next()
        if (done) {
          controller.enqueue(FLUSH)
          return controller.close()
        }
        for (let at = 0; at < value.length; at += BAND) controller.enqueue(pkt(Buffer.concat([Buffer.from([1]), value.subarray(at, at + BAND)])))
      } catch (error) {
        captureException(error, { tags: { area: 'gamut-drives', op: 'git-fetch' } })
        // Band 3 is git's error channel: the client stops with this message instead of reading a cut pack.
        controller.enqueue(pkt(Buffer.concat([Buffer.from([3]), Buffer.from('the drive could not be read, try again\n')])))
        controller.close()
      }
    },
    cancel: async () => { await pack.return(undefined) },
  }))
}

/** Accepts one fast-forward of the drive's branch, stores its objects, then publishes it. */
export async function receivePack(repo: GitRepo, body: Buffer): Promise<Response> {
  const { packets, rest } = readPackets(body, true)
  const commands = packets.map(line).filter((value): value is string => !!value).map(value => value.split('\0')[0].split(' '))
  const report = (unpack: string, ref: string, refusal: string | null) => respond('git-receive-pack-result', [
    pkt(`unpack ${unpack}\n`), pkt(refusal ? `ng ${ref} ${refusal}\n` : `ok ${ref}\n`), FLUSH,
  ])
  const [command] = commands
  const ref = command?.[2] ?? `refs/heads/${repo.branch}`
  if (commands.length !== 1 || ref !== `refs/heads/${repo.branch}`) return report('ok', ref, `only ${repo.branch} can be pushed`)
  const [previous, next] = command
  if (next === ZERO) return report('ok', ref, 'the branch cannot be deleted')
  const head = await repo.head({ check: false })
  if (!head) return report('ok', ref, PREPARING)
  if (previous !== head) return report('ok', ref, 'the drive moved: run git pull (merge) and push again')

  let objects
  try {
    objects = rest.length ? await readPack(rest, sha => repo.store.get(sha), PUSH_LIMITS) : new Map()
  } catch (error) {
    const reason = error instanceof PackError ? error.message : 'the pack could not be read'
    return report(reason, ref, reason)
  }
  // Fast-forward only: the old head must be reached through commits this push carries.
  const queue = [next]
  const seen = new Set<string>()
  let reached = next === previous
  while (queue.length && !reached) {
    const sha = queue.shift()!
    if (seen.has(sha)) continue
    seen.add(sha)
    const object = objects.get(sha)
    if (object?.type !== 'commit') continue
    for (const parent of decodeCommit(object.body).parents) {
      if (parent === previous) reached = true
      queue.push(parent)
    }
  }
  if (!reached) return report('ok', ref, 'non-fast-forward: pull (merge) and push again')
  for (const object of objects.values()) await repo.store.put(object)
  return report('ok', ref, await repo.publish(previous, next))
}
