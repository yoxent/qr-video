import { afterAll, beforeAll, expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import apiFunction from '../src/worker/vercel-entry'
import type { Experience, PublicExperience, TargetQuality } from '../src/shared/types'
import type { Env } from '../src/worker/auth'
import { ensureSchema } from '../src/worker/db'
import { createHandler } from '../src/worker/handler'
import { postgresDatabase, type SqlClient } from '../src/worker/pg'
import { envFromValues } from '../src/worker/vercel'
import { testBilling } from '../src/worker/billing'

let pg: PGlite
let env: Env

beforeAll(async () => {
  pg = new PGlite()
  await pg.waitReady
  const client: SqlClient = {
    async query<T>(text: string, params: unknown[] = []) {
      const result = await pg.query<T>(text, params)
      return result.rows
    },
  }
  env = envFromValues(
    {
      DATABASE_URL: 'postgres://example.test/neondb',
      APP_ORIGIN: 'https://cards.example.test',
      PAYWALL_ENABLED: 'true',
    },
    () => client,
  )
  env.BILLING = testBilling
})

afterAll(async () => {
  await pg.close()
})

// This seam mirrors the Worker tests; the Vercel entry never reads test headers.
const handle = createHandler(async (request) => {
  const id = request.headers.get('test-user')
  return id ? { id } : null
})

const call = (
  path: string,
  user?: string,
  method = 'GET',
  body?: unknown,
  origin = 'https://cards.example.test',
) =>
  handle(
    new Request(`https://cards.example.test${path}`, {
      method,
      headers: {
        ...(user ? { 'test-user': user } : {}),
        Origin: origin,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env,
  )

const jpegBytes = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
])
const jpegDataUrl = `data:image/jpeg;base64,${Buffer.from(jpegBytes).toString('base64')}`
const secondJpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22, 0x33, 0xff, 0xd9])
const secondJpegDataUrl = `data:image/jpeg;base64,${Buffer.from(secondJpegBytes).toString('base64')}`
const crop = { left: 0, top: 0, width: 300, height: 400, originalWidth: 300, originalHeight: 400 }
const goodQuality: TargetQuality = { level: 'good', score: 82, reasons: [] }

