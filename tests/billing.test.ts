import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { Miniflare } from 'miniflare'
import {
  PASS_DAY_MS,
  PASS_PACKAGES,
  passExpiresAt,
  passStateAt,
  passUnusedDays,
  type PassPackageKey,
} from '../src/shared/pass'
import type { Experience, Session, TargetQuality } from '../src/shared/types'
import { createApp } from '../src/worker/app'
import type { Env } from '../src/worker/auth'
import {
  createDodoBilling,
  testBilling,
  type BillingEngine,
} from '../src/worker/billing'
import { d1Database, ensureSchema, type ExperienceRow } from '../src/worker/db'
import { r2Files } from '../src/worker/files'

const ORIGIN = 'https://app.example.test'
const NOW_SECONDS = 1_795_000_000
const WEBHOOK_SECRET = `whsec_${Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')}`
const DODO_API_KEY = 'dodo_test_billing_key'
const PRODUCT_ID = 'pdt_billing_test'
const PASS_PRODUCTS: Record<PassPackageKey, string> = {
  '1m': 'pdt_pass_1m',
  '3m': 'pdt_pass_3m',
  '12m': 'pdt_pass_12m',
}
const DAY_MS = PASS_DAY_MS

const dodoCalls: Array<{ url: string; init?: RequestInit }> = []

let runtime: Miniflare
let env: Env
let dodoEngine: BillingEngine

function fakeDodoFetch(
  calls: Array<{ url: string; init?: RequestInit }>,
  nextId: () => string = () => 'cks_test_123',
) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: typeof input === 'string' ? input : input.toString(), init })
    const id = nextId()
    return new Response(
      JSON.stringify({
        session_id: id,
        checkout_url: `https://test.checkout.dodopayments.test/session/${id}`,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }) as typeof fetch
}

beforeAll(async () => {
  runtime = new Miniflare({
    workers: [
      {
        config: {
          name: 'billing-test-db',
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
            DB: { type: 'd1', name: 'billing-test' },
            FILES: { type: 'r2', name: 'billing-test-files' },
          },
        },
      },
    ],
    port: 0,
  })
  const db = await runtime.getD1Database('DB')
  const files = await runtime.getR2Bucket('FILES')
  env = {
    DB: d1Database(db as unknown as D1Database),
    FILES: r2Files(files as unknown as R2Bucket),
    APP_ORIGIN: ORIGIN,
    ASSETS: { fetch: async () => new Response('public page') },
    PAYWALL_ENABLED: 'true',
  }
  dodoEngine = createDodoBilling({
    apiKey: DODO_API_KEY,
    productId: PRODUCT_ID,
    passProductIds: PASS_PRODUCTS,
    webhookSecret: WEBHOOK_SECRET,
    fetchImpl: fakeDodoFetch(dodoCalls),
    now: () => NOW_SECONDS * 1000,
  })
}, 20_000)

afterAll(() => runtime.dispose())

// Same identity seam as the other API tests; production auth never reads these headers.
const app = createApp(async (request) => {
  const id = request.headers.get('test-user')
  if (!id) return null
  const email = request.headers.get('test-email')
  return email ? { id, email } : { id }
})

function call(
  targetEnv: Env,
  path: string,
  options: {
    user?: string
    email?: string
    method?: string
    body?: unknown
    origin?: string
  } = {},
) {
  const method = options.method ?? 'GET'
  const headers: Record<string, string> = {}
  if (options.user) headers['test-user'] = options.user
  if (options.email) headers['test-email'] = options.email
  if (method !== 'GET' && method !== 'HEAD') headers.Origin = options.origin ?? ORIGIN
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  return app.request(
    `${ORIGIN}${path}`,
    {
      method,
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    },
    targetEnv,
  )
}

const jpegBytes = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
])
const jpegDataUrl = `data:image/jpeg;base64,${Buffer.from(jpegBytes).toString('base64')}`
const crop = { left: 0, top: 0, width: 300, height: 400, originalWidth: 300, originalHeight: 400 }
const goodQuality: TargetQuality = { level: 'good', score: 82, reasons: [] }

async function createProject(targetEnv: Env, user: string, email?: string): Promise<Experience> {
  const response = await call(targetEnv, '/api/experiences', {
    user,
    email,
    method: 'POST',
    body: {},
  })
  expect(response.status).toBe(201)
  return ((await response.json()) as { experience: Experience }).experience
}

async function makePublishable(targetEnv: Env, user: string, id: string) {
  const video = await call(targetEnv, `/api/experiences/${id}/demo-video`, {
    user,
    method: 'POST',
  })
  expect(video.status).toBe(200)
  const source = await call(targetEnv, `/api/experiences/${id}/source`, {
    user,
    method: 'POST',
    body: { kind: 'image', dataUrl: jpegDataUrl },
  })
  expect(source.status).toBe(200)
  const target = await call(targetEnv, `/api/experiences/${id}/target`, {
    user,
    method: 'PUT',
    body: { crop, quality: goodQuality, luminanceDataUrl: jpegDataUrl },
  })
  expect(target.status).toBe(200)
}

async function readProject(targetEnv: Env, user: string, id: string): Promise<Experience> {
  const response = await call(targetEnv, `/api/experiences/${id}`, { user })
  expect(response.status).toBe(200)
  return ((await response.json()) as { experience: Experience }).experience
}

async function rowFor(id: string): Promise<ExperienceRow | null> {
  return env.DB!.first<ExperienceRow>('SELECT * FROM experiences WHERE id = ?', [id])
}

function signDodo(
  rawBody: string,
  options: { id?: string; timestamp?: number; secret?: string } = {},
) {
  const id = options.id ?? 'msg_billing_1'
  const timestamp = options.timestamp ?? NOW_SECONDS
  const secret = options.secret ?? WEBHOOK_SECRET
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64')
  const digest = createHmac('sha256', key)
    .update(`${id}.${timestamp}.${rawBody}`)
    .digest('base64')
  return { id, timestamp: String(timestamp), signature: `v1,${digest}` }
}

function paymentSucceededEvent(options: {
  experienceId?: string
  paymentId?: string
  sessionId?: string | null
  metadata?: Record<string, unknown>
}) {
  return JSON.stringify({
    business_id: 'bus_test',
    type: 'payment.succeeded',
    timestamp: '2026-12-19T00:00:00Z',
    data: {
      payload_type: 'Payment',
      payment_id: options.paymentId ?? 'pay_test_1',
      checkout_session_id:
        options.sessionId === undefined ? 'cks_test_123' : options.sessionId,
      metadata:
        options.metadata ??
        (options.experienceId ? { experience_id: options.experienceId } : {}),
      total_amount: 1000,
      currency: 'USD',
    },
  })
}

function refundSucceededEvent(
  paymentId: string,
  options: { partial?: boolean; status?: string; refundId?: string; eventAt?: number } = {},
) {
  return JSON.stringify({
    business_id: 'bus_test',
    type: 'refund.succeeded',
    timestamp: new Date(options.eventAt ?? Date.parse('2026-12-19T00:00:00Z')).toISOString(),
    data: {
      payload_type: 'Refund',
      payment_id: paymentId,
      refund_id: options.refundId ?? 'ref_test_1',
      status: options.status ?? 'succeeded',
      is_partial: options.partial ?? false,
      amount: 1000,
    },
  })
}

function passPaymentEvent(options: {
  ownerId?: string
  packageKey?: PassPackageKey
  paymentId: string
  eventAt: number
  sessionId?: string | null
  productId?: string
  amount?: number
  currency?: string
  metadata?: Record<string, unknown>
  packageKeyInMetadata?: string
}) {
  const packageKey = options.packageKey ?? '1m'
  const pkg = PASS_PACKAGES.find((item) => item.key === packageKey)!
  const metadata =
    options.metadata ??
    ({
      ...(options.ownerId ? { owner_sub: options.ownerId } : {}),
      pass_package: options.packageKeyInMetadata ?? packageKey,
    })
  return JSON.stringify({
    business_id: 'bus_test',
    type: 'payment.succeeded',
    timestamp: new Date(options.eventAt).toISOString(),
    data: {
      payload_type: 'Payment',
      payment_id: options.paymentId,
      checkout_session_id:
        options.sessionId === undefined ? `cks_${options.paymentId}` : options.sessionId,
      metadata,
      product_cart: [
        { product_id: options.productId ?? PASS_PRODUCTS[packageKey], quantity: 1 },
      ],
      total_amount: options.amount ?? pkg.priceUsd * 100,
      currency: options.currency ?? 'USD',
    },
  })
}

