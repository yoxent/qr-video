import { passPackageFor, type PassPackageKey } from '../shared/pass'
import type { BillingMode } from '../shared/types'
import { isLocalPreview, type Env } from './auth'

export type BillingCheckoutInput =
  | {
      purpose: 'project'
      experienceId: string
      ownerEmail?: string
      origin: string
    }
  | {
      purpose: 'pass'
      ownerId: string
      packageKey: PassPackageKey
      ownerEmail?: string
      origin: string
    }

export type BillingCheckout = {
  id: string
  /** Hosted checkout URL. Null means the test provider grants at once. */
  url: string | null
}

export type BillingEvent =
  | { kind: 'paid'; experienceId: string; paymentId: string; sessionId: string | null }
  | {
      kind: 'pass_paid'
      provider: 'dodo' | 'test'
      ownerId: string
      packageKey: PassPackageKey
      paymentId: string
      sessionId: string | null
      eventAt: number
    }
  | {
      kind: 'revoked'
      paymentId: string
      reason: 'refund' | 'dispute'
      partial: boolean
      disputeId: string | null
      eventAt: number
    }
  | { kind: 'restored'; paymentId: string; disputeId: string; eventAt: number }

export type BillingWebhookHeaders = {
  id: string | null
  timestamp: string | null
  signature: string | null
}

export type BillingWebhookResult =
  | { ok: true; event: BillingEvent | null }
  | { ok: false; error: 'invalid_signature' | 'invalid_payload' }

/** Payment seam. Dodo Payments runs from the server keys; test runs locally. */
export type BillingEngine = {
  mode: Exclude<BillingMode, 'off'>
  /** True when every prepaid pass package has a Dodo product. */
  passes: boolean
  createCheckout(input: BillingCheckoutInput): Promise<BillingCheckout>
  verifyWebhook(rawBody: string, headers: BillingWebhookHeaders): Promise<BillingWebhookResult>
}

const DODO_TEST_API = 'https://test.dodopayments.com'
const DODO_LIVE_API = 'https://live.dodopayments.com'
const SIGNATURE_TOLERANCE_SECONDS = 300

export const testBilling: BillingEngine = {
  mode: 'test',
  passes: true,
  async createCheckout() {
    return { id: `test_pay_${crypto.randomUUID()}`, url: null }
  },
  async verifyWebhook() {
    return { ok: true, event: null }
  },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function sessionIdFrom(data: Record<string, unknown>): string | null {
  return typeof data.checkout_session_id === 'string' && data.checkout_session_id
    ? data.checkout_session_id
    : null
}

function parseDateMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Dodo sends ISO strings. Accept numbers so tests and future payloads work.
    return value < 100_000_000_000 ? value * 1000 : value
  }
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function base64ToBytes(value: string): Uint8Array | null {
  try {
    const binary = atob(value)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return null
  }
}

function safeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

async function hmacSha256(keyBytes: Uint8Array, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message))
  return new Uint8Array(signature)
}

// Standard Webhooks secrets are "whsec_" plus base64-encoded key bytes.
function webhookKeyBytes(secret: string): Uint8Array | null {
  const trimmed = secret.trim()
  const encoded = trimmed.startsWith('whsec_') ? trimmed.slice('whsec_'.length) : trimmed
  if (!encoded) return null
  return base64ToBytes(encoded)
}

function signatureCandidates(header: string): Uint8Array[] {
  const found: Uint8Array[] = []
  for (const part of header.split(' ')) {
    const index = part.indexOf(',')
    if (index < 1) continue
    if (part.slice(0, index).trim() !== 'v1') continue
    const bytes = base64ToBytes(part.slice(index + 1).trim())
    if (bytes) found.push(bytes)
  }
  return found
}

const DISPUTE_REVOKE_EVENTS = new Set([
  'dispute.opened',
  'dispute.accepted',
  'dispute.expired',
  'dispute.lost',
])
const DISPUTE_RESTORE_EVENTS = new Set(['dispute.won', 'dispute.cancelled'])

type PassProducts = Partial<Record<PassPackageKey, string | null>>

