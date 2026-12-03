/**
 * An agent's saved workspace as it was kept before SUP-1870: the file list in the agent object's
 * SQLite (`workspace_file`, with the bytes of small files written while the agent slept in
 * `workspace_held`) and each file's bytes in R2 under their content hash. convertHashedWorkspace
 * moves such an agent to one object per path (lib/saved-workspace.ts), once.
 */
import type { R2Bucket, SqlStorage } from 'cloudflare:workers'
import { inPool, savedKey, type SavedWorkspace, type WorkspaceFile } from './saved-workspace'

// R2 deletes at most 1,000 keys per call.
const DELETE_BATCH = 1000

type Row = { path: string; hash: string; size: number; mode: number; mtime: number; kind: string; target: string | null }

/**
 * Copies each listed entry to its path, then forgets it, so a conversion that stops part way goes
 * on where it stopped. Once the list is empty, the old bytes and tables go. A file whose bytes are
 * gone is left out, as a start of the old layout left it out, and so is an entry whose path is too
 * long for an R2 key, which the old layout could hold.
 */
export async function convertHashedWorkspace(sql: SqlStorage, bucket: R2Bucket, objectId: string, workspace: SavedWorkspace): Promise<void> {
  if (!hasHashedWorkspace(sql)) return
  const blobs = `agents/${objectId}/blobs/`
  const copy = async (row: Row) => {
    const file: WorkspaceFile = { path: row.path, size: 0, mode: row.mode, ...(row.mtime ? { mtimeMs: row.mtime } : {}), kind: row.kind as WorkspaceFile['kind'], target: row.target }
    if (!workspace.fits(savedKey(file))) return console.error(`[saved workspace] ${row.path.slice(0, 80)}… of agent object ${objectId.slice(0, 12)} has a path too long for R2, so it is left out`)
    if (row.kind !== 'file') return workspace.save(file, null)
    const held = sql.exec<{ bytes: ArrayBuffer }>('SELECT bytes FROM workspace_held WHERE hash = ?', row.hash).toArray()[0]
    if (held) return workspace.save({ ...file, size: held.bytes.byteLength }, new Response(held.bytes).body)
    const stored = await bucket.get(blobs + row.hash)
    if (stored) return workspace.save({ ...file, size: stored.size }, stored.body)
    console.error(`[saved workspace] ${row.path} of agent object ${objectId.slice(0, 12)} has no bytes, so it is left out`)
  }
  // A conversion tried again never runs beside a copy of the failed try (inPool).
  await inPool(sql.exec<Row>('SELECT path, hash, size, mode, mtime, kind, target FROM workspace_file').toArray(), async (row) => {
    await copy(row)
    sql.exec('DELETE FROM workspace_file WHERE path = ?', row.path)
  })
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix: blobs, cursor })
    const keys = page.objects.map((object) => object.key)
    for (let i = 0; i < keys.length; i += DELETE_BATCH) await bucket.delete(keys.slice(i, i + DELETE_BATCH))
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  forgetHashedWorkspace(sql)
}

/** True while the agent object holds a file list of the old layout, so it is not moved yet. */
export function hasHashedWorkspace(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_file'").toArray().length > 0
}

/** Drops the tables of the old layout. */
export function forgetHashedWorkspace(sql: SqlStorage): void {
  for (const table of ['workspace_file', 'workspace_meta', 'workspace_pending', 'workspace_held', 'workspace_cold']) sql.exec(`DROP TABLE IF EXISTS ${table}`)
}
