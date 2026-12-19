import { afterAll, beforeAll, expect, test } from 'bun:test'
import { Miniflare } from 'miniflare'
import type { Experience } from '../src/shared/types'
import { currentUser, type AuthSession, type Env } from '../src/worker/auth'
import { d1Database } from '../src/worker/db'
import { r2Files } from '../src/worker/files'
import { createHandler } from '../src/worker/handler'

const runtime = new Miniflare({
  workers: [
    {
      config: {
        name: 'test-auth-db',
        compatibilityDate: '2026-11-11',
        manifest: {
          mainModule: 'index.js',
          modules: {
            'index.js': {
              type: 'esm',
              contents:
                'export default { fetch() { return new Response("test") } }',
            },
          },
        },
        env: {
          DB: { type: 'd1', name: 'experiences-auth-test' },
          FILES: { type: 'r2', name: 'files-auth-test' },
        },
      },
    },
  ],
  port: 0,
})

const AUTH_ORIGIN = 'https://app.example.test'
const OWNER_EMAIL = 'owner@example.com'
let baseEnv: Env

beforeAll(async () => {
  const db = await runtime.getD1Database('DB')
  const files = await runtime.getR2Bucket('FILES')
  baseEnv = {
    DB: d1Database(db as unknown as D1Database),
    FILES: r2Files(files as unknown as R2Bucket),
    POSTGRES: true,
    APP_ORIGIN: AUTH_ORIGIN,
    ASSETS: { fetch: async () => new Response('public page') },
  }
}, 20_000)

afterAll(() => runtime.dispose())

function fakeAuthEngine(
  session: AuthSession | null,
  handler?: (request: Request) => Promise<Response>,
) {
  return {
    handler:
      handler ??
      (async () =>
        new Response('auth ok', {
          status: 200,
          headers: { 'Set-Cookie': 'better-auth.session_token=test; Path=/; HttpOnly' },
        })),
    getSession: async () => session,
  }
}

function authEnv(session: AuthSession | null, overrides: Partial<Env> = {}): Env {
  return {
    ...baseEnv,
    OWNER_EMAIL,
    GOOGLE_CLIENT_ID: 'google-client-id',
    GOOGLE_CLIENT_SECRET: 'google-client-secret',
    BETTER_AUTH_SECRET: 'test-secret-at-least-32-characters-long',
    AUTH: fakeAuthEngine(session),
    ...overrides,
  }
}

const ownerHandle = createHandler()
const ownerCall = (targetEnv: Env, path: string, init: RequestInit = {}) =>
  ownerHandle(new Request(`${AUTH_ORIGIN}${path}`, init), targetEnv)

const ownerSession: AuthSession = {
  user: { id: 'owner-user-id', email: 'Owner@Example.COM', name: 'Owner', emailVerified: true },
}

test('missing sign-in settings fail closed to setup and never fall back to local preview', async () => {
  for (const key of [
    'OWNER_EMAIL',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'BETTER_AUTH_SECRET',
  ] as const) {
    const partial = authEnv(ownerSession, { [key]: undefined })
    const session = await ownerCall(partial, '/api/session')
    expect(session.status).toBe(200)
    expect(await session.json()).toMatchObject({ user: null, mode: 'setup' })
    const readiness = await ownerCall(partial, '/api/health/readiness')
    expect(await readiness.json()).toMatchObject({ mode: 'setup' })
    expect(await currentUser(new Request(`${AUTH_ORIGIN}/`), partial)).toBeNull()
  }

  const noEngine = authEnv(ownerSession, { AUTH: undefined })
  expect(await (await ownerCall(noEngine, '/api/session')).json()).toMatchObject({
    user: null,
    mode: 'setup',
  })

  // A loopback host with Postgres wired is not a local preview either.
  const loopbackWithPostgres = authEnv(null, { AUTH: undefined })
  const loopback = await ownerHandle(
    new Request('http://localhost:5000/api/session'),
    loopbackWithPostgres,
  )
  expect(await loopback.json()).toMatchObject({ user: null, mode: 'setup' })

  // The complete setup reports google mode and the owner session.
  const ready = await ownerCall(authEnv(ownerSession), '/api/session')
  expect(await ready.json()).toMatchObject({
    user: { id: 'owner-user-id', email: 'owner@example.com', name: 'Owner' },
    mode: 'google',
  })
})

