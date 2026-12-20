import type { Env } from './auth'

/**
 * Own storage for the 720p MP4 (Cloudflare R2, S3 API).
 *
 * When all five R2 settings are present, the server copies a ready Mux video
 * to R2 once. Public playback uses the R2 URL, so repeat views do not use Mux
 * delivery. Without these settings every function returns null or does nothing,
 * and playback stays on Mux.
 */

type HostVideoEnv = Pick<
  Env,
  | 'R2_ACCOUNT_ID'
  | 'R2_ACCESS_KEY_ID'
  | 'R2_SECRET_ACCESS_KEY'
  | 'R2_BUCKET'
  | 'R2_PUBLIC_BASE_URL'
>

const R2_REGION = 'auto'
const R2_SERVICE = 's3'
const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD'
const MAX_VIDEO_BYTES = 500 * 1024 * 1024
const encoder = new TextEncoder()

function valueOf(value: string | undefined): string {
  return value?.trim() || ''
}

function publicBase(env: HostVideoEnv): string {
  const raw = valueOf(env.R2_PUBLIC_BASE_URL)
  if (!raw) return ''
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return ''
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
  } catch {
    return ''
  }
}

export function ownVideoConfigured(env: HostVideoEnv): boolean {
  return Boolean(
    valueOf(env.R2_ACCOUNT_ID) &&
      valueOf(env.R2_ACCESS_KEY_ID) &&
      valueOf(env.R2_SECRET_ACCESS_KEY) &&
      valueOf(env.R2_BUCKET) &&
      publicBase(env),
  )
}

/** One object per Mux asset, so a new upload gets a new URL. */
export function ownVideoKey(assetId: string): string {
  const safe = assetId.replace(/[^A-Za-z0-9_-]/g, '')
  return safe ? `videos/${safe}.mp4` : ''
}

function objectUrl(env: HostVideoEnv, key: string): string {
  const bucket = encodeURIComponent(valueOf(env.R2_BUCKET))
  return `https://${valueOf(env.R2_ACCOUNT_ID)}.r2.cloudflarestorage.com/${bucket}/${key}`
}

function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function sha256Hex(value: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', encoder.encode(value)))
}

async function hmacSha256(key: ArrayBuffer, value: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(value))
}

async function signedHeaders(
  env: HostVideoEnv,
  method: 'PUT' | 'DELETE',
  url: string,
  payloadHash: string,
): Promise<Record<string, string>> {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
  const date = amzDate.slice(0, 8)
  const host = new URL(url).host
  const canonicalUri = new URL(url).pathname
  const signedNames = 'host;x-amz-content-sha256;x-amz-date'
  const canonicalRequest = [
    method,
    canonicalUri,
    '',
    `host:${host}`,
    `x-amz-content-sha256:${payloadHash}`,
    `x-amz-date:${amzDate}`,
    '',
    signedNames,
    payloadHash,
  ].join('\n')
  const scope = `${date}/${R2_REGION}/${R2_SERVICE}/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    await sha256Hex(canonicalRequest),
  ].join('\n')
  const kDate = await hmacSha256(
    encoder.encode(`AWS4${valueOf(env.R2_SECRET_ACCESS_KEY)}`).buffer as ArrayBuffer,
    date,
  )
  const kRegion = await hmacSha256(kDate, R2_REGION)
  const kService = await hmacSha256(kRegion, R2_SERVICE)
  const kSigning = await hmacSha256(kService, 'aws4_request')
  const signature = toHex(await hmacSha256(kSigning, stringToSign))
  return {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    Authorization:
      `AWS4-HMAC-SHA256 Credential=${valueOf(env.R2_ACCESS_KEY_ID)}/${scope}, ` +
      `SignedHeaders=${signedNames}, Signature=${signature}`,
  }
}

/**
 * Copy a Mux MP4 into R2 and return its public URL. Returns null when hosting
 * is not set or the copy fails, so the caller keeps the Mux URL.
 */
export async function copyVideoToHost(
  env: HostVideoEnv,
  options: { assetId: string; sourceUrl: string },
): Promise<string | null> {
  if (!ownVideoConfigured(env)) return null
  const key = ownVideoKey(options.assetId)
  if (!key) return null
  try {
    const source = await fetch(options.sourceUrl)
    if (!source.ok || !source.body) return null
    const declared = Number(source.headers.get('content-length') || 0)
    if (declared > MAX_VIDEO_BYTES) return null
    const url = objectUrl(env, key)
    const headers = await signedHeaders(env, 'PUT', url, UNSIGNED_PAYLOAD)
    const init: RequestInit & { duplex?: 'half' } = {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'video/mp4',
        'Cache-Control': 'public, max-age=31536000, immutable',
        ...(declared > 0 ? { 'Content-Length': String(declared) } : {}),
      },
    }
    if (declared > 0) {
      // Stream the file through, so the whole MP4 is never held in memory.
      init.body = source.body
      init.duplex = 'half'
    } else {
      const bytes = await source.arrayBuffer()
      if (!bytes.byteLength || bytes.byteLength > MAX_VIDEO_BYTES) return null
      init.body = bytes
    }
    const result = await fetch(url, init)
    return result.ok ? `${publicBase(env)}/${key}` : null
  } catch {
    return null
  }
}

/** Remove the hosted copy for a Mux asset. Best effort: a stray object only costs storage. */
export async function deleteHostedVideo(env: HostVideoEnv, assetId: string): Promise<void> {
  if (!ownVideoConfigured(env)) return
  const key = ownVideoKey(assetId)
  if (!key) return
  try {
    const url = objectUrl(env, key)
    const headers = await signedHeaders(env, 'DELETE', url, UNSIGNED_PAYLOAD)
    await fetch(url, { method: 'DELETE', headers })
  } catch {
    // Ignore cleanup errors.
  }
}
