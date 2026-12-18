import type { Env } from './auth'
import { d1Database, type Database } from './db'
import { r2Files, type FileStore } from './files'
import { createHandler } from './handler'

type WorkerEnv = {
  ASSETS: Fetcher
  DB?: D1Database
  FILES?: R2Bucket
  APP_ORIGIN?: string
  OWNER_EMAIL?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  BETTER_AUTH_SECRET?: string
  MUX_TOKEN_ID?: string
  MUX_TOKEN_SECRET?: string
  MUX_WEBHOOK_SECRET?: string
}

// Keep one adapter per binding so the schema cache stays warm across requests.
const databases = new WeakMap<D1Database, Database>()
const stores = new WeakMap<R2Bucket, FileStore>()

function toEnv(raw: WorkerEnv): Env {
  let DB: Database | undefined
  if (raw.DB) {
    DB = databases.get(raw.DB)
    if (!DB) {
      DB = d1Database(raw.DB)
      databases.set(raw.DB, DB)
    }
  }
  let FILES: FileStore | undefined
  if (raw.FILES) {
    FILES = stores.get(raw.FILES)
    if (!FILES) {
      FILES = r2Files(raw.FILES)
      stores.set(raw.FILES, FILES)
    }
  }
  return {
    ASSETS: raw.ASSETS,
    DB,
    FILES,
    APP_ORIGIN: raw.APP_ORIGIN,
    OWNER_EMAIL: raw.OWNER_EMAIL,
    GOOGLE_CLIENT_ID: raw.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: raw.GOOGLE_CLIENT_SECRET,
    BETTER_AUTH_SECRET: raw.BETTER_AUTH_SECRET,
    MUX_TOKEN_ID: raw.MUX_TOKEN_ID,
    MUX_TOKEN_SECRET: raw.MUX_TOKEN_SECRET,
    MUX_WEBHOOK_SECRET: raw.MUX_WEBHOOK_SECRET,
  }
}

const handle = createHandler()

export default {
  async fetch(request: Request, rawEnv: WorkerEnv): Promise<Response> {
    return handle(request, toEnv(rawEnv))
  },
}