function passPaymentEvent(
  data: Record<string, unknown>,
  metadata: Record<string, unknown>,
  paymentId: string,
  eventAt: number,
  passProducts: PassProducts,
): BillingEvent | null {
  const pkg = passPackageFor(metadata.pass_package)
  const ownerId =
    typeof metadata.owner_sub === 'string' && metadata.owner_sub ? metadata.owner_sub : null
  if (!pkg || !ownerId) return null
  const expectedProductId = passProducts[pkg.key]
  if (!expectedProductId) return null
  const cart = Array.isArray(data.product_cart) ? data.product_cart : []
  if (cart.length !== 1) return null
  const item = cart[0]
  if (
    !isRecord(item) ||
    item.product_id !== expectedProductId ||
    item.quantity !== 1
  ) {
    return null
  }
  const currency = typeof data.currency === 'string' ? data.currency.toUpperCase() : ''
  const expectedAmount =
    currency === 'USD'
      ? pkg.priceUsd * 100
      : currency === 'PHP'
        ? pkg.pricePhp * 100
        : null
  if (
    expectedAmount === null ||
    typeof data.total_amount !== 'number' ||
    !Number.isFinite(data.total_amount) ||
    data.total_amount < expectedAmount
  ) {
    return null
  }
  const sessionId = sessionIdFrom(data)
  return {
    kind: 'pass_paid',
    provider: 'dodo',
    ownerId,
    packageKey: pkg.key,
    paymentId,
    sessionId,
    eventAt,
  }
}

function dodoEventFrom(
  payload: unknown,
  nowMs: number,
  passProducts: PassProducts,
): BillingEvent | null {
  if (!isRecord(payload) || typeof payload.type !== 'string') return null
  const data = payload.data
  if (!isRecord(data)) return null
  const paymentId = typeof data.payment_id === 'string' && data.payment_id ? data.payment_id : null
  const eventAt = parseDateMs(payload.timestamp) ?? nowMs
  const metadata = isRecord(data.metadata) ? data.metadata : {}

  if (payload.type === 'payment.succeeded') {
    if (!paymentId) return null
    if (metadata.pass_package !== undefined) {
      return passPaymentEvent(data, metadata, paymentId, eventAt, passProducts)
    }
    const experienceId =
      typeof metadata.experience_id === 'string' && metadata.experience_id
        ? metadata.experience_id
        : null
    if (!experienceId) return null
    return { kind: 'paid', experienceId, paymentId, sessionId: sessionIdFrom(data) }
  }

  if (payload.type === 'refund.succeeded') {
    if (!paymentId) return null
    if (data.status !== undefined && data.status !== 'succeeded') return null
    return {
      kind: 'revoked',
      paymentId,
      reason: 'refund',
      partial: data.is_partial === true,
      disputeId: null,
      eventAt,
    }
  }

  if (DISPUTE_REVOKE_EVENTS.has(payload.type)) {
    if (!paymentId) return null
    const disputeId =
      typeof data.dispute_id === 'string' && data.dispute_id ? data.dispute_id : paymentId
    return {
      kind: 'revoked',
      paymentId,
      reason: 'dispute',
      partial: false,
      disputeId,
      eventAt,
    }
  }
  if (DISPUTE_RESTORE_EVENTS.has(payload.type)) {
    if (!paymentId) return null
    const disputeId =
      typeof data.dispute_id === 'string' && data.dispute_id ? data.dispute_id : paymentId
    return { kind: 'restored', paymentId, disputeId, eventAt }
  }

  return null
}