test('signed-in non-owner gets user null on session and every owner route refuses', async () => {
  const strangerEnv = authEnv({
    user: { id: 'stranger-id', email: 'stranger@example.com', emailVerified: true },
  })
  const session = await ownerCall(strangerEnv, '/api/session')
  expect(session.status).toBe(200)
  expect(await session.json()).toMatchObject({ user: null, mode: 'google' })

  const routes: Array<[string, string]> = [
    ['/api/experiences', 'GET'],
    ['/api/experiences', 'POST'],
    ['/api/experiences/absent', 'GET'],
    ['/api/experiences/absent', 'PATCH'],
    ['/api/experiences/absent', 'DELETE'],
    ['/api/experiences/absent/video-upload', 'POST'],
    ['/api/experiences/absent/demo-video', 'POST'],
    ['/api/experiences/absent/video-status', 'GET'],
    ['/api/experiences/absent/source', 'POST'],
    ['/api/experiences/absent/target', 'PUT'],
    ['/api/experiences/absent/asset/source', 'GET'],
    ['/api/experiences/absent/checkout', 'POST'],
    ['/api/experiences/absent/publish', 'POST'],
    ['/api/experiences/absent/disable', 'POST'],
  ]
  for (const [path, method] of routes) {
    const response = await ownerCall(strangerEnv, path, {
      method,
      headers:
        method === 'GET'
          ? { Origin: AUTH_ORIGIN }
          : { Origin: AUTH_ORIGIN, 'Content-Type': 'application/json' },
      ...(method === 'GET' ? {} : { body: '{}' }),
    })
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Sign in required.' })
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
  }

  // An unverified owner email is refused too.
  const unverifiedEnv = authEnv({
    user: { id: 'owner-user-id', email: OWNER_EMAIL, emailVerified: false },
  })
  expect(await (await ownerCall(unverifiedEnv, '/api/session')).json()).toMatchObject({
    user: null,
  })
  expect(
    (
      await ownerCall(unverifiedEnv, '/api/experiences', {
        method: 'POST',
        headers: { Origin: AUTH_ORIGIN, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).status,
  ).toBe(401)

  // The owner email matches without case and can write.
  const owner = authEnv(ownerSession)
  const created = await ownerCall(owner, '/api/experiences', {
    method: 'POST',
    headers: { Origin: AUTH_ORIGIN, 'Content-Type': 'application/json' },
    body: '{}',
  })
  expect(created.status).toBe(201)
  const { experience } = (await created.json()) as { experience: Experience }
  expect(
    (
      await ownerCall(owner, `/api/experiences/${experience.id}`, {
        method: 'DELETE',
        headers: { Origin: AUTH_ORIGIN },
      })
    ).status,
  ).toBe(200)
})

test('non-GET writes need the exact Origin while same-origin writes succeed', async () => {
  const owner = authEnv(ownerSession)
  const methods: Array<[string, string, string]> = [
    ['POST', '/api/experiences', '{}'],
    ['POST', '/api/experiences/absent/disable', '{}'],
    ['PATCH', '/api/experiences/absent', JSON.stringify({ title: 'x' })],
    ['DELETE', '/api/experiences/absent', ''],
  ]
  for (const [method, path, body] of methods) {
    const badHeaders: Record<string, string>[] = [
      { 'Content-Type': 'application/json' },
      { Origin: 'https://foreign.example', 'Content-Type': 'application/json' },
      { Origin: 'null', 'Content-Type': 'application/json' },
      { Origin: 'https://app.example.test.evil.example', 'Content-Type': 'application/json' },
    ]
    for (const headers of badHeaders) {
      const response = await ownerCall(owner, path, {
        method,
        headers,
        ...(body ? { body } : {}),
      })
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: 'Cross-origin request refused.' })
    }
  }

  const created = await ownerCall(owner, '/api/experiences', {
    method: 'POST',
    headers: { Origin: AUTH_ORIGIN, 'Content-Type': 'application/json' },
    body: '{}',
  })
  expect(created.status).toBe(201)
  const { experience } = (await created.json()) as { experience: Experience }
  const patched = await ownerCall(owner, `/api/experiences/${experience.id}`, {
    method: 'PATCH',
    headers: { Origin: AUTH_ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Same origin' }),
  })
  expect(patched.status).toBe(200)
  const deleted = await ownerCall(owner, `/api/experiences/${experience.id}`, {
    method: 'DELETE',
    headers: { Origin: AUTH_ORIGIN },
  })
  expect(deleted.status).toBe(200)
})

test('auth routes keep private no-store and handler errors stay redirects', async () => {
  const ok = await ownerCall(authEnv(ownerSession), '/api/auth/get-session')
  expect(ok.status).toBe(200)
  expect(ok.headers.get('Cache-Control')).toBe('private, no-store')
  expect(ok.headers.get('Set-Cookie')).toContain('better-auth.session_token=test')

  const failing = authEnv(ownerSession, {
    AUTH: fakeAuthEngine(ownerSession, async () => {
      throw new Error('rejected sign-in')
    }),
  })
  const originalError = console.error
  console.error = () => {}
  try {
    const redirect = await ownerCall(failing, '/api/auth/callback/google?error=access_denied')
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get('Location')).toBe(`${AUTH_ORIGIN}/?error=auth_unavailable`)
    expect(redirect.headers.get('Cache-Control')).toBe('private, no-store')
  } finally {
    console.error = originalError
  }

  const unconfigured = authEnv(null, { AUTH: undefined })
  const setup = await ownerCall(unconfigured, '/api/auth/get-session')
  expect(setup.status).toBe(503)
  expect(setup.headers.get('Cache-Control')).toBe('private, no-store')
})
