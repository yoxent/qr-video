import type { Database } from './db'
import type { FileStore } from './files'

export type SqlClient = {
  query<T>(text: string, params?: unknown[]): Promise<T[]>
}

// Queries use SQLite-style `?` placeholders. Postgres uses `$1`, `$2`, ...
function placeholders(sql: string): string {
  let index = 0
  return sql.replace(/\?/g, () => `$${++index}`)
}

export function postgresDatabase(client: SqlClient): Database {
  return {
    async all<T>(sql: string, params: unknown[] = []) {
      return client.query<T>(placeholders(sql), params)
    },
    async first<T>(sql: string, params: unknown[] = []) {
      const rows = await client.query<T>(placeholders(sql), params)
      return rows[0] ?? null
    },
    async run(sql: string, params: unknown[] = []) {
      await client.query(placeholders(sql), params)
    },
  }
}

export function postgresFiles(client: SqlClient): FileStore {
  return {
    async put(key, bytes, contentType) {
      await client.query(
        `INSERT INTO files (key, content_type, data, updated_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (key) DO UPDATE SET
           content_type = EXCLUDED.content_type,
           data = EXCLUDED.data,
           updated_at = EXCLUDED.updated_at`,
        [key, contentType, Buffer.from(bytes).toString('base64'), Date.now()],
      )
    },
    async get(key) {
      const rows = await client.query<{ content_type: string; data: string }>(
        'SELECT content_type, data FROM files WHERE key = $1',
        [key],
      )
      const row = rows[0]
      if (!row) return null
      return {
        bytes: new Uint8Array(Buffer.from(row.data, 'base64')),
        contentType: row.content_type,
      }
    },
    async head(key) {
      const rows = await client.query<{ key: string }>(
        'SELECT key FROM files WHERE key = $1',
        [key],
      )
      return rows.length > 0
    },
    async delete(key) {
      await client.query('DELETE FROM files WHERE key = $1', [key])
    },
  }
}
