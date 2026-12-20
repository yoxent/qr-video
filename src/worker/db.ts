import type {
  BorderColor,
  BorderStyle,
  CardSizeId,
  Experience,
  ExperienceStatus,
  LayoutMode,
  TargetMeta,
  ThemeId,
  VideoFit,
  VideoStatus,
} from '../shared/types'

export interface Database {
  all<T>(sql: string, params?: unknown[]): Promise<T[]>
  first<T>(sql: string, params?: unknown[]): Promise<T | null>
  run(sql: string, params?: unknown[]): Promise<void>
}

const schema = [
  `CREATE TABLE IF NOT EXISTS experiences (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    slug TEXT UNIQUE,
    preview_token TEXT,
    video_status TEXT NOT NULL DEFAULT 'none',
    video_error TEXT,
    video_provider TEXT,
    mux_asset_id TEXT,
    mux_upload_id TEXT,
    mux_playback_id TEXT,
    mp4_url TEXT,
    video_hosted_url TEXT,
    video_host_claimed_at DOUBLE PRECISION,
    video_duration REAL,
    video_width INTEGER,
    video_height INTEGER,
    video_file_name TEXT,
    source_kind TEXT,
    source_time REAL,
    source_updated_at DOUBLE PRECISION,
    target_meta TEXT,
    target_updated_at DOUBLE PRECISION,
    layout_mode TEXT NOT NULL DEFAULT 'together',
    card_size TEXT NOT NULL DEFAULT '4x6',
    theme TEXT NOT NULL DEFAULT 'cream',
    border_style TEXT NOT NULL DEFAULT 'none',
    border_color TEXT NOT NULL DEFAULT 'ink',
    caption TEXT NOT NULL DEFAULT '',
    fit_mode TEXT NOT NULL DEFAULT 'fill',
    payment_status TEXT NOT NULL DEFAULT 'unpaid',
    payment_id TEXT,
    checkout_session_id TEXT,
    checkout_url TEXT,
    checkout_started_at DOUBLE PRECISION,
    revocation_reason TEXT,
    paid_at DOUBLE PRECISION,
    suspended_for_billing INTEGER NOT NULL DEFAULT 0,
    pass_published INTEGER NOT NULL DEFAULT 0,
    created_at DOUBLE PRECISION NOT NULL,
    updated_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS experiences_owner_updated ON experiences(owner_sub, updated_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS experiences_mux_upload ON experiences(mux_upload_id)`,
  `CREATE INDEX IF NOT EXISTS experiences_mux_asset ON experiences(mux_asset_id)`,
  // Prepaid pass ledger. Credits add time; removals take unused days away.
  // Neither table stores a start/end window or an expiry; expiry is computed.
  `CREATE TABLE IF NOT EXISTS pass_credits (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    provider TEXT NOT NULL,
    payment_id TEXT NOT NULL,
    source_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    package_key TEXT,
    dispute_id TEXT,
    days DOUBLE PRECISION NOT NULL,
    granted_at DOUBLE PRECISION NOT NULL,
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS pass_credits_owner ON pass_credits(owner_sub, granted_at, created_at, id)`,
  `CREATE INDEX IF NOT EXISTS pass_credits_payment ON pass_credits(payment_id)`,
  `CREATE TABLE IF NOT EXISTS pass_removals (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    provider TEXT NOT NULL,
    credit_id TEXT NOT NULL,
    payment_id TEXT NOT NULL,
    source_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    dispute_id TEXT,
    days DOUBLE PRECISION NOT NULL,
    removed_at DOUBLE PRECISION NOT NULL,
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS pass_removals_owner ON pass_removals(owner_sub, credit_id)`,
  `CREATE INDEX IF NOT EXISTS pass_removals_payment ON pass_removals(payment_id)`,
  // One pending pass checkout per owner, using the same claim pattern as the
  // per-project checkout so two tabs cannot start two sessions.
  `CREATE TABLE IF NOT EXISTS pass_checkouts (
    owner_sub TEXT PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT 'dodo',
    package_key TEXT NOT NULL,
    checkout_session_id TEXT,
    checkout_url TEXT,
    checkout_started_at DOUBLE PRECISION,
    updated_at DOUBLE PRECISION NOT NULL
  )`,
  // Used by the Postgres storage adapter on Vercel. Local D1/R2 keeps files in R2.
  `CREATE TABLE IF NOT EXISTS files (
    key TEXT PRIMARY KEY,
    content_type TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at DOUBLE PRECISION NOT NULL
  )`,
]

// Existing databases were created before preview links existed. Add the column
// once and ignore the duplicate-column error on databases that already have it.
async function ensurePreviewTokenColumn(db: Database) {
  try {
    await db.run('ALTER TABLE experiences ADD COLUMN preview_token TEXT')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!/duplicate column|already exists/i.test(message)) throw error
  }
}

async function ensureVideoHostColumns(db: Database) {
  for (const sql of [
    'ALTER TABLE experiences ADD COLUMN video_hosted_url TEXT',
    'ALTER TABLE experiences ADD COLUMN video_host_claimed_at DOUBLE PRECISION',
  ]) {
    try {
      await db.run(sql)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/duplicate column|already exists/i.test(message)) throw error
    }
  }
}

