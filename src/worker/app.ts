import { Hono, type Context, type Handler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { isCropRect } from '../shared/crop'
import { DEMO_EXPERIENCE, DEMO_SLUG, DEMO_VIDEO } from '../shared/demo'
import { CARD_SIZES, getPhotoAspect, isLandscapeCard } from '../shared/layout'
import { MUX_IMAGE_BASE, muxThumbnailUrl } from '../shared/mux-image'
import { passPackageFor } from '../shared/pass'
import type {
  BorderColor,
  BorderStyle,
  CardSizeId,
  Experience,
  ImageTargetData,
  LayoutMode,
  PassState,
  PublicExperience,
  TargetMeta,
  ThemeId,
  VideoFit,
} from '../shared/types'
import {
  appOrigin,
  currentUser,
  isSameOriginRequest,
  publicBaseUrl,
  sessionMode,
  type CurrentUser,
  type Env,
} from './auth'
import { billingEngineFor, billingMode, paywallEnabled, type BillingEvent } from './billing'
import {
  EXPERIENCE_COLUMNS,
  ensureSchema,
  findExperienceByMuxAsset,
  findExperienceByMuxUpload,
  getExperienceRow,
  getExperienceRowByPreviewToken,
  getExperienceRowBySlug,
  getPassCheckoutRow,
  mapExperience,
  parseTargetMeta,
  type Database,
  type ExperienceRow,
  type PassCheckoutRow,
} from './db'
import type { FileStore } from './files'
import {
  applyPassDisputeRemoval,
  applyPassDisputeRestore,
  applyPassPurchase,
  applyPassRefund,
  readPassState,
  type PassEffect,
} from './pass'
import {
  createMuxUpload,
  deleteMuxVideo,
  muxConfigured,
  syncExperienceVideo,
  verifyMuxWebhook,
} from './mux'
import { copyVideoToHost, deleteHostedVideo, ownVideoConfigured } from './video-host'

type AppContext = {
  Bindings: Env
  Variables: { user: CurrentUser; db: Database; files: FileStore }
}
export type Authenticate = (request: Request, env: Env) => Promise<CurrentUser | null>
export type AppOptions = {
  /** Keeps a background task alive after the response, for runtimes without an execution context. */
  background?: (task: Promise<unknown>) => void
}

// Kept below Vercel's 4.5 MB function request limit after base64 encoding.
const MAX_IMAGE_BYTES = 3 * 1024 * 1024
const MAX_TARGET_BYTES = 1.5 * 1024 * 1024
const MAX_REQUEST_BYTES = 4.5 * 1024 * 1024
const SLUG_ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
// Checkout sessions expire 24 hours after creation. Reuse a pending one for
// slightly less than that.
const CHECKOUT_SESSION_TTL_MS = 23 * 60 * 60 * 1000
// A claim marks a checkout request that is talking to the payment provider right now.
const CHECKOUT_CLAIM_TTL_MS = 60 * 1000
const CHECKOUT_CLAIM_PREFIX = 'claim:'
const CHECKOUT_WAIT_ATTEMPTS = 20
const CHECKOUT_WAIT_MS = 100
// A claim older than this is treated as stale, so a crashed copy can be retried.
const HOST_CLAIM_TTL_MS = 10 * 60 * 1000

function decodeJpegDataUrl(value: unknown, maxBytes: number): Uint8Array | null {
  if (typeof value !== 'string' || !value.startsWith('data:image/jpeg;base64,')) return null
  const base64 = value.slice('data:image/jpeg;base64,'.length)
  if (!base64 || base64.length > Math.ceil(maxBytes / 3) * 4 + 16) return null
  try {
    const binary = atob(base64)
    if (binary.length < 4 || binary.length > maxBytes) return null
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null
    return bytes
  } catch {
    return null
  }
}

function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
}

function randomSlug(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  return [...bytes].map((b) => SLUG_ALPHABET[b % SLUG_ALPHABET.length]).join('')
}

async function uniqueSlug(db: Database): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const slug = randomSlug()
    const existing = await db.first<{ id: string }>('SELECT id FROM experiences WHERE slug = ?', [
      slug,
    ])
    if (!existing) return slug
  }
  throw new Error('Could not create a unique link.')
}

function randomToken(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length))
  return [...bytes].map((b) => SLUG_ALPHABET[b % SLUG_ALPHABET.length]).join('')
}

async function uniquePreviewToken(db: Database): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const token = randomToken(16)
    const existing = await db.first<{ id: string }>(
      'SELECT id FROM experiences WHERE preview_token = ?',
      [token],
    )
    if (!existing) return token
  }
  throw new Error('Could not create a private preview link.')
}

function sourceKey(id: string) {
  return `experiences/${id}/source.jpg`
}
function targetKey(id: string) {
  return `experiences/${id}/target.jpg`
}

function experienceFor(c: Context<AppContext>, row: ExperienceRow): Experience {
  return mapExperience(row, publicBaseUrl(c.req.raw, c.env))
}

// Idempotent: a retried payment webhook does nothing for a project that is
// already paid. A late payment.succeeded for a payment that was refunded or
// disputed is ignored, so a refund stays revoked. A new payment has a new id.
async function markExperiencePaid(
  db: Database,
  experienceId: string,
  paymentId: string,
  sessionId: string | null,
): Promise<void> {
  const now = Date.now()
  await db.run(
    `UPDATE experiences
     SET payment_status = 'paid',
         payment_id = ?,
         checkout_session_id = COALESCE(?, checkout_session_id),
         checkout_url = NULL,
         checkout_started_at = NULL,
         revocation_reason = NULL,
         paid_at = COALESCE(paid_at, ?),
         suspended_for_billing = 0,
         pass_published = 0,
         updated_at = ?
     WHERE id = ?
       AND payment_status = 'unpaid'
       AND (revocation_reason IS NULL OR payment_id IS DISTINCT FROM ?)`,
    [paymentId, sessionId, now, now, experienceId, paymentId],
  )
}

// A refund or a lost dispute removes publishing access and takes a published
// project offline. Only a full refund reaches here; partial refunds keep access.
async function revokeExperiencePayment(
  db: Database,
  paymentId: string,
  reason: 'refund' | 'dispute',
): Promise<void> {
  const now = Date.now()
  // A dispute does not overwrite an earlier refund; a refund always wins.
  const guard =
    reason === 'dispute'
      ? "payment_status = 'paid'"
      : "(payment_status = 'paid' OR revocation_reason IS DISTINCT FROM 'refund')"
  await db.run(
    `UPDATE experiences
     SET payment_status = 'unpaid',
         revocation_reason = ?,
         paid_at = NULL,
         checkout_session_id = NULL,
         checkout_url = NULL,
         checkout_started_at = NULL,
         status = CASE WHEN status = 'published' THEN 'disabled' ELSE status END,
         updated_at = ?
     WHERE payment_id = ? AND ${guard}`,
    [reason, now, paymentId],
  )
}

// A dispute resolved in the owner's favor restores access. A refund does not.
async function restoreExperiencePayment(db: Database, paymentId: string): Promise<void> {
  const now = Date.now()
  await db.run(
    `UPDATE experiences
     SET payment_status = 'paid',
         revocation_reason = NULL,
         paid_at = ?,
         updated_at = ?
     WHERE payment_id = ? AND payment_status = 'unpaid' AND revocation_reason = 'dispute'`,
    [now, now, paymentId],
  )
}

async function ownerPassActive(db: Database, ownerSub: string, now: number): Promise<boolean> {
  return (await readPassState(db, ownerSub, now)).active
}

