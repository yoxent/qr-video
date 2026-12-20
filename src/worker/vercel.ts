import { attachDatabasePool } from '@vercel/functions'
import { neon } from '@neondatabase/serverless'
import { Pool } from 'pg'
import { normalizeOrigin, type Env } from './auth'
import { createAuthEngine } from './betterauth'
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

/** Pool for Better Auth only. App queries stay on the Neon HTTP driver. */
export function createAuthPool(connectionString: string): Pool {
  const pool = new Pool({
    connectionString,
    max: 2,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true,
  })
  pool.on('error', (error) => {
    console.error('Postgres pool error', error instanceof Error ? error.message : error)
  })
  attachDatabasePool(pool)
  return pool
}

/**
 * Builds the Vercel environment from plain string values. Postgres (Neon)
 * stores both rows and image files, so DATABASE_URL is the only storage setting.
 */
export function envFromValues(
  values: EnvValues,
  createClient: SqlClientFactory = neonClient,
): Env {
  const origin = normalizeOrigin(values.APP_ORIGIN)
  const ownerEmail = values.OWNER_EMAIL?.trim()
  const googleClientId = values.GOOGLE_CLIENT_ID?.trim()
  const googleClientSecret = values.GOOGLE_CLIENT_SECRET?.trim()
  const secret = values.BETTER_AUTH_SECRET?.trim()
  const env: Env = {
    APP_ORIGIN: origin,
    OWNER_EMAIL: ownerEmail,
    GOOGLE_CLIENT_ID: googleClientId,
    GOOGLE_CLIENT_SECRET: googleClientSecret,
    BETTER_AUTH_SECRET: secret,
    MUX_TOKEN_ID: values.MUX_TOKEN_ID,
    MUX_TOKEN_SECRET: values.MUX_TOKEN_SECRET,
    MUX_WEBHOOK_SECRET: values.MUX_WEBHOOK_SECRET,
    R2_ACCOUNT_ID: values.R2_ACCOUNT_ID?.trim(),
    R2_ACCESS_KEY_ID: values.R2_ACCESS_KEY_ID?.trim(),
    R2_SECRET_ACCESS_KEY: values.R2_SECRET_ACCESS_KEY?.trim(),
    R2_BUCKET: values.R2_BUCKET?.trim(),
    R2_PUBLIC_BASE_URL: values.R2_PUBLIC_BASE_URL?.trim(),
    DODO_API_KEY: values.DODO_API_KEY?.trim(),
    DODO_PRODUCT_ID: values.DODO_PRODUCT_ID?.trim(),
    DODO_PASS_1M_PRODUCT_ID: values.DODO_PASS_1M_PRODUCT_ID?.trim(),
    DODO_PASS_3M_PRODUCT_ID: values.DODO_PASS_3M_PRODUCT_ID?.trim(),
    DODO_PASS_12M_PRODUCT_ID: values.DODO_PASS_12M_PRODUCT_ID?.trim(),
    DODO_WEBHOOK_SECRET: values.DODO_WEBHOOK_SECRET?.trim(),
    DODO_API_BASE_URL: values.DODO_API_BASE_URL?.trim(),
    PAYWALL_ENABLED: values.PAYWALL_ENABLED?.trim(),
  }
  const databaseUrl = values.DATABASE_URL?.trim()
  if (databaseUrl) {
    const client = createClient(databaseUrl)
    env.DB = postgresDatabase(client)
    env.FILES = postgresFiles(client)
    env.POSTGRES = true
    if (origin && ownerEmail && googleClientId && googleClientSecret && secret) {
      try {
        env.AUTH = createAuthEngine({
          origin,
          ownerEmail,
          googleClientId,
          googleClientSecret,
          secret,
          database: createAuthPool(databaseUrl),
        })
      } catch (error) {
        // A bad sign-in setting fails closed to setup mode instead of failing
        // every API request before the handler can run.
        console.error('Sign-in setup failed', error instanceof Error ? error.message : error)
      }
    }
  }
  return env
}

let cached: Env | undefined

export function vercelEnv(): Env {
  cached ??= envFromValues(process.env)
  return cached
}