async function ensurePaymentColumns(db: Database) {
  for (const sql of [
    "ALTER TABLE experiences ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'unpaid'",
    'ALTER TABLE experiences ADD COLUMN payment_id TEXT',
    'ALTER TABLE experiences ADD COLUMN checkout_session_id TEXT',
    'ALTER TABLE experiences ADD COLUMN checkout_url TEXT',
    'ALTER TABLE experiences ADD COLUMN checkout_started_at DOUBLE PRECISION',
    'ALTER TABLE experiences ADD COLUMN revocation_reason TEXT',
    'ALTER TABLE experiences ADD COLUMN paid_at DOUBLE PRECISION',
    'ALTER TABLE experiences ADD COLUMN suspended_for_billing INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE experiences ADD COLUMN pass_published INTEGER NOT NULL DEFAULT 0',
    "ALTER TABLE experiences ADD COLUMN border_style TEXT NOT NULL DEFAULT 'none'",
    "ALTER TABLE experiences ADD COLUMN border_color TEXT NOT NULL DEFAULT 'ink'",
  ]) {
    try {
      await db.run(sql)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/duplicate column|already exists/i.test(message)) throw error
    }
  }
}

const ready = new WeakMap<Database, Promise<void>>()
export function ensureSchema(db: Database): Promise<void> {
  let pending = ready.get(db)
  if (!pending) {
    pending = (async () => {
      for (const sql of schema) await db.run(sql)
      await ensurePreviewTokenColumn(db)
      await ensureVideoHostColumns(db)
      await ensurePaymentColumns(db)
      await db.run(
        'CREATE UNIQUE INDEX IF NOT EXISTS experiences_preview_token ON experiences(preview_token)',
      )
      // Projects already published before the paywall keep their access. A
      // project published through a pass is never grandfathered into a
      // permanent purchase, even when this update runs again on a cold start.
      await db.run(
        "UPDATE experiences SET payment_status = 'paid', paid_at = COALESCE(paid_at, updated_at) WHERE slug IS NOT NULL AND payment_status = 'unpaid' AND pass_published = 0 AND suspended_for_billing = 0",
      )
    })().catch((error) => {
      ready.delete(db)
      throw error
    })
    ready.set(db, pending)
  }
  return pending
}

export function d1Database(db: D1Database): Database {
  const statement = (sql: string, params: unknown[]) => {
    const prepared = db.prepare(sql)
    return params.length ? prepared.bind(...params) : prepared
  }
  return {
    async all<T>(sql: string, params: unknown[] = []) {
      const result = await statement(sql, params).all<T>()
      return result.results ?? []
    },
    async first<T>(sql: string, params: unknown[] = []) {
      return (await statement(sql, params).first<T>()) ?? null
    },
    async run(sql: string, params: unknown[] = []) {
      await statement(sql, params).run()
    },
  }
}

export type ExperienceRow = {
  id: string
  owner_sub: string
  title: string
  status: string
  slug: string | null
  preview_token: string | null
  video_status: string
  video_error: string | null
  video_provider: string | null
  mux_asset_id: string | null
  mux_upload_id: string | null
  mux_playback_id: string | null
  mp4_url: string | null
  video_hosted_url: string | null
  video_duration: number | null
  video_width: number | null
  video_height: number | null
  video_file_name: string | null
  source_kind: string | null
  source_time: number | null
  source_updated_at: number | null
  target_meta: string | null
  target_updated_at: number | null
  layout_mode: string
  card_size: string
  theme: string
  border_style: string
  border_color: string
  caption: string
  fit_mode: string
  payment_status: string
  payment_id: string | null
  checkout_session_id: string | null
  checkout_url: string | null
  checkout_started_at: number | null
  revocation_reason: string | null
  paid_at: number | null
  suspended_for_billing: number
  pass_published: number
  created_at: number
  updated_at: number
}

export const EXPERIENCE_COLUMNS =
  'id, owner_sub, title, status, slug, preview_token, video_status, video_error, video_provider, mux_asset_id, mux_upload_id, mux_playback_id, mp4_url, video_hosted_url, video_duration, video_width, video_height, video_file_name, source_kind, source_time, source_updated_at, target_meta, target_updated_at, layout_mode, card_size, theme, border_style, border_color, caption, fit_mode, payment_status, payment_id, checkout_session_id, checkout_url, checkout_started_at, revocation_reason, paid_at, suspended_for_billing, pass_published, created_at, updated_at'

export function parseTargetMeta(raw: string | null): TargetMeta | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as TargetMeta
    if (!value || typeof value !== 'object' || !value.crop || !value.quality) return null
    return value
  } catch {
    return null
  }
}