function disputeEvent(
  type: string,
  paymentId: string,
  disputeId = 'disp_test_1',
  eventAt?: number,
) {
  return JSON.stringify({
    business_id: 'bus_test',
    type,
    timestamp: new Date(eventAt ?? Date.parse('2026-12-19T00:00:00Z')).toISOString(),
    data: {
      payload_type: 'Dispute',
      payment_id: paymentId,
      dispute_id: disputeId,
      dispute_status: type.replace('.', '_'),
      amount: '1000',
      currency: 'USD',
    },
  })
}

function sendWebhook(
  targetEnv: Env,
  rawBody: string,
  options: {
    id?: string
    timestamp?: string
    signature?: string | null
    sign?: Parameters<typeof signDodo>[1]
  } = {},
) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (options.signature === null) {
    return app.request(
      `${ORIGIN}/api/webhooks/dodo`,
      { method: 'POST', headers, body: rawBody },
      targetEnv,
    )
  }
  const signed = signDodo(rawBody, options.sign)
  headers['webhook-id'] = options.id ?? signed.id
  headers['webhook-timestamp'] = options.timestamp ?? signed.timestamp
  headers['webhook-signature'] = options.signature ?? signed.signature
  return app.request(
    `${ORIGIN}/api/webhooks/dodo`,
    { method: 'POST', headers, body: rawBody },
    targetEnv,
  )
}

test('the paywall is hidden by default and the owner can publish without payment', async () => {
  const freeEnv: Env = { ...env, PAYWALL_ENABLED: undefined }
  const user = 'paywall-hidden-user'
  const created = await createProject(freeEnv, user, 'owner@example.test')
  await makePublishable(freeEnv, user, created.id)

  const session = await call(freeEnv, '/api/session', { user })
  expect(((await session.json()) as Session).paywall).toBe(false)

  const publish = await call(freeEnv, `/api/experiences/${created.id}/publish`, {
    user,
    method: 'POST',
  })
  expect(publish.status).toBe(200)
  const published = ((await publish.json()) as { experience: Experience }).experience
  expect(published.status).toBe('published')
  expect(published.payment.status).toBe('unpaid')
  expect(published.slug).toBeTruthy()

  const publicData = await call(freeEnv, `/api/public/experiences/${published.slug}`)
  expect(publicData.status).toBe(200)
})

test('unpaid projects stay locked and checkout refuses without a payment provider', async () => {
  const user = 'paywall-off-user'
  const created = await createProject(env, user, 'owner@example.test')
  expect(created.payment).toEqual({ status: 'unpaid', paidAt: null })
  await makePublishable(env, user, created.id)

  const checkout = await call(env, `/api/experiences/${created.id}/checkout`, {
    user,
    method: 'POST',
  })
  expect(checkout.status).toBe(503)
  expect(await checkout.json()).toEqual({ error: 'Payments are not set up yet.' })

  const session = await call(env, '/api/session', { user })
  expect(((await session.json()) as Session).billing).toBe('off')

  const publish = await call(env, `/api/experiences/${created.id}/publish`, {
    user,
    method: 'POST',
  })
  expect(publish.status).toBe(402)
  expect(await publish.json()).toEqual({
    error:
      'Publishing is locked. Buy a prepaid pass or pay for this project before you publish it.',
  })
  const after = await readProject(env, user, created.id)
  expect(after.status).toBe('draft')
  expect(after.slug).toBeNull()
  expect(after.publicUrl).toBeNull()

  const event = paymentSucceededEvent({ experienceId: created.id })
  expect((await sendWebhook(env, event)).status).toBe(503)
})

test('checkout is owner-only and same-origin, and test billing unlocks only the paid project', async () => {
  const localEnv: Env = { ...env, BILLING: testBilling }
  const user = 'cashier-local-user'
  const first = await createProject(localEnv, user)
  const second = await createProject(localEnv, user)
  await makePublishable(localEnv, user, first.id)
  await makePublishable(localEnv, user, second.id)

  expect(
    (
      await call(localEnv, `/api/experiences/${first.id}/checkout`, {
        method: 'POST',
      })
    ).status,
  ).toBe(401)
  expect(
    (
      await call(localEnv, `/api/experiences/${first.id}/checkout`, {
        user: 'other-user',
        method: 'POST',
      })
    ).status,
  ).toBe(404)
  expect(
    (
      await call(localEnv, `/api/experiences/${first.id}/checkout`, {
        user,
        method: 'POST',
        origin: 'https://foreign.example',
      })
    ).status,
  ).toBe(403)

  const session = await call(localEnv, '/api/session', { user })
  expect(((await session.json()) as Session).billing).toBe('test')

  // The local test provider has no webhook. Unsigned webhook calls are refused.
  expect(
    (await sendWebhook(localEnv, paymentSucceededEvent({ experienceId: first.id }))).status,
  ).toBe(503)

  const paidResponse = await call(localEnv, `/api/experiences/${first.id}/checkout`, {
    user,
    method: 'POST',
  })
  expect(paidResponse.status).toBe(200)
  const paidBody = (await paidResponse.json()) as {
    paid: boolean
    checkoutUrl: string | null
    experience: Experience
  }
  expect(paidBody.paid).toBe(true)
  expect(paidBody.checkoutUrl).toBeNull()
  expect(paidBody.experience.payment.status).toBe('paid')
  expect(paidBody.experience.payment.paidAt).toBeGreaterThan(0)

  const row = await rowFor(first.id)
  expect(row?.payment_status).toBe('paid')
  expect(row?.checkout_session_id).toMatch(/^test_pay_/)
  expect(row?.payment_id).toMatch(/^test_pay_/)

  // A second checkout is a no-op and keeps the first session and paid time.
  const again = await call(localEnv, `/api/experiences/${first.id}/checkout`, {
    user,
    method: 'POST',
  })
  expect(again.status).toBe(200)
  const againBody = (await again.json()) as { paid: boolean; experience: Experience }
  expect(againBody.paid).toBe(true)
  expect(againBody.experience.payment.paidAt).toBe(paidBody.experience.payment.paidAt)
  const rowAgain = await rowFor(first.id)
  expect(rowAgain?.payment_id).toBe(row?.payment_id)

  // The paid project publishes; the other project stays locked.
  expect(
    (await call(localEnv, `/api/experiences/${first.id}/publish`, { user, method: 'POST' }))
      .status,
  ).toBe(200)
  expect(
    (await call(localEnv, `/api/experiences/${second.id}/publish`, { user, method: 'POST' }))
      .status,
  ).toBe(402)
})