export function createDodoBilling(options: {
  apiKey: string
  productId: string
  passProductIds?: PassProducts
  webhookSecret: string
  apiBaseUrl?: string
  fetchImpl?: typeof fetch
  now?: () => number
}): BillingEngine {
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? Date.now
  const passProducts: PassProducts = {
    '1m': options.passProductIds?.['1m']?.trim() || null,
    '3m': options.passProductIds?.['3m']?.trim() || null,
    '12m': options.passProductIds?.['12m']?.trim() || null,
  }
  // Dodo test keys only work on the test host and live keys only on the live host.
  const apiBase = (
    options.apiBaseUrl?.trim() ||
    (options.apiKey.startsWith('dodo_test_') ? DODO_TEST_API : DODO_LIVE_API)
  ).replace(/\/+$/, '')

  return {
    mode: 'dodo',
    passes: Boolean(passProducts['1m'] && passProducts['3m'] && passProducts['12m']),

    async createCheckout(input) {
      const success = new URL('/', input.origin)
      success.searchParams.set('checkout', 'success')
      const cancel = new URL('/', input.origin)
      cancel.searchParams.set('checkout', 'cancelled')

      let productId: string
      let metadata: Record<string, string>
      if (input.purpose === 'pass') {
        const pkg = passPackageFor(input.packageKey)
        const configured = pkg ? passProducts[pkg.key] : null
        if (!pkg || !configured) {
          throw new Error('Dodo Payments pass product is not configured.')
        }
        success.searchParams.set('pass', '1')
        cancel.searchParams.set('pass', '1')
        productId = configured
        metadata = { owner_sub: input.ownerId, pass_package: pkg.key }
      } else {
        success.searchParams.set('project', input.experienceId)
        cancel.searchParams.set('project', input.experienceId)
        productId = options.productId
        metadata = { experience_id: input.experienceId }
      }

      const body: Record<string, unknown> = {
        product_cart: [{ product_id: productId, quantity: 1 }],
        return_url: success.toString(),
        cancel_url: cancel.toString(),
        metadata,
      }
      if (input.ownerEmail) body.customer = { email: input.ownerEmail }

      const response = await fetchImpl(`${apiBase}/checkouts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        throw new Error(`Dodo Payments checkout failed with status ${response.status}.`)
      }
      const session = (await response.json()) as {
        session_id?: unknown
        checkout_url?: unknown
      }
      if (typeof session.session_id !== 'string' || typeof session.checkout_url !== 'string') {
        throw new Error('Dodo Payments checkout returned no checkout URL.')
      }
      return { id: session.session_id, url: session.checkout_url }
    },

    async verifyWebhook(rawBody, headers) {
      const keyBytes = webhookKeyBytes(options.webhookSecret)
      if (!keyBytes) return { ok: false, error: 'invalid_signature' }
      if (!headers.id || !headers.timestamp || !headers.signature) {
        return { ok: false, error: 'invalid_signature' }
      }
      const signedAt = Number(headers.timestamp)
      if (
        !Number.isInteger(signedAt) ||
        Math.abs(Math.floor(now() / 1000) - signedAt) > SIGNATURE_TOLERANCE_SECONDS
      ) {
        return { ok: false, error: 'invalid_signature' }
      }
      const expected = await hmacSha256(
        keyBytes,
        `${headers.id}.${headers.timestamp}.${rawBody}`,
      )
      const candidates = signatureCandidates(headers.signature)
      if (!candidates.some((candidate) => safeEqualBytes(expected, candidate))) {
        return { ok: false, error: 'invalid_signature' }
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(rawBody)
      } catch {
        return { ok: false, error: 'invalid_payload' }
      }
      if (!isRecord(parsed)) return { ok: false, error: 'invalid_payload' }
      return { ok: true, event: dodoEventFrom(parsed, now(), passProducts) }
    },
  }
}

function dodoBillingConfigured(env: Env): boolean {
  return Boolean(
    env.DODO_API_KEY?.trim() &&
      env.DODO_PRODUCT_ID?.trim() &&
      env.DODO_WEBHOOK_SECRET?.trim(),
  )
}

/** The paywall is off unless PAYWALL_ENABLED is exactly "true". */
export function paywallEnabled(env: Env): boolean {
  return env.PAYWALL_ENABLED?.trim().toLowerCase() === 'true'
}

export function billingMode(request: Request, env: Env): BillingMode {
  if (env.BILLING) return env.BILLING.mode
  if (dodoBillingConfigured(env)) return 'dodo'
  // Loopback local preview without Dodo keys gets a labelled test provider.
  if (isLocalPreview(request, env)) return 'test'
  return 'off'
}

export function billingEngineFor(request: Request, env: Env): BillingEngine | null {
  if (env.BILLING) return env.BILLING
  if (dodoBillingConfigured(env)) {
    return createDodoBilling({
      apiKey: env.DODO_API_KEY!.trim(),
      productId: env.DODO_PRODUCT_ID!.trim(),
      passProductIds: {
        '1m': env.DODO_PASS_1M_PRODUCT_ID?.trim() || null,
        '3m': env.DODO_PASS_3M_PRODUCT_ID?.trim() || null,
        '12m': env.DODO_PASS_12M_PRODUCT_ID?.trim() || null,
      },
      webhookSecret: env.DODO_WEBHOOK_SECRET!.trim(),
      apiBaseUrl: env.DODO_API_BASE_URL,
    })
  }
  if (isLocalPreview(request, env)) return testBilling
  return null
}
