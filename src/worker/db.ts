import type {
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
    video_status TEXT NOT NULL DEFAULT 'none',
    video_error TEXT,
    video_provider TEXT,
    mux_asset_id TEXT,
    mux_upload_id TEXT,
    mux_playback_id TEXT,
    mp4_url TEXT,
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
    caption TEXT NOT NULL DEFAULT '',
    fit_mode TEXT NOT NULL DEFAULT 'fill',
    created_at DOUBLE PRECISION NOT NULL,
    updated_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS experiences_owner_updated ON experiences(owner_sub, updated_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS experiences_mux_upload ON experiences(mux_upload_id)`,
  `CREATE INDEX IF NOT EXISTS experiences_mux_asset ON experiences(mux_asset_id)`,
  // Used by the Postgres storage adapter on Vercel. Local D1/R2 keeps files in R2.
  `CREATE TABLE IF NOT EXISTS files (
    key TEXT PRIMARY KEY,
    content_type TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at DOUBLE PRECISION NOT NULL
  )`,
]

const ready = new WeakMap<Database, Promise<void>>()
export function ensureSchema(db: Database): Promise<void> {
  let pending = ready.get(db)
  if (!pending) {
    pending = (async () => {
      for (const sql of schema) await db.run(sql)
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
  video_status: string
  video_error: string | null
  video_provider: string | null
  mux_asset_id: string | null
  mux_upload_id: string | null
  mux_playback_id: string | null
  mp4_url: string | null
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
  caption: string
  fit_mode: string
  created_at: number
  updated_at: number
}

export const EXPERIENCE_COLUMNS =
  'id, owner_sub, title, status, slug, video_status, video_error, video_provider, mux_asset_id, mux_upload_id, mux_playback_id, mp4_url, video_duration, video_width, video_height, video_file_name, source_kind, source_time, source_updated_at, target_meta, target_updated_at, layout_mode, card_size, theme, caption, fit_mode, created_at, updated_at'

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
      mp4Url: row.mp4_url,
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
      caption: row.caption,
      fitMode: row.fit_mode as VideoFit,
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
