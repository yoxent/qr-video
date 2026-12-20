import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const ORIGIN = 'https://cards.example.test'
const BUILT_API = new URL('../api/index.js', import.meta.url).href

type BuiltFunction = { fetch(request: Request): Promise<Response> }

type VercelConfig = {
  rewrites?: Array<{ source: string; destination: string }>
}

/**
 * Applies the `vercel.json` rewrites the way Vercel does for this function:
 * `/api/(.*)` with an unnamed capture matches an `/api/...` path and arrives at
 * the Node function `api/index.js` with the incoming URL path and query intact
 * (Vercel's own Hono starter uses this same rewrite). The URL delivered to the
 * function is the original request URL, not `/api` and not `/api/index.js`.
 */
function vercelFunctionPath(pathWithQuery: string): string {
  const config = JSON.parse(readFileSync('vercel.json', 'utf8')) as VercelConfig
  const path = pathWithQuery.split('?')[0] ?? pathWithQuery
  const apiRewrite = config.rewrites?.find(
    (rule) => rule.source === '/api/(.*)' && (rule.destination === '/api' || rule.destination === '/api/index'),
  )
  expect(apiRewrite).toBeDefined()
  if (!apiRewrite) throw new Error('Missing the /api/(.*) rewrite in vercel.json.')
  const matched = /^\/api\/(.*)$/.exec(path)
  if (!matched) throw new Error(`${path} is not handled by the /api/(.*) rewrite.`)
  // The destination names the function `api/index.js`; the unnamed capture is
  // not appended, so the function sees the original path and query string.
  return pathWithQuery
}

const ENV_KEYS = [
  'APP_ORIGIN',
  'DATABASE_URL',
  'OWNER_EMAIL',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'BETTER_AUTH_SECRET',
  'MUX_TOKEN_ID',
  'MUX_TOKEN_SECRET',
  'MUX_WEBHOOK_SECRET',
] as const

let built: BuiltFunction
let savedEnv: Array<string | undefined> = []

beforeAll(async () => {
  savedEnv = ENV_KEYS.map((key) => process.env[key])
  // Control the built function environment: no Postgres and no sign-in
  // settings. The built entry caches this on its first request.
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.APP_ORIGIN = ORIGIN
  const mod = (await import(BUILT_API)) as { default: BuiltFunction }
  built = mod.default
})

afterAll(() => {
  ENV_KEYS.forEach((key, index) => {
    const value = savedEnv[index]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  })
})

function deliver(pathWithQuery: string, init: RequestInit = {}): Promise<Response> {
  const url = `${ORIGIN}${vercelFunctionPath(pathWithQuery)}`
  const headers = new Headers(init.headers)
  headers.set('host', new URL(ORIGIN).host)
  headers.set('x-forwarded-host', new URL(ORIGIN).host)
  headers.set('x-forwarded-proto', 'https')
  return built.fetch(
    new Request(url, {
      ...init,
      headers,
    }),
  )
}

test('built api/index.js answers /api/session, /api/auth/*, and an owner route through the /api/(.*) rewrite shape', async () => {
  const session = await deliver('/api/session')
  expect(session.status).toBe(200)
  expect(session.headers.get('Cache-Control')).toBe('private, no-store')
  expect(await session.json()).toEqual({
    user: null,
    mode: 'setup',
    database: false,
    storage: false,
    mux: false,
    videoHosting: false,
    billing: 'off',
    paywall: false,
    pass: { active: false, expiresAt: null },
    publicBaseUrl: ORIGIN,
    imageBaseUrl: 'https://image.mux.com',
  })

  const readiness = await deliver('/api/health/readiness')
  expect(readiness.status).toBe(200)
  expect(await readiness.json()).toEqual({
    ok: false,
    demo: true,
    mux: false,
    database: false,
    storage: false,
    mode: 'setup',
  })

  // The auth route resolves to the Better Auth handler branch, not a 404.
  const authGet = await deliver('/api/auth/get-session')
  expect(authGet.status).toBe(503)
  expect(authGet.headers.get('Cache-Control')).toBe('private, no-store')
  expect(await authGet.json()).toEqual({ error: 'Sign-in setup is unavailable.' })

  const authPost = await deliver('/api/auth/sign-in/social', {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'google', callbackURL: '/', errorCallbackURL: '/' }),
  })
  expect(authPost.status).toBe(503)
  expect(authPost.headers.get('Cache-Control')).toBe('private, no-store')
  expect(await authPost.json()).toEqual({ error: 'Sign-in setup is unavailable.' })

  // An owner route resolves to the owner middleware (401), not a 404.
  const list = await deliver('/api/experiences')
  expect(list.status).toBe(401)
  expect(list.headers.get('Cache-Control')).toBe('private, no-store')
  expect(await list.json()).toEqual({ error: 'Sign in required.' })

  const publish = await deliver('/api/experiences/absent/publish', {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: '{}',
  })
  expect(publish.status).toBe(401)
  expect(publish.headers.get('Cache-Control')).toBe('private, no-store')
  expect(await publish.json()).toEqual({ error: 'Sign in required.' })

  // Control: an unknown API path is the only one that returns the 404 body.
  const missing = await deliver('/api/does-not-exist')
  expect(missing.status).toBe(404)
  expect(await missing.json()).toEqual({ error: 'Endpoint not found.' })
})

function listFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) files.push(...listFiles(full))
    else files.push(full)
  }
  return files
}

test('built client and server output contain Google sign-in UI and no Freebuff sign-in references', () => {
  const apiBundle = readFileSync('api/index.js', 'utf8')
  expect(apiBundle.toLowerCase()).not.toContain('freebuff')
  expect(apiBundle).not.toContain('/auth/freebuff')

  expect(existsSync('dist/client')).toBe(true)
  const clientFiles = listFiles('dist/client')
  const clientSource = clientFiles
    .filter((file) => /\.(js|css|html|json|txt)$/i.test(file))
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n')
  expect(clientSource).toContain('Sign in with Google')
  expect(clientSource).toContain('This Google account is not allowed to sign in.')
  expect(clientSource.toLowerCase()).not.toContain('freebuff')
  expect(clientSource).not.toContain('/auth/freebuff')
  expect(clientSource).toContain('/api/auth')
  expect(clientSource).toContain('Publishing is locked.')
  expect(apiBundle).toContain('/api/webhooks/dodo')
  expect(apiBundle).toContain('/checkout')

  if (existsSync('dist/web_app')) {
    const workerSource = listFiles('dist/web_app')
      .filter((file) => /\.(js|json|html)$/i.test(file))
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n')
    expect(workerSource.toLowerCase()).not.toContain('freebuff')
  }
})
