import { neon } from '@neondatabase/serverless'
import type { Env } from './auth'
import { postgresDatabase, postgresFiles, type SqlClient } from './pg'

export type EnvValues = Record<string, string | undefined>
export type SqlClientFactory = (url: string) => SqlClient

function neonClient(url: string): SqlClient {
  const sql = neon(url)
  return {
    async query<T>(text: string, params: unknown[] = []): Promise<T[]> {
      return (await sql.query(text, params)) as T[]
    },
  }
}

/**
 * Builds the Vercel environment from plain string values. Postgres (Neon)
 * stores both rows and image files, so DATABASE_URL is the only storage setting.
 */
export function envFromValues(
  values: EnvValues,
  createClient: SqlClientFactory = neonClient,
): Env {
  const env: Env = {
    FREEBUFF_CLIENT_ID: values.FREEBUFF_CLIENT_ID,
    FREEBUFF_ISSUER: values.FREEBUFF_ISSUER,
    APP_ORIGIN: values.APP_ORIGIN,
    PUBLIC_BASE_URL: values.PUBLIC_BASE_URL,
    MUX_TOKEN_ID: values.MUX_TOKEN_ID,
    MUX_TOKEN_SECRET: values.MUX_TOKEN_SECRET,
    MUX_WEBHOOK_SECRET: values.MUX_WEBHOOK_SECRET,
  }
  const databaseUrl = values.DATABASE_URL?.trim()
  if (databaseUrl) {
    const client = createClient(databaseUrl)
    env.DB = postgresDatabase(client)
    env.FILES = postgresFiles(client)
  }
  return env
}

let cached: Env | undefined

export function vercelEnv(): Env {
  cached ??= envFromValues(process.env)
  return cached
}
