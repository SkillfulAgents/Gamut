import Database from 'better-sqlite3'
import type { SqlStorage, SqlStorageValue } from 'cloudflare:workers'

/** A Durable Object's `ctx.storage.sql` over an in-memory SQLite database. Bytes go in and come out as ArrayBuffers, as they do there. */
export function memorySql(): SqlStorage {
  const db = new Database(':memory:')
  const out = (row: unknown) => Object.fromEntries(Object.entries(row as object).map(([key, value]) => [key, Buffer.isBuffer(value) ? new Uint8Array(value).buffer : value]))
  return {
    exec(query: string, ...bindings: SqlStorageValue[]) {
      const statement = db.prepare(query)
      const values = bindings.map(value => value instanceof ArrayBuffer ? Buffer.from(value) : value)
      let rows: unknown[] = []
      if (statement.reader) rows = statement.all(...values).map(out)
      else statement.run(...values)
      return { toArray: () => rows, one: () => rows[0], rowsWritten: 0 }
    },
  } as SqlStorage
}
