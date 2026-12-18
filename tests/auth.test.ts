import { expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import { moveOwnerRows } from '../scripts/move-owner.mjs'
import type { Env } from '../src/worker/auth'
import { createAuthEngine } from '../src/worker/betterauth'
import { ensureSchema } from '../src/worker/db'
import { createHandler } from '../src/worker/handler'
import { envFromValues } from '../src/worker/vercel'
import { pgliteClient, pgliteDatabase } from './helpers/pglite'

const ORIGIN = 'https://cards.example.test'
const OWNER_EMAIL = 'owner@example.com'
const CLIENT_ID = 'test-google-client-id'
const CLIENT_SECRET = 'test-google-client-secret'
const AUTH_SECRET = 'test-auth-secret-at-least-32-characters-long'
const MIGRATION = readFileSync('migrations/0001_better_auth.sql', 'utf8')
const handle = createHandler()

type GoogleIdentity = {
  sub: string
  email: string
  emailVerified?: boolean
  name?: string
}

function makeIdToken(identity: GoogleIdentity): string {
  const now = Math.floor(Date.now() / 1000)
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return [
    encode({ alg: 'RS256', typ: 'JWT', kid: 'test-key' }),
    encode({
      iss: 'https://accounts.google.com',
      aud: CLIENT_ID,
      sub: identity.sub,
      email: identity.email,
      email_verified: identity.emailVerified ?? true,
      name: identity.name ?? 'Owner',
      picture: 'https://example.test/avatar.png',
      iat: now,
      exp: now + 3600,
    }),
    'test-signature',
  ].join('.')
}

function parseSetCookies(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] }
  if (typeof headers.getSetCookie === 'function') {
    const list = headers.getSetCookie()
    if (list.length) return list
  }
  const single = response.headers.get('set-cookie')
  return single ? [single] : []
}

function cookieHeader(cookies: string[]): string {
  return cookies
    .map((cookie) => cookie.split(';')[0]?.trim() ?? '')
    .filter(Boolean)
    .join('; ')
}

function findSessionCookie(cookies: string[]): string | null {
  for (const cookie of cookies) {
    const pair = cookie.split(';')[0]?.trim() ?? ''
    const eq = pair.indexOf('=')
    if (eq < 1) continue
    const name = pair.slice(0, eq)
    const value = pair.slice(eq + 1)
    if (!name.includes('session_token') || !value) continue
    if (/max-age=0\b/i.test(cookie)) continue
    return `${name}=${value}`
  }
  return null
}

async function setupAuth(ownerEmail = OWNER_EMAIL) {
  const pg = new PGlite()
  await pg.waitReady
  await pg.exec(MIGRATION)
  const client = pgliteClient(pg)
  const base = envFromValues(
    { DATABASE_URL: 'postgres://example.test/neondb', APP_ORIGIN: ORIGIN },
    () => client,
  )
  const auth = createAuthEngine({
    origin: ORIGIN,
    ownerEmail,
    googleClientId: CLIENT_ID,
    googleClientSecret: CLIENT_SECRET,
    secret: AUTH_SECRET,
    database: pgliteDatabase(pg),
  })
  const env: Env = {
    ...base,
    OWNER_EMAIL: ownerEmail,
    GOOGLE_CLIENT_ID: CLIENT_ID,
    GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
    BETTER_AUTH_SECRET: AUTH_SECRET,
    AUTH: auth,
  }
  return { pg, client, env }
}

