import { afterEach, expect, test } from 'bun:test'
import type { Env } from '../src/worker/auth'
import {
  copyVideoToHost,
  deleteHostedVideo,
  ownVideoConfigured,
  ownVideoKey,
} from '../src/worker/video-host'

const hostEnv = {
  R2_ACCOUNT_ID: 'acc',
  R2_ACCESS_KEY_ID: 'key-id',
  R2_SECRET_ACCESS_KEY: 'secret-key',
  R2_BUCKET: 'bucket',
  R2_PUBLIC_BASE_URL: 'https://video.example.test/',
} as Env

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

test('own video hosting turns on only with all five R2 settings', () => {
  expect(ownVideoConfigured(hostEnv)).toBe(true)
  expect(ownVideoConfigured({ ...hostEnv, R2_BUCKET: '  ' })).toBe(false)
  expect(ownVideoConfigured({ ...hostEnv, R2_PUBLIC_BASE_URL: 'not a url' })).toBe(false)
  expect(ownVideoKey('asset-1')).toBe('videos/asset-1.mp4')
  expect(ownVideoKey('a/b..c')).toBe('videos/abc.mp4')
})

test('the R2 copy streams the MP4 with signed PUT headers', async () => {
  const record: {
    url: string
    method: string
    headers: Headers | null
    bytes: number[]
  } = { url: '', method: '', headers: null, bytes: [] }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = init?.method || 'GET'
    if (url === 'https://stream.mux.com/play-1/720p.mp4') {
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': '4' },
      })
    }
    record.url = url
    record.method = method
    record.headers = new Headers(init?.headers)
    record.bytes = [
      ...new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer()),
    ]
    return new Response(null, { status: 200 })
  }) as typeof fetch

  const hosted = await copyVideoToHost(hostEnv, {
    assetId: 'asset-1',
    sourceUrl: 'https://stream.mux.com/play-1/720p.mp4',
  })
  expect(hosted).toBe('https://video.example.test/videos/asset-1.mp4')
  expect(record.method).toBe('PUT')
  expect(record.url).toBe('https://acc.r2.cloudflarestorage.com/bucket/videos/asset-1.mp4')
  expect(record.headers?.get('authorization')).toContain(
    'AWS4-HMAC-SHA256 Credential=key-id/',
  )
  expect(record.headers?.get('x-amz-content-sha256')).toBe('UNSIGNED-PAYLOAD')
  expect(record.headers?.get('content-type')).toBe('video/mp4')
  expect(record.headers?.get('content-length')).toBe('4')
  expect(record.bytes).toEqual([1, 2, 3, 4])
})

test('a failed R2 upload returns null and a delete failure is ignored', async () => {
  const counts = { puts: 0, deletes: 0 }
  const deleted: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = init?.method || 'GET'
    if (method === 'GET') {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': '3' },
      })
    }
    if (method === 'PUT') {
      counts.puts += 1
      return new Response(null, { status: 500 })
    }
    counts.deletes += 1
    deleted.push(url)
    throw new Error('network down')
  }) as typeof fetch

  const result = await copyVideoToHost(hostEnv, {
    assetId: 'asset-2',
    sourceUrl: 'https://stream.mux.com/play-2/720p.mp4',
  })
  expect(result).toBeNull()
  expect(counts.puts).toBe(1)
  await deleteHostedVideo(hostEnv, 'asset-2')
  expect(counts.deletes).toBe(1)
  expect(deleted[0]).toBe('https://acc.r2.cloudflarestorage.com/bucket/videos/asset-2.mp4')

  // Without the settings, no request is made.
  globalThis.fetch = (async (
    _input: RequestInfo | URL,
    _init?: RequestInit,
  ): Promise<Response> => {
    throw new Error('should not fetch')
  }) as typeof fetch
  const off = await copyVideoToHost(
    { ...hostEnv, R2_BUCKET: '' },
    { assetId: 'asset-3', sourceUrl: 'https://stream.mux.com/play-3/720p.mp4' },
  )
  expect(off).toBeNull()
})