test('Dodo Payments checkout is created on the server with the configured product and keeps the project locked', async () => {
  const dodoEnv: Env = { ...env, BILLING: dodoEngine }
  const user = 'dodo-checkout-user'
  const created = await createProject(dodoEnv, user, 'buyer@example.test')
  await makePublishable(dodoEnv, user, created.id)
  dodoCalls.length = 0

  const response = await call(dodoEnv, `/api/experiences/${created.id}/checkout`, {
    user,
    email: 'buyer@example.test',
    method: 'POST',
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    paid: false,
    checkoutUrl: 'https://test.checkout.dodopayments.test/session/cks_test_123',
  })

  expect(dodoCalls).toHaveLength(1)
  const sent = dodoCalls[0]!
  expect(sent.url).toBe('https://test.dodopayments.com/checkouts')
  expect(sent.init?.method).toBe('POST')
  const headers = new Headers(sent.init?.headers)
  expect(headers.get('authorization')).toBe(`Bearer ${DODO_API_KEY}`)
  expect(headers.get('content-type')).toBe('application/json')
  expect(JSON.parse(String(sent.init?.body))).toEqual({
    product_cart: [{ product_id: PRODUCT_ID, quantity: 1 }],
    return_url: `${ORIGIN}/?checkout=success&project=${created.id}`,
    cancel_url: `${ORIGIN}/?checkout=cancelled&project=${created.id}`,
    metadata: { experience_id: created.id },
    customer: { email: 'buyer@example.test' },
  })

  // Starting checkout alone does not unlock publishing. Only the webhook does.
  const locked = await readProject(dodoEnv, user, created.id)
  expect(locked.payment.status).toBe('unpaid')
  expect(
    (await call(dodoEnv, `/api/experiences/${created.id}/publish`, { user, method: 'POST' }))
      .status,
  ).toBe(402)

  const session = await call(dodoEnv, '/api/session', { user })
  expect(((await session.json()) as Session).billing).toBe('dodo')

  // Live keys use the live host.
  const liveHosts: string[] = []
  const liveEngine = createDodoBilling({
    apiKey: 'dodo_live_key',
    productId: PRODUCT_ID,
    webhookSecret: WEBHOOK_SECRET,
    fetchImpl: (async (input: RequestInfo | URL) => {
      liveHosts.push(String(input))
      return new Response(
        JSON.stringify({ session_id: 'cks_live', checkout_url: 'https://checkout.example/live' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as typeof fetch,
  })
  await liveEngine.createCheckout({ purpose: 'project', experienceId: 'x', origin: ORIGIN })
  expect(liveHosts).toEqual(['https://live.dodopayments.com/checkouts'])

  // A failed Dodo call releases the claim so the owner can try again.
  const failingEnv: Env = {
    ...dodoEnv,
    BILLING: createDodoBilling({
      apiKey: DODO_API_KEY,
      productId: PRODUCT_ID,
      webhookSecret: WEBHOOK_SECRET,
      fetchImpl: (async () =>
        new Response('upstream error', { status: 500 })) as unknown as typeof fetch,
    }),
  }
  const failingProject = await createProject(failingEnv, user)
  await makePublishable(failingEnv, user, failingProject.id)
  const failed = await call(failingEnv, `/api/experiences/${failingProject.id}/checkout`, {
    user,
    method: 'POST',
  })
  expect(failed.status).toBe(502)
  expect(await failed.json()).toEqual({
    error: 'Could not start checkout. Please try again.',
  })
  expect((await readProject(dodoEnv, user, failingProject.id)).payment.status).toBe('unpaid')
  const failedRow = await rowFor(failingProject.id)
  expect(failedRow?.checkout_session_id).toBeNull()
})

test('an unpaid project keeps one payable Checkout Session across tabs and creates a new one after it expires', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  let next = 0
  const slowDodo = createDodoBilling({
    apiKey: DODO_API_KEY,
    productId: PRODUCT_ID,
    webhookSecret: WEBHOOK_SECRET,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: typeof input === 'string' ? input : input.toString(), init })
      const id = `cks_pending_${++next}`
      await new Promise((resolve) => setTimeout(resolve, 25))
      return new Response(
        JSON.stringify({
          session_id: id,
          checkout_url: `https://test.checkout.dodopayments.test/session/${id}`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as typeof fetch,
    now: () => NOW_SECONDS * 1000,
  })
  const pendingEnv: Env = { ...env, BILLING: slowDodo }
  const user = 'pending-checkout-user'
  const created = await createProject(pendingEnv, user)
  await makePublishable(pendingEnv, user, created.id)

  // Two tabs press Pay at the same time. Only one checkout session is created.
  const [first, second] = await Promise.all([
    call(pendingEnv, `/api/experiences/${created.id}/checkout`, { user, method: 'POST' }),
    call(pendingEnv, `/api/experiences/${created.id}/checkout`, { user, method: 'POST' }),
  ])
  expect(first.status).toBe(200)
  expect(second.status).toBe(200)
  const firstBody = await first.json()
  const secondBody = await second.json()
  expect(firstBody).toEqual({
    paid: false,
    checkoutUrl: 'https://test.checkout.dodopayments.test/session/cks_pending_1',
  })
  expect(secondBody).toEqual(firstBody)
  expect(calls).toHaveLength(1)

  // A later press, even from another tab, reuses the same pending session.
  const later = await call(pendingEnv, `/api/experiences/${created.id}/checkout`, {
    user,
    method: 'POST',
  })
  expect(later.status).toBe(200)
  expect(await later.json()).toEqual(firstBody)
  expect(calls).toHaveLength(1)
  expect((await readProject(pendingEnv, user, created.id)).payment.status).toBe('unpaid')

  // Once the stored session is old enough to have expired, a new one is allowed.
  await env.DB!.run('UPDATE experiences SET checkout_started_at = ? WHERE id = ?', [
    Date.now() - 24 * 60 * 60 * 1000,
    created.id,
  ])
  const fresh = await call(pendingEnv, `/api/experiences/${created.id}/checkout`, {
    user,
    method: 'POST',
  })
  expect(fresh.status).toBe(200)
  expect(await fresh.json()).toEqual({
    paid: false,
    checkoutUrl: 'https://test.checkout.dodopayments.test/session/cks_pending_2',
  })
  expect(calls).toHaveLength(2)
})

test('signed Dodo webhooks unlock paying projects and reject forgeries', async () => {
  const dodoEnv: Env = { ...env, BILLING: dodoEngine }
  const user = 'dodo-webhook-user'
  const first = await createProject(dodoEnv, user)
  const second = await createProject(dodoEnv, user)
  await makePublishable(dodoEnv, user, first.id)
  await makePublishable(dodoEnv, user, second.id)

  const firstEvent = paymentSucceededEvent({
    experienceId: first.id,
    paymentId: 'pay_first',
    sessionId: 'cks_first',
  })
  const secondEvent = paymentSucceededEvent({
    experienceId: second.id,
    paymentId: 'pay_second',
    sessionId: 'cks_second',
  })

  // Missing, wrong-secret, tampered, stale, and malformed signatures are refused.
  expect((await sendWebhook(dodoEnv, secondEvent, { signature: null })).status).toBe(401)
  expect(
    (
      await sendWebhook(dodoEnv, secondEvent, {
        sign: { secret: `whsec_${btoa('wrong_secret_key_bytes_123456789')}` },
      })
    ).status,
  ).toBe(401)
  const untampered = signDodo(secondEvent)
  expect(
    (
      await sendWebhook(dodoEnv, `${secondEvent} `, {
        id: untampered.id,
        timestamp: untampered.timestamp,
        signature: untampered.signature,
      })
    ).status,
  ).toBe(401)
  expect(
    (
      await sendWebhook(dodoEnv, secondEvent, {
        sign: { timestamp: NOW_SECONDS - 301 },
      })
    ).status,
  ).toBe(401)
  expect((await sendWebhook(dodoEnv, secondEvent, { signature: 'v1,not-base64' })).status).toBe(
    401,
  )
  expect((await sendWebhook(dodoEnv, secondEvent, { signature: 'garbage' })).status).toBe(401)
  expect((await readProject(dodoEnv, user, second.id)).payment.status).toBe('unpaid')

  // A valid signature on a body that is not JSON is a bad request, not a 401.
  expect((await sendWebhook(dodoEnv, 'not json')).status).toBe(400)

  // Valid signature, but none of these unlock a project.
  const failedPayment = JSON.stringify({
    business_id: 'bus_test',
    type: 'payment.failed',
    data: { payment_id: 'pay_failed', metadata: { experience_id: second.id } },
  })
  expect((await sendWebhook(dodoEnv, failedPayment)).status).toBe(200)
  const missingMetadata = paymentSucceededEvent({ paymentId: 'pay_no_meta' })
  expect((await sendWebhook(dodoEnv, missingMetadata)).status).toBe(200)
  expect((await readProject(dodoEnv, user, second.id)).payment.status).toBe('unpaid')

  // The header may hold several signatures; one valid v1 is enough. Other schemes are ignored.
  const signed = signDodo(secondEvent)
  const multiple = `v2,ignored ${signed.signature}`
  const unlockedSecond = await sendWebhook(dodoEnv, secondEvent, { signature: multiple })
  expect(unlockedSecond.status).toBe(200)
  expect(await unlockedSecond.json()).toEqual({ received: true })
  const secondPaid = await readProject(dodoEnv, user, second.id)
  expect(secondPaid.payment.status).toBe('paid')
  expect(secondPaid.payment.paidAt).toBeGreaterThan(0)
  expect((await readProject(dodoEnv, user, first.id)).payment.status).toBe('unpaid')
  const secondRow = await rowFor(second.id)
  expect(secondRow?.payment_id).toBe('pay_second')
  expect(secondRow?.checkout_session_id).toBe('cks_second')

  // A replay is accepted but changes nothing.
  await new Promise((resolve) => setTimeout(resolve, 5))
  const replay = await sendWebhook(dodoEnv, secondEvent)
  expect(replay.status).toBe(200)
  const replayed = await readProject(dodoEnv, user, second.id)
  expect(replayed.payment.paidAt).toBe(secondPaid.payment.paidAt)
  const replayedRow = await rowFor(second.id)
  expect(replayedRow?.payment_id).toBe('pay_second')

  // An event for an unknown project is acknowledged without changing anything.
  const unknown = paymentSucceededEvent({ experienceId: 'missing-project', paymentId: 'pay_x' })
  expect((await sendWebhook(dodoEnv, unknown)).status).toBe(200)
})

test('full refunds and lost disputes revoke publishing access, and a won dispute restores it', async () => {
  const dodoEnv: Env = { ...env, BILLING: dodoEngine }
  const user = 'dodo-revoke-user'
  const refunded = await createProject(dodoEnv, user)
  const disputed = await createProject(dodoEnv, user)
  await makePublishable(dodoEnv, user, refunded.id)
  await makePublishable(dodoEnv, user, disputed.id)

  // Pay and publish both projects.
  expect(
    (
      await sendWebhook(
        dodoEnv,
        paymentSucceededEvent({
          experienceId: refunded.id,
          paymentId: 'pay_refund',
          sessionId: 'cks_refund',
        }),
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await sendWebhook(
        dodoEnv,
        paymentSucceededEvent({
          experienceId: disputed.id,
          paymentId: 'pay_dispute',
          sessionId: 'cks_dispute',
        }),
      )
    ).status,
  ).toBe(200)
  const publishRefunded = await call(dodoEnv, `/api/experiences/${refunded.id}/publish`, {
    user,
    method: 'POST',
  })
  expect(publishRefunded.status).toBe(200)
  const published = ((await publishRefunded.json()) as { experience: Experience }).experience
  expect(published.slug).toBeTruthy()
  expect(
    (await call(dodoEnv, `/api/experiences/${disputed.id}/publish`, { user, method: 'POST' }))
      .status,
  ).toBe(200)
  const liveBefore = await call(dodoEnv, `/api/public/experiences/${published.slug}`)
  expect(liveBefore.status).toBe(200)

  // A partial refund keeps access.
  expect(
    (await sendWebhook(dodoEnv, refundSucceededEvent('pay_refund', { partial: true }))).status,
  ).toBe(200)
  expect((await readProject(dodoEnv, user, refunded.id)).payment.status).toBe('paid')
  expect((await call(dodoEnv, `/api/experiences/${refunded.id}/publish`, { user, method: 'POST' })).status).toBe(200)

  // A full refund revokes access, takes the published project offline, and blocks publishing.
  expect((await sendWebhook(dodoEnv, refundSucceededEvent('pay_refund'))).status).toBe(200)
  const afterRefund = await readProject(dodoEnv, user, refunded.id)
  expect(afterRefund.payment).toEqual({ status: 'unpaid', paidAt: null })
  expect(afterRefund.status).toBe('disabled')
  expect(afterRefund.publicUrl).toBeNull()
  expect(
    (await call(dodoEnv, `/api/experiences/${refunded.id}/publish`, { user, method: 'POST' }))
      .status,
  ).toBe(402)
  expect((await call(dodoEnv, `/api/public/experiences/${published.slug}`)).status).toBe(404)
  const refundedRow = await rowFor(refunded.id)
  expect(refundedRow?.revocation_reason).toBe('refund')

  // Replaying the original payment event does not undo the refund.
  expect(
    (
      await sendWebhook(
        dodoEnv,
        paymentSucceededEvent({ experienceId: refunded.id, paymentId: 'pay_refund' }),
      )
    ).status,
  ).toBe(200)
  expect((await readProject(dodoEnv, user, refunded.id)).payment.status).toBe('unpaid')
  // A won dispute also does not undo a refund.
  expect((await sendWebhook(dodoEnv, disputeEvent('dispute.won', 'pay_refund'))).status).toBe(200)
  expect((await readProject(dodoEnv, user, refunded.id)).payment.status).toBe('unpaid')

  // A refund for a forgotten payment does nothing.
  expect((await sendWebhook(dodoEnv, refundSucceededEvent('pay_unknown'))).status).toBe(200)

  // Opening a dispute revokes access; challenging does not change it.
  expect((await sendWebhook(dodoEnv, disputeEvent('dispute.opened', 'pay_dispute'))).status).toBe(
    200,
  )
  const afterDispute = await readProject(dodoEnv, user, disputed.id)
  expect(afterDispute.payment.status).toBe('unpaid')
  expect(afterDispute.status).toBe('disabled')
  expect(
    (await call(dodoEnv, `/api/experiences/${disputed.id}/publish`, { user, method: 'POST' }))
      .status,
  ).toBe(402)
  expect(
    (await sendWebhook(dodoEnv, disputeEvent('dispute.challenged', 'pay_dispute'))).status,
  ).toBe(200)
  expect((await readProject(dodoEnv, user, disputed.id)).payment.status).toBe('unpaid')

  // A won dispute restores access, and the project can publish again.
  expect((await sendWebhook(dodoEnv, disputeEvent('dispute.won', 'pay_dispute'))).status).toBe(
    200,
  )
  const restored = await readProject(dodoEnv, user, disputed.id)
  expect(restored.payment.status).toBe('paid')
  expect(restored.payment.paidAt).toBeGreaterThan(0)
  expect(
    (await call(dodoEnv, `/api/experiences/${disputed.id}/publish`, { user, method: 'POST' }))
      .status,
  ).toBe(200)

  // A lost dispute revokes access again, and a refund after a dispute still wins.
  expect((await sendWebhook(dodoEnv, disputeEvent('dispute.lost', 'pay_dispute'))).status).toBe(
    200,
  )
  expect((await readProject(dodoEnv, user, disputed.id)).payment.status).toBe('unpaid')
  expect((await sendWebhook(dodoEnv, disputeEvent('dispute.won', 'pay_dispute'))).status).toBe(
    200,
  )
  expect((await readProject(dodoEnv, user, disputed.id)).payment.status).toBe('paid')
  expect((await sendWebhook(dodoEnv, refundSucceededEvent('pay_dispute'))).status).toBe(200)
  expect((await sendWebhook(dodoEnv, disputeEvent('dispute.won', 'pay_dispute'))).status).toBe(
    200,
  )
  expect((await readProject(dodoEnv, user, disputed.id)).payment.status).toBe('unpaid')

  // A revoked project can pay again, publish, and paid checkout stays a no-op.
  dodoCalls.length = 0
  const again = await call(dodoEnv, `/api/experiences/${refunded.id}/checkout`, {
    user,
    method: 'POST',
  })
  expect(again.status).toBe(200)
  expect(dodoCalls).toHaveLength(1)
  expect(
    (
      await sendWebhook(
        dodoEnv,
        paymentSucceededEvent({
          experienceId: refunded.id,
          paymentId: 'pay_refund_second',
          sessionId: 'cks_test_123',
        }),
      )
    ).status,
  ).toBe(200)
  const repaid = await readProject(dodoEnv, user, refunded.id)
  expect(repaid.payment.status).toBe('paid')
  expect(
    (await call(dodoEnv, `/api/experiences/${refunded.id}/publish`, { user, method: 'POST' }))
      .status,
  ).toBe(200)

  dodoCalls.length = 0
  const alreadyPaid = await call(dodoEnv, `/api/experiences/${refunded.id}/checkout`, {
    user,
    method: 'POST',
  })
  expect(alreadyPaid.status).toBe(200)
  const alreadyBody = (await alreadyPaid.json()) as {
    paid: boolean
    checkoutUrl: string | null
    experience: Experience
  }
  expect(alreadyBody.paid).toBe(true)
  expect(alreadyBody.checkoutUrl).toBeNull()
  expect(alreadyBody.experience.payment.status).toBe('paid')
  expect(dodoCalls).toHaveLength(0)

  // A late replay of the first payment does not replace the new payment id,
  // so a refund of the new payment still revokes access.
  expect(
    (
      await sendWebhook(
        dodoEnv,
        paymentSucceededEvent({
          experienceId: refunded.id,
          paymentId: 'pay_refund',
          sessionId: 'cks_refund',
        }),
      )
    ).status,
  ).toBe(200)
  expect((await rowFor(refunded.id))?.payment_id).toBe('pay_refund_second')
  expect((await sendWebhook(dodoEnv, refundSucceededEvent('pay_refund_second'))).status).toBe(200)
  const afterSecondRefund = await readProject(dodoEnv, user, refunded.id)
  expect(afterSecondRefund.payment.status).toBe('unpaid')
  expect(afterSecondRefund.status).toBe('disabled')
  expect(
    (await call(dodoEnv, `/api/experiences/${refunded.id}/publish`, { user, method: 'POST' }))
      .status,
  ).toBe(402)
})

async function readSession(targetEnv: Env, user: string): Promise<Session> {
  const response = await call(targetEnv, '/api/session', { user })
  expect(response.status).toBe(200)
  return (await response.json()) as Session
}

async function publishOk(targetEnv: Env, user: string, id: string): Promise<Experience> {
  const response = await call(targetEnv, `/api/experiences/${id}/publish`, {
    user,
    method: 'POST',
  })
  expect(response.status).toBe(200)
  return ((await response.json()) as { experience: Experience }).experience
}

test('prepaid pass ledger computes stacking, expiry, and unused days from fixed rows', () => {
  const day = DAY_MS
  const first = { id: 'a', days: 30, grantedAt: 0, createdAt: 0 }
  const second = { id: 'b', days: 30, grantedAt: 10 * day, createdAt: 1 }
  expect(passExpiresAt([first, second], [])).toBe(60 * day)
  expect(passUnusedDays([first, second], [], 'a', 15 * day)).toBe(15)
  expect(passUnusedDays([first, second], [], 'b', 15 * day)).toBe(30)
  expect(passUnusedDays([first, second], [], 'b', 35 * day)).toBe(25)

  const afterRefund = [{ creditId: 'a', days: 15 }]
  expect(passExpiresAt([first, second], afterRefund)).toBe(45 * day)
  expect(passStateAt([first, second], afterRefund, 45 * day)).toEqual({
    active: false,
    expiresAt: 45 * day,
  })
  expect(passStateAt([first, second], afterRefund, 45 * day - 1).active).toBe(true)
  expect(passUnusedDays([first, second], afterRefund, 'b', 15 * day)).toBe(30)
  expect(passUnusedDays([first, second], afterRefund, 'b', 20 * day)).toBe(25)

  // A gap after lapse starts the next credit at its own confirmation time.
  const lapsed = { id: 'c', days: 30, grantedAt: 70 * day, createdAt: 2 }
  expect(passExpiresAt([first, second, lapsed], [])).toBe(100 * day)

  // A credit with 0 remaining days is skipped, not used as a cursor.
  expect(passExpiresAt([first, second], [{ creditId: 'a', days: 30 }])).toBe(40 * day)
})

test('pass checkout creates one-time Dodo checkouts for fixed packages, reuses pending checkout, and test mode grants time', async () => {
  const dodoEnv: Env = { ...env, BILLING: dodoEngine }
  const user = 'pass-checkout-user'
  const created = await createProject(dodoEnv, user, 'owner@example.test')
  await makePublishable(dodoEnv, user, created.id)

  expect(
    (await call(dodoEnv, '/api/billing/pass/checkout', { method: 'POST', body: { package: '1m' } }))
      .status,
  ).toBe(401)
  expect(
    (
      await call(dodoEnv, '/api/billing/pass/checkout', {
        user,
        method: 'POST',
        origin: 'https://foreign.example',
        body: { package: '1m' },
      })
    ).status,
  ).toBe(403)
  expect(
    (await call(dodoEnv, '/api/billing/pass/checkout', { user, method: 'POST', body: { package: 'nope' } }))
      .status,
  ).toBe(400)
  expect(
    (await call(dodoEnv, '/api/billing/subscription/checkout', { user, method: 'POST', body: {} }))
      .status,
  ).toBe(404)

  dodoCalls.length = 0
  const started = await call(dodoEnv, '/api/billing/pass/checkout', {
    user,
    email: 'owner@example.test',
    method: 'POST',
    body: { package: '1m' },
  })
  expect(started.status).toBe(200)
  const startedBody = (await started.json()) as { pass: Session['pass']; checkoutUrl: string | null }
  expect(startedBody).toEqual({
    pass: { active: false, expiresAt: null },
    checkoutUrl: 'https://test.checkout.dodopayments.test/session/cks_test_123',
  })
  expect(dodoCalls).toHaveLength(1)
  expect(JSON.parse(String(dodoCalls[0]!.init?.body))).toEqual({
    product_cart: [{ product_id: PASS_PRODUCTS['1m'], quantity: 1 }],
    return_url: `${ORIGIN}/?checkout=success&pass=1`,
    cancel_url: `${ORIGIN}/?checkout=cancelled&pass=1`,
    metadata: { owner_sub: user, pass_package: '1m' },
    customer: { email: 'owner@example.test' },
  })

  const reused = await call(dodoEnv, '/api/billing/pass/checkout', {
    user,
    method: 'POST',
    body: { package: '1m' },
  })
  expect(reused.status).toBe(200)
  expect(await reused.json()).toEqual(startedBody)
  expect(dodoCalls).toHaveLength(1)

  // Starting checkout does not grant time. Only the signed webhook does.
  expect((await readSession(dodoEnv, user)).pass).toEqual({ active: false, expiresAt: null })
  expect(
    (await call(dodoEnv, `/api/experiences/${created.id}/publish`, { user, method: 'POST' })).status,
  ).toBe(402)

  // A different package starts a new checkout for its own Dodo product.
  const otherPackage = await call(dodoEnv, '/api/billing/pass/checkout', {
    user,
    method: 'POST',
    body: { package: '3m' },
  })
  expect(otherPackage.status).toBe(200)
  expect(dodoCalls).toHaveLength(2)
  expect(JSON.parse(String(dodoCalls[1]!.init?.body))).toMatchObject({
    product_cart: [{ product_id: PASS_PRODUCTS['3m'], quantity: 1 }],
    metadata: { owner_sub: user, pass_package: '3m' },
  })

  // Local test mode grants the package at once, with no redirect or charge.
  const localEnv: Env = { ...env, BILLING: testBilling }
  const localUser = 'pass-test-mode-user'
  const localProject = await createProject(localEnv, localUser)
  await makePublishable(localEnv, localUser, localProject.id)
  const before = Date.now()
  const local = await call(localEnv, '/api/billing/pass/checkout', {
    user: localUser,
    method: 'POST',
    body: { package: '1m' },
  })
  expect(local.status).toBe(200)
  const localBody = (await local.json()) as { pass: Session['pass']; checkoutUrl: string | null }
  expect(localBody.checkoutUrl).toBeNull()
  expect(localBody.pass.active).toBe(true)
  expect(localBody.pass.expiresAt).toBeGreaterThanOrEqual(before + 30 * DAY_MS)
  expect(localBody.pass.expiresAt).toBeLessThanOrEqual(Date.now() + 30 * DAY_MS)
  expect((await readSession(localEnv, localUser)).pass.active).toBe(true)
  expect((await publishOk(localEnv, localUser, localProject.id)).status).toBe('published')

  // A provider without all pass product ids refuses pass checkout.
  const noPassEnv: Env = {
    ...env,
    BILLING: createDodoBilling({
      apiKey: DODO_API_KEY,
      productId: PRODUCT_ID,
      webhookSecret: WEBHOOK_SECRET,
    }),
  }
  expect(
    (
      await call(noPassEnv, '/api/billing/pass/checkout', {
        user,
        method: 'POST',
        body: { package: '1m' },
      })
    ).status,
  ).toBe(503)
})

test('pass payments grant the chosen package only with the right product and amount', async () => {
  const dodoEnv: Env = { ...env, BILLING: dodoEngine }
  const user = 'pass-grant-user'
  const first = await createProject(dodoEnv, user)
  const second = await createProject(dodoEnv, user)
  await makePublishable(dodoEnv, user, first.id)
  await makePublishable(dodoEnv, user, second.id)
  const base = Date.now()

  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: user,
          packageKey: '1m',
          paymentId: 'pay_bad_amount',
          eventAt: base,
          amount: 100,
        }),
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: user,
          packageKey: '1m',
          paymentId: 'pay_bad_product',
          eventAt: base,
          productId: 'pdt_wrong',
        }),
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({ packageKey: '1m', paymentId: 'pay_no_owner', eventAt: base }),
      )
    ).status,
  ).toBe(200)
  expect((await readSession(dodoEnv, user)).pass).toEqual({ active: false, expiresAt: null })

  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: user,
          packageKey: '1m',
          paymentId: 'pay_pass_1m',
          eventAt: base,
          sessionId: 'cks_pass_1m',
        }),
      )
    ).status,
  ).toBe(200)
  const session = await readSession(dodoEnv, user)
  expect(session.pass.active).toBe(true)
  expect(session.pass.expiresAt).toBe(base + 30 * DAY_MS)
  const firstPublished = await publishOk(dodoEnv, user, first.id)
  const secondPublished = await publishOk(dodoEnv, user, second.id)
  expect(firstPublished.payment.status).toBe('unpaid')
  expect((await rowFor(first.id))?.pass_published).toBe(1)
  expect((await call(dodoEnv, `/api/public/experiences/${firstPublished.slug}`)).status).toBe(200)
  expect(
    (await call(dodoEnv, `/api/public/experiences/${secondPublished.slug}/target.jpg`)).status,
  ).toBe(200)

  for (const packageKey of ['3m', '12m'] as const) {
    const otherUser = `pass-${packageKey}-user`
    const at = Date.now()
    const selected = PASS_PACKAGES.find((pkg) => pkg.key === packageKey)!
    expect(
      (
        await sendWebhook(
          dodoEnv,
          passPaymentEvent({
            ownerId: otherUser,
            packageKey,
            paymentId: `pay_${packageKey}`,
            eventAt: at,
          }),
        )
      ).status,
    ).toBe(200)
    expect((await readSession(dodoEnv, otherUser)).pass.expiresAt).toBe(
      at + selected.days * DAY_MS,
    )
  }

  const phpUser = 'pass-php-user'
  const phpAt = Date.now()
  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: phpUser,
          packageKey: '1m',
          paymentId: 'pay_php',
          eventAt: phpAt,
          amount: 69_900,
          currency: 'PHP',
        }),
      )
    ).status,
  ).toBe(200)
  expect((await readSession(dodoEnv, phpUser)).pass.expiresAt).toBe(phpAt + 30 * DAY_MS)

  // The one-time project purchase stays a permanent unlock for that project only.
  const buyer = 'pass-one-time-buyer'
  const paidProject = await createProject(dodoEnv, buyer, 'buyer@example.test')
  await makePublishable(dodoEnv, buyer, paidProject.id)
  dodoCalls.length = 0
  const projectCheckout = await call(dodoEnv, `/api/experiences/${paidProject.id}/checkout`, {
    user: buyer,
    email: 'buyer@example.test',
    method: 'POST',
  })
  expect(projectCheckout.status).toBe(200)
  expect(JSON.parse(String(dodoCalls[0]!.init?.body))).toMatchObject({
    product_cart: [{ product_id: PRODUCT_ID, quantity: 1 }],
    metadata: { experience_id: paidProject.id },
  })
  expect(
    (
      await sendWebhook(
        dodoEnv,
        paymentSucceededEvent({
          experienceId: paidProject.id,
          paymentId: 'pay_project_forever',
          sessionId: 'cks_project_forever',
        }),
      )
    ).status,
  ).toBe(200)
  expect((await publishOk(dodoEnv, buyer, paidProject.id)).status).toBe('published')
  expect((await rowFor(paidProject.id))?.pass_published).toBe(0)
})