async function publicAccessAllowed(
  db: Database,
  row: ExperienceRow,
  now: number,
  paywall = true,
): Promise<boolean> {
  if (!paywall) return true
  if (row.payment_status === 'paid') return true
  if (await ownerPassActive(db, row.owner_sub, now)) return true
  await suspendOwnerProjects(db, row.owner_sub, now)
  return false
}

// A pass suspends only published projects that were not bought one-time.
// The flag records which rows this process took offline so a later pass
// restores only those rows, never a project the owner disabled herself.
async function suspendOwnerProjects(db: Database, ownerSub: string, now: number): Promise<void> {
  await db.run(
    `UPDATE experiences
     SET status = 'disabled', suspended_for_billing = 1, updated_at = ?
     WHERE owner_sub = ? AND status = 'published' AND payment_status <> 'paid'`,
    [now, ownerSub],
  )
}

async function restoreSuspendedProjects(db: Database, ownerSub: string, now: number): Promise<void> {
  await db.run(
    `UPDATE experiences
     SET status = 'published', suspended_for_billing = 0, updated_at = ?
     WHERE owner_sub = ? AND suspended_for_billing = 1 AND status = 'disabled'
       AND payment_status <> 'paid'`,
    [now, ownerSub],
  )
  await db.run(
    `UPDATE experiences SET suspended_for_billing = 0
     WHERE owner_sub = ? AND suspended_for_billing = 1 AND payment_status = 'paid'`,
    [ownerSub],
  )
}

async function ownerPassState(
  db: Database,
  ownerSub: string,
  now: number,
  paywall = true,
): Promise<PassState> {
  const state = await readPassState(db, ownerSub, now)
  if (!paywall || state.active) await restoreSuspendedProjects(db, ownerSub, now)
  else await suspendOwnerProjects(db, ownerSub, now)
  return state
}

async function syncPassEffect(db: Database, effect: PassEffect, now: number): Promise<void> {
  if (effect.state.active) await restoreSuspendedProjects(db, effect.owner, now)
  else await suspendOwnerProjects(db, effect.owner, now)
}

async function applyBillingEvent(
  db: Database,
  event: BillingEvent,
  paywall = true,
): Promise<void> {
  const now = Date.now()
  const syncEffect = async (effect: PassEffect | null) => {
    if (effect && paywall) await syncPassEffect(db, effect, now)
  }
  if (event.kind === 'paid') {
    await markExperiencePaid(db, event.experienceId, event.paymentId, event.sessionId)
    return
  }
  if (event.kind === 'pass_paid') {
    await syncEffect(
      await applyPassPurchase(db, {
        provider: event.provider,
        ownerId: event.ownerId,
        packageKey: event.packageKey,
        paymentId: event.paymentId,
        sessionId: event.sessionId,
        eventAt: event.eventAt,
        now,
      }),
    )
    return
  }
  if (event.kind === 'revoked') {
    if (!(event.reason === 'refund' && event.partial)) {
      await revokeExperiencePayment(db, event.paymentId, event.reason)
    }
    await syncEffect(
      event.reason === 'refund'
        ? await applyPassRefund(db, event.paymentId, event.eventAt, now)
        : await applyPassDisputeRemoval(
            db,
            event.paymentId,
            event.disputeId ?? event.paymentId,
            event.eventAt,
            now,
          ),
    )
    return
  }
  await restoreExperiencePayment(db, event.paymentId)
  await syncEffect(
    await applyPassDisputeRestore(
      db,
      event.paymentId,
      event.disputeId,
      event.eventAt,
      now,
    ),
  )
}

export function buildTargetJson(
  row: ExperienceRow,
  meta: TargetMeta,
  baseUrl: string,
  targetImagePath = `${baseUrl}/api/public/experiences/${row.slug}/target.jpg`,
): ImageTargetData {
  const crop = meta.crop
  return {
    type: 'PLANAR',
    properties: {
      top: crop.top,
      left: crop.left,
      width: crop.width,
      height: crop.height,
      isRotated: false,
      originalWidth: crop.originalWidth,
      originalHeight: crop.originalHeight,
    },
    imagePath: targetImagePath,
    metadata: null,
    name: `stillplay-${row.id}`,
    resources: {
      originalImage: 'source.jpg',
      croppedImage: 'target.jpg',
      thumbnailImage: 'target.jpg',
      luminanceImage: 'target.jpg',
    },
    created: row.target_updated_at || row.created_at,
    updated: row.target_updated_at || row.updated_at,
  }
}