test('Vercel path stores rows and files in Postgres and serves published data', async () => {
  const session = await call('/api/session', 'alice')
  expect(session.status).toBe(200)
  expect(await session.json()).toMatchObject({
    user: { id: 'alice' },
    database: true,
    storage: true,
  })

  const createdResponse = await call('/api/experiences', 'alice', 'POST', {
    title: 'Postgres card',
  })
  expect(createdResponse.status).toBe(201)
  const created = ((await createdResponse.json()) as { experience: Experience }).experience
  expect(created.title).toBe('Postgres card')
  expect(typeof created.createdAt).toBe('number')
  expect(created.createdAt).toBeGreaterThan(1_000_000_000_000)
  expect(created.payment.status).toBe('unpaid')

  const patched = await call(`/api/experiences/${created.id}`, 'alice', 'PATCH', {
    mode: 'front_back',
    cardSize: 'a6',
    theme: 'blush',
    borderStyle: 'hairline',
    borderColor: 'forest',
    caption: 'On a screen',
    fitMode: 'fit',
  })
  expect(patched.status).toBe(200)
  expect(
    ((await patched.json()) as { experience: Experience }).experience.layout,
  ).toMatchObject({
    mode: 'front_back',
    cardSize: 'a6',
    theme: 'blush',
    borderStyle: 'hairline',
    borderColor: 'forest',
    fitMode: 'fit',
  })

  expect((await call(`/api/experiences/${created.id}`, 'bob')).status).toBe(404)
  expect(
    (await call(`/api/experiences/${created.id}`, 'alice', 'PATCH', {}, 'https://foreign.example'))
      .status,
  ).toBe(403)

  expect((await call(`/api/experiences/${created.id}/demo-video`, 'alice', 'POST')).status).toBe(
    200,
  )
  expect(
    (
      await call(`/api/experiences/${created.id}/source`, 'alice', 'POST', {
        kind: 'image',
        dataUrl: jpegDataUrl,
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await call(`/api/experiences/${created.id}/target`, 'alice', 'PUT', {
        crop,
        quality: goodQuality,
        luminanceDataUrl: jpegDataUrl,
      })
    ).status,
  ).toBe(200)

  // The private preview link works before publish and serves the saved target.
  expect(created.previewUrl).toMatch(
    /^https:\/\/cards\.example\.test\/e\/preview\/[A-Za-z0-9]{16}$/,
  )
  const previewToken = created.previewUrl!.split('/').pop()!
  const previewResponse = await call(`/api/public/preview/${previewToken}`)
  expect(previewResponse.status).toBe(200)
  expect(previewResponse.headers.get('Cache-Control')).toBe('private, no-store')
  const previewBody = (await previewResponse.json()) as { experience: PublicExperience }
  expect(previewBody.experience.target.imagePath).toBe(
    `https://cards.example.test/api/public/preview/${previewToken}/target.jpg`,
  )
  const previewTarget = await call(`/api/public/preview/${previewToken}/target.jpg`)
  expect(previewTarget.status).toBe(200)
  expect(new Uint8Array(await previewTarget.arrayBuffer())).toEqual(jpegBytes)

  expect(
    (await call(`/api/experiences/${created.id}/publish`, 'alice', 'POST')).status,
  ).toBe(402)
  const checkout = await call(`/api/experiences/${created.id}/checkout`, 'alice', 'POST')
  expect(checkout.status).toBe(200)
  const checkoutBody = (await checkout.json()) as { paid: boolean; experience: Experience }
  expect(checkoutBody.paid).toBe(true)
  expect(checkoutBody.experience.payment.status).toBe('paid')
  expect(checkoutBody.experience.payment.paidAt).toBeGreaterThan(1_000_000_000_000)

  const publishedResponse = await call(`/api/experiences/${created.id}/publish`, 'alice', 'POST')
  expect(publishedResponse.status).toBe(200)
  const published = ((await publishedResponse.json()) as { experience: Experience }).experience
  expect(published.status).toBe('published')
  expect(published.previewUrl).toBe(created.previewUrl)
  const slug = published.slug!
  expect(slug.length).toBeGreaterThanOrEqual(10)

  const publicConfig = await call(`/api/public/experiences/${slug}`)
  expect(publicConfig.status).toBe(200)
  const publicBody = (await publicConfig.json()) as { experience: PublicExperience }
  expect(publicBody.experience.fitMode).toBe('fit')
  expect(publicBody.experience.target.imagePath).toBe(
    `https://cards.example.test/api/public/experiences/${slug}/target.jpg`,
  )
  expect(typeof publicBody.experience.target.created).toBe('number')
  expect(publicBody.experience.target.created).toBeGreaterThan(1_000_000_000_000)

  const targetJpg = await call(`/api/public/experiences/${slug}/target.jpg`)
  expect(targetJpg.status).toBe(200)
  expect(targetJpg.headers.get('Access-Control-Allow-Origin')).toBe('*')
  expect(new Uint8Array(await targetJpg.arrayBuffer())).toEqual(jpegBytes)

  const sourceAsset = await call(`/api/experiences/${created.id}/asset/source`, 'alice')
  expect(new Uint8Array(await sourceAsset.arrayBuffer())).toEqual(jpegBytes)

  // A new photo overwrites the stored file and takes the published page offline.
  expect(
    (
      await call(`/api/experiences/${created.id}/source`, 'alice', 'POST', {
        kind: 'image',
        dataUrl: secondJpegDataUrl,
      })
    ).status,
  ).toBe(200)
  const replacedSource = await call(`/api/experiences/${created.id}/asset/source`, 'alice')
  expect(new Uint8Array(await replacedSource.arrayBuffer())).toEqual(secondJpegBytes)
  expect((await call(`/api/public/experiences/${slug}`)).status).toBe(404)

  const deleted = await call(`/api/experiences/${created.id}`, 'alice', 'DELETE')
  expect(deleted.status).toBe(200)
  expect((await pg.query<{ key: string }>('SELECT key FROM files')).rows).toEqual([])
  expect(
    (await pg.query<{ id: string }>('SELECT id FROM experiences WHERE id = $1', [created.id])).rows,
  ).toEqual([])
})

test('Vercel function entry answers health and reports setup without configuration', async () => {
  const keys = [
    'DATABASE_URL',
    'APP_ORIGIN',
    'OWNER_EMAIL',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'BETTER_AUTH_SECRET',
  ] as const
  const saved = keys.map((key) => process.env[key])
  for (const key of keys) delete process.env[key]
  try {
    const health = await apiFunction.fetch(new Request('https://cards.example.test/api/health'))
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ ok: true })

    const readiness = await apiFunction.fetch(
      new Request('https://cards.example.test/api/health/readiness'),
    )
    expect(readiness.status).toBe(200)
    expect(await readiness.json()).toEqual({
      ok: false,
      demo: true,
      mux: false,
      database: false,
      storage: false,
      mode: 'setup',
    })

    const session = await apiFunction.fetch(new Request('https://cards.example.test/api/session'))
    expect(await session.json()).toMatchObject({
      user: null,
      mode: 'setup',
      database: false,
      storage: false,
    })
  } finally {
    keys.forEach((key, index) => {
      const value = saved[index]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    })
  }
})