test('pass packages stack on an active pass and start at confirmation after a lapse', async () => {
  const dodoEnv: Env = { ...env, BILLING: dodoEngine }
  const user = 'pass-stack-user'
  const project = await createProject(dodoEnv, user)
  await makePublishable(dodoEnv, user, project.id)
  const now = Date.now()
  const firstAt = now - 10 * DAY_MS
  const secondAt = firstAt + 5 * DAY_MS

  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: user,
          packageKey: '1m',
          paymentId: 'pay_stack_1',
          eventAt: firstAt,
        }),
      )
    ).status,
  ).toBe(200)
  expect((await readSession(dodoEnv, user)).pass.expiresAt).toBe(firstAt + 30 * DAY_MS)
  expect((await publishOk(dodoEnv, user, project.id)).status).toBe('published')

  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: user,
          packageKey: '3m',
          paymentId: 'pay_stack_2',
          eventAt: secondAt,
        }),
      )
    ).status,
  ).toBe(200)
  const stacked = await readSession(dodoEnv, user)
  expect(stacked.pass.active).toBe(true)
  expect(stacked.pass.expiresAt).toBe(firstAt + 30 * DAY_MS + 90 * DAY_MS)

  const lapseUser = 'pass-lapse-start-user'
  const oldAt = now - 40 * DAY_MS
  const newAt = now - 1 * DAY_MS
  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: lapseUser,
          packageKey: '1m',
          paymentId: 'pay_lapse_old',
          eventAt: oldAt,
        }),
      )
    ).status,
  ).toBe(200)
  expect((await readSession(dodoEnv, lapseUser)).pass.active).toBe(false)
  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: lapseUser,
          packageKey: '1m',
          paymentId: 'pay_lapse_new',
          eventAt: newAt,
        }),
      )
    ).status,
  ).toBe(200)
  const lapseSession = await readSession(dodoEnv, lapseUser)
  expect(lapseSession.pass.active).toBe(true)
  expect(lapseSession.pass.expiresAt).toBe(newAt + 30 * DAY_MS)
})

