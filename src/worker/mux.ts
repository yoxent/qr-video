import type { Env } from './auth'
import { getExperienceRow, type Database, type ExperienceRow } from './db'

type MuxEnv = Pick<Env, 'MUX_TOKEN_ID' | 'MUX_TOKEN_SECRET'>

const MAX_VIDEO_SECONDS = 180
const MIN_VIDEO_SHORT_SIDE = 720
const MUX_API_BASE = 'https://api.mux.com'
const MUX_STREAM_BASE = 'https://stream.mux.com'

type MuxUpload = {
  id: string
  url?: string
  status?: string
  asset_id?: string | null
}

type MuxAsset = {
  id: string
  status: string
  duration?: number | null
  passthrough?: string | null
  upload_id?: string | null
  playback_ids?: Array<{ id: string; policy?: string }>
  tracks?: Array<{
    type?: string
    max_width?: number
    max_height?: number
    width?: number
    height?: number
  }>
  static_renditions?: {
    files?: Array<{ name?: string; status?: string; ext?: string }>
  }
  errors?: { messages?: string[] }
}

export class MuxApiError extends Error {
  status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

export function muxConfigured(env: MuxEnv): boolean {
  return Boolean(env.MUX_TOKEN_ID && env.MUX_TOKEN_SECRET)
}

async function muxRequest<T>(
  env: MuxEnv,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  if (!env.MUX_TOKEN_ID || !env.MUX_TOKEN_SECRET) {
    throw new Error('Mux is not configured.')
  }
  const auth = btoa(`${env.MUX_TOKEN_ID}:${env.MUX_TOKEN_SECRET}`)
  const response = await fetch(`${MUX_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  })
  const body = (await response.json().catch(() => null)) as
    | { data?: T; error?: { messages?: string[] } }
    | null
  if (!response.ok) {
    const message = body?.error?.messages?.join(' ') || `Mux returned ${response.status}.`
    throw new MuxApiError(message, response.status)
  }
  return body?.data as T
}

export async function createMuxUpload(
  env: MuxEnv,
  origin: string,
  experienceId: string,
): Promise<MuxUpload> {
  return muxRequest<MuxUpload>(env, '/video/v1/uploads', {
    method: 'POST',
    body: JSON.stringify({
      cors_origin: origin,
      timeout: 3600,
      new_asset_settings: {
        playback_policies: ['public'],
        video_quality: 'basic',
        max_resolution_tier: '1080p',
        static_renditions: [{ resolution: '720p' }],
        passthrough: experienceId,
      },
    }),
  })
}

async function getMuxUpload(env: MuxEnv, uploadId: string): Promise<MuxUpload> {
  return muxRequest<MuxUpload>(env, `/video/v1/uploads/${encodeURIComponent(uploadId)}`)
}

async function getMuxAsset(env: MuxEnv, assetId: string): Promise<MuxAsset> {
  return muxRequest<MuxAsset>(env, `/video/v1/assets/${encodeURIComponent(assetId)}`)
}

function isNotFound(error: unknown): boolean {
  return error instanceof MuxApiError && error.status === 404
}

/**
 * Delete a Mux asset. A missing asset is treated as already deleted. Any other
 * failure throws so callers do not report success while the asset still exists.
 */
export async function deleteMuxAsset(env: MuxEnv, assetId: string): Promise<void> {
  if (!muxConfigured(env)) throw new Error('Mux is not configured.')
  try {
    await muxRequest(env, `/video/v1/assets/${encodeURIComponent(assetId)}`, {
      method: 'DELETE',
    })
  } catch (error) {
    if (isNotFound(error)) return
    throw error
  }
}

const FINISHED_UPLOAD_STATES = ['errored', 'cancelled', 'timed_out']

/** Delete the upload's asset if it has one. True means nothing is left to clean up. */
async function settleUpload(env: MuxEnv, upload: MuxUpload): Promise<boolean> {
  if (upload.asset_id) {
    await deleteMuxAsset(env, upload.asset_id)
    return true
  }
  return FINISHED_UPLOAD_STATES.includes(upload.status ?? '')
}

/**
 * Remove the Mux data behind a project. A finished asset is deleted. An upload
 * that has not made an asset yet is cancelled, then checked again in case it
 * finished while the cancel was on its way. Throws when cleanup did not finish.
 */
export async function deleteMuxVideo(
  env: MuxEnv,
  video: { assetId?: string | null; uploadId?: string | null },
): Promise<void> {
  const { assetId, uploadId } = video
  if (assetId) {
    await deleteMuxAsset(env, assetId)
    return
  }
  if (!uploadId) return
  let upload: MuxUpload
  try {
    upload = await getMuxUpload(env, uploadId)
  } catch (error) {
    if (isNotFound(error)) return
    throw error
  }
  if (await settleUpload(env, upload)) return
  if (upload.status !== 'waiting') {
    throw new Error('Mux did not report a finished upload state.')
  }
  let cancelError: unknown = null
  try {
    await muxRequest(env, `/video/v1/uploads/${encodeURIComponent(uploadId)}/cancel`, {
      method: 'PUT',
    })
  } catch (error) {
    if (!isNotFound(error)) cancelError = error
  }
  // Check again: the upload may have finished and made an asset while cancel ran.
  let after: MuxUpload | null = null
  try {
    after = await getMuxUpload(env, uploadId)
  } catch (error) {
    if (!isNotFound(error)) throw error
  }
  if (!after) return
  if (await settleUpload(env, after)) return
  if (after.status === 'asset_created') {
    throw new Error('Could not find the Mux asset for this upload.')
  }
  if (cancelError) throw cancelError
  throw new Error('Mux did not cancel the upload.')
}

function pickMp4Url(asset: MuxAsset, playbackId: string | null, streamBase: string): {
  url: string | null
  pending: boolean
  skippedAll: boolean
} {
  if (!playbackId) return { url: null, pending: false, skippedAll: false }
  const files = asset.static_renditions?.files ?? []
  if (!files.length) return { url: null, pending: true, skippedAll: false }
  const file = files.find((entry) => entry.name === '720p.mp4' && entry.status === 'ready')
  if (file) {
    return { url: `${streamBase}/${playbackId}/720p.mp4`, pending: false, skippedAll: false }
  }
  const pending = files.some((entry) =>
    ['preparing', 'created', 'uploading', 'processing'].includes(entry.status || ''),
  )
  return { url: null, pending, skippedAll: !pending }
}

/**
 * Pull the current Mux state into the database. This is safe to call from
 * polling and webhooks. It enforces the 3-minute limit and deletes overlong assets.
 */
export async function syncExperienceVideo(
  env: Env,
  db: Database,
  experienceId: string,
): Promise<ExperienceRow | null> {
  const row = await getExperienceRow(db, experienceId)
  if (!row || row.video_provider !== 'mux' || !muxConfigured(env)) return row

  const now = Date.now()
  let assetId = row.mux_asset_id

  if (!assetId && row.mux_upload_id) {
    let upload: MuxUpload
    try {
      upload = await getMuxUpload(env, row.mux_upload_id)
    } catch {
      return row
    }
    if (upload.asset_id) {
      assetId = upload.asset_id
      await db.run('UPDATE experiences SET mux_asset_id = ?, updated_at = ? WHERE id = ?', [
        assetId,
        now,
        row.id,
      ])
    } else if (['errored', 'cancelled', 'timed_out'].includes(upload.status || '')) {
      await db.run(
        "UPDATE experiences SET video_status = 'error', video_error = ?, status = CASE WHEN status = 'published' THEN 'draft' ELSE status END, updated_at = ? WHERE id = ?",
        ['The upload did not finish. Please try again.', now, row.id],
      )
      return getExperienceRow(db, row.id)
    } else {
      return row
    }
  }

  if (!assetId) return row

  let asset: MuxAsset
  try {
    asset = await getMuxAsset(env, assetId)
  } catch {
    return row
  }

  if (asset.status === 'errored') {
    await db.run(
      "UPDATE experiences SET video_status = 'error', video_error = ?, status = CASE WHEN status = 'published' THEN 'draft' ELSE status END, updated_at = ? WHERE id = ?",
      ['Mux could not process this video. Try another file.', now, row.id],
    )
    return getExperienceRow(db, row.id)
  }

  if (asset.status !== 'ready') {
    await db.run(
      "UPDATE experiences SET video_status = 'processing', video_error = NULL, mux_asset_id = ?, updated_at = ? WHERE id = ?",
      [assetId, now, row.id],
    )
    return getExperienceRow(db, row.id)
  }

  const duration = Number(asset.duration || 0)
  if (duration > MAX_VIDEO_SECONDS) {
    try {
      await deleteMuxAsset(env, assetId)
    } catch {
      // Keep the row as it is so the next status check tries the delete again.
      return row
    }
    await db.run(
      `UPDATE experiences
       SET video_status = 'rejected', video_error = ?, mux_asset_id = NULL,
           mux_playback_id = NULL, mp4_url = NULL, video_hosted_url = NULL,
           video_host_claimed_at = NULL, video_duration = ?,
           status = CASE WHEN status = 'published' THEN 'draft' ELSE status END, updated_at = ?
       WHERE id = ?`,
      ['Videos must be 3 minutes or shorter. This video was removed.', duration, now, row.id],
    )
    return getExperienceRow(db, row.id)
  }

  const playbackId =
    asset.playback_ids?.find((entry) => entry.policy === 'public')?.id ||
    asset.playback_ids?.[0]?.id ||
    null
  const videoTrack = asset.tracks?.find((track) => track.type === 'video')
  const width = videoTrack?.max_width ?? videoTrack?.width ?? null
  const height = videoTrack?.max_height ?? videoTrack?.height ?? null
  const mp4 = pickMp4Url(asset, playbackId, MUX_STREAM_BASE)

  let status: 'processing' | 'ready' | 'error' = 'processing'
  let error: string | null = null
  if (mp4.url) {
    status = 'ready'
  } else if (mp4.skippedAll) {
    status = 'error'
    const tooSmall =
      width !== null && height !== null && Math.min(width, height) < MIN_VIDEO_SHORT_SIDE
    error = tooSmall
      ? `This video is too small (${width} × ${height}). Use a video that is at least 720p.`
      : 'Mux could not make a playable MP4 for this video. Try another file.'
  }

  await db.run(
    `UPDATE experiences
     SET video_status = ?, video_error = ?, mux_asset_id = ?, mux_playback_id = ?,
         mp4_url = ?, video_duration = ?, video_width = ?, video_height = ?, updated_at = ?
     WHERE id = ?`,
    [
      status,
      error,
      assetId,
      playbackId,
      mp4.url,
      duration || null,
      width,
      height,
      now,
      row.id,
    ],
  )
  return getExperienceRow(db, row.id)
}

function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Verify the `mux-signature` header: t=<unix>,v1=<hex hmac>. */
export async function verifyMuxWebhook(
  secret: string,
  rawBody: string,
  header: string | null,
): Promise<boolean> {
  if (!secret || !header) return false
  const parts = Object.fromEntries(
    header.split(',').map((part) => {
      const index = part.indexOf('=')
      return index < 0 ? [part, ''] : [part.slice(0, index).trim(), part.slice(index + 1).trim()]
    }),
  )
  const timestamp = Number(parts.t)
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) return false
  const signature = parts.v1
  if (!signature) return false
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const expected = toHex(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${rawBody}`)),
  )
  if (expected.length !== signature.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i)
  return diff === 0
}