async function countRows(
  client: ReturnType<typeof pgliteClient>,
  table: 'user' | 'account' | 'session' | 'experiences',
): Promise<number> {
  const rows = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM "${table}"`)
  return Number(rows[0]?.count ?? 0)
}

type FlowResult = {
  start: Response
  startBody: { url?: string; redirect?: boolean; error?: string }
  startCookies: string[]
  authUrl: URL | null
  callback: Response | null
  callbackCookies: string[]
  sessionCookie: string | null
  location: string | null
  tokenRequests: number
}

async function runGoogleFlow(
  env: Env,
  identity: GoogleIdentity | null,
  options: { callbackError?: string } = {},
): Promise<FlowResult> {
  const previousFetch = globalThis.fetch
  const originalError = console.error
  let tokenRequests = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url === 'https://oauth2.googleapis.com/token' && identity) {
      tokenRequests++
      return new Response(
        JSON.stringify({
          access_token: 'google-access-token',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'openid email profile',
          id_token: makeIdToken(identity),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    throw new Error(`Unexpected fetch ${url}`)
  }) as typeof fetch
  console.error = () => {}
  try {
    const start = await handle(
      new Request(`${ORIGIN}/api/auth/sign-in/social`, {
        method: 'POST',
        headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'google',
          callbackURL: '/',
          errorCallbackURL: '/',
        }),
      }),
      env,
    )
    const startBody = (await start.json()) as FlowResult['startBody']
    const startCookies = parseSetCookies(start)
    const authUrl = startBody.url ? new URL(startBody.url) : null

    let callback: Response | null = null
    let callbackCookies: string[] = []
    let location: string | null = null
    let sessionCookie: string | null = null
    if (authUrl) {
      const state = authUrl.searchParams.get('state') ?? ''
      const query = new URLSearchParams()
      if (options.callbackError) query.set('error', options.callbackError)
      else {
        query.set('code', 'test-code')
        query.set('state', state)
      }
      if (options.callbackError) query.set('state', state)
      callback = await handle(
        new Request(`${ORIGIN}/api/auth/callback/google?${query.toString()}`, {
          headers: { Cookie: cookieHeader(startCookies) },
        }),
        env,
      )
      callbackCookies = parseSetCookies(callback)
      location = callback.headers.get('location')
      sessionCookie = findSessionCookie(callbackCookies)
    }
    return {
      start,
      startBody,
      startCookies,
      authUrl,
      callback,
      callbackCookies,
      sessionCookie,
      location,
      tokenRequests,
    }
  } finally {
    globalThis.fetch = previousFetch
    console.error = originalError
  }
}

test('owner Google sign-in creates one user and a working session; auth routes stay no-store', async () => {
  const { pg, client, env } = await setupAuth()
  try {
    const flow = await runGoogleFlow(env, {
      sub: 'google-owner-1',
      email: 'Owner@Example.com',
      name: 'Owner',
    })
    expect(flow.start.status).toBe(200)
    expect(flow.start.headers.get('Cache-Control')).toBe('private, no-store')
    expect(flow.tokenRequests).toBe(1)
    expect(flow.authUrl).not.toBeNull()
    expect(flow.authUrl!.searchParams.get('prompt')).toBe('select_account')
    expect(flow.authUrl!.searchParams.get('redirect_uri')).toBe(
      `${ORIGIN}/api/auth/callback/google`,
    )
    expect(flow.authUrl!.searchParams.get('state')).toBeTruthy()

    expect(flow.callback?.status).toBe(302)
    expect(flow.callback?.headers.get('Cache-Control')).toBe('private, no-store')
    expect(flow.location).not.toBeNull()
    expect(new URL(flow.location!, ORIGIN).origin).toBe(ORIGIN)
    expect(new URL(flow.location!, ORIGIN).pathname).toBe('/')
    expect(new URL(flow.location!, ORIGIN).search).toBe('')
    expect(flow.sessionCookie).not.toBeNull()

    expect(await countRows(client, 'user')).toBe(1)
    expect(await countRows(client, 'account')).toBe(1)
    expect(await countRows(client, 'session')).toBe(1)
    const userRows = await client.query<{ id: string; email: string; emailVerified: boolean }>(
      'SELECT id, email, "emailVerified" FROM "user"',
    )
    expect(userRows[0]?.email).toBe('owner@example.com')
    expect(userRows[0]?.emailVerified).toBe(true)
    const accountRows = await client.query<{ providerId: string; accountId: string; userId: string }>(
      'SELECT "providerId", "accountId", "userId" FROM "account"',
    )
    expect(accountRows[0]).toMatchObject({
      providerId: 'google',
      accountId: 'google-owner-1',
      userId: userRows[0]!.id,
    })

    const session = await handle(
      new Request(`${ORIGIN}/api/session`, {
        headers: { Cookie: flow.sessionCookie! },
      }),
      env,
    )
    expect(session.status).toBe(200)
    expect(session.headers.get('Cache-Control')).toBe('private, no-store')
    expect(await session.json()).toMatchObject({
      user: { id: userRows[0]!.id, email: 'owner@example.com', name: 'Owner' },
      mode: 'google',
      database: true,
      storage: true,
    })

    const getSession = await handle(
      new Request(`${ORIGIN}/api/auth/get-session`, {
        headers: { Cookie: flow.sessionCookie! },
      }),
      env,
    )
    expect(getSession.status).toBe(200)
    expect(getSession.headers.get('Cache-Control')).toBe('private, no-store')
    expect(await getSession.json()).toMatchObject({
      user: { id: userRows[0]!.id, email: 'owner@example.com' },
    })

    const anonymous = await handle(new Request(`${ORIGIN}/api/auth/get-session`), env)
    expect(anonymous.status).toBe(200)
    expect(anonymous.headers.get('Cache-Control')).toBe('private, no-store')

    const created = await handle(
      new Request(`${ORIGIN}/api/experiences`, {
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          'Content-Type': 'application/json',
          Cookie: flow.sessionCookie!,
        },
        body: '{}',
      }),
      env,
    )
    expect(created.status).toBe(201)
    const createdBody = (await created.json()) as { experience: { id: string } }
    const ownerRows = await client.query<{ owner_sub: string }>(
      'SELECT owner_sub FROM experiences WHERE id = $1',
      [createdBody.experience.id],
    )
    expect(ownerRows[0]?.owner_sub).toBe(userRows[0]!.id)
  } finally {
    await pg.close()
  }
}, 30_000)

test('rejected Google accounts get no session: wrong email, unverified email, second account with the owner email, and consent denial', async () => {
  const { pg, client, env } = await setupAuth()
  try {
    // Wrong Google email: the allowlist rejects before any user row is created.
    const stranger = await runGoogleFlow(env, {
      sub: 'google-stranger',
      email: 'stranger@example.com',
    })
    expect(stranger.callback?.status).toBe(302)
    expect(stranger.callback?.headers.get('Cache-Control')).toBe('private, no-store')
    expect(stranger.location).not.toBeNull()
    expect(new URL(stranger.location!, ORIGIN).pathname).toBe('/')
    expect(new URL(stranger.location!, ORIGIN).searchParams.get('error')).toBeTruthy()
    expect(stranger.sessionCookie).toBeNull()
    expect(await countRows(client, 'user')).toBe(0)
    expect(await countRows(client, 'account')).toBe(0)

    // Unverified owner email is rejected before any user row is created.
    const unverified = await runGoogleFlow(env, {
      sub: 'google-owner-unverified',
      email: OWNER_EMAIL,
      emailVerified: false,
    })
    expect(unverified.callback?.status).toBe(302)
    expect(new URL(unverified.location!, ORIGIN).searchParams.get('error')).toBeTruthy()
    expect(unverified.sessionCookie).toBeNull()
    expect(await countRows(client, 'user')).toBe(0)

    // Provider denial returns to the app with an error and no session.
    const denied = await runGoogleFlow(env, null, { callbackError: 'access_denied' })
    expect(denied.callback?.status).toBe(302)
    expect(new URL(denied.location!, ORIGIN).pathname).toBe('/')
    expect(new URL(denied.location!, ORIGIN).searchParams.get('error')).toBe('access_denied')
    expect(denied.sessionCookie).toBeNull()

    // The real owner signs in once.
    const owner = await runGoogleFlow(env, {
      sub: 'google-owner-1',
      email: OWNER_EMAIL,
    })
    expect(owner.sessionCookie).not.toBeNull()
    expect(await countRows(client, 'user')).toBe(1)
    expect(await countRows(client, 'account')).toBe(1)
    expect(await countRows(client, 'session')).toBe(1)

    // Same email from a different Google account: account linking is off, so
    // no second account attaches and no session cookie is issued.
    const second = await runGoogleFlow(env, {
      sub: 'google-owner-2',
      email: OWNER_EMAIL,
    })
    expect(second.callback?.status).toBe(302)
    expect(new URL(second.location!, ORIGIN).searchParams.get('error')).toBeTruthy()
    expect(second.sessionCookie).toBeNull()
    expect(
      second.callbackCookies.some((cookie) => /session_token=[^;\s]+/.test(cookie) && !/max-age=0\b/i.test(cookie)),
    ).toBe(false)
    expect(await countRows(client, 'user')).toBe(1)
    expect(await countRows(client, 'account')).toBe(1)
    expect(await countRows(client, 'session')).toBe(1)

    // The rejected attempts never produce an owner session either.
    const session = await handle(new Request(`${ORIGIN}/api/session`), env)
    expect(await session.json()).toMatchObject({ user: null, mode: 'google' })
  } finally {
    await pg.close()
  }
}, 30_000)

test('owner-row move succeeds once, leaves new-owner rows alone, and exits as a clear no-op on the second run', async () => {
  const pg = new PGlite()
  await pg.waitReady
  try {
    await pg.exec(MIGRATION)
    const client = pgliteClient(pg)
    const db = envFromValues(
      { DATABASE_URL: 'postgres://example.test/neondb' },
      () => client,
    ).DB!
    await ensureSchema(db)
    await client.query(
      `INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)`,
      ['new-owner-id', 'Owner', 'owner@example.com'],
    )
    const insertExperience = (id: string, ownerSub: string, updatedAt: number) =>
      client.query(
        `INSERT INTO experiences (id, owner_sub, title, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)`,
        [id, ownerSub, id, updatedAt],
      )
    await insertExperience('old-card', 'old-freebuff-sub', 111)
    // A project created by the new owner before the move must not fail it.
    await insertExperience('new-card', 'new-owner-id', 222)

    const query = async (text: string, params: unknown[] = []) => client.query(text, params)
    const first = await moveOwnerRows({
      query,
      ownerEmail: ' Owner@Example.com ',
      oldOwnerSub: 'old-freebuff-sub',
    })
    expect(first.status).toBe('moved')
    expect(first.moved).toEqual(['old-card'])
    expect(first.newOwnerId).toBe('new-owner-id')
    expect(first.message).toContain('Moved 1')

    const rows = await client.query<{ id: string; owner_sub: string; updated_at: number }>(
      'SELECT id, owner_sub, updated_at FROM experiences ORDER BY id',
    )
    expect(rows).toEqual([
      { id: 'new-card', owner_sub: 'new-owner-id', updated_at: 222 },
      { id: 'old-card', owner_sub: 'new-owner-id', updated_at: 111 },
    ])

    const second = await moveOwnerRows({
      query,
      ownerEmail: 'owner@example.com',
      oldOwnerSub: 'old-freebuff-sub',
    })
    expect(second.status).toBe('noop')
    expect(second.moved).toEqual([])
    expect(second.message).toContain('Nothing to move')
    expect(second.message).toContain('2 experience(s) already belong to owner@example.com')
  } finally {
    await pg.close()
  }
}, 30_000)

test('owner-row move aborts without changes when the old rows do not match the expected count or the owner has not signed in', async () => {
  const pg = new PGlite()
  await pg.waitReady
  try {
    await pg.exec(MIGRATION)
    const client = pgliteClient(pg)
    const db = envFromValues(
      { DATABASE_URL: 'postgres://example.test/neondb' },
      () => client,
    ).DB!
    await ensureSchema(db)
    const query = async (text: string, params: unknown[] = []) => client.query(text, params)
    await client.query(
      `INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)`,
      ['new-owner-id', 'Owner', 'owner@example.com'],
    )
    for (const id of ['old-a', 'old-b']) {
      await client.query(
        `INSERT INTO experiences (id, owner_sub, title, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)`,
        [id, 'old-freebuff-sub', id, 100],
      )
    }

    await expect(
      moveOwnerRows({ query, ownerEmail: 'owner@example.com', oldOwnerSub: 'old-freebuff-sub' }),
    ).rejects.toThrow('Expected exactly 1 experience row(s)')
    const unchanged = await client.query<{ owner_sub: string }>(
      'SELECT DISTINCT owner_sub FROM experiences',
    )
    expect(unchanged).toEqual([{ owner_sub: 'old-freebuff-sub' }])

    await expect(
      moveOwnerRows({ query, ownerEmail: 'missing@example.com', oldOwnerSub: 'old-freebuff-sub' }),
    ).rejects.toThrow('Expected exactly one user with OWNER_EMAIL')
  } finally {
    await pg.close()
  }
}, 30_000)