test('pass expiry from time alone suspends pass projects, and a new pass restores only those', async () => {
  const dodoEnv: Env = { ...env, BILLING: dodoEngine }
  const user = 'pass-expiry-user'
  const passProject = await createProject(dodoEnv, user)
  const ownerOff = await createProject(dodoEnv, user)
  const paidProject = await createProject(dodoEnv, user)
  for (const project of [passProject, ownerOff, paidProject]) {
    await makePublishable(dodoEnv, user, project.id)
  }

  const now = Date.now()
  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: user,
          packageKey: '1m',
          paymentId: 'pay_expiry_live',
          eventAt: now - DAY_MS,
        }),
      )
    ).status,
  ).toBe(200)
  const passPublished = await publishOk(dodoEnv, user, passProject.id)
  await publishOk(dodoEnv, user, ownerOff.id)
  expect(
    (
      await call(dodoEnv, `/api/experiences/${ownerOff.id}/disable`, {
        user,
        method: 'POST',
      })
    ).status,
  ).toBe(200)

  expect(
    (
      await call(dodoEnv, `/api/experiences/${paidProject.id}/checkout`, {
        user,
        method: 'POST',
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await sendWebhook(
        dodoEnv,
        paymentSucceededEvent({
          experienceId: paidProject.id,
          paymentId: 'pay_expiry_paid',
          sessionId: 'cks_expiry_paid',
        }),
      )
    ).status,
  ).toBe(200)
  const paidPublished = await publishOk(dodoEnv, user, paidProject.id)

  // Move the credit back in time to simulate the expiry moment passing.
  await env.DB!.run('UPDATE pass_credits SET granted_at = ? WHERE payment_id = ?', [
    now - 31 * DAY_MS,
    'pay_expiry_live',
  ])
  expect((await call(dodoEnv, `/api/public/experiences/${passPublished.slug}`)).status).toBe(404)
  expect(
    (await call(dodoEnv, `/api/public/experiences/${passPublished.slug}/target.jpg`)).status,
  ).toBe(404)
  const expired = await readSession(dodoEnv, user)
  expect(expired.pass.active).toBe(false)
  const passRow = await rowFor(passProject.id)
  expect(passRow?.status).toBe('disabled')
  expect(passRow?.suspended_for_billing).toBe(1)
  expect(passRow?.pass_published).toBe(1)
  const offRow = await rowFor(ownerOff.id)
  expect(offRow?.status).toBe('disabled')
  expect(offRow?.suspended_for_billing).toBe(0)
  const paidRow = await rowFor(paidProject.id)
  expect(paidRow?.status).toBe('published')
  expect(paidRow?.suspended_for_billing).toBe(0)
  expect((await call(dodoEnv, `/api/public/experiences/${paidPublished.slug}`)).status).toBe(200)

  const locked = await createProject(dodoEnv, user)
  await makePublishable(dodoEnv, user, locked.id)
  expect(
    (await call(dodoEnv, `/api/experiences/${locked.id}/publish`, { user, method: 'POST' })).status,
  ).toBe(402)

  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: user,
          packageKey: '1m',
          paymentId: 'pay_expiry_restart',
          eventAt: Date.now(),
        }),
      )
    ).status,
  ).toBe(200)
  const restarted = await readSession(dodoEnv, user)
  expect(restarted.pass.active).toBe(true)
  expect((await rowFor(passProject.id))?.status).toBe('published')
  expect((await rowFor(passProject.id))?.suspended_for_billing).toBe(0)
  expect((await rowFor(ownerOff.id))?.status).toBe('disabled')
  expect((await rowFor(ownerOff.id))?.suspended_for_billing).toBe(0)
  expect((await rowFor(paidProject.id))?.status).toBe('published')
  expect((await call(dodoEnv, `/api/public/experiences/${passPublished.slug}`)).status).toBe(200)
  expect((await call(dodoEnv, `/api/public/experiences/${paidPublished.slug}`)).status).toBe(200)
})

