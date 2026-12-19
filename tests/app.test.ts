import { afterAll, beforeAll, expect, test } from 'bun:test'
import jsQR from 'jsqr'
import { Miniflare } from 'miniflare'
import { readFileSync } from 'node:fs'
import { PNG } from 'pngjs'
import { DEMO_EXPERIENCE, DEMO_TARGET, DEMO_VIDEO } from '../src/shared/demo'
import { CARD_SIZES, getCardLayout, getPhotoAspect } from '../src/shared/layout'
import { makeQrMatrix, rasterizeQr } from '../src/shared/qr'
import { analyzeLuminance } from '../src/shared/trackability'
import type { Experience, PublicExperience, TargetQuality } from '../src/shared/types'
import { buildTargetJson, createApp } from '../src/worker/app'
import { currentUser, type Env } from '../src/worker/auth'
import { d1Database, type ExperienceRow } from '../src/worker/db'
import { r2Files } from '../src/worker/files'
import { verifyMuxWebhook } from '../src/worker/mux'

const runtime = new Miniflare({
  workers: [
    {
      config: {
        name: 'test-db',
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
          DB: { type: 'd1', name: 'experiences-test' },
          FILES: { type: 'r2', name: 'files-test' },
        },
      },
    },
  ],
  port: 0,
})
let env: Env
beforeAll(async () => {
  const db = await runtime.getD1Database('DB')
  const files = await runtime.getR2Bucket('FILES')
  env = {
    DB: d1Database(db as unknown as D1Database),
    FILES: r2Files(files as unknown as R2Bucket),
    APP_ORIGIN: 'https://app.example.test',
    ASSETS: {
      fetch: async () => new Response('public page'),
    },
  }
}, 20_000)
afterAll(() => runtime.dispose())

// This identity seam exists only in the app factory. The Worker entrypoint
// never reads these test headers and always calls the real auth SDK.
const app = createApp(async (request) => {
  const id = request.headers.get('test-user')
  return id ? { id } : null
})
const callIn = (
  targetEnv: Env,
  path: string,
  user?: string,
  method = 'GET',
  body?: unknown,
  origin = env.APP_ORIGIN!,
) =>
  app.request(
    `https://app.example.test${path}`,
    {
      method,
      headers: {
        ...(user ? { 'test-user': user } : {}),
        Origin: origin,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    targetEnv,
  )
const call = (
  path: string,
  user?: string,
  method = 'GET',
  body?: unknown,
  origin = env.APP_ORIGIN!,
) => callIn(env, path, user, method, body, origin)

const jpegBytes = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
])
const jpegDataUrl = `data:image/jpeg;base64,${Buffer.from(jpegBytes).toString('base64')}`
const crop = { left: 0, top: 0, width: 300, height: 400, originalWidth: 300, originalHeight: 400 }
const goodQuality: TargetQuality = { level: 'good', score: 82, reasons: [] }

async function createExperience(user = 'alice'): Promise<Experience> {
  const response = await call('/api/experiences', user, 'POST', {})
  expect(response.status).toBe(201)
  return ((await response.json()) as { experience: Experience }).experience
}

test('unauthenticated data routes refuse access and public assets remain public', async () => {
  for (const [path, method] of [
    ['/api/experiences', 'GET'],
    ['/api/experiences', 'POST'],
    ['/api/experiences/absent', 'GET'],
    ['/api/experiences/absent', 'PATCH'],
    ['/api/experiences/absent', 'DELETE'],
    ['/api/experiences/absent/video-upload', 'POST'],
    ['/api/experiences/absent/publish', 'POST'],
  ]) {
    const response = await call(path!, undefined, method)
    expect(response.status).toBe(401)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
  }
  expect(await (await call('/')).text()).toBe('public page')
  expect((await call('/api/health')).status).toBe(200)
  const readiness = await call('/api/health/readiness')
  expect(readiness.status).toBe(200)
  expect(await readiness.json()).toMatchObject({
    ok: true,
    demo: true,
    mux: false,
    database: true,
    storage: true,
    mode: 'setup',
  })

  const arPage = await call('/e/demo')
  expect(arPage.status).toBe(200)
  expect(arPage.headers.get('X-Robots-Tag')).toBe('noindex, nofollow')

  const demo = await call('/api/public/experiences/demo')
  expect(demo.status).toBe(200)
  const demoBody = (await demo.json()) as { experience: PublicExperience }
  expect(demoBody.experience.slug).toBe('demo')
  expect(demoBody.experience.target.imagePath).toBe('/demo/target-luminance.jpg')
  expect((await call('/api/public/experiences/unknown')).status).toBe(404)
})

