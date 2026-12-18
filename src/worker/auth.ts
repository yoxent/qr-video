import type { SessionMode, SessionUser } from '../shared/types'
import type { Database } from './db'
import type { FileStore } from './files'

export type AssetFetcher = {
  fetch(request: Request): Promise<Response>
}

export type AuthUser = {
  id: string
  email: string
  name?: string
  emailVerified: boolean
}

export type AuthSession = {
  user: AuthUser
}

/** The auth engine seam. The real engine is built only where Postgres is wired. */
export type AuthEngine = {
  handler(request: Request): Promise<Response>
  getSession(request: Request): Promise<AuthSession | null>
}

export type CurrentUser = SessionUser

export type Env = {
  ASSETS?: AssetFetcher
  DB?: Database
  FILES?: FileStore
  POSTGRES?: boolean
  AUTH?: AuthEngine
  APP_ORIGIN?: string
  OWNER_EMAIL?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  BETTER_AUTH_SECRET?: string
  MUX_TOKEN_ID?: string
  MUX_TOKEN_SECRET?: string
  MUX_WEBHOOK_SECRET?: string
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

export function normalizeOrigin(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  try {
    return new URL(trimmed).origin
  } catch {
    return trimmed
  }
}

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase()
}

// Local preview needs a loopback host and no Postgres database wired. It never
// applies on a hosted deploy, even when sign-in configuration is incomplete.
export function isLocalPreview(request: Request, env: Env): boolean {
  return !env.POSTGRES && LOOPBACK.has(new URL(request.url).hostname)
}

// Every sign-in setting must be present. A missing value fails closed to setup.
export function authReady(env: Env): boolean {
  return Boolean(
    env.AUTH &&
      env.APP_ORIGIN &&
      env.OWNER_EMAIL &&
      env.GOOGLE_CLIENT_ID &&
      env.GOOGLE_CLIENT_SECRET &&
      env.BETTER_AUTH_SECRET,
  )
}

export function sessionMode(request: Request, env: Env): SessionMode {
  if (authReady(env)) return 'google'
  if (isLocalPreview(request, env)) return 'local'
  return 'setup'
}

/**
 * The single owner gate for `/api/session` and every owner route. The session
 * email must equal OWNER_EMAIL (case-insensitive) and be verified.
 */
export async function currentUser(
  request: Request,
  env: Env,
): Promise<CurrentUser | null> {
  if (authReady(env)) {
    const session = await env.AUTH!.getSession(request)
    const user = session?.user
    if (!user || !user.emailVerified) return null
    if (normalizeEmail(user.email) !== normalizeEmail(env.OWNER_EMAIL!)) return null
    return {
      id: user.id,
      name: user.name || undefined,
      email: normalizeEmail(user.email),
    }
  }
  // A single preview identity keeps local D1/R2 development usable.
  if (isLocalPreview(request, env)) {
    return { id: 'local-preview', name: 'Local preview' }
  }
  return null
}

export function appOrigin(request: Request, env: Env): string | null {
  return (
    normalizeOrigin(env.APP_ORIGIN) ||
    (isLocalPreview(request, env) ? new URL(request.url).origin : null)
  )
}

// Single source for every emitted public URL (QR payloads, share links, and
// target image paths). Uses APP_ORIGIN when set, and the request origin only
// for a loopback local preview or a setup-only deploy.
export function publicBaseUrl(request: Request, env: Env): string {
  return appOrigin(request, env) || new URL(request.url).origin
}

/**
 * State-changing browser requests must send the exact configured origin in
 * `Origin`. A missing or foreign `Origin` is refused.
 */
export function isSameOriginRequest(request: Request, origin: string): boolean {
  return request.headers.get('origin') === origin
}