test('pass refunds remove only unused days and disputes restore removed days at the tail', async () => {
  const dodoEnv: Env = { ...env, BILLING: dodoEngine }
  const user = 'pass-refund-user'
  const project = await createProject(dodoEnv, user)
  await makePublishable(dodoEnv, user, project.id)
  const now = Date.now()
  const firstAt = now - 15 * DAY_MS
  const secondAt = now - 5 * DAY_MS

  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: user,
          packageKey: '1m',
          paymentId: 'pay_ref_1',
          eventAt: firstAt,
        }),
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: user,
          packageKey: '1m',
          paymentId: 'pay_ref_2',
          eventAt: secondAt,
        }),
      )
    ).status,
  ).toBe(200)
  expect((await readSession(dodoEnv, user)).pass.expiresAt).toBe(firstAt + 60 * DAY_MS)
  const published = await publishOk(dodoEnv, user, project.id)

  // Refunding the first package takes its 15 unused days, not its used days.
  expect(
    (await sendWebhook(dodoEnv, refundSucceededEvent('pay_ref_1', { partial: true, eventAt: now })))
      .status,
  ).toBe(200)
  const afterPartial = await readSession(dodoEnv, user)
  expect(afterPartial.pass.active).toBe(true)
  expect(afterPartial.pass.expiresAt).toBe(now + 30 * DAY_MS)
  const firstCredit = await env.DB!.first<{ days: number; granted_at: number }>(
    'SELECT days, granted_at FROM pass_credits WHERE payment_id = ?',
    ['pay_ref_1'],
  )
  expect(firstCredit).toEqual({ days: 30, granted_at: firstAt })
  expect(
    await env.DB!.all<{ days: number }>('SELECT days FROM pass_removals WHERE payment_id = ?', [
      'pay_ref_1',
    ]),
  ).toEqual([{ days: 15 }])

  // A repeated refund on the same payment does not subtract days twice.
  expect(
    (await sendWebhook(dodoEnv, refundSucceededEvent('pay_ref_1', { eventAt: now + 1 }))).status,
  ).toBe(200)
  expect((await readSession(dodoEnv, user)).pass.expiresAt).toBe(now + 30 * DAY_MS)
  expect(
    (await env.DB!.all('SELECT id FROM pass_removals WHERE payment_id = ?', ['pay_ref_1'])).length,
  ).toBe(1)

  // Refunding the second package removes its full unused 30 days and ends the pass.
  expect((await sendWebhook(dodoEnv, refundSucceededEvent('pay_ref_2', { eventAt: now }))).status).toBe(
    200,
  )
  const afterSecond = await readSession(dodoEnv, user)
  expect(afterSecond.pass.active).toBe(false)
  expect(afterSecond.pass.expiresAt).toBe(now)
  expect((await rowFor(project.id))?.status).toBe('disabled')
  expect((await rowFor(project.id))?.suspended_for_billing).toBe(1)
  expect((await call(dodoEnv, `/api/public/experiences/${published.slug}`)).status).toBe(404)

  // A fully used pass records 0 removal days and keeps its expiry.
  const usedUser = 'pass-used-refund-user'
  const usedAt = now - 31 * DAY_MS
  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: usedUser,
          packageKey: '1m',
          paymentId: 'pay_used',
          eventAt: usedAt,
        }),
      )
    ).status,
  ).toBe(200)
  expect((await readSession(dodoEnv, usedUser)).pass.active).toBe(false)
  expect((await sendWebhook(dodoEnv, refundSucceededEvent('pay_used', { eventAt: now }))).status).toBe(
    200,
  )
  expect((await readSession(dodoEnv, usedUser)).pass.expiresAt).toBe(usedAt + 30 * DAY_MS)
  const usedRemoval = await env.DB!.first<{ days: number }>(
    'SELECT days FROM pass_removals WHERE payment_id = ?',
    ['pay_used'],
  )
  expect(usedRemoval?.days).toBe(0)

  // Disputes remove unused days; a won dispute adds them back at the tail.
  const dispUser = 'pass-dispute-user'
  const dispProject = await createProject(dodoEnv, dispUser)
  await makePublishable(dodoEnv, dispUser, dispProject.id)
  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: dispUser,
          packageKey: '1m',
          paymentId: 'pay_disp',
          eventAt: now - 10 * DAY_MS,
        }),
      )
    ).status,
  ).toBe(200)
  await publishOk(dodoEnv, dispUser, dispProject.id)

  expect(
    (await sendWebhook(dodoEnv, disputeEvent('dispute.opened', 'pay_disp', 'disp_1', now))).status,
  ).toBe(200)
  const opened = await readSession(dodoEnv, dispUser)
  expect(opened.pass.active).toBe(false)
  expect(opened.pass.expiresAt).toBe(now)
  expect((await rowFor(dispProject.id))?.status).toBe('disabled')

  // Losing after opened does not remove days twice.
  expect(
    (await sendWebhook(dodoEnv, disputeEvent('dispute.lost', 'pay_disp', 'disp_1', now + 1))).status,
  ).toBe(200)
  expect(
    (await env.DB!.all('SELECT id FROM pass_removals WHERE payment_id = ?', ['pay_disp'])).length,
  ).toBe(1)

  expect(
    (await sendWebhook(dodoEnv, disputeEvent('dispute.won', 'pay_disp', 'disp_1', now))).status,
  ).toBe(200)
  const won = await readSession(dodoEnv, dispUser)
  expect(won.pass.active).toBe(true)
  expect(won.pass.expiresAt).toBe(now + 20 * DAY_MS)
  expect((await rowFor(dispProject.id))?.status).toBe('published')
  expect(
    (await env.DB!.all('SELECT id FROM pass_credits WHERE payment_id = ?', ['pay_disp'])).length,
  ).toBe(2)

  // Replaying the dispute win does not add a second restored credit.
  expect(
    (await sendWebhook(dodoEnv, disputeEvent('dispute.won', 'pay_disp', 'disp_1', now))).status,
  ).toBe(200)
  expect((await readSession(dodoEnv, dispUser)).pass.expiresAt).toBe(now + 20 * DAY_MS)
  expect(
    (await env.DB!.all('SELECT id FROM pass_credits WHERE payment_id = ?', ['pay_disp'])).length,
  ).toBe(2)

  // A refund after a won dispute removes unused days from the restored credit too.
  expect((await sendWebhook(dodoEnv, refundSucceededEvent('pay_disp', { eventAt: now }))).status).toBe(
    200,
  )
  const refundedAfterWin = await readSession(dodoEnv, dispUser)
  expect(refundedAfterWin.pass.active).toBe(false)
  expect(refundedAfterWin.pass.expiresAt).toBe(now)
  expect(
    (await env.DB!.all('SELECT id FROM pass_removals WHERE payment_id = ?', ['pay_disp'])).length,
  ).toBe(3)

  // A refunded payment gets no restore from a later won dispute.
  const blockedUser = 'pass-dispute-refund-user'
  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: blockedUser,
          packageKey: '1m',
          paymentId: 'pay_blocked',
          eventAt: now - DAY_MS,
        }),
      )
    ).status,
  ).toBe(200)
  expect(
    (await sendWebhook(dodoEnv, disputeEvent('dispute.opened', 'pay_blocked', 'disp_blocked', now)))
      .status,
  ).toBe(200)
  expect(
    (await sendWebhook(dodoEnv, refundSucceededEvent('pay_blocked', { eventAt: now }))).status,
  ).toBe(200)
  expect(
    (await sendWebhook(dodoEnv, disputeEvent('dispute.won', 'pay_blocked', 'disp_blocked', now)))
      .status,
  ).toBe(200)
  expect((await readSession(dodoEnv, blockedUser)).pass.active).toBe(false)
  expect(
    (await env.DB!.all('SELECT id FROM pass_credits WHERE payment_id = ?', ['pay_blocked'])).length,
  ).toBe(1)
})

