import { afterAll, beforeAll, expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import apiFunction from '../src/worker/vercel-entry'
import type { Experience, PublicExperience, TargetQuality } from '../src/shared/types'
import type { Env } from '../src/worker/auth'
import { createHandler } from '../src/worker/handler'
import type { SqlClient } from '../src/worker/pg'
import { envFromValues } from '../src/worker/vercel'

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
    },
    () => client,
  )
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

  const patched = await call(`/api/experiences/${created.id}`, 'alice', 'PATCH', {
    mode: 'front_back',
    cardSize: 'a6',
    theme: 'blush',
    caption: 'On a screen',
    fitMode: 'fit',
  })
  expect(patched.status).toBe(200)
  expect(
    ((await patched.json()) as { experience: Experience }).experience.layout,
  ).toMatchObject({ mode: 'front_back', cardSize: 'a6', theme: 'blush', fitMode: 'fit' })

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

  const publishedResponse = await call(`/api/experiences/${created.id}/publish`, 'alice', 'POST')
  expect(publishedResponse.status).toBe(200)
  const published = ((await publishedResponse.json()) as { experience: Experience }).experience
  expect(published.status).toBe('published')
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