function publicExperienceFor(
  row: ExperienceRow,
  meta: TargetMeta,
  slug: string,
  baseUrl: string,
  targetImagePath: string,
): PublicExperience {
  return {
    slug,
    title: row.title,
    caption: row.caption,
    mp4Url: row.video_hosted_url || row.mp4_url || '',
    // Browsers try this URL when the R2 copy cannot load.
    fallbackMp4Url: row.video_hosted_url && row.mp4_url ? row.mp4_url : '',
    videoWidth: row.video_width,
    videoHeight: row.video_height,
    fitMode: row.fit_mode as VideoFit,
    // Cards now print on plain white paper. Keep the legacy value only for the demo.
    theme: 'white' as ThemeId,
    target: buildTargetJson(row, meta, baseUrl, targetImagePath),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function createApp(authenticate: Authenticate = currentUser, options: AppOptions = {}) {
  const app = new Hono<AppContext>()

  // Runs work after the response is sent. Cloudflare passes an execution
  // context to fetch; Vercel passes waitUntil through options.background.
  function runInBackground(c: Context<AppContext>, task: Promise<unknown>): void {
    if (options.background) {
      options.background(task)
      return
    }
    try {
      c.executionCtx.waitUntil(task)
    } catch {
      // No execution context in this runtime. The task still runs detached.
    }
  }

  // Copy a ready Mux MP4 to own storage in the background. The row keeps the
  // Mux URL until the copy succeeds. A claim in the row stops two requests
  // from copying the same video at the same time.
  function startHostCopy(c: Context<AppContext>, db: Database, row: ExperienceRow): void {
    if (!ownVideoConfigured(c.env)) return
    if (row.video_provider !== 'mux' || row.video_status !== 'ready') return
    if (!row.mp4_url || !row.mux_asset_id || row.video_hosted_url) return
    const assetId = row.mux_asset_id
    const sourceUrl = row.mp4_url
    const claimedAt = Date.now()
    const task = (async () => {
      const claimed = await db.first<{ id: string }>(
        `UPDATE experiences SET video_host_claimed_at = ?
         WHERE id = ? AND mux_asset_id = ? AND video_hosted_url IS NULL
           AND (video_host_claimed_at IS NULL OR video_host_claimed_at < ?)
         RETURNING id`,
        [claimedAt, row.id, assetId, claimedAt - HOST_CLAIM_TTL_MS],
      )
      if (!claimed) return
      const hosted = await copyVideoToHost(c.env, { assetId, sourceUrl })
      if (hosted) {
        const saved = await db.first<{ id: string }>(
          `UPDATE experiences
           SET video_hosted_url = ?, video_host_claimed_at = NULL
           WHERE id = ? AND mux_asset_id = ? AND mp4_url = ? AND video_hosted_url IS NULL
             AND video_host_claimed_at = ?
           RETURNING id`,
          [hosted, row.id, assetId, sourceUrl, claimedAt],
        )
        // The project got a new video or was deleted while the copy ran.
        // Remove the object so it does not stay in the bucket.
        if (!saved) await deleteHostedVideo(c.env, assetId)
        return
      }
      // Keep the Mux URL. The next status check or studio open tries again.
      await db.run(
        'UPDATE experiences SET video_host_claimed_at = NULL WHERE id = ? AND video_host_claimed_at = ?',
        [row.id, claimedAt],
      )
    })().catch(async (error) => {
      console.error('Video host copy failed', error instanceof Error ? error.message : error)
      try {
        await db.run(
          'UPDATE experiences SET video_host_claimed_at = NULL WHERE id = ? AND video_host_claimed_at = ?',
          [row.id, claimedAt],
        )
      } catch {
        // The stale claim expires on its own.
      }
    })
    runInBackground(c, task)
  }

  app.get('/api/health', (c) => c.json({ ok: true }))

  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    await next()
  })

  // Self-hosted Better Auth routes. Mounted after the no-store header middleware
  // and before the owner middleware so sign-in never requires a session.
  app.all('/api/auth/*', async (c) => {
    const auth = c.env.AUTH
    if (!auth) return c.json({ error: 'Sign-in setup is unavailable.' }, 503)
    let response: Response
    try {
      response = await auth.handler(c.req.raw)
    } catch (error) {
      console.error('Auth handler failed', error instanceof Error ? error.message : error)
      const origin = appOrigin(c.req.raw, c.env) ?? new URL(c.req.url).origin
      const location = new URL('/', origin)
      location.searchParams.set('error', 'auth_unavailable')
      response = new Response(null, {
        status: 302,
        headers: { Location: location.toString() },
      })
    }
    const headers = new Headers(response.headers)
    headers.set('Cache-Control', 'private, no-store')
    return new Response(response.body, { status: response.status, headers })
  })

  app.get('/api/health/readiness', (c) => {
    const mux = muxConfigured(c.env)
    const database = Boolean(c.env.DB)
    const storage = Boolean(c.env.FILES)
    return c.json({
      ok: database && storage,
      demo: !mux,
      mux,
      database,
      storage,
      mode: sessionMode(c.req.raw, c.env),
    })
  })

  app.get('/api/session', async (c) => {
    const user = await authenticate(c.req.raw, c.env)
    let pass: PassState = { active: false, expiresAt: null }
    if (user && c.env.DB) {
      await ensureSchema(c.env.DB)
      pass = await ownerPassState(c.env.DB, user.id, Date.now(), paywallEnabled(c.env))
    }
    return c.json({
      user,
      mode: sessionMode(c.req.raw, c.env),
      database: Boolean(c.env.DB),
      storage: Boolean(c.env.FILES),
      mux: muxConfigured(c.env),
      videoHosting: ownVideoConfigured(c.env),
      billing: billingMode(c.req.raw, c.env),
      paywall: paywallEnabled(c.env),
      pass,
      publicBaseUrl: publicBaseUrl(c.req.raw, c.env),
      imageBaseUrl: MUX_IMAGE_BASE,
    })
  })

  // Public AR page shell. The page itself fetches public data by slug.
  const serveAr: Handler<AppContext> = async (c) => {
    if (!c.env.ASSETS) return c.text('AR page not found.', 404)
    let response = await c.env.ASSETS.fetch(
      new Request(new URL('/ar.html', c.req.url), {
        method: 'GET',
        headers: c.req.raw.headers,
      }),
    )
    // Vite's dev server redirects /ar.html to /ar. Follow that once so the
    // browser keeps the /e/{slug} URL and the AR page can read the slug.
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (location) {
        response = await c.env.ASSETS.fetch(
          new Request(new URL(location, c.req.url), {
            method: 'GET',
            headers: c.req.raw.headers,
          }),
        )
      }
    }
    if (!response.ok) return c.text('AR page not found.', 404)
    const headers = new Headers(response.headers)
    headers.set('X-Robots-Tag', 'noindex, nofollow')
    headers.set('Cache-Control', 'no-cache')
    return new Response(response.body, { status: response.status, headers })
  }
  app.get('/e/preview/:token', serveAr)
  app.get('/e/preview/:token/', serveAr)
  app.get('/e/:slug', serveAr)
  app.get('/e/:slug/', serveAr)

  // Public experience data. No sign-in is needed for a published slug.
  app.get('/api/public/experiences/:slug', async (c) => {
    const slug = c.req.param('slug')
    if (slug === DEMO_SLUG) {
      c.header('Cache-Control', 'public, max-age=30')
      return c.json({ experience: DEMO_EXPERIENCE })
    }
    if (!c.env.DB) return c.json({ error: 'This experience is unavailable.' }, 404)
    await ensureSchema(c.env.DB)
    const row = await getExperienceRowBySlug(c.env.DB, slug)
    if (!row || row.status !== 'published' || !row.slug) {
      return c.json({ error: 'This experience is unavailable.' }, 404)
    }
    if (!(await publicAccessAllowed(c.env.DB, row, Date.now(), paywallEnabled(c.env)))) {
      return c.json({ error: 'This experience is unavailable.' }, 404)
    }
    const meta = parseTargetMeta(row.target_meta)
    if (!meta || !row.mp4_url) {
      return c.json({ error: 'This experience is unavailable.' }, 404)
    }
    const base = publicBaseUrl(c.req.raw, c.env)
    const experience = publicExperienceFor(
      row,
      meta,
      row.slug,
      base,
      `${base}/api/public/experiences/${row.slug}/target.jpg`,
    )
    c.header('Cache-Control', 'public, max-age=30')
    return c.json({ experience })
  })

  app.get('/api/public/experiences/:slug/target.jpg', async (c) => {
    const slug = c.req.param('slug')
    if (!c.env.DB || !c.env.FILES) return c.json({ error: 'Not found.' }, 404)
    await ensureSchema(c.env.DB)
    const row = await getExperienceRowBySlug(c.env.DB, slug)
    if (!row || row.status !== 'published' || !row.target_meta) {
      return c.json({ error: 'Not found.' }, 404)
    }
    if (!(await publicAccessAllowed(c.env.DB, row, Date.now(), paywallEnabled(c.env)))) {
      return c.json({ error: 'Not found.' }, 404)
    }
    const file = await c.env.FILES.get(targetKey(row.id))
    if (!file) return c.json({ error: 'Not found.' }, 404)
    return new Response(file.bytes, {
      headers: {
        'Content-Type': file.contentType,
        'Cache-Control': 'public, max-age=60',
        'Access-Control-Allow-Origin': '*',
      },
    })
  })

  // Private preview data for an unpublished project. Anyone with the link can
  // open it, so the token is the secret and responses are never cached.
  app.get('/api/public/preview/:token', async (c) => {
    if (!c.env.DB) return c.json({ error: 'This experience is unavailable.' }, 404)
    await ensureSchema(c.env.DB)
    const token = c.req.param('token')
    const row = await getExperienceRowByPreviewToken(c.env.DB, token)
    const meta = row ? parseTargetMeta(row.target_meta) : null
    if (!row || !meta || !row.mp4_url) {
      return c.json({ error: 'This experience is unavailable.' }, 404)
    }
    const base = publicBaseUrl(c.req.raw, c.env)
    const experience = publicExperienceFor(
      row,
      meta,
      row.slug ?? 'preview',
      base,
      `${base}/api/public/preview/${token}/target.jpg`,
    )
    c.header('Cache-Control', 'private, no-store')
    return c.json({ experience })
  })

  app.get('/api/public/preview/:token/target.jpg', async (c) => {
    if (!c.env.DB || !c.env.FILES) return c.json({ error: 'Not found.' }, 404)
    await ensureSchema(c.env.DB)
    const row = await getExperienceRowByPreviewToken(c.env.DB, c.req.param('token'))
    if (!row || !row.target_meta) return c.json({ error: 'Not found.' }, 404)
    const file = await c.env.FILES.get(targetKey(row.id))
    if (!file) return c.json({ error: 'Not found.' }, 404)
    return new Response(file.bytes, {
      headers: {
        'Content-Type': file.contentType,
        'Cache-Control': 'private, no-store',
        'Access-Control-Allow-Origin': '*',
      },
    })
  })

  // Mux webhooks are signed and come from outside the app origin.
  app.post('/api/webhooks/mux', async (c) => {
    if (!c.env.DB || !c.env.MUX_WEBHOOK_SECRET) {
      return c.json({ error: 'Webhook is not configured.' }, 503)
    }
    const rawBody = await c.req.text()
    const valid = await verifyMuxWebhook(
      c.env.MUX_WEBHOOK_SECRET,
      rawBody,
      c.req.header('mux-signature') || null,
    )
    if (!valid) return c.json({ error: 'Invalid signature.' }, 401)
    let payload: { data?: Record<string, unknown> } | null = null
    try {
      payload = JSON.parse(rawBody) as { data?: Record<string, unknown> }
    } catch {
      return c.json({ error: 'Invalid payload.' }, 400)
    }
    const data = payload?.data || {}
    await ensureSchema(c.env.DB)
    let row: ExperienceRow | null = null
    if (typeof data.passthrough === 'string') {
      row = await getExperienceRow(c.env.DB, data.passthrough)
    }
    if (!row && typeof data.upload_id === 'string') {
      row = await findExperienceByMuxUpload(c.env.DB, data.upload_id)
    }
    if (!row && typeof data.id === 'string') {
      row =
        (await findExperienceByMuxUpload(c.env.DB, data.id)) ||
        (await findExperienceByMuxAsset(c.env.DB, data.id))
    }
    if (!row && typeof data.asset_id === 'string') {
      row = await findExperienceByMuxAsset(c.env.DB, data.asset_id)
    }
    if (row) {
      const synced = await syncExperienceVideo(c.env, c.env.DB, row.id)
      if (synced) startHostCopy(c, c.env.DB, synced)
    }
    return c.json({ ok: true })
  })

  // Dodo Payments sends these from outside the app origin. The signature is the gate.
  app.post('/api/webhooks/dodo', async (c) => {
    if (!c.env.DB) return c.json({ error: 'Webhook is not configured.' }, 503)
    const billing = billingEngineFor(c.req.raw, c.env)
    if (!billing || billing.mode === 'test') {
      return c.json({ error: 'Webhook is not configured.' }, 503)
    }
    const rawBody = await c.req.text()
    const result = await billing.verifyWebhook(rawBody, {
      id: c.req.header('webhook-id') ?? null,
      timestamp: c.req.header('webhook-timestamp') ?? null,
      signature: c.req.header('webhook-signature') ?? null,
    })
    if (!result.ok) {
      return result.error === 'invalid_payload'
        ? c.json({ error: 'Invalid payload.' }, 400)
        : c.json({ error: 'Invalid signature.' }, 401)
    }
    if (result.event) {
      await ensureSchema(c.env.DB)
      await applyBillingEvent(c.env.DB, result.event, paywallEnabled(c.env))
    }
    return c.json({ received: true })
  })

  // Owner-only studio API.
  const ownerMiddleware: Handler<AppContext> = async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Sign in required.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin)) {
        return c.json({ error: 'Cross-origin request refused.' }, 403)
      }
    }
    if (!c.env.DB || !c.env.FILES) {
      return c.json(
        { error: 'This app is still being set up. Please try again later.' },
        503,
      )
    }
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    c.set('files', c.env.FILES)
    await next()
  }
  app.use('/api/experiences', ownerMiddleware)
  app.use('/api/experiences/*', ownerMiddleware)
  app.use('/api/billing', ownerMiddleware)
  app.use('/api/billing/*', ownerMiddleware)

  const limitMiddleware = bodyLimit({
    maxSize: MAX_REQUEST_BYTES,
    onError: (c) => c.json({ error: 'Request is too large.' }, 413),
  })
  app.use('/api/experiences', limitMiddleware)
  app.use('/api/experiences/*', limitMiddleware)

  app.get('/api/experiences', async (c) => {
    const rows = await c
      .get('db')
      .all<ExperienceRow>(
        `SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE owner_sub = ? ORDER BY updated_at DESC, id DESC LIMIT 500`,
        [c.get('user').id],
      )
    return c.json({ experiences: rows.map((row) => experienceFor(c, row)) })
  })

  app.post('/api/experiences', async (c) => {
    const body: unknown = await c.req.json().catch(() => ({}))
    if (!isRecord(body)) return c.json({ error: 'Invalid request.' }, 400)
    if (body.title !== undefined && (typeof body.title !== 'string' || body.title.trim().length > 80)) {
      return c.json({ error: 'Title must be 80 characters or fewer.' }, 400)
    }
    const title =
      typeof body.title === 'string' && body.title.trim()
        ? body.title.trim()
        : 'Untitled project'
    const id = crypto.randomUUID()
    const previewToken = await uniquePreviewToken(c.get('db'))
    const now = Date.now()
    await c
      .get('db')
      .run(
        `INSERT INTO experiences (id, owner_sub, title, preview_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
        [id, c.get('user').id, title, previewToken, now, now],
      )
    const row = await getExperienceRow(c.get('db'), id, c.get('user').id)
    return c.json({ experience: experienceFor(c, row!) }, 201)
  })

  app.get('/api/experiences/:id', async (c) => {
    const row = await getExperienceRow(c.get('db'), c.req.param('id'), c.get('user').id)
    return row
      ? c.json({ experience: experienceFor(c, row) })
      : c.json({ error: 'Project not found.' }, 404)
  })

  app.patch('/api/experiences/:id', async (c) => {
    const existing = await getExperienceRow(c.get('db'), c.req.param('id'), c.get('user').id)
    if (!existing) return c.json({ error: 'Project not found.' }, 404)
    const body: unknown = await c.req.json().catch(() => null)
    if (!isRecord(body)) return c.json({ error: 'Invalid request.' }, 400)
    const allowed = [
    'title',
    'mode',
    'cardSize',
    'theme',
    'borderStyle',
    'borderColor',
    'caption',
    'fitMode',
  ]
    if (Object.keys(body).some((key) => !allowed.includes(key))) {
      return c.json({ error: 'Unknown field.' }, 400)
    }
    const sets: string[] = []
    const values: unknown[] = []
    if ('title' in body) {
      if (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > 80) {
        return c.json({ error: 'Title must be between 1 and 80 characters.' }, 400)
      }
      sets.push('title = ?')
      values.push(body.title.trim())
    }
    if ('mode' in body) {
      if (body.mode !== 'together' && body.mode !== 'front_back') {
        return c.json({ error: 'Invalid layout mode.' }, 400)
      }
      sets.push('layout_mode = ?')
      values.push(body.mode as LayoutMode)
    }
    if ('cardSize' in body) {
      if (!CARD_SIZES.some((size) => size.id === body.cardSize)) {
        return c.json({ error: 'Invalid card size.' }, 400)
      }
      sets.push('card_size = ?')
      values.push(body.cardSize as CardSizeId)
    }
    if ('theme' in body) {
      if (!['cream', 'white', 'ink', 'forest', 'blush'].includes(body.theme as string)) {
        return c.json({ error: 'Invalid theme.' }, 400)
      }
      sets.push('theme = ?')
      values.push(body.theme as ThemeId)
    }
    if ('borderStyle' in body) {
      if (!['none', 'hairline', 'double', 'dashed'].includes(body.borderStyle as string)) {
        return c.json({ error: 'Invalid border style.' }, 400)
      }
      sets.push('border_style = ?')
      values.push(body.borderStyle as BorderStyle)
    }
    if ('borderColor' in body) {
      if (!['ink', 'forest', 'clay', 'slate'].includes(body.borderColor as string)) {
        return c.json({ error: 'Invalid border color.' }, 400)
      }
      sets.push('border_color = ?')
      values.push(body.borderColor as BorderColor)
    }
    if ('caption' in body) {
      if (typeof body.caption !== 'string' || body.caption.trim().length > 60) {
        return c.json({ error: 'Caption must be 60 characters or fewer.' }, 400)
      }
      sets.push('caption = ?')
      values.push(body.caption.trim())
    }
    if ('fitMode' in body) {
      if (body.fitMode !== 'fill' && body.fitMode !== 'fit') {
        return c.json({ error: 'Invalid video fit.' }, 400)
      }
      sets.push('fit_mode = ?')
      values.push(body.fitMode as VideoFit)
    }
    if (!sets.length) return c.json({ error: 'Nothing to update.' }, 400)
    // A new orientation changes the photo window shape (3:4 or 4:3), so the
    // saved crop and tracking target no longer match.
    const clearsTarget =
      'cardSize' in body &&
      isLandscapeCard(existing.card_size as CardSizeId) !==
        isLandscapeCard(body.cardSize as CardSizeId)
    if (clearsTarget) {
      sets.push('target_meta = NULL', 'target_updated_at = NULL')
      sets.push("status = CASE WHEN status = 'published' THEN 'draft' ELSE status END")
    }
    sets.push('updated_at = ?')
    values.push(Date.now(), c.req.param('id'), c.get('user').id)
    const row = await c
      .get('db')
      .first<ExperienceRow>(
        `UPDATE experiences SET ${sets.join(', ')} WHERE id = ? AND owner_sub = ? RETURNING ${EXPERIENCE_COLUMNS}`,
        values,
      )
    if (row && clearsTarget) await c.get('files').delete(targetKey(row.id))
    return row
      ? c.json({ experience: experienceFor(c, row) })
      : c.json({ error: 'Project not found.' }, 404)
  })

  // Creates a preview link when the project has none. With renew: true a new
  // token replaces the old one, so the old preview link stops working.
  app.post('/api/experiences/:id/preview-link', async (c) => {
    const row = await getExperienceRow(c.get('db'), c.req.param('id'), c.get('user').id)
    if (!row) return c.json({ error: 'Project not found.' }, 404)
    const body: unknown = await c.req.json().catch(() => ({}))
    const renew = isRecord(body) && body.renew === true
    if (row.preview_token && !renew) return c.json({ experience: experienceFor(c, row) })
    const token = await uniquePreviewToken(c.get('db'))
    await c.get('db').run('UPDATE experiences SET preview_token = ? WHERE id = ?', [token, row.id])
    const updated = await getExperienceRow(c.get('db'), row.id, c.get('user').id)
    return c.json({ experience: experienceFor(c, updated!) })
  })

  // Turns off the preview link. The old link stops working right away.
  app.delete('/api/experiences/:id/preview-link', async (c) => {
    const row = await getExperienceRow(c.get('db'), c.req.param('id'), c.get('user').id)
    if (!row) return c.json({ error: 'Project not found.' }, 404)
    if (row.preview_token) {
      await c.get('db').run('UPDATE experiences SET preview_token = NULL WHERE id = ?', [row.id])
    }
    const updated = await getExperienceRow(c.get('db'), row.id, c.get('user').id)
    return c.json({ experience: experienceFor(c, updated!) })
  })

  // Starts a one-time payment that unlocks publishing for this project.
  // An unpaid project keeps at most one payable Checkout Session: a second tab
  // reuses the pending session instead of creating another one.
  app.post('/api/experiences/:id/checkout', async (c) => {
    const db = c.get('db')
    const userId = c.get('user').id
    let row = await getExperienceRow(db, c.req.param('id'), userId)
    if (!row) return c.json({ error: 'Project not found.' }, 404)

    const paidResponse = (current: ExperienceRow) =>
      c.json({ paid: true, checkoutUrl: null, experience: experienceFor(c, current) })
    const pendingUrl = (current: ExperienceRow, now: number) =>
      current.payment_status !== 'paid' &&
      current.checkout_url &&
      current.checkout_session_id &&
      !current.checkout_session_id.startsWith(CHECKOUT_CLAIM_PREFIX) &&
      current.checkout_started_at !== null &&
      now - current.checkout_started_at < CHECKOUT_SESSION_TTL_MS
        ? current.checkout_url
        : null

    if (row.payment_status === 'paid') return paidResponse(row)
    const existingUrl = pendingUrl(row, Date.now())
    if (existingUrl) return c.json({ paid: false, checkoutUrl: existingUrl })

    const billing = billingEngineFor(c.req.raw, c.env)
    if (!billing) return c.json({ error: 'Payments are not set up yet.' }, 503)
    const origin = appOrigin(c.req.raw, c.env)
    if (!origin) return c.json({ error: 'App origin is not configured.' }, 503)

    for (let attempt = 0; attempt < CHECKOUT_WAIT_ATTEMPTS; attempt++) {
      const now = Date.now()
      if (row.payment_status === 'paid') return paidResponse(row)
      const reusable = pendingUrl(row, now)
      if (reusable) return c.json({ paid: false, checkoutUrl: reusable })

      // Claim the right to create the session. Only one request can win.
      const claimId = `${CHECKOUT_CLAIM_PREFIX}${crypto.randomUUID()}`
      await db.run(
        `UPDATE experiences
         SET checkout_session_id = ?, checkout_url = NULL, checkout_started_at = ?
         WHERE id = ? AND owner_sub = ? AND payment_status = 'unpaid'
           AND (
             checkout_session_id IS NULL
             OR checkout_started_at IS NULL
             OR checkout_started_at <= ?
             OR (checkout_session_id LIKE 'claim:%' AND checkout_started_at <= ?)
           )`,
        [
          claimId,
          now,
          row.id,
          userId,
          now - CHECKOUT_SESSION_TTL_MS,
          now - CHECKOUT_CLAIM_TTL_MS,
        ],
      )
      const claimed = await getExperienceRow(db, row.id, userId)
      if (!claimed) return c.json({ error: 'Project not found.' }, 404)
      row = claimed
      if (row.payment_status === 'paid') return paidResponse(row)
      if (row.checkout_session_id !== claimId) {
        // Another tab is creating the session or already has one. Wait for it.
        await new Promise((resolve) => setTimeout(resolve, CHECKOUT_WAIT_MS))
        const refreshed = await getExperienceRow(db, row.id, userId)
        if (!refreshed) return c.json({ error: 'Project not found.' }, 404)
        row = refreshed
        continue
      }

      let checkout
      try {
        checkout = await billing.createCheckout({
          purpose: 'project',
          experienceId: row.id,
          ownerEmail: c.get('user').email,
          origin,
        })
      } catch (error) {
        console.error('Checkout failed', error instanceof Error ? error.message : error)
        // Release the claim so the owner can try again.
        await db.run(
          `UPDATE experiences
           SET checkout_session_id = NULL, checkout_url = NULL, checkout_started_at = NULL
           WHERE id = ? AND checkout_session_id = ? AND payment_status = 'unpaid'`,
          [row.id, claimId],
        )
        return c.json({ error: 'Could not start checkout. Please try again.' }, 502)
      }
      if (!checkout.url) {
        // Local test provider: unlock at once and skip the hosted checkout redirect.
        await markExperiencePaid(db, row.id, checkout.id, checkout.id)
        const updated = await getExperienceRow(db, row.id, userId)
        return c.json({ paid: true, checkoutUrl: null, experience: experienceFor(c, updated!) })
      }
      await db.run(
        `UPDATE experiences
         SET checkout_session_id = ?, checkout_url = ?, checkout_started_at = ?
         WHERE id = ? AND checkout_session_id = ? AND payment_status = 'unpaid'`,
        [checkout.id, checkout.url, Date.now(), row.id, claimId],
      )
      const saved = await getExperienceRow(db, row.id, userId)
      if (!saved) return c.json({ error: 'Project not found.' }, 404)
      if (saved.payment_status === 'paid') return paidResponse(saved)
      return c.json({ paid: false, checkoutUrl: saved.checkout_url ?? checkout.url })
    }
    return c.json({ error: 'Checkout is already starting. Please try again.' }, 409)
  })

  // Starts a prepaid pass checkout for the selected fixed package. An owner
  // keeps one pending pass checkout, using the same claim pattern as project
  // checkout so two tabs cannot create two payable sessions.
  app.post('/api/billing/pass/checkout', async (c) => {
    const body: unknown = await c.req.json().catch(() => null)
    if (!isRecord(body)) return c.json({ error: 'Choose a pass package.' }, 400)
    const pkg = passPackageFor(body.package)
    if (!pkg) return c.json({ error: 'Choose a pass package.' }, 400)

    const billing = billingEngineFor(c.req.raw, c.env)
    if (!billing) return c.json({ error: 'Payments are not set up yet.' }, 503)
    if (!billing.passes) return c.json({ error: 'Prepaid passes are not set up yet.' }, 503)
    const origin = appOrigin(c.req.raw, c.env)
    if (!origin) return c.json({ error: 'App origin is not configured.' }, 503)

    const db = c.get('db')
    const userId = c.get('user').id
    const pendingUrl = (current: PassCheckoutRow | null, now: number) =>
      current &&
      current.package_key === pkg.key &&
      current.checkout_url &&
      current.checkout_session_id &&
      !current.checkout_session_id.startsWith(CHECKOUT_CLAIM_PREFIX) &&
      current.checkout_started_at !== null &&
      now - current.checkout_started_at < CHECKOUT_SESSION_TTL_MS
        ? current.checkout_url
        : null

    await db.run(
      `INSERT INTO pass_checkouts (owner_sub, provider, package_key, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (owner_sub) DO NOTHING`,
      [userId, billing.mode, pkg.key, Date.now()],
    )
    let row = await getPassCheckoutRow(db, userId)
    if (!row) return c.json({ error: 'Could not start pass checkout.' }, 500)
    const existingUrl = pendingUrl(row, Date.now())
    if (existingUrl) {
      return c.json({
        pass: await readPassState(db, userId, Date.now()),
        checkoutUrl: existingUrl,
      })
    }

    for (let attempt = 0; attempt < CHECKOUT_WAIT_ATTEMPTS; attempt++) {
      const now = Date.now()
      row = await getPassCheckoutRow(db, userId)
      if (!row) return c.json({ error: 'Could not start pass checkout.' }, 500)
      const reusable = pendingUrl(row, now)
      if (reusable) {
        return c.json({
          pass: await readPassState(db, userId, now),
          checkoutUrl: reusable,
        })
      }

      const claimId = `${CHECKOUT_CLAIM_PREFIX}${crypto.randomUUID()}`
      await db.run(
        `UPDATE pass_checkouts
         SET package_key = ?, checkout_session_id = ?, checkout_url = NULL,
             checkout_started_at = ?, updated_at = ?
         WHERE owner_sub = ?
           AND (
             checkout_session_id IS NULL
             OR checkout_started_at IS NULL
             OR checkout_started_at <= ?
             OR (checkout_session_id LIKE 'claim:%' AND checkout_started_at <= ?)
             OR (package_key <> ? AND checkout_session_id NOT LIKE 'claim:%')
           )`,
        [
          pkg.key,
          claimId,
          now,
          now,
          userId,
          now - CHECKOUT_SESSION_TTL_MS,
          now - CHECKOUT_CLAIM_TTL_MS,
          pkg.key,
        ],
      )
      const claimed = await getPassCheckoutRow(db, userId)
      if (!claimed) return c.json({ error: 'Could not start pass checkout.' }, 500)
      row = claimed
      if (row.checkout_session_id !== claimId) {
        await new Promise((resolve) => setTimeout(resolve, CHECKOUT_WAIT_MS))
        continue
      }

      let checkout
      try {
        checkout = await billing.createCheckout({
          purpose: 'pass',
          ownerId: userId,
          packageKey: pkg.key,
          ownerEmail: c.get('user').email,
          origin,
        })
      } catch (error) {
        console.error('Pass checkout failed', error instanceof Error ? error.message : error)
        await db.run(
          `UPDATE pass_checkouts
           SET checkout_session_id = NULL, checkout_url = NULL, checkout_started_at = NULL,
               updated_at = ?
           WHERE owner_sub = ? AND checkout_session_id = ?`,
          [Date.now(), userId, claimId],
        )
        return c.json({ error: 'Could not start pass checkout. Please try again.' }, 502)
      }
      if (!checkout.url) {
        // Local test provider: grant the package at once and skip the redirect.
        const started = Date.now()
        await db.run(
          `UPDATE pass_checkouts
           SET checkout_session_id = NULL, checkout_url = NULL, checkout_started_at = NULL,
               updated_at = ?
           WHERE owner_sub = ? AND checkout_session_id = ?`,
          [started, userId, claimId],
        )
        const effect = await applyPassPurchase(db, {
          provider: billing.mode,
          ownerId: userId,
          packageKey: pkg.key,
          paymentId: checkout.id,
          sessionId: null,
          eventAt: started,
          now: started,
        })
        if (effect && paywallEnabled(c.env)) await syncPassEffect(db, effect, started)
        return c.json({ pass: await readPassState(db, userId, Date.now()), checkoutUrl: null })
      }
      const savedAt = Date.now()
      await db.run(
        `UPDATE pass_checkouts
         SET checkout_session_id = ?, checkout_url = ?, checkout_started_at = ?, updated_at = ?
         WHERE owner_sub = ? AND checkout_session_id = ?`,
        [checkout.id, checkout.url, savedAt, savedAt, userId, claimId],
      )
      const saved = await getPassCheckoutRow(db, userId)
      if (!saved) return c.json({ error: 'Could not start pass checkout.' }, 500)
      if (saved.checkout_session_id === checkout.id && saved.checkout_url) {
        return c.json({
          pass: await readPassState(db, userId, Date.now()),
          checkoutUrl: saved.checkout_url,
        })
      }
      return c.json({ error: 'Pass checkout is already starting. Please try again.' }, 409)
    }
    return c.json({ error: 'Pass checkout is already starting. Please try again.' }, 409)
  })

  app.post('/api/experiences/:id/video-upload', async (c) => {
    if (!muxConfigured(c.env)) {
      return c.json(
        {
          error:
            'Video upload needs Mux keys. Add MUX_TOKEN_ID and MUX_TOKEN_SECRET to the server environment.',
        },
        503,
      )
    }
    const row = await getExperienceRow(c.get('db'), c.req.param('id'), c.get('user').id)
    if (!row) return c.json({ error: 'Project not found.' }, 404)
    const body: unknown = await c.req.json().catch(() => ({}))
    const fileName =
      isRecord(body) && typeof body.fileName === 'string' ? body.fileName.trim().slice(0, 200) : null
    const origin = appOrigin(c.req.raw, c.env)
    if (!origin) return c.json({ error: 'App origin is not configured.' }, 503)
    let upload
    try {
      upload = await createMuxUpload(c.env, origin, row.id)
    } catch {
      return c.json({ error: 'Mux could not start the upload. Check the Mux keys and try again.' }, 502)
    }
    if (!upload?.url || !upload?.id) {
      return c.json({ error: 'Mux did not return an upload link.' }, 502)
    }
    const now = Date.now()
    if (row.mux_asset_id || row.mux_upload_id) {
      try {
        await deleteMuxVideo(c.env, { assetId: row.mux_asset_id, uploadId: row.mux_upload_id })
      } catch {
        return c.json(
          {
            error:
              'Could not remove the old video from Mux. The project was not changed. Try again.',
          },
          502,
        )
      }
    }
    await deleteHostedVideo(c.env, row.mux_asset_id ?? '')
    await c
      .get('db')
      .run(
        `UPDATE experiences
         SET video_provider = 'mux', video_status = 'uploading', video_error = NULL,
             mux_upload_id = ?, mux_asset_id = NULL, mux_playback_id = NULL, mp4_url = NULL,
             video_hosted_url = NULL, video_host_claimed_at = NULL,
             video_duration = NULL, video_width = NULL, video_height = NULL, video_file_name = ?,
             source_kind = NULL, source_time = NULL, source_updated_at = NULL,
             target_meta = NULL, target_updated_at = NULL,
             status = CASE WHEN status = 'published' THEN 'draft' ELSE status END, updated_at = ?
         WHERE id = ?`,
        [upload.id, fileName, now, row.id],
      )
    await Promise.all([
      c.get('files').delete(sourceKey(row.id)),
      c.get('files').delete(targetKey(row.id)),
    ])
    const updated = await getExperienceRow(c.get('db'), row.id, c.get('user').id)
    return c.json({
      uploadUrl: upload.url,
      uploadId: upload.id,
      experience: experienceFor(c, updated!),
    })
  })

  app.post('/api/experiences/:id/demo-video', async (c) => {
    const row = await getExperienceRow(c.get('db'), c.req.param('id'), c.get('user').id)
    if (!row) return c.json({ error: 'Project not found.' }, 404)
    const now = Date.now()
    if (row.mux_asset_id || row.mux_upload_id) {
      try {
        await deleteMuxVideo(c.env, { assetId: row.mux_asset_id, uploadId: row.mux_upload_id })
      } catch {
        return c.json(
          {
            error:
              'Could not remove the old video from Mux. The project was not changed. Try again.',
          },
          502,
        )
      }
    }
    await deleteHostedVideo(c.env, row.mux_asset_id ?? '')
    await c
      .get('db')
      .run(
        `UPDATE experiences
         SET video_provider = 'demo', video_status = 'ready', video_error = NULL,
             mux_upload_id = NULL, mux_asset_id = NULL, mux_playback_id = NULL,
             mp4_url = ?, video_hosted_url = NULL, video_host_claimed_at = NULL,
             video_duration = ?, video_width = ?,
             video_height = ?, video_file_name = ?,
             source_kind = NULL, source_time = NULL, source_updated_at = NULL,
             target_meta = NULL, target_updated_at = NULL,
             status = CASE WHEN status = 'published' THEN 'draft' ELSE status END, updated_at = ?
         WHERE id = ?`,
        [
          DEMO_VIDEO.mp4Url,
          DEMO_VIDEO.duration,
          DEMO_VIDEO.width,
          DEMO_VIDEO.height,
          DEMO_VIDEO.fileName,
          now,
          row.id,
        ],
      )
    await Promise.all([
      c.get('files').delete(sourceKey(row.id)),
      c.get('files').delete(targetKey(row.id)),
    ])
    const updated = await getExperienceRow(c.get('db'), row.id, c.get('user').id)
    return c.json({ experience: experienceFor(c, updated!) })
  })

  app.get('/api/experiences/:id/video-status', async (c) => {
    const row = await getExperienceRow(c.get('db'), c.req.param('id'), c.get('user').id)
    if (!row) return c.json({ error: 'Project not found.' }, 404)
    const synced =
      row.video_provider === 'mux'
        ? await syncExperienceVideo(c.env, c.get('db'), row.id)
        : row
    // Start the R2 copy after the response is sent. The response keeps the
    // Mux URL until the copy succeeds.
    if (synced) startHostCopy(c, c.get('db'), synced)
    return c.json({ experience: experienceFor(c, synced || row) })
  })

  app.post('/api/experiences/:id/source', async (c) => {
    const row = await getExperienceRow(c.get('db'), c.req.param('id'), c.get('user').id)
    if (!row) return c.json({ error: 'Project not found.' }, 404)
    const body: unknown = await c.req.json().catch(() => null)
    if (!isRecord(body)) return c.json({ error: 'Invalid request.' }, 400)
    const now = Date.now()
    let bytes: Uint8Array | null = null
    let kind: 'image' | 'frame' = 'image'
    let time: number | null = null

    if (body.kind === 'image') {
      bytes = decodeJpegDataUrl(body.dataUrl, MAX_IMAGE_BYTES)
      if (!bytes) {
        return c.json({ error: 'Upload a JPEG image up to 3 MB.' }, 400)
      }
    } else if (body.kind === 'frame') {
      if (typeof body.time !== 'number' || !Number.isFinite(body.time) || body.time < 0) {
        return c.json({ error: 'Pick a valid frame time.' }, 400)
      }
      if (row.video_status !== 'ready') {
        return c.json({ error: 'Add a video first.' }, 400)
      }
      if (row.video_duration && body.time > row.video_duration + 0.05) {
        return c.json({ error: 'That frame is past the end of the video.' }, 400)
      }
      if (typeof body.dataUrl === 'string') {
        // The browser captured this frame from a local or sample video.
        bytes = decodeJpegDataUrl(body.dataUrl, MAX_IMAGE_BYTES)
        if (!bytes) {
          return c.json({ error: 'The frame was too large or not a JPEG.' }, 400)
        }
      } else {
        if (!row.mux_playback_id) {
          return c.json({ error: 'This video has no Mux playback yet.' }, 400)
        }
        const url = muxThumbnailUrl({
          playbackId: row.mux_playback_id,
          time: body.time,
          width: 1600,
        })
        let response: Response
        try {
          response = await fetch(url)
        } catch {
          return c.json({ error: 'Could not get that frame from Mux. Try again.' }, 502)
        }
        if (!response.ok) {
          return c.json({ error: 'Could not get that frame from Mux. Try again.' }, 502)
        }
        const buffer = new Uint8Array(await response.arrayBuffer())
        if (buffer.length > MAX_IMAGE_BYTES || !isJpeg(buffer)) {
          return c.json({ error: 'The frame was too large or not a JPEG.' }, 400)
        }
        bytes = buffer
      }
      kind = 'frame'
      time = body.time
    } else {
      return c.json({ error: 'Choose an image or a video frame.' }, 400)
    }

    await c.get('files').put(sourceKey(row.id), bytes, 'image/jpeg')
    await c.get('files').delete(targetKey(row.id))
    await c
      .get('db')
      .run(
        `UPDATE experiences
         SET source_kind = ?, source_time = ?, source_updated_at = ?,
             target_meta = NULL, target_updated_at = NULL,
             status = CASE WHEN status = 'published' THEN 'draft' ELSE status END, updated_at = ?
         WHERE id = ?`,
        [kind, time, now, now, row.id],
      )
    const updated = await getExperienceRow(c.get('db'), row.id, c.get('user').id)
    return c.json({ experience: experienceFor(c, updated!) })
  })

  app.put('/api/experiences/:id/target', async (c) => {
    const row = await getExperienceRow(c.get('db'), c.req.param('id'), c.get('user').id)
    if (!row) return c.json({ error: 'Project not found.' }, 404)
    if (!row.source_kind) return c.json({ error: 'Add a photo or frame first.' }, 400)
    const body: unknown = await c.req.json().catch(() => null)
    if (!isRecord(body)) return c.json({ error: 'Invalid request.' }, 400)
    if (!isCropRect(body.crop, getPhotoAspect(row.card_size as CardSizeId))) {
      const shape = isLandscapeCard(row.card_size as CardSizeId) ? '4:3 landscape' : '3:4 portrait'
      return c.json(
        { error: `The photo window must be a ${shape} crop inside the image.` },
        400,
      )
    }
    const quality = body.quality
    if (
      !isRecord(quality) ||
      !['good', 'weak', 'flat'].includes(quality.level as string) ||
      typeof quality.score !== 'number' ||
      !Number.isFinite(quality.score) ||
      quality.score < 0 ||
      quality.score > 100 ||
      !Array.isArray(quality.reasons) ||
      quality.reasons.length > 5 ||
      quality.reasons.some((reason) => typeof reason !== 'string' || reason.length > 200)
    ) {
      return c.json({ error: 'Invalid photo check result.' }, 400)
    }
    if (quality.level === 'flat') {
      return c.json(
        { error: 'This photo has too little detail to track. Pick another frame or image.' },
        400,
      )
    }
    const bytes = decodeJpegDataUrl(body.luminanceDataUrl, MAX_TARGET_BYTES)
    if (!bytes) return c.json({ error: 'The tracking image is missing or too large.' }, 400)
    const meta: TargetMeta = {
      crop: body.crop,
      quality: {
        level: quality.level as TargetMeta['quality']['level'],
        score: Math.round(quality.score),
        reasons: quality.reasons as string[],
      },
    }
    const now = Date.now()
    await c.get('files').put(targetKey(row.id), bytes, 'image/jpeg')
    await c
      .get('db')
      .run('UPDATE experiences SET target_meta = ?, target_updated_at = ?, updated_at = ? WHERE id = ?', [
        JSON.stringify(meta),
        now,
        now,
        row.id,
      ])
    const updated = await getExperienceRow(c.get('db'), row.id, c.get('user').id)
    return c.json({ experience: experienceFor(c, updated!) })
  })

  app.get('/api/experiences/:id/asset/:kind', async (c) => {
    const row = await getExperienceRow(c.get('db'), c.req.param('id'), c.get('user').id)
    if (!row) return c.json({ error: 'Project not found.' }, 404)
    const kind = c.req.param('kind')
    if (kind !== 'source' && kind !== 'target') return c.json({ error: 'Not found.' }, 404)
    const file = await c.get('files').get(kind === 'source' ? sourceKey(row.id) : targetKey(row.id))
    if (!file) return c.json({ error: 'Not found.' }, 404)
    return new Response(file.bytes, {
      headers: {
        'Content-Type': file.contentType,
        'Cache-Control': 'private, no-store',
      },
    })
  })

  app.post('/api/experiences/:id/publish', async (c) => {
    const row = await getExperienceRow(c.get('db'), c.req.param('id'), c.get('user').id)
    if (!row) return c.json({ error: 'Project not found.' }, 404)
    const now = Date.now()
    const paywall = paywallEnabled(c.env)
    const hasAccess =
      !paywall ||
      row.payment_status === 'paid' ||
      (await ownerPassActive(c.get('db'), row.owner_sub, now))
    if (!hasAccess) {
      await suspendOwnerProjects(c.get('db'), row.owner_sub, now)
      return c.json(
        {
          error:
            'Publishing is locked. Buy a prepaid pass or pay for this project before you publish it.',
        },
        402,
      )
    }
    const meta = parseTargetMeta(row.target_meta)
    if (row.video_status !== 'ready' || !row.mp4_url) {
      return c.json({ error: 'Wait for the video to finish processing first.' }, 400)
    }
    if (!row.source_kind || !row.source_updated_at) {
      return c.json({ error: 'Add a photo or pick a frame first.' }, 400)
    }
    if (!meta || !row.target_updated_at) {
      return c.json({ error: 'Save the photo crop and tracking target first.' }, 400)
    }
    if (meta.quality.level === 'flat') {
      return c.json({ error: 'This photo has too little detail to track.' }, 400)
    }
    if (!isCropRect(meta.crop, getPhotoAspect(row.card_size as CardSizeId))) {
      return c.json(
        { error: 'The photo window does not match the card orientation. Save the photo window again.' },
        400,
      )
    }
    const [sourcePresent, targetPresent] = await Promise.all([
      c.get('files').head(sourceKey(row.id)),
      c.get('files').head(targetKey(row.id)),
    ])
    if (!sourcePresent || !targetPresent) {
      return c.json({ error: 'The photo files are missing. Save the photo again.' }, 400)
    }
    const slug = row.slug || (await uniqueSlug(c.get('db')))
    const viaPass = paywall && row.payment_status !== 'paid'
    await c
      .get('db')
      .run(
        "UPDATE experiences SET status = 'published', slug = ?, suspended_for_billing = 0, pass_published = ?, updated_at = ? WHERE id = ?",
        [slug, viaPass ? 1 : 0, now, row.id],
      )
    const updated = await getExperienceRow(c.get('db'), row.id, c.get('user').id)
    return c.json({ experience: experienceFor(c, updated!) })
  })

  app.post('/api/experiences/:id/disable', async (c) => {
    const row = await getExperienceRow(c.get('db'), c.req.param('id'), c.get('user').id)
    if (!row) return c.json({ error: 'Project not found.' }, 404)
    if (row.status !== 'published') {
      return c.json({ error: 'Only a published project can be disabled.' }, 400)
    }
    await c
      .get('db')
      .run(
        "UPDATE experiences SET status = 'disabled', suspended_for_billing = 0, updated_at = ? WHERE id = ?",
        [Date.now(), row.id],
      )
    const updated = await getExperienceRow(c.get('db'), row.id, c.get('user').id)
    return c.json({ experience: experienceFor(c, updated!) })
  })

  app.delete('/api/experiences/:id', async (c) => {
    const row = await getExperienceRow(c.get('db'), c.req.param('id'), c.get('user').id)
    if (!row) return c.json({ error: 'Project not found.' }, 404)
    // Remove the Mux data first. If this fails, keep the local project so the
    // owner can retry and the app never reports a delete that left an asset behind.
    if (row.mux_asset_id || row.mux_upload_id) {
      try {
        await deleteMuxVideo(c.env, { assetId: row.mux_asset_id, uploadId: row.mux_upload_id })
      } catch (error) {
        console.error('Mux cleanup failed', error instanceof Error ? error.message : error)
        return c.json(
          {
            error:
              'Could not delete the video from Mux. The project was not deleted. Try again.',
          },
          502,
        )
      }
    }
    await Promise.all([
      c.get('files').delete(sourceKey(row.id)),
      c.get('files').delete(targetKey(row.id)),
    ])
    await deleteHostedVideo(c.env, row.mux_asset_id ?? '')
    await c
      .get('db')
      .run('DELETE FROM experiences WHERE id = ? AND owner_sub = ?', [row.id, c.get('user').id])
    return c.json({ ok: true })
  })

  app.notFound((c) =>
    c.req.path === '/api' || c.req.path.startsWith('/api/')
      ? c.json({ error: 'Endpoint not found.' }, 404)
      : c.env.ASSETS
        ? c.env.ASSETS.fetch(c.req.raw)
        : c.text('Not found.', 404),
  )
  app.onError((error, c) => {
    console.error(error)
    return c.json({ error: 'Something went wrong. Please try again.' }, 500)
  })
  return app
}