test('pass webhooks are idempotent and a late payment replay cannot revive a refunded pass', async () => {
  const dodoEnv: Env = { ...env, BILLING: dodoEngine }
  const user = 'pass-replay-user'
  const now = Date.now()
  const at = now - 2 * DAY_MS
  const purchase = passPaymentEvent({
    ownerId: user,
    packageKey: '1m',
    paymentId: 'pay_replay',
    eventAt: at,
    sessionId: 'cks_replay',
  })

  expect((await sendWebhook(dodoEnv, purchase)).status).toBe(200)
  expect((await readSession(dodoEnv, user)).pass.expiresAt).toBe(at + 30 * DAY_MS)
  expect((await sendWebhook(dodoEnv, purchase)).status).toBe(200)
  expect(
    (await env.DB!.all('SELECT id FROM pass_credits WHERE payment_id = ?', ['pay_replay'])).length,
  ).toBe(1)

  // The same payment id with another metadata owner does not grant the other user.
  const other = 'pass-replay-other'
  expect(
    (
      await sendWebhook(
        dodoEnv,
        passPaymentEvent({
          ownerId: other,
          packageKey: '1m',
          paymentId: 'pay_replay',
          eventAt: at,
        }),
      )
    ).status,
  ).toBe(200)
  expect((await readSession(dodoEnv, other)).pass).toEqual({ active: false, expiresAt: null })
  expect(
    (await env.DB!.all('SELECT id FROM pass_credits WHERE payment_id = ?', ['pay_replay'])).length,
  ).toBe(1)

  expect((await sendWebhook(dodoEnv, refundSucceededEvent('pay_replay', { eventAt: now }))).status).toBe(
    200,
  )
  const refunded = await readSession(dodoEnv, user)
  expect(refunded.pass.active).toBe(false)
  expect(refunded.pass.expiresAt).toBe(now)

  expect(
    (await sendWebhook(dodoEnv, refundSucceededEvent('pay_replay', { eventAt: now + 1000 }))).status,
  ).toBe(200)
  expect((await readSession(dodoEnv, user)).pass.expiresAt).toBe(now)

  // A late replay of the original payment cannot revive the refunded pass.
  expect((await sendWebhook(dodoEnv, purchase)).status).toBe(200)
  const afterReplay = await readSession(dodoEnv, user)
  expect(afterReplay.pass.active).toBe(false)
  expect(afterReplay.pass.expiresAt).toBe(now)
  expect(
    (await env.DB!.all('SELECT id FROM pass_credits WHERE payment_id = ?', ['pay_replay'])).length,
  ).toBe(1)

  // A payment with only owner metadata is not a pass purchase.
  expect(
    (
      await sendWebhook(
        dodoEnv,
        paymentSucceededEvent({
          paymentId: 'pay_owner_only',
          sessionId: null,
          metadata: { owner_sub: user },
        }),
      )
    ).status,
  ).toBe(200)
  expect(
    (await env.DB!.all('SELECT id FROM pass_credits WHERE payment_id = ?', ['pay_owner_only'])).length,
  ).toBe(0)
})