test('create, edit and delete are isolated by the authenticated owner', async () => {
  const created = await createExperience('alice')
  expect(created.title).toBe('Untitled project')
  expect(created.status).toBe('draft')

  const updated = await call(`/api/experiences/${created.id}`, 'alice', 'PATCH', {
    title: '  Summer card  ',
    mode: 'front_back',
    cardSize: '5x7',
    theme: 'forest',
    caption: '  Hello  ',
    fitMode: 'fit',
  })
  expect(updated.status).toBe(200)
  const updatedBody = (await updated.json()) as { experience: Experience }
  expect(updatedBody.experience).toMatchObject({
    title: 'Summer card',
    layout: {
      mode: 'front_back',
      cardSize: '5x7',
      theme: 'forest',
      caption: 'Hello',
      fitMode: 'fit',
    },
  })

  expect((await call(`/api/experiences/${created.id}`, 'bob')).status).toBe(404)
  expect(
    (await call(`/api/experiences/${created.id}`, 'bob', 'PATCH', { title: 'Taken' })).status,
  ).toBe(404)
  expect((await call(`/api/experiences/${created.id}`, 'bob', 'DELETE')).status).toBe(404)

  const aliceList = (await (await call('/api/experiences', 'alice')).json()) as {
    experiences: Experience[]
  }
  const bobList = (await (await call('/api/experiences', 'bob')).json()) as {
    experiences: Experience[]
  }
  expect(aliceList.experiences.some((item) => item.id === created.id)).toBe(true)
  expect(bobList.experiences.some((item) => item.id === created.id)).toBe(false)

  expect((await call(`/api/experiences/${created.id}`, 'alice', 'DELETE')).status).toBe(200)
  const after = (await (await call('/api/experiences', 'alice')).json()) as {
    experiences: Experience[]
  }
  expect(after.experiences.some((item) => item.id === created.id)).toBe(false)
})

test('rejects foreign origins, malformed input, invalid fields and oversized bodies', async () => {
  expect(
    (await call('/api/experiences', 'alice', 'POST', {}, 'https://foreign.example')).status,
  ).toBe(403)
  expect(
    (
      await app.request(
        'https://app.example.test/api/experiences',
        { method: 'POST', headers: { 'test-user': 'alice' } },
        env,
      )
    ).status,
  ).toBe(403)

  const created = await createExperience('alice')
  const id = created.id
  for (const body of [
    { title: ' ' },
    { title: 1 },
    { title: 'x'.repeat(81) },
    { mode: 'landscape' },
    { cardSize: 'letter' },
    { theme: 'neon' },
    { caption: 'x'.repeat(61) },
    { fitMode: 'stretch' },
    { title: 'ok', owner_sub: 'bob' },
    [],
    null,
  ]) {
    expect((await call(`/api/experiences/${id}`, 'alice', 'PATCH', body)).status).toBe(400)
  }
  const malformed = await app.request(
    `https://app.example.test/api/experiences/${id}`,
    {
      method: 'PATCH',
      headers: {
        'test-user': 'alice',
        Origin: env.APP_ORIGIN!,
        'Content-Type': 'application/json',
      },
      body: 'not JSON',
    },
    env,
  )
  expect(malformed.status).toBe(400)

  const oversized = await call('/api/experiences', 'alice', 'POST', {
    title: 'x'.repeat(10.5 * 1024 * 1024),
  })
  expect(oversized.status).toBe(413)

  const noDb = await app.request(
    'https://app.example.test/api/experiences',
    { headers: { 'test-user': 'alice' } },
    { ...env, DB: undefined },
  )
  expect(noDb.status).toBe(503)
  expect(await currentUser(new Request('https://app.example.test/'), {} as Env)).toBeNull()
  // Local preview needs a loopback host and no Postgres database wired.
  expect(
    await currentUser(new Request('http://localhost:5000/'), {
      APP_ORIGIN: 'https://app.example.test',
    } as Env),
  ).toMatchObject({ id: 'local-preview' })
  expect(
    await currentUser(new Request('http://localhost:5000/'), { POSTGRES: true } as Env),
  ).toBeNull()
  expect(await currentUser(new Request('http://localhost:5000/'), {} as Env)).toMatchObject({
    id: 'local-preview',
  })
})

