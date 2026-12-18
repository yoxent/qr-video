import type { PGlite } from '@electric-sql/pglite'
import { PGliteDialect } from 'kysely'
import type { SqlClient } from '../../src/worker/pg'

export function pgliteClient(pg: PGlite): SqlClient {
  return {
    async query<T>(text: string, params: unknown[] = []) {
      const result = await pg.query<T>(text, params)
      return result.rows
    },
  }
}

export function pgliteDatabase(pg: PGlite): {
  dialect: PGliteDialect
  type: 'postgres'
} {
  return { dialect: new PGliteDialect({ pglite: pg }), type: 'postgres' }
}