test('existing published rows are grandfathered as paid when the schema is ensured', async () => {
  await ensureSchema(env.DB!)
  // A draft stays unpaid; a row with a public slug is already live and keeps access.
  const now = Date.now()
  const draftId = crypto.randomUUID()
  const liveId = crypto.randomUUID()
  const passId = crypto.randomUUID()
  await env.DB!.run(
    "INSERT INTO experiences (id, owner_sub, title, status, slug, payment_status, created_at, updated_at) VALUES (?, 'legacy', 'Legacy draft', 'draft', NULL, 'unpaid', ?, ?)",
    [draftId, now, now],
  )
  await env.DB!.run(
    "INSERT INTO experiences (id, owner_sub, title, status, slug, payment_status, created_at, updated_at) VALUES (?, 'legacy', 'Legacy live', 'published', 'legacy-live-slug', 'unpaid', ?, ?)",
    [liveId, now, now],
  )
  // A pass-published project is unpaid but must never become a permanent
  // purchase when the grandfathering update runs on a cold adapter.
  await env.DB!.run(
    "INSERT INTO experiences (id, owner_sub, title, status, slug, payment_status, pass_published, created_at, updated_at) VALUES (?, 'legacy', 'Pass live', 'published', 'pass-live-slug', 'unpaid', 1, ?, ?)",
    [passId, now, now],
  )
  // Force the same first-run migration that a cold adapter runs.
  const rawDb = await runtime.getD1Database('DB')
  await ensureSchema(d1Database(rawDb as unknown as D1Database))
  const rows = await env.DB!.all<{ id: string; payment_status: string; paid_at: number | null }>(
    'SELECT id, payment_status, paid_at FROM experiences WHERE id IN (?, ?, ?) ORDER BY id',
    [draftId, liveId, passId],
  )
  const byId = new Map(rows.map((row) => [row.id, row]))
  expect(byId.get(draftId)?.payment_status).toBe('unpaid')
  expect(byId.get(draftId)?.paid_at).toBeNull()
  expect(byId.get(liveId)?.payment_status).toBe('paid')
  expect(byId.get(liveId)?.paid_at).toBe(now)
  expect(byId.get(passId)?.payment_status).toBe('unpaid')
  expect(byId.get(passId)?.paid_at).toBeNull()
})