test('photo, target, publish, disable and public playback flow', async () => {
  const created = await createExperience('alice')
  const id = created.id

  expect((await call(`/api/experiences/${id}/publish`, 'alice', 'POST')).status).toBe(400)

  const demo = await call(`/api/experiences/${id}/demo-video`, 'alice', 'POST')
  expect(demo.status).toBe(200)
  const demoBody = (await demo.json()) as { experience: Experience }
  expect(demoBody.experience.video).toMatchObject({
    status: 'ready',
    provider: 'demo',
    mp4Url: '/demo/demo.mp4',
    duration: DEMO_VIDEO.duration,
    width: DEMO_VIDEO.width,
    height: DEMO_VIDEO.height,
    fileName: DEMO_VIDEO.fileName,
  })

  expect(
    (
      await call(`/api/experiences/${id}/source`, 'alice', 'POST', {
        kind: 'image',
        dataUrl: 'data:image/png;base64,AAAA',
      })
    ).status,
  ).toBe(400)
  expect(
    (
      await call(`/api/experiences/${id}/source`, 'alice', 'POST', {
        kind: 'frame',
        time: 1,
      })
    ).status,
  ).toBe(400)

  // A frame captured in the browser works for the sample clip without Mux.
  const frame = await call(`/api/experiences/${id}/source`, 'alice', 'POST', {
    kind: 'frame',
    time: 12.5,
    dataUrl: jpegDataUrl,
  })
  expect(frame.status).toBe(200)
  const frameBody = (await frame.json()) as { experience: Experience }
  expect(frameBody.experience.source).toMatchObject({
    kind: 'frame',
    time: 12.5,
    hasSource: true,
  })
  const frameAsset = await call(`/api/experiences/${id}/asset/source`, 'alice')
  expect(new Uint8Array(await frameAsset.arrayBuffer())).toEqual(jpegBytes)
  expect(
    (
      await call(`/api/experiences/${id}/source`, 'alice', 'POST', {
        kind: 'frame',
        time: DEMO_VIDEO.duration + 1,
        dataUrl: jpegDataUrl,
      })
    ).status,
  ).toBe(400)
  expect(
    (
      await call(`/api/experiences/${id}/source`, 'alice', 'POST', {
        kind: 'frame',
        time: 1,
        dataUrl: 'data:image/png;base64,AAAA',
      })
    ).status,
  ).toBe(400)

  const noVideo = await createExperience('alice')
  expect(
    (
      await call(`/api/experiences/${noVideo.id}/source`, 'alice', 'POST', {
        kind: 'frame',
        time: 1,
        dataUrl: jpegDataUrl,
      })
    ).status,
  ).toBe(400)

  const source = await call(`/api/experiences/${id}/source`, 'alice', 'POST', {
    kind: 'image',
    dataUrl: jpegDataUrl,
  })
  expect(source.status).toBe(200)
  const sourceAsset = await call(`/api/experiences/${id}/asset/source`, 'alice')
  expect(sourceAsset.status).toBe(200)
  expect(new Uint8Array(await sourceAsset.arrayBuffer())).toEqual(jpegBytes)

  expect(
    (
      await call(`/api/experiences/${id}/target`, 'alice', 'PUT', {
        crop: { ...crop, width: 200 },
        quality: goodQuality,
        luminanceDataUrl: jpegDataUrl,
      })
    ).status,
  ).toBe(400)
  expect(
    (
      await call(`/api/experiences/${id}/target`, 'alice', 'PUT', {
        crop,
        quality: { level: 'flat', score: 5, reasons: ['Too flat'] },
        luminanceDataUrl: jpegDataUrl,
      })
    ).status,
  ).toBe(400)

  const target = await call(`/api/experiences/${id}/target`, 'alice', 'PUT', {
    crop,
    quality: goodQuality,
    luminanceDataUrl: jpegDataUrl,
  })
  expect(target.status).toBe(200)
  const targetBody = (await target.json()) as { experience: Experience }
  expect(targetBody.experience.target.hasTarget).toBe(true)
  expect(targetBody.experience.target.meta?.crop).toEqual(crop)

  const published = await call(`/api/experiences/${id}/publish`, 'alice', 'POST')
  expect(published.status).toBe(200)
  const publishedBody = (await published.json()) as { experience: Experience }
  const slug = publishedBody.experience.slug!
  expect(slug.length).toBeGreaterThanOrEqual(10)
  expect(publishedBody.experience.status).toBe('published')
  expect(publishedBody.experience.publicUrl).toBe(`https://app.example.test/e/${slug}`)

  const publicConfig = await call(`/api/public/experiences/${slug}`)
  expect(publicConfig.status).toBe(200)
  const publicBody = (await publicConfig.json()) as { experience: PublicExperience }
  expect(publicBody.experience.mp4Url).toBe('/demo/demo.mp4')
  expect(publicBody.experience.target.imagePath).toBe(
    `https://app.example.test/api/public/experiences/${slug}/target.jpg`,
  )
  expect(publicBody.experience.target.properties).toMatchObject({
    top: 0,
    left: 0,
    width: 300,
    height: 400,
    isRotated: false,
    originalWidth: 300,
    originalHeight: 400,
  })
  const publicTarget = await call(`/api/public/experiences/${slug}/target.jpg`)
  expect(publicTarget.status).toBe(200)
  expect(publicTarget.headers.get('Access-Control-Allow-Origin')).toBe('*')
  expect(new Uint8Array(await publicTarget.arrayBuffer())).toEqual(jpegBytes)

  const disabled = await call(`/api/experiences/${id}/disable`, 'alice', 'POST')
  expect(disabled.status).toBe(200)
  expect(((await disabled.json()) as { experience: Experience }).experience.status).toBe('disabled')
  expect((await call(`/api/public/experiences/${slug}`)).status).toBe(404)
  expect((await call(`/api/public/experiences/${slug}/target.jpg`)).status).toBe(404)

  const republished = await call(`/api/experiences/${id}/publish`, 'alice', 'POST')
  expect(republished.status).toBe(200)
  expect(((await republished.json()) as { experience: Experience }).experience.slug).toBe(slug)

  // Changing the photo clears the target and unpublishes the page until it is saved again.
  const newSource = await call(`/api/experiences/${id}/source`, 'alice', 'POST', {
    kind: 'image',
    dataUrl: jpegDataUrl,
  })
  expect(newSource.status).toBe(200)
  const newSourceBody = (await newSource.json()) as { experience: Experience }
  expect(newSourceBody.experience.status).toBe('draft')
  expect(newSourceBody.experience.target.hasTarget).toBe(false)
  expect((await call(`/api/public/experiences/${slug}`)).status).toBe(404)

  expect((await call(`/api/experiences/${id}`, 'alice', 'DELETE')).status).toBe(200)
  expect((await call(`/api/public/experiences/${slug}`)).status).toBe(404)
})

