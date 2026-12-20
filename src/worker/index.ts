import type { Env } from './auth'
import { d1Database, type Database } from './db'
import { r2Files, type FileStore } from './files'
import { createHandler } from './handler'

type WorkerEnv = {
  ASSETS: Fetcher
  DB?: D1Database
  FILES?: R2Bucket
  APP_ORIGIN?: string
  MUX_TOKEN_ID?: string
  MUX_TOKEN_SECRET?: string
  MUX_WEBHOOK_SECRET?: string
  R2_ACCOUNT_ID?: string
  R2_ACCESS_KEY_ID?: string
  R2_SECRET_ACCESS_KEY?: string
  R2_BUCKET?: string
  R2_PUBLIC_BASE_URL?: string
  DODO_API_KEY?: string
  DODO_PRODUCT_ID?: string
  DODO_PASS_1M_PRODUCT_ID?: string
  DODO_PASS_3M_PRODUCT_ID?: string
  DODO_PASS_12M_PRODUCT_ID?: string
  DODO_WEBHOOK_SECRET?: string
  DODO_API_BASE_URL?: string
  PAYWALL_ENABLED?: string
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
    MUX_TOKEN_ID: raw.MUX_TOKEN_ID,
    MUX_TOKEN_SECRET: raw.MUX_TOKEN_SECRET,
    MUX_WEBHOOK_SECRET: raw.MUX_WEBHOOK_SECRET,
    R2_ACCOUNT_ID: raw.R2_ACCOUNT_ID,
    R2_ACCESS_KEY_ID: raw.R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: raw.R2_SECRET_ACCESS_KEY,
    R2_BUCKET: raw.R2_BUCKET,
    R2_PUBLIC_BASE_URL: raw.R2_PUBLIC_BASE_URL,
    DODO_API_KEY: raw.DODO_API_KEY,
    DODO_PRODUCT_ID: raw.DODO_PRODUCT_ID,
    DODO_PASS_1M_PRODUCT_ID: raw.DODO_PASS_1M_PRODUCT_ID,
    DODO_PASS_3M_PRODUCT_ID: raw.DODO_PASS_3M_PRODUCT_ID,
    DODO_PASS_12M_PRODUCT_ID: raw.DODO_PASS_12M_PRODUCT_ID,
    DODO_WEBHOOK_SECRET: raw.DODO_WEBHOOK_SECRET,
    DODO_API_BASE_URL: raw.DODO_API_BASE_URL,
    PAYWALL_ENABLED: raw.PAYWALL_ENABLED,
  }
}

const handle = createHandler()

export default {
  async fetch(request: Request, rawEnv: WorkerEnv, ctx?: ExecutionContext): Promise<Response> {
    return handle(request, toEnv(rawEnv), ctx)
  },
}
