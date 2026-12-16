import { inflateSync } from 'node:zlib'
import { blobStore } from '@shared/lib/blob-store/blob-store'
import { isGitType, objectSha, type GitObject, type GitType } from './objects'
import { deflate } from './pack'

/** One key per object. The value is git's object header, then the body deflated, so a pack copies it without recompressing. */
export interface StoredObject { type: GitType; size: number; deflated: Buffer }

const key = (volumeId: string, sha: string) => `git/${volumeId}/${sha}`

export function gitStore(volumeId: string) {
  const raw = async (sha: string): Promise<StoredObject | null> => {
    const bytes = await blobStore().get(key(volumeId, sha))
    if (!bytes) return null
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const nul = buffer.indexOf(0)
    const [type, size] = buffer.toString('latin1', 0, nul).split(' ')
    if (!isGitType(type)) throw new Error(`Stored object ${sha} is unreadable`)
    return { type, size: Number(size), deflated: buffer.subarray(nul + 1) }
  }
  return {
    raw,
    async get(sha: string): Promise<GitObject | null> {
      const stored = await raw(sha)
      return stored && { type: stored.type, body: inflateSync(stored.deflated) }
    },
    async remove(sha: string): Promise<void> {
      await blobStore().delete(key(volumeId, sha))
    },
    async put(object: GitObject): Promise<string> {
      const sha = objectSha(object)
      await blobStore().put(key(volumeId, sha), Buffer.concat([Buffer.from(`${object.type} ${object.body.length}\0`), deflate(object.body)]))
      return sha
    },
  }
}
export type GitStore = ReturnType<typeof gitStore>