test('existing Postgres tables gain the preview link column', async () => {
  const legacy = new PGlite()
  await legacy.waitReady
  try {
    await legacy.exec(`CREATE TABLE experiences (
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
    )`)
    await legacy.query(
      "INSERT INTO experiences (id, owner_sub, title, status, slug, created_at, updated_at) VALUES ('old-1', 'alice', 'Old draft', 'draft', NULL, 1, 1)",
    )
    await legacy.query(
      "INSERT INTO experiences (id, owner_sub, title, status, slug, created_at, updated_at) VALUES ('old-2', 'alice', 'Old live', 'published', 'old-live', 1, 5)",
    )
    const client: SqlClient = {
      async query<T>(text: string, params: unknown[] = []) {
        const result = await legacy.query<T>(text, params)
        return result.rows
      },
    }
    // A fresh adapter for each call bypasses the schema-ready cache.
    await ensureSchema(postgresDatabase(client))
    await ensureSchema(postgresDatabase(client))
    const columns = await legacy.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'experiences' AND column_name = 'preview_token'",
    )
    expect(columns.rows.map((row) => row.column_name)).toEqual(['preview_token'])
    const indexes = await legacy.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'experiences' AND indexname = 'experiences_preview_token'",
    )
    expect(indexes.rows).toHaveLength(1)
    const paymentColumns = await legacy.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'experiences' AND column_name IN ('payment_status', 'payment_id', 'checkout_session_id', 'revocation_reason', 'paid_at') ORDER BY column_name",
    )
    expect(paymentColumns.rows.map((row) => row.column_name)).toEqual([
      'checkout_session_id',
      'paid_at',
      'payment_id',
      'payment_status',
      'revocation_reason',
    ])
    const borderColumns = await legacy.query<{
      column_name: string
      column_default: string
    }>(
      "SELECT column_name, column_default FROM information_schema.columns WHERE table_name = 'experiences' AND column_name IN ('border_style', 'border_color') ORDER BY column_name",
    )
    expect(borderColumns.rows.map((row) => row.column_name)).toEqual([
      'border_color',
      'border_style',
    ])
    const rows = await legacy.query<{
      id: string
      preview_token: string | null
      payment_status: string
      paid_at: number | null
    }>(
      "SELECT id, preview_token, payment_status, paid_at FROM experiences ORDER BY id",
    )
    expect(rows.rows).toEqual([
      { id: 'old-1', preview_token: null, payment_status: 'unpaid', paid_at: null },
      { id: 'old-2', preview_token: null, payment_status: 'paid', paid_at: 5 },
    ])
  } finally {
    await legacy.close()
  }
}, 30_000)

test('Better Auth migration applies cleanly on PGlite without duplicate indexes', async () => {
  const fresh = new PGlite()
  await fresh.waitReady
  try {
    const sql = readFileSync('migrations/0001_better_auth.sql', 'utf8')
    await fresh.exec(sql)
    const tables = await fresh.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('user', 'session', 'account', 'verification') ORDER BY table_name",
    )
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      'account',
      'session',
      'user',
      'verification',
    ])

    const indexes = await fresh.query<{ tablename: string; indexname: string; indexdef: string }>(
      "SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname",
    )
    const names = indexes.rows.map((row) => row.indexname)
    expect(new Set(names).size).toBe(names.length)
    expect(names).toContain('session_userId_idx')
    expect(names).toContain('account_userId_idx')
    expect(names).toContain('verification_identifier_idx')

    // The composite account identity index exists exactly once and is unique.
    const composite = indexes.rows.filter(
      (row) =>
        row.tablename === 'account' &&
        row.indexdef.includes('"providerId"') &&
        row.indexdef.includes('"accountId"'),
    )
    expect(composite).toHaveLength(1)
    expect(composite[0]!.indexdef).toContain('UNIQUE')
    expect(composite[0]!.indexname).toBe('account_providerId_accountId_uid')

    // User email has a unique constraint (also an index) for the same-email guard.
    const emailUnique = indexes.rows.filter(
      (row) => row.tablename === 'user' && row.indexdef.includes('(email)'),
    )
    expect(emailUnique.some((row) => row.indexdef.includes('UNIQUE'))).toBe(true)
  } finally {
    await fresh.close()
  }
}, 30_000)