test('Mux upload, frame picking, MP4 selection, and overlong and low-resolution rejection work with mocked Mux', async () => {
  const muxEnv: Env = {
    ...env,
    MUX_TOKEN_ID: 'test-token-id',
    MUX_TOKEN_SECRET: 'test-token-secret',
  }
  const created = await createExperience('alice')
  const id = created.id

  expect((await call(`/api/experiences/${id}/video-upload`, 'alice', 'POST', {})).status).toBe(503)

  const originalFetch = globalThis.fetch
  const calls: string[] = []
  let uploadBody: any = null
  let deletedAsset: string | null = null
  let thumbnailUrl = ''
  const json = (data: unknown) =>
    new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  const asset = (duration: number) => ({
    id: 'asset-1',
    status: 'ready',
    duration,
    playback_ids: [{ id: 'play-1', policy: 'public' }],
    tracks: [{ type: 'video', max_width: 1080, max_height: 1920 }],
    static_renditions: {
      files: [{ name: '720p.mp4', status: 'ready' }],
    },
  })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method =
      init?.method || (typeof input === 'object' && 'method' in input ? input.method : 'GET')
    calls.push(`${method} ${url}`)
    if (url === 'https://api.mux.com/video/v1/uploads' && method === 'POST') {
      uploadBody = JSON.parse(String(init?.body)) as Record<string, any>
      return json({ id: 'upload-1', url: 'https://upload.mux.test/upload-1' })
    }
    if (url === 'https://api.mux.com/video/v1/uploads/upload-1') {
      return json({ id: 'upload-1', asset_id: 'asset-1' })
    }
    if (url === 'https://api.mux.com/video/v1/uploads/upload-long') {
      return json({ id: 'upload-long', asset_id: 'asset-long' })
    }
    if (url === 'https://api.mux.com/video/v1/uploads/upload-edge') {
      return json({ id: 'upload-edge', asset_id: 'asset-edge' })
    }
    if (url === 'https://api.mux.com/video/v1/uploads/upload-pending') {
      return json({ id: 'upload-pending', asset_id: 'asset-pending' })
    }
    if (url === 'https://api.mux.com/video/v1/uploads/upload-small') {
      return json({ id: 'upload-small', asset_id: 'asset-small' })
    }
    if (url === 'https://api.mux.com/video/v1/assets/asset-edge') {
      return json({ ...asset(180), id: 'asset-edge' })
    }
    if (url === 'https://api.mux.com/video/v1/assets/asset-pending') {
      return json({
        ...asset(8),
        id: 'asset-pending',
        static_renditions: {
          files: [
            { name: '480p.mp4', status: 'ready' },
            { name: '720p.mp4', status: 'processing' },
          ],
        },
      })
    }
    if (url === 'https://api.mux.com/video/v1/assets/asset-small') {
      return json({
        ...asset(8),
        id: 'asset-small',
        tracks: [{ type: 'video', max_width: 640, max_height: 360 }],
        static_renditions: { files: [{ name: '720p.mp4', status: 'skipped' }] },
      })
    }
    if (url === 'https://api.mux.com/video/v1/assets/asset-long' && method === 'GET') {
      return json(asset(181.2))
    }
    if (url === 'https://api.mux.com/video/v1/assets/asset-long' && method === 'DELETE') {
      deletedAsset = 'asset-long'
      return new Response(null, { status: 204 })
    }
    if (url === 'https://api.mux.com/video/v1/assets/asset-1' && method === 'GET') {
      return json(asset(12.5))
    }
    if (url.startsWith('https://image.mux.com/')) {
      thumbnailUrl = url
      return new Response(jpegBytes, {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg' },
      })
    }
    throw new Error(`Unexpected fetch ${method} ${url}`)
  }) as typeof fetch

  const muxStatus = async (uploadId: string): Promise<Experience> => {
    const row = await createExperience('alice')
    await env.DB!.run(
      "UPDATE experiences SET video_provider = 'mux', video_status = 'uploading', mux_upload_id = ? WHERE id = ?",
      [uploadId, row.id],
    )
    const response = await callIn(muxEnv, `/api/experiences/${row.id}/video-status`, 'alice')
    return ((await response.json()) as { experience: Experience }).experience
  }

  try {
    const upload = await callIn(muxEnv, `/api/experiences/${id}/video-upload`, 'alice', 'POST', {
      fileName: 'clip.mov',
    })
    expect(upload.status).toBe(200)
    const uploadResult = (await upload.json()) as {
      uploadUrl: string
      experience: Experience
    }
    expect(uploadResult.uploadUrl).toBe('https://upload.mux.test/upload-1')
    expect(uploadResult.experience.video.status).toBe('uploading')
    const sent = uploadBody as Record<string, any>
    expect(sent.cors_origin).toBe('https://app.example.test')
    expect(sent.new_asset_settings).toEqual({
      playback_policies: ['public'],
      video_quality: 'basic',
      max_resolution_tier: '1080p',
      static_renditions: [{ resolution: '720p' }],
      passthrough: id,
    })

    const status = await callIn(muxEnv, `/api/experiences/${id}/video-status`, 'alice')
    expect(status.status).toBe(200)
    const ready = ((await status.json()) as { experience: Experience }).experience
    expect(ready.video).toMatchObject({
      status: 'ready',
      provider: 'mux',
      mp4Url: 'https://stream.mux.com/play-1/720p.mp4',
      duration: 12.5,
      width: 1080,
      height: 1920,
      playbackId: 'play-1',
    })

    const frame = await callIn(muxEnv, `/api/experiences/${id}/source`, 'alice', 'POST', {
      kind: 'frame',
      time: 2.5,
    })
    expect(frame.status).toBe(200)
    const frameExperience = ((await frame.json()) as { experience: Experience }).experience
    expect(frameExperience.source).toMatchObject({ kind: 'frame', time: 2.5, hasSource: true })
    expect(thumbnailUrl).toContain('https://image.mux.com/play-1/thumbnail.jpg')
    expect(thumbnailUrl).toContain('time=2.5')
    expect(thumbnailUrl).toContain('width=1600')
    expect(thumbnailUrl).toContain('fit_mode=preserve')
    const sourceAsset = await callIn(muxEnv, `/api/experiences/${id}/asset/source`, 'alice')
    expect(new Uint8Array(await sourceAsset.arrayBuffer())).toEqual(jpegBytes)

    const rejected = await muxStatus('upload-long')
    expect(rejected.video.status).toBe('rejected')
    expect(rejected.video.error).toContain('3 minutes')
    expect(rejected.video.mp4Url).toBeNull()
    expect(String(deletedAsset)).toBe('asset-long')

    // Exactly 180 seconds is allowed; only videos over the limit are rejected.
    const edge = await muxStatus('upload-edge')
    expect(edge.video.status).toBe('ready')
    expect(edge.video.mp4Url).toBe('https://stream.mux.com/play-1/720p.mp4')
    expect(edge.video.width).toBe(1080)
    expect(edge.video.height).toBe(1920)

    // Only a ready 720p MP4 is used for AR; another ready MP4 does not count.
    const pending = await muxStatus('upload-pending')
    expect(pending.video.status).toBe('processing')
    expect(pending.video.mp4Url).toBeNull()
    expect(pending.video.error).toBeNull()

    const smallBody = await muxStatus('upload-small')
    expect(smallBody.video.status).toBe('error')
    expect(smallBody.video.error).toBe(
      'This video is too small (640 × 360). Use a video that is at least 720p.',
    )
    expect(smallBody.video.mp4Url).toBeNull()
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Mux webhook signatures are verified and bad signatures are refused', async () => {
  const secret = 'test-webhook-secret'
  const rawBody = JSON.stringify({ type: 'video.asset.ready', data: { id: 'asset-1' } })
  const timestamp = Math.floor(Date.now() / 1000)
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${rawBody}`)))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  const header = `t=${timestamp},v1=${signature}`

  expect(await verifyMuxWebhook(secret, rawBody, header)).toBe(true)
  expect(await verifyMuxWebhook(secret, `${rawBody} `, header)).toBe(false)
  expect(await verifyMuxWebhook(secret, rawBody, `t=${timestamp - 1000},v1=${signature}`)).toBe(false)
  expect(await verifyMuxWebhook(secret, rawBody, null)).toBe(false)

  const withSecret = { ...env, MUX_WEBHOOK_SECRET: secret }
  const unsigned = await app.request(
    'https://app.example.test/api/webhooks/mux',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: rawBody },
    withSecret,
  )
  expect(unsigned.status).toBe(401)
  const signed = await app.request(
    'https://app.example.test/api/webhooks/mux',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'mux-signature': header },
      body: rawBody,
    },
    withSecret,
  )
  expect(signed.status).toBe(200)
  const noSecret = await app.request(
    'https://app.example.test/api/webhooks/mux',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: rawBody },
    env,
  )
  expect(noSecret.status).toBe(503)
})

test('rendered QR decodes to the exact public URL', () => {
  const url = 'https://cards.example.test/e/Ab3dE6gH9jKl'
  const matrix = makeQrMatrix(url)
  const size = 512
  const pixels = rasterizeQr(matrix, size)
  const png = new PNG({ width: size, height: size })
  png.data = Buffer.from(pixels)
  const encoded = PNG.sync.write(png)
  const decodedPng = PNG.sync.read(encoded)
  const result = jsQR(
    new Uint8ClampedArray(decodedPng.data),
    decodedPng.width,
    decodedPng.height,
  )
  expect(result?.data).toBe(url)
})

test('public links, target URLs, and QR payloads follow APP_ORIGIN only, including stored records', async () => {
  const firstOrigin = 'https://first-origin.example.test'
  const secondOrigin = 'https://second-origin.example.test'
  const firstEnv: Env = { ...env, APP_ORIGIN: firstOrigin }
  const secondEnv: Env = { ...env, APP_ORIGIN: secondOrigin }
  const owner = 'origin-user'

  const createdResponse = await callIn(
    firstEnv,
    '/api/experiences',
    owner,
    'POST',
    {},
    firstOrigin,
  )
  expect(createdResponse.status).toBe(201)
  const created = ((await createdResponse.json()) as { experience: Experience }).experience
  const id = created.id
  expect(
    (
      await callIn(firstEnv, `/api/experiences/${id}/demo-video`, owner, 'POST', undefined, firstOrigin)
    ).status,
  ).toBe(200)
  expect(
    (
      await callIn(
        firstEnv,
        `/api/experiences/${id}/source`,
        owner,
        'POST',
        { kind: 'image', dataUrl: jpegDataUrl },
        firstOrigin,
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await callIn(
        firstEnv,
        `/api/experiences/${id}/target`,
        owner,
        'PUT',
        { crop, quality: goodQuality, luminanceDataUrl: jpegDataUrl },
        firstOrigin,
      )
    ).status,
  ).toBe(200)
  const publishedResponse = await callIn(
    firstEnv,
    `/api/experiences/${id}/publish`,
    owner,
    'POST',
    undefined,
    firstOrigin,
  )
  expect(publishedResponse.status).toBe(200)
  const published = ((await publishedResponse.json()) as { experience: Experience }).experience
  const slug = published.slug!
  expect(published.publicUrl).toBe(`${firstOrigin}/e/${slug}`)

  // The studio session and the demo-card QR both read this same base URL.
  const sessionResponse = await callIn(firstEnv, '/api/session', owner, 'GET', undefined, firstOrigin)
  const session = (await sessionResponse.json()) as { publicBaseUrl: string }
  expect(session.publicBaseUrl).toBe(firstOrigin)
  const demoQr = makeQrMatrix(`${session.publicBaseUrl}/e/demo`)
  const size = 512
  const demoPng = new PNG({ width: size, height: size })
  demoPng.data = Buffer.from(rasterizeQr(demoQr, size))
  const demoDecoded = PNG.sync.read(PNG.sync.write(demoPng))
  expect(
    jsQR(new Uint8ClampedArray(demoDecoded.data), demoDecoded.width, demoDecoded.height)?.data,
  ).toBe(`${firstOrigin}/e/demo`)

  // The stored record holds no origin, so the same published project adopts a new one.
  const fetched = await callIn(secondEnv, `/api/experiences/${id}`, owner, 'GET', undefined, secondOrigin)
  expect(((await fetched.json()) as { experience: Experience }).experience.publicUrl).toBe(
    `${secondOrigin}/e/${slug}`,
  )
  const publicResponse = await callIn(
    secondEnv,
    `/api/public/experiences/${slug}`,
    undefined,
    'GET',
    undefined,
    secondOrigin,
  )
  expect(publicResponse.status).toBe(200)
  const publicBody = (await publicResponse.json()) as { experience: PublicExperience }
  expect(publicBody.experience.target.imagePath).toBe(
    `${secondOrigin}/api/public/experiences/${slug}/target.jpg`,
  )
  const link = `${secondOrigin}/e/${slug}`
  const matrix = makeQrMatrix(link)
  const png = new PNG({ width: size, height: size })
  png.data = Buffer.from(rasterizeQr(matrix, size))
  const decoded = PNG.sync.read(PNG.sync.write(png))
  expect(jsQR(new Uint8ClampedArray(decoded.data), decoded.width, decoded.height)?.data).toBe(link)

  expect(
    (await callIn(firstEnv, `/api/experiences/${id}`, owner, 'DELETE', undefined, firstOrigin)).status,
  ).toBe(200)
})

test('trackability blocks flat images, warns on weak ones and passes detailed ones', () => {
  const width = 480
  const height = 640
  const n = width * height

  const flat = new Uint8ClampedArray(n).fill(128)
  expect(analyzeLuminance(flat, width, height).level).toBe('flat')

  const gradient = new Uint8ClampedArray(n)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) gradient[y * width + x] = Math.round((x / (width - 1)) * 255)
  }
  expect(analyzeLuminance(gradient, width, height).level).toBe('flat')

  const weak = new Uint8ClampedArray(n)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const block = (Math.floor(x / 16) + Math.floor(y / 16)) % 2
      weak[y * width + x] = block ? 143 : 113
    }
  }
  expect(analyzeLuminance(weak, width, height).level).toBe('weak')

  const detailed = new Uint8ClampedArray(n)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const block = (Math.floor(x / 12) + Math.floor(y / 12)) % 2
      const stripe = Math.floor(x / 40) % 2
      detailed[y * width + x] = block ? 240 : 20 + stripe * 30
    }
  }
  const result = analyzeLuminance(detailed, width, height)
  expect(result.level).toBe('good')
  expect(result.score).toBeGreaterThan(60)
})

test('every card layout keeps the photo window at the card aspect inside the card margins', () => {
  for (const size of CARD_SIZES) {
    const aspect = getPhotoAspect(size.id)
    expect(aspect).toBe(size.width > size.height ? 4 / 3 : 3 / 4)
    for (const mode of ['together', 'front_back'] as const) {
      for (const caption of [false, true]) {
        const layout = getCardLayout(mode, size.id, caption)
        const photo = mode === 'together' ? layout.single?.photo : layout.back?.photo
        expect(photo).toBeDefined()
        expect(photo!.w / photo!.h).toBeCloseTo(aspect, 5)
        expect(photo!.x).toBeGreaterThanOrEqual(0.25 - 1e-6)
        expect(photo!.y).toBeGreaterThanOrEqual(0.25 - 1e-6)
        expect(photo!.x + photo!.w).toBeLessThanOrEqual(size.width - 0.25 + 1e-6)
        expect(photo!.y + photo!.h).toBeLessThanOrEqual(size.height - 0.25 + 1e-6)
      }
    }
  }
})

test('landscape cards use a 4:3 target and a card orientation change clears the target', async () => {
  const created = await createExperience('alice')
  const id = created.id
  expect(
    (
      await call(`/api/experiences/${id}/source`, 'alice', 'POST', {
        kind: 'image',
        dataUrl: jpegDataUrl,
      })
    ).status,
  ).toBe(200)
  expect(
    (await call(`/api/experiences/${id}`, 'alice', 'PATCH', { cardSize: '6x4' })).status,
  ).toBe(200)

  const portraitCrop = {
    left: 0,
    top: 0,
    width: 300,
    height: 400,
    originalWidth: 300,
    originalHeight: 400,
  }
  expect(
    (
      await call(`/api/experiences/${id}/target`, 'alice', 'PUT', {
        crop: portraitCrop,
        quality: goodQuality,
        luminanceDataUrl: jpegDataUrl,
      })
    ).status,
  ).toBe(400)

  const landscapeCrop = {
    left: 0,
    top: 0,
    width: 400,
    height: 300,
    originalWidth: 400,
    originalHeight: 300,
  }
  const saved = await call(`/api/experiences/${id}/target`, 'alice', 'PUT', {
    crop: landscapeCrop,
    quality: goodQuality,
    luminanceDataUrl: jpegDataUrl,
  })
  expect(saved.status).toBe(200)
  expect(((await saved.json()) as { experience: Experience }).experience.target.hasTarget).toBe(
    true,
  )

  // A size change in the same orientation keeps the target.
  const sameOrientation = await call(`/api/experiences/${id}`, 'alice', 'PATCH', {
    cardSize: '7x5',
  })
  expect(
    ((await sameOrientation.json()) as { experience: Experience }).experience.target.hasTarget,
  ).toBe(true)

  // A size change to the other orientation clears the target.
  const switched = await call(`/api/experiences/${id}`, 'alice', 'PATCH', {
    cardSize: '4x6',
  })
  expect(switched.status).toBe(200)
  const switchedBody = (await switched.json()) as { experience: Experience }
  expect(switchedBody.experience.target.hasTarget).toBe(false)
  expect(switchedBody.experience.target.meta).toBeNull()

  expect((await call(`/api/experiences/${id}`, 'alice', 'DELETE')).status).toBe(200)
})

test('demo target JSON and generated target JSON have the same shape', () => {
  const file = JSON.parse(readFileSync('public/demo/target.json', 'utf8')) as typeof DEMO_TARGET
  expect(file.type).toBe('PLANAR')
  expect(file.properties).toEqual(DEMO_TARGET.properties)
  expect(file.imagePath).toBe(DEMO_TARGET.imagePath)
  expect(file.resources).toEqual(DEMO_TARGET.resources)

  const row = {
    id: 'exp-1',
    slug: 'abc123',
    target_updated_at: 1234,
    created_at: 1000,
    updated_at: 2000,
  } as ExperienceRow
  const generated = buildTargetJson(
    row,
    { crop, quality: goodQuality },
    'https://cards.example.test',
  )
  expect(generated.type).toBe('PLANAR')
  expect(generated.properties).toEqual({
    top: 0,
    left: 0,
    width: 300,
    height: 400,
    isRotated: false,
    originalWidth: 300,
    originalHeight: 400,
  })
  expect(generated.imagePath).toBe(
    'https://cards.example.test/api/public/experiences/abc123/target.jpg',
  )
  expect(generated.name).toBe('stillplay-exp-1')
  expect(generated.resources.croppedImage).toBe('target.jpg')
  expect(DEMO_EXPERIENCE.target.properties.width / DEMO_EXPERIENCE.target.properties.height).toBe(
    0.75,
  )
  expect(DEMO_EXPERIENCE.videoWidth).toBe(DEMO_VIDEO.width)
  expect(DEMO_EXPERIENCE.videoHeight).toBe(DEMO_VIDEO.height)
  expect(DEMO_VIDEO.duration).toBeLessThanOrEqual(180)
})