export function mapExperience(row: ExperienceRow, baseUrl: string): Experience {
  const meta = parseTargetMeta(row.target_meta)
  return {
    id: row.id,
    title: row.title,
    status: row.status as ExperienceStatus,
    slug: row.slug,
    publicUrl:
      row.status === 'published' && row.slug ? `${baseUrl}/e/${row.slug}` : null,
    previewUrl: row.preview_token ? `${baseUrl}/e/preview/${row.preview_token}` : null,
    video: {
      status: row.video_status as VideoStatus,
      error: row.video_error,
      provider:
        row.video_provider === 'mux' || row.video_provider === 'demo'
          ? row.video_provider
          : null,
      assetId: row.mux_asset_id,
      uploadId: row.mux_upload_id,
      playbackId: row.mux_playback_id,
      mp4Url: row.video_hosted_url || row.mp4_url,
      hosted: Boolean(row.video_hosted_url),
      duration: row.video_duration,
      width: row.video_width,
      height: row.video_height,
      fileName: row.video_file_name,
    },
    source: {
      kind:
        row.source_kind === 'image' || row.source_kind === 'frame'
          ? row.source_kind
          : null,
      time: row.source_time,
      hasSource: Boolean(row.source_kind && row.source_updated_at),
      updatedAt: row.source_updated_at,
    },
    target: {
      meta,
      hasTarget: Boolean(meta && row.target_updated_at),
      updatedAt: row.target_updated_at,
    },
    layout: {
      mode: row.layout_mode as LayoutMode,
      cardSize: row.card_size as CardSizeId,
      theme: row.theme as ThemeId,
      borderStyle: (['hairline', 'double', 'dashed'].includes(row.border_style)
        ? row.border_style
        : 'none') as BorderStyle,
      borderColor: (['ink', 'forest', 'clay', 'slate'].includes(row.border_color)
        ? row.border_color
        : 'ink') as BorderColor,
      caption: row.caption,
      fitMode: row.fit_mode as VideoFit,
    },
    payment: {
      status: row.payment_status === 'paid' ? 'paid' : 'unpaid',
      paidAt: row.paid_at,
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export async function getExperienceRow(
  db: Database,
  id: string,
  owner?: string,
): Promise<ExperienceRow | null> {
  return owner
    ? db.first<ExperienceRow>(
        `SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE id = ? AND owner_sub = ?`,
        [id, owner],
      )
    : db.first<ExperienceRow>(`SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE id = ?`, [id])
}

export async function getExperienceRowBySlug(
  db: Database,
  slug: string,
): Promise<ExperienceRow | null> {
  return db.first<ExperienceRow>(
    `SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE slug = ?`,
    [slug],
  )
}

export async function getExperienceRowByPreviewToken(
  db: Database,
  token: string,
): Promise<ExperienceRow | null> {
  return db.first<ExperienceRow>(
    `SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE preview_token = ?`,
    [token],
  )
}

export async function findExperienceByMuxUpload(
  db: Database,
  uploadId: string,
): Promise<ExperienceRow | null> {
  return db.first<ExperienceRow>(
    `SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE mux_upload_id = ?`,
    [uploadId],
  )
}

export async function findExperienceByMuxAsset(
  db: Database,
  assetId: string,
): Promise<ExperienceRow | null> {
  return db.first<ExperienceRow>(
    `SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE mux_asset_id = ?`,
    [assetId],
  )
}

export type PassCreditRow = {
  id: string
  owner_sub: string
  provider: string
  payment_id: string
  source_key: string
  kind: string
  package_key: string | null
  dispute_id: string | null
  days: number
  granted_at: number
  created_at: number
}

export type PassRemovalRow = {
  id: string
  owner_sub: string
  provider: string
  credit_id: string
  payment_id: string
  source_key: string
  kind: string
  dispute_id: string | null
  days: number
  removed_at: number
  created_at: number
}

export type PassCheckoutRow = {
  owner_sub: string
  provider: string
  package_key: string
  checkout_session_id: string | null
  checkout_url: string | null
  checkout_started_at: number | null
  updated_at: number
}

export async function getPassCredits(db: Database, owner: string): Promise<PassCreditRow[]> {
  return db.all<PassCreditRow>(
    'SELECT * FROM pass_credits WHERE owner_sub = ? ORDER BY granted_at ASC, created_at ASC, id ASC',
    [owner],
  )
}

export async function getPassCreditsByPayment(
  db: Database,
  paymentId: string,
): Promise<PassCreditRow[]> {
  return db.all<PassCreditRow>(
    'SELECT * FROM pass_credits WHERE payment_id = ? ORDER BY granted_at ASC, created_at ASC, id ASC',
    [paymentId],
  )
}

export async function getPassRemovals(db: Database, owner: string): Promise<PassRemovalRow[]> {
  return db.all<PassRemovalRow>(
    'SELECT * FROM pass_removals WHERE owner_sub = ? ORDER BY removed_at ASC, id ASC',
    [owner],
  )
}

export async function getPassCheckoutRow(
  db: Database,
  owner: string,
): Promise<PassCheckoutRow | null> {
  return db.first<PassCheckoutRow>('SELECT * FROM pass_checkouts WHERE owner_sub = ?', [owner])
}
