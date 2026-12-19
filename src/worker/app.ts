import { Hono, type Context, type Handler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { isCropRect } from '../shared/crop'
import { DEMO_EXPERIENCE, DEMO_SLUG, DEMO_VIDEO } from '../shared/demo'
import { CARD_SIZES, getPhotoAspect, isLandscapeCard } from '../shared/layout'
import type {
  CardSizeId,
  Experience,
  ImageTargetData,
  LayoutMode,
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
import {
  EXPERIENCE_COLUMNS,
  ensureSchema,
  findExperienceByMuxAsset,
  findExperienceByMuxUpload,
  getExperienceRow,
  getExperienceRowBySlug,
  mapExperience,
  parseTargetMeta,
  type Database,
  type ExperienceRow,
} from './db'
import type { FileStore } from './files'
import {
  createMuxUpload,
  deleteMuxAsset,
  MUX_IMAGE_BASE,
  muxConfigured,
  syncExperienceVideo,
  verifyMuxWebhook,
} from './mux'

type AppContext = {
  Bindings: Env
  Variables: { user: CurrentUser; db: Database; files: FileStore }
}
export type Authenticate = (request: Request, env: Env) => Promise<CurrentUser | null>

// Kept below Vercel's 4.5 MB function request limit after base64 encoding.
const MAX_IMAGE_BYTES = 3 * 1024 * 1024
const MAX_TARGET_BYTES = 1.5 * 1024 * 1024
const MAX_REQUEST_BYTES = 4.5 * 1024 * 1024
const SLUG_ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'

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

function sourceKey(id: string) {
  return `experiences/${id}/source.jpg`
}
function targetKey(id: string) {
  return `experiences/${id}/target.jpg`
}

function experienceFor(c: Context<AppContext>, row: ExperienceRow): Experience {
  return mapExperience(row, publicBaseUrl(c.req.raw, c.env))
}

export function buildTargetJson(
  row: ExperienceRow,
  meta: TargetMeta,
  baseUrl: string,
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
    imagePath: `${baseUrl}/api/public/experiences/${row.slug}/target.jpg`,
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function createApp(authenticate: Authenticate = currentUser) {
  const app = new Hono<AppContext>()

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

  app.get('/api/session', async (c) =>
    c.json({
      user: await authenticate(c.req.raw, c.env),
      mode: sessionMode(c.req.raw, c.env),
      database: Boolean(c.env.DB),
      storage: Boolean(c.env.FILES),
      mux: muxConfigured(c.env),
      publicBaseUrl: publicBaseUrl(c.req.raw, c.env),
      imageBaseUrl: MUX_IMAGE_BASE,
    }),
  )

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
    const meta = parseTargetMeta(row.target_meta)
    if (!meta || !row.mp4_url) {
      return c.json({ error: 'This experience is unavailable.' }, 404)
    }
    const base = publicBaseUrl(c.req.raw, c.env)
    const experience: PublicExperience = {
      slug: row.slug,
      title: row.title,
      caption: row.caption,
      mp4Url: row.mp4_url,
      videoWidth: row.video_width,
      videoHeight: row.video_height,
      fitMode: row.fit_mode as VideoFit,
      theme: row.theme as ThemeId,
      target: buildTargetJson(row, meta, base),
    }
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
    if (row) await syncExperienceVideo(c.env, c.env.DB, row.id)
    return c.json({ ok: true })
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
        `SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE owner_sub = ? ORDER BY updated_at DESC, id DESC LIMIT 100`,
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
    const now = Date.now()
    await c
      .get('db')
      .run(
        `INSERT INTO experiences (id, owner_sub, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
        [id, c.get('user').id, title, now, now],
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
    const allowed = ['title', 'mode', 'cardSize', 'theme', 'caption', 'fitMode']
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
    if (row.mux_asset_id) await deleteMuxAsset(c.env, row.mux_asset_id)
    await c
      .get('db')
      .run(
        `UPDATE experiences
         SET video_provider = 'mux', video_status = 'uploading', video_error = NULL,
             mux_upload_id = ?, mux_asset_id = NULL, mux_playback_id = NULL, mp4_url = NULL,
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
    if (row.mux_asset_id) await deleteMuxAsset(c.env, row.mux_asset_id)
    await c
      .get('db')
      .run(
        `UPDATE experiences
         SET video_provider = 'demo', video_status = 'ready', video_error = NULL,
             mux_upload_id = NULL, mux_asset_id = NULL, mux_playback_id = NULL,
             mp4_url = ?, video_duration = ?, video_width = ?,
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
        const url = new URL(`${MUX_IMAGE_BASE}/${row.mux_playback_id}/thumbnail.jpg`)
        url.searchParams.set('time', String(body.time))
        url.searchParams.set('width', '1600')
        url.searchParams.set('fit_mode', 'preserve')
        let response: Response
        try {
          response = await fetch(url.toString())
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
    const now = Date.now()
    await c
      .get('db')
      .run("UPDATE experiences SET status = 'published', slug = ?, updated_at = ? WHERE id = ?", [
        slug,
        now,
        row.id,
      ])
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
      .run("UPDATE experiences SET status = 'disabled', updated_at = ? WHERE id = ?", [
        Date.now(),
        row.id,
      ])
    const updated = await getExperienceRow(c.get('db'), row.id, c.get('user').id)
    return c.json({ experience: experienceFor(c, updated!) })
  })

  app.delete('/api/experiences/:id', async (c) => {
    const row = await getExperienceRow(c.get('db'), c.req.param('id'), c.get('user').id)
    if (!row) return c.json({ error: 'Project not found.' }, 404)
    await Promise.all([
      c.get('files').delete(sourceKey(row.id)),
      c.get('files').delete(targetKey(row.id)),
    ])
    if (row.mux_asset_id) await deleteMuxAsset(c.env, row.mux_asset_id)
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
