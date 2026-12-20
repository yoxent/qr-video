// src/worker/vercel-entry.ts
import { waitUntil } from "@vercel/functions";

// src/worker/app.ts
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

// src/shared/crop.ts
var TARGET_ASPECT = 3 / 4;
var LANDSCAPE_TARGET_ASPECT = 4 / 3;
function isCropRect(value, aspect = TARGET_ASPECT) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return false;
  const c = value;
  const keys = ["left", "top", "width", "height", "originalWidth", "originalHeight"];
  if (Object.keys(c).some((k) => !keys.includes(k)))
    return false;
  if (!keys.every((k) => typeof c[k] === "number" && Number.isFinite(c[k])))
    return false;
  const left = c.left;
  const top = c.top;
  const width = c.width;
  const height = c.height;
  const ow = c.originalWidth;
  const oh = c.originalHeight;
  if (left < 0 || top < 0 || width <= 0 || height <= 0 || ow <= 0 || oh <= 0)
    return false;
  if (left + width > ow + 1 || top + height > oh + 1)
    return false;
  const ratio = width / height;
  return Math.abs(ratio - aspect) < Math.max(0.02, 0.02 * aspect);
}

// src/shared/demo.ts
var DEMO_SLUG = "demo";
var DEMO_VIDEO = {
  mp4Url: "/demo/demo.mp4",
  duration: 21.2,
  width: 1280,
  height: 720,
  fileName: "footsteps-sfx.mp4"
};
var DEMO_TARGET = {
  type: "PLANAR",
  properties: {
    top: 0,
    left: 0,
    width: 1200,
    height: 1600,
    isRotated: false,
    originalWidth: 1200,
    originalHeight: 1600
  },
  imagePath: "/demo/target-luminance.jpg",
  metadata: null,
  name: "demo-target",
  resources: {
    originalImage: "target.png",
    croppedImage: "target.png",
    thumbnailImage: "target.png",
    luminanceImage: "target-luminance.jpg"
  },
  created: 0,
  updated: 0
};
var DEMO_EXPERIENCE = {
  slug: DEMO_SLUG,
  title: "Demo experience",
  caption: "Point at the demo card",
  mp4Url: DEMO_VIDEO.mp4Url,
  videoWidth: DEMO_VIDEO.width,
  videoHeight: DEMO_VIDEO.height,
  fitMode: "fill",
  theme: "cream",
  target: DEMO_TARGET
};

// src/shared/layout.ts
var CARD_SIZES = [
  { id: "4x6", label: "4 × 6 in", width: 4, height: 6 },
  { id: "5x7", label: "5 × 7 in", width: 5, height: 7 },
  { id: "a6", label: "A6 (105 × 148 mm)", width: 105 / 25.4, height: 148 / 25.4 },
  { id: "6x4", label: "6 × 4 in", width: 6, height: 4 },
  { id: "7x5", label: "7 × 5 in", width: 7, height: 5 },
  { id: "a6l", label: "A6 landscape (148 × 105 mm)", width: 148 / 25.4, height: 105 / 25.4 }
];
var PORTRAIT_CARD_SIZES = CARD_SIZES.filter((size) => size.height > size.width);
var LANDSCAPE_CARD_SIZES = CARD_SIZES.filter((size) => size.width > size.height);
function getCardSize(id) {
  return CARD_SIZES.find((size) => size.id === id) ?? CARD_SIZES[0];
}
var PORTRAIT_PHOTO_ASPECT = 3 / 4;
var LANDSCAPE_PHOTO_ASPECT = 4 / 3;
function isLandscapeCard(id) {
  const { width, height } = getCardSize(id);
  return width > height;
}
function getPhotoAspect(id) {
  return isLandscapeCard(id) ? LANDSCAPE_PHOTO_ASPECT : PORTRAIT_PHOTO_ASPECT;
}

// src/shared/mux-image.ts
var MUX_IMAGE_BASE = "https://image.mux.com";
function muxThumbnailUrl(options) {
  const { playbackId, time, width, imageBaseUrl = MUX_IMAGE_BASE } = options;
  const url = new URL(`${imageBaseUrl}/${playbackId}/thumbnail.jpg`);
  url.searchParams.set("time", String(time));
  url.searchParams.set("width", String(width));
  url.searchParams.set("fit_mode", "preserve");
  return url.toString();
}

// src/shared/pass.ts
var PASS_DAY_MS = 24 * 60 * 60 * 1000;
var PASS_PACKAGES = [
  { key: "1m", label: "1 month", days: 30, priceUsd: 12, pricePhp: 699 },
  { key: "3m", label: "3 months", days: 90, priceUsd: 30, pricePhp: 1750 },
  { key: "12m", label: "12 months", days: 365, priceUsd: 96, pricePhp: 5599 }
];
function passPackageFor(value) {
  if (typeof value !== "string")
    return null;
  return PASS_PACKAGES.find((pkg) => pkg.key === value) ?? null;
}
function passWindows(credits, removals) {
  const removedByCredit = new Map;
  for (const removal of removals) {
    if (!Number.isFinite(removal.days) || removal.days <= 0)
      continue;
    removedByCredit.set(removal.creditId, (removedByCredit.get(removal.creditId) ?? 0) + removal.days);
  }
  const ordered = [...credits].sort((a, b) => a.grantedAt - b.grantedAt || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const windows = [];
  let cursor = null;
  for (const credit of ordered) {
    const remainingDays = Math.max(0, credit.days - (removedByCredit.get(credit.id) ?? 0));
    if (remainingDays <= 0)
      continue;
    const start = cursor === null ? credit.grantedAt : Math.max(credit.grantedAt, cursor);
    const end = start + remainingDays * PASS_DAY_MS;
    windows.push({ credit, start, end, remainingDays });
    cursor = end;
  }
  return windows;
}
function passExpiresAt(credits, removals) {
  const windows = passWindows(credits, removals);
  return windows.length ? windows[windows.length - 1].end : null;
}
function passStateAt(credits, removals, now) {
  const expiresAt = passExpiresAt(credits, removals);
  return { active: expiresAt !== null && expiresAt > now, expiresAt };
}
function passUnusedDays(credits, removals, creditId, at) {
  const window = passWindows(credits, removals).find((item) => item.credit.id === creditId);
  if (!window)
    return 0;
  if (at <= window.start)
    return window.remainingDays;
  if (at >= window.end)
    return 0;
  return (window.end - at) / PASS_DAY_MS;
}

// src/worker/auth.ts
var LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
function normalizeOrigin(value) {
  const trimmed = value?.trim();
  if (!trimmed)
    return;
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed;
  }
}
function normalizeEmail(value) {
  return value.trim().toLowerCase();
}
function isLocalPreview(request, env) {
  return !env.POSTGRES && LOOPBACK.has(new URL(request.url).hostname);
}
function authReady(env) {
  return Boolean(env.AUTH && env.APP_ORIGIN && env.OWNER_EMAIL && env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.BETTER_AUTH_SECRET);
}
function sessionMode(request, env) {
  if (authReady(env))
    return "google";
  if (isLocalPreview(request, env))
    return "local";
  return "setup";
}
async function currentUser(request, env) {
  if (authReady(env)) {
    const session = await env.AUTH.getSession(request);
    const user = session?.user;
    if (!user || !user.emailVerified)
      return null;
    if (normalizeEmail(user.email) !== normalizeEmail(env.OWNER_EMAIL))
      return null;
    return {
      id: user.id,
      name: user.name || undefined,
      email: normalizeEmail(user.email)
    };
  }
  if (isLocalPreview(request, env)) {
    return { id: "local-preview", name: "Local preview" };
  }
  return null;
}
function appOrigin(request, env) {
  if (isLocalPreview(request, env))
    return new URL(request.url).origin;
  return normalizeOrigin(env.APP_ORIGIN) ?? null;
}
function publicBaseUrl(request, env) {
  return appOrigin(request, env) || new URL(request.url).origin;
}
function isSameOriginRequest(request, origin) {
  return request.headers.get("origin") === origin;
}

// src/worker/billing.ts
var DODO_TEST_API = "https://test.dodopayments.com";
var DODO_LIVE_API = "https://live.dodopayments.com";
var SIGNATURE_TOLERANCE_SECONDS = 300;
var testBilling = {
  mode: "test",
  passes: true,
  async createCheckout() {
    return { id: `test_pay_${crypto.randomUUID()}`, url: null };
  },
  async verifyWebhook() {
    return { ok: true, event: null };
  }
};
function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function sessionIdFrom(data) {
  return typeof data.checkout_session_id === "string" && data.checkout_session_id ? data.checkout_session_id : null;
}
function parseDateMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 100000000000 ? value * 1000 : value;
  }
  if (typeof value !== "string" || !value.trim())
    return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function base64ToBytes(value) {
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0;i < binary.length; i++)
      bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}
function safeEqualBytes(a, b) {
  if (a.length !== b.length)
    return false;
  let diff = 0;
  for (let i = 0;i < a.length; i++)
    diff |= a[i] ^ b[i];
  return diff === 0;
}
async function hmacSha256(keyBytes, message) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return new Uint8Array(signature);
}
function webhookKeyBytes(secret) {
  const trimmed = secret.trim();
  const encoded = trimmed.startsWith("whsec_") ? trimmed.slice("whsec_".length) : trimmed;
  if (!encoded)
    return null;
  return base64ToBytes(encoded);
}
function signatureCandidates(header) {
  const found = [];
  for (const part of header.split(" ")) {
    const index = part.indexOf(",");
    if (index < 1)
      continue;
    if (part.slice(0, index).trim() !== "v1")
      continue;
    const bytes = base64ToBytes(part.slice(index + 1).trim());
    if (bytes)
      found.push(bytes);
  }
  return found;
}
var DISPUTE_REVOKE_EVENTS = new Set([
  "dispute.opened",
  "dispute.accepted",
  "dispute.expired",
  "dispute.lost"
]);
var DISPUTE_RESTORE_EVENTS = new Set(["dispute.won", "dispute.cancelled"]);
function passPaymentEvent(data, metadata, paymentId, eventAt, passProducts) {
  const pkg = passPackageFor(metadata.pass_package);
  const ownerId = typeof metadata.owner_sub === "string" && metadata.owner_sub ? metadata.owner_sub : null;
  if (!pkg || !ownerId)
    return null;
  const expectedProductId = passProducts[pkg.key];
  if (!expectedProductId)
    return null;
  const cart = Array.isArray(data.product_cart) ? data.product_cart : [];
  if (cart.length !== 1)
    return null;
  const item = cart[0];
  if (!isRecord(item) || item.product_id !== expectedProductId || item.quantity !== 1) {
    return null;
  }
  const currency = typeof data.currency === "string" ? data.currency.toUpperCase() : "";
  const expectedAmount = currency === "USD" ? pkg.priceUsd * 100 : currency === "PHP" ? pkg.pricePhp * 100 : null;
  if (expectedAmount === null || typeof data.total_amount !== "number" || !Number.isFinite(data.total_amount) || data.total_amount < expectedAmount) {
    return null;
  }
  const sessionId = sessionIdFrom(data);
  return {
    kind: "pass_paid",
    provider: "dodo",
    ownerId,
    packageKey: pkg.key,
    paymentId,
    sessionId,
    eventAt
  };
}
function dodoEventFrom(payload, nowMs, passProducts) {
  if (!isRecord(payload) || typeof payload.type !== "string")
    return null;
  const data = payload.data;
  if (!isRecord(data))
    return null;
  const paymentId = typeof data.payment_id === "string" && data.payment_id ? data.payment_id : null;
  const eventAt = parseDateMs(payload.timestamp) ?? nowMs;
  const metadata = isRecord(data.metadata) ? data.metadata : {};
  if (payload.type === "payment.succeeded") {
    if (!paymentId)
      return null;
    if (metadata.pass_package !== undefined) {
      return passPaymentEvent(data, metadata, paymentId, eventAt, passProducts);
    }
    const experienceId = typeof metadata.experience_id === "string" && metadata.experience_id ? metadata.experience_id : null;
    if (!experienceId)
      return null;
    return { kind: "paid", experienceId, paymentId, sessionId: sessionIdFrom(data) };
  }
  if (payload.type === "refund.succeeded") {
    if (!paymentId)
      return null;
    if (data.status !== undefined && data.status !== "succeeded")
      return null;
    return {
      kind: "revoked",
      paymentId,
      reason: "refund",
      partial: data.is_partial === true,
      disputeId: null,
      eventAt
    };
  }
  if (DISPUTE_REVOKE_EVENTS.has(payload.type)) {
    if (!paymentId)
      return null;
    const disputeId = typeof data.dispute_id === "string" && data.dispute_id ? data.dispute_id : paymentId;
    return {
      kind: "revoked",
      paymentId,
      reason: "dispute",
      partial: false,
      disputeId,
      eventAt
    };
  }
  if (DISPUTE_RESTORE_EVENTS.has(payload.type)) {
    if (!paymentId)
      return null;
    const disputeId = typeof data.dispute_id === "string" && data.dispute_id ? data.dispute_id : paymentId;
    return { kind: "restored", paymentId, disputeId, eventAt };
  }
  return null;
}
function createDodoBilling(options) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const passProducts = {
    "1m": options.passProductIds?.["1m"]?.trim() || null,
    "3m": options.passProductIds?.["3m"]?.trim() || null,
    "12m": options.passProductIds?.["12m"]?.trim() || null
  };
  const apiBase = (options.apiBaseUrl?.trim() || (options.apiKey.startsWith("dodo_test_") ? DODO_TEST_API : DODO_LIVE_API)).replace(/\/+$/, "");
  return {
    mode: "dodo",
    passes: Boolean(passProducts["1m"] && passProducts["3m"] && passProducts["12m"]),
    async createCheckout(input) {
      const success = new URL("/", input.origin);
      success.searchParams.set("checkout", "success");
      const cancel = new URL("/", input.origin);
      cancel.searchParams.set("checkout", "cancelled");
      let productId;
      let metadata;
      if (input.purpose === "pass") {
        const pkg = passPackageFor(input.packageKey);
        const configured = pkg ? passProducts[pkg.key] : null;
        if (!pkg || !configured) {
          throw new Error("Dodo Payments pass product is not configured.");
        }
        success.searchParams.set("pass", "1");
        cancel.searchParams.set("pass", "1");
        productId = configured;
        metadata = { owner_sub: input.ownerId, pass_package: pkg.key };
      } else {
        success.searchParams.set("project", input.experienceId);
        cancel.searchParams.set("project", input.experienceId);
        productId = options.productId;
        metadata = { experience_id: input.experienceId };
      }
      const body = {
        product_cart: [{ product_id: productId, quantity: 1 }],
        return_url: success.toString(),
        cancel_url: cancel.toString(),
        metadata
      };
      if (input.ownerEmail)
        body.customer = { email: input.ownerEmail };
      const response = await fetchImpl(`${apiBase}/checkouts`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body)
      });
      if (!response.ok) {
        throw new Error(`Dodo Payments checkout failed with status ${response.status}.`);
      }
      const session = await response.json();
      if (typeof session.session_id !== "string" || typeof session.checkout_url !== "string") {
        throw new Error("Dodo Payments checkout returned no checkout URL.");
      }
      return { id: session.session_id, url: session.checkout_url };
    },
    async verifyWebhook(rawBody, headers) {
      const keyBytes = webhookKeyBytes(options.webhookSecret);
      if (!keyBytes)
        return { ok: false, error: "invalid_signature" };
      if (!headers.id || !headers.timestamp || !headers.signature) {
        return { ok: false, error: "invalid_signature" };
      }
      const signedAt = Number(headers.timestamp);
      if (!Number.isInteger(signedAt) || Math.abs(Math.floor(now() / 1000) - signedAt) > SIGNATURE_TOLERANCE_SECONDS) {
        return { ok: false, error: "invalid_signature" };
      }
      const expected = await hmacSha256(keyBytes, `${headers.id}.${headers.timestamp}.${rawBody}`);
      const candidates = signatureCandidates(headers.signature);
      if (!candidates.some((candidate) => safeEqualBytes(expected, candidate))) {
        return { ok: false, error: "invalid_signature" };
      }
      let parsed;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return { ok: false, error: "invalid_payload" };
      }
      if (!isRecord(parsed))
        return { ok: false, error: "invalid_payload" };
      return { ok: true, event: dodoEventFrom(parsed, now(), passProducts) };
    }
  };
}
function dodoBillingConfigured(env) {
  return Boolean(env.DODO_API_KEY?.trim() && env.DODO_PRODUCT_ID?.trim() && env.DODO_WEBHOOK_SECRET?.trim());
}
function paywallEnabled(env) {
  return env.PAYWALL_ENABLED?.trim().toLowerCase() === "true";
}
function billingMode(request, env) {
  if (env.BILLING)
    return env.BILLING.mode;
  if (dodoBillingConfigured(env))
    return "dodo";
  if (isLocalPreview(request, env))
    return "test";
  return "off";
}
function billingEngineFor(request, env) {
  if (env.BILLING)
    return env.BILLING;
  if (dodoBillingConfigured(env)) {
    return createDodoBilling({
      apiKey: env.DODO_API_KEY.trim(),
      productId: env.DODO_PRODUCT_ID.trim(),
      passProductIds: {
        "1m": env.DODO_PASS_1M_PRODUCT_ID?.trim() || null,
        "3m": env.DODO_PASS_3M_PRODUCT_ID?.trim() || null,
        "12m": env.DODO_PASS_12M_PRODUCT_ID?.trim() || null
      },
      webhookSecret: env.DODO_WEBHOOK_SECRET.trim(),
      apiBaseUrl: env.DODO_API_BASE_URL
    });
  }
  if (isLocalPreview(request, env))
    return testBilling;
  return null;
}

// src/worker/db.ts
var schema = [
  `CREATE TABLE IF NOT EXISTS experiences (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    slug TEXT UNIQUE,
    preview_token TEXT,
    video_status TEXT NOT NULL DEFAULT 'none',
    video_error TEXT,
    video_provider TEXT,
    mux_asset_id TEXT,
    mux_upload_id TEXT,
    mux_playback_id TEXT,
    mp4_url TEXT,
    video_hosted_url TEXT,
    video_host_claimed_at DOUBLE PRECISION,
    video_duration REAL,
    video_width INTEGER,
    video_height INTEGER,
    video_file_name TEXT,
    source_kind TEXT,
    source_time REAL,
    source_updated_at DOUBLE PRECISION,
    target_meta TEXT,
    target_updated_at DOUBLE PRECISION,
    layout_mode TEXT NOT NULL DEFAULT 'together',
    card_size TEXT NOT NULL DEFAULT '4x6',
    theme TEXT NOT NULL DEFAULT 'cream',
    border_style TEXT NOT NULL DEFAULT 'none',
    border_color TEXT NOT NULL DEFAULT 'ink',
    caption TEXT NOT NULL DEFAULT '',
    fit_mode TEXT NOT NULL DEFAULT 'fill',
    payment_status TEXT NOT NULL DEFAULT 'unpaid',
    payment_id TEXT,
    checkout_session_id TEXT,
    checkout_url TEXT,
    checkout_started_at DOUBLE PRECISION,
    revocation_reason TEXT,
    paid_at DOUBLE PRECISION,
    suspended_for_billing INTEGER NOT NULL DEFAULT 0,
    pass_published INTEGER NOT NULL DEFAULT 0,
    created_at DOUBLE PRECISION NOT NULL,
    updated_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS experiences_owner_updated ON experiences(owner_sub, updated_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS experiences_mux_upload ON experiences(mux_upload_id)`,
  `CREATE INDEX IF NOT EXISTS experiences_mux_asset ON experiences(mux_asset_id)`,
  `CREATE TABLE IF NOT EXISTS pass_credits (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    provider TEXT NOT NULL,
    payment_id TEXT NOT NULL,
    source_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    package_key TEXT,
    dispute_id TEXT,
    days DOUBLE PRECISION NOT NULL,
    granted_at DOUBLE PRECISION NOT NULL,
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS pass_credits_owner ON pass_credits(owner_sub, granted_at, created_at, id)`,
  `CREATE INDEX IF NOT EXISTS pass_credits_payment ON pass_credits(payment_id)`,
  `CREATE TABLE IF NOT EXISTS pass_removals (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    provider TEXT NOT NULL,
    credit_id TEXT NOT NULL,
    payment_id TEXT NOT NULL,
    source_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    dispute_id TEXT,
    days DOUBLE PRECISION NOT NULL,
    removed_at DOUBLE PRECISION NOT NULL,
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS pass_removals_owner ON pass_removals(owner_sub, credit_id)`,
  `CREATE INDEX IF NOT EXISTS pass_removals_payment ON pass_removals(payment_id)`,
  `CREATE TABLE IF NOT EXISTS pass_checkouts (
    owner_sub TEXT PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT 'dodo',
    package_key TEXT NOT NULL,
    checkout_session_id TEXT,
    checkout_url TEXT,
    checkout_started_at DOUBLE PRECISION,
    updated_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS files (
    key TEXT PRIMARY KEY,
    content_type TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at DOUBLE PRECISION NOT NULL
  )`
];
async function ensurePreviewTokenColumn(db) {
  try {
    await db.run("ALTER TABLE experiences ADD COLUMN preview_token TEXT");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/duplicate column|already exists/i.test(message))
      throw error;
  }
}
async function ensureVideoHostColumns(db) {
  for (const sql of [
    "ALTER TABLE experiences ADD COLUMN video_hosted_url TEXT",
    "ALTER TABLE experiences ADD COLUMN video_host_claimed_at DOUBLE PRECISION"
  ]) {
    try {
      await db.run(sql);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/duplicate column|already exists/i.test(message))
        throw error;
    }
  }
}
async function ensurePaymentColumns(db) {
  for (const sql of [
    "ALTER TABLE experiences ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'unpaid'",
    "ALTER TABLE experiences ADD COLUMN payment_id TEXT",
    "ALTER TABLE experiences ADD COLUMN checkout_session_id TEXT",
    "ALTER TABLE experiences ADD COLUMN checkout_url TEXT",
    "ALTER TABLE experiences ADD COLUMN checkout_started_at DOUBLE PRECISION",
    "ALTER TABLE experiences ADD COLUMN revocation_reason TEXT",
    "ALTER TABLE experiences ADD COLUMN paid_at DOUBLE PRECISION",
    "ALTER TABLE experiences ADD COLUMN suspended_for_billing INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE experiences ADD COLUMN pass_published INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE experiences ADD COLUMN border_style TEXT NOT NULL DEFAULT 'none'",
    "ALTER TABLE experiences ADD COLUMN border_color TEXT NOT NULL DEFAULT 'ink'"
  ]) {
    try {
      await db.run(sql);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/duplicate column|already exists/i.test(message))
        throw error;
    }
  }
}
var ready = new WeakMap;
function ensureSchema(db) {
  let pending = ready.get(db);
  if (!pending) {
    pending = (async () => {
      for (const sql of schema)
        await db.run(sql);
      await ensurePreviewTokenColumn(db);
      await ensureVideoHostColumns(db);
      await ensurePaymentColumns(db);
      await db.run("CREATE UNIQUE INDEX IF NOT EXISTS experiences_preview_token ON experiences(preview_token)");
      await db.run("UPDATE experiences SET payment_status = 'paid', paid_at = COALESCE(paid_at, updated_at) WHERE slug IS NOT NULL AND payment_status = 'unpaid' AND pass_published = 0 AND suspended_for_billing = 0");
    })().catch((error) => {
      ready.delete(db);
      throw error;
    });
    ready.set(db, pending);
  }
  return pending;
}
var EXPERIENCE_COLUMNS = "id, owner_sub, title, status, slug, preview_token, video_status, video_error, video_provider, mux_asset_id, mux_upload_id, mux_playback_id, mp4_url, video_hosted_url, video_duration, video_width, video_height, video_file_name, source_kind, source_time, source_updated_at, target_meta, target_updated_at, layout_mode, card_size, theme, border_style, border_color, caption, fit_mode, payment_status, payment_id, checkout_session_id, checkout_url, checkout_started_at, revocation_reason, paid_at, suspended_for_billing, pass_published, created_at, updated_at";
function parseTargetMeta(raw) {
  if (!raw)
    return null;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || !value.crop || !value.quality)
      return null;
    return value;
  } catch {
    return null;
  }
}
function mapExperience(row, baseUrl) {
  const meta = parseTargetMeta(row.target_meta);
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    slug: row.slug,
    publicUrl: row.status === "published" && row.slug ? `${baseUrl}/e/${row.slug}` : null,
    previewUrl: row.preview_token ? `${baseUrl}/e/preview/${row.preview_token}` : null,
    video: {
      status: row.video_status,
      error: row.video_error,
      provider: row.video_provider === "mux" || row.video_provider === "demo" ? row.video_provider : null,
      assetId: row.mux_asset_id,
      uploadId: row.mux_upload_id,
      playbackId: row.mux_playback_id,
      mp4Url: row.video_hosted_url || row.mp4_url,
      hosted: Boolean(row.video_hosted_url),
      duration: row.video_duration,
      width: row.video_width,
      height: row.video_height,
      fileName: row.video_file_name
    },
    source: {
      kind: row.source_kind === "image" || row.source_kind === "frame" ? row.source_kind : null,
      time: row.source_time,
      hasSource: Boolean(row.source_kind && row.source_updated_at),
      updatedAt: row.source_updated_at
    },
    target: {
      meta,
      hasTarget: Boolean(meta && row.target_updated_at),
      updatedAt: row.target_updated_at
    },
    layout: {
      mode: row.layout_mode,
      cardSize: row.card_size,
      theme: row.theme,
      borderStyle: ["hairline", "double", "dashed"].includes(row.border_style) ? row.border_style : "none",
      borderColor: ["ink", "forest", "clay", "slate"].includes(row.border_color) ? row.border_color : "ink",
      caption: row.caption,
      fitMode: row.fit_mode
    },
    payment: {
      status: row.payment_status === "paid" ? "paid" : "unpaid",
      paidAt: row.paid_at
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}
async function getExperienceRow(db, id, owner) {
  return owner ? db.first(`SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE id = ? AND owner_sub = ?`, [id, owner]) : db.first(`SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE id = ?`, [id]);
}
async function getExperienceRowBySlug(db, slug) {
  return db.first(`SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE slug = ?`, [slug]);
}
async function getExperienceRowByPreviewToken(db, token) {
  return db.first(`SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE preview_token = ?`, [token]);
}
async function findExperienceByMuxUpload(db, uploadId) {
  return db.first(`SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE mux_upload_id = ?`, [uploadId]);
}
async function findExperienceByMuxAsset(db, assetId) {
  return db.first(`SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE mux_asset_id = ?`, [assetId]);
}
async function getPassCredits(db, owner) {
  return db.all("SELECT * FROM pass_credits WHERE owner_sub = ? ORDER BY granted_at ASC, created_at ASC, id ASC", [owner]);
}
async function getPassCreditsByPayment(db, paymentId) {
  return db.all("SELECT * FROM pass_credits WHERE payment_id = ? ORDER BY granted_at ASC, created_at ASC, id ASC", [paymentId]);
}
async function getPassRemovals(db, owner) {
  return db.all("SELECT * FROM pass_removals WHERE owner_sub = ? ORDER BY removed_at ASC, id ASC", [owner]);
}
async function getPassCheckoutRow(db, owner) {
  return db.first("SELECT * FROM pass_checkouts WHERE owner_sub = ?", [owner]);
}

// src/worker/pass.ts
function creditLikes(rows) {
  return rows.map((row) => ({
    id: row.id,
    days: row.days,
    grantedAt: row.granted_at,
    createdAt: row.created_at
  }));
}
function removalLikes(rows) {
  return rows.map((row) => ({ creditId: row.credit_id, days: row.days }));
}
async function readPassState(db, owner, now) {
  const [credits, removals] = await Promise.all([
    getPassCredits(db, owner),
    getPassRemovals(db, owner)
  ]);
  return passStateAt(creditLikes(credits), removalLikes(removals), now);
}
async function applyPassPurchase(db, event) {
  const pkg = passPackageFor(event.packageKey);
  if (!pkg)
    return null;
  const sourceKey = `purchase:${event.provider}:${event.paymentId}`;
  await db.run(`INSERT INTO pass_credits
       (id, owner_sub, provider, payment_id, source_key, kind, package_key, dispute_id,
        days, granted_at, created_at)
     VALUES (?, ?, ?, ?, ?, 'purchase', ?, NULL, ?, ?, ?)
     ON CONFLICT (source_key) DO NOTHING`, [
    crypto.randomUUID(),
    event.ownerId,
    event.provider,
    event.paymentId,
    sourceKey,
    pkg.key,
    pkg.days,
    event.eventAt,
    event.now
  ]);
  const stored = await db.first("SELECT owner_sub FROM pass_credits WHERE source_key = ?", [sourceKey]);
  const owner = stored?.owner_sub ?? event.ownerId;
  if (event.sessionId) {
    await db.run(`UPDATE pass_checkouts
       SET checkout_session_id = NULL, checkout_url = NULL, checkout_started_at = NULL,
           updated_at = ?
       WHERE owner_sub = ? AND checkout_session_id = ?`, [event.now, owner, event.sessionId]);
  }
  return { owner, state: await readPassState(db, owner, event.now) };
}
async function removePassUnusedDays(db, kind, paymentId, disputeId, eventAt, now) {
  const paymentCredits = await getPassCreditsByPayment(db, paymentId);
  if (!paymentCredits.length)
    return null;
  const owner = paymentCredits[0].owner_sub;
  const [credits, removals] = await Promise.all([
    getPassCredits(db, owner),
    getPassRemovals(db, owner)
  ]);
  const creditLedger = creditLikes(credits);
  const removalLedger = removalLikes(removals);
  for (const credit of paymentCredits) {
    if (credit.owner_sub !== owner)
      continue;
    const unusedDays = passUnusedDays(creditLedger, removalLedger, credit.id, eventAt);
    const sourceKey = kind === "refund" ? `refund:${credit.provider}:${paymentId}:${credit.id}` : `dispute:${credit.provider}:${disputeId}:${credit.id}`;
    await db.run(`INSERT INTO pass_removals
         (id, owner_sub, provider, credit_id, payment_id, source_key, kind, dispute_id,
          days, removed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (source_key) DO NOTHING`, [
      crypto.randomUUID(),
      owner,
      credit.provider,
      credit.id,
      paymentId,
      sourceKey,
      kind,
      kind === "dispute" ? disputeId : null,
      unusedDays,
      eventAt,
      now
    ]);
  }
  return { owner, state: await readPassState(db, owner, now) };
}
function applyPassRefund(db, paymentId, eventAt, now) {
  return removePassUnusedDays(db, "refund", paymentId, null, eventAt, now);
}
function applyPassDisputeRemoval(db, paymentId, disputeId, eventAt, now) {
  return removePassUnusedDays(db, "dispute", paymentId, disputeId, eventAt, now);
}
async function applyPassDisputeRestore(db, paymentId, disputeId, eventAt, now) {
  const paymentCredits = await getPassCreditsByPayment(db, paymentId);
  if (!paymentCredits.length)
    return null;
  const owner = paymentCredits[0].owner_sub;
  const removals = await getPassRemovals(db, owner);
  if (removals.some((row) => row.payment_id === paymentId && row.kind === "refund")) {
    return { owner, state: await readPassState(db, owner, now) };
  }
  const removedDays = removals.filter((row) => row.payment_id === paymentId && row.kind === "dispute" && row.dispute_id === disputeId).reduce((sum, row) => sum + row.days, 0);
  if (removedDays > 0) {
    const credit = paymentCredits[0];
    await db.run(`INSERT INTO pass_credits
         (id, owner_sub, provider, payment_id, source_key, kind, package_key, dispute_id,
          days, granted_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'restore', NULL, ?, ?, ?, ?)
       ON CONFLICT (source_key) DO NOTHING`, [
      crypto.randomUUID(),
      owner,
      credit.provider,
      paymentId,
      `restore:${credit.provider}:${disputeId}`,
      disputeId,
      removedDays,
      eventAt,
      now
    ]);
  }
  return { owner, state: await readPassState(db, owner, now) };
}

// src/worker/mux.ts
var MAX_VIDEO_SECONDS = 180;
var MIN_VIDEO_SHORT_SIDE = 720;
var MUX_API_BASE = "https://api.mux.com";
var MUX_STREAM_BASE = "https://stream.mux.com";

class MuxApiError extends Error {
  status;
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}
function muxConfigured(env) {
  return Boolean(env.MUX_TOKEN_ID && env.MUX_TOKEN_SECRET);
}
async function muxRequest(env, path, init = {}) {
  if (!env.MUX_TOKEN_ID || !env.MUX_TOKEN_SECRET) {
    throw new Error("Mux is not configured.");
  }
  const auth = btoa(`${env.MUX_TOKEN_ID}:${env.MUX_TOKEN_SECRET}`);
  const response = await fetch(`${MUX_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/json",
      ...init.headers || {}
    }
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const message = body?.error?.messages?.join(" ") || `Mux returned ${response.status}.`;
    throw new MuxApiError(message, response.status);
  }
  return body?.data;
}
async function createMuxUpload(env, origin, experienceId) {
  return muxRequest(env, "/video/v1/uploads", {
    method: "POST",
    body: JSON.stringify({
      cors_origin: origin,
      timeout: 3600,
      new_asset_settings: {
        playback_policies: ["public"],
        video_quality: "basic",
        max_resolution_tier: "1080p",
        static_renditions: [{ resolution: "720p" }],
        passthrough: experienceId
      }
    })
  });
}
async function getMuxUpload(env, uploadId) {
  return muxRequest(env, `/video/v1/uploads/${encodeURIComponent(uploadId)}`);
}
async function getMuxAsset(env, assetId) {
  return muxRequest(env, `/video/v1/assets/${encodeURIComponent(assetId)}`);
}
function isNotFound(error) {
  return error instanceof MuxApiError && error.status === 404;
}
async function deleteMuxAsset(env, assetId) {
  if (!muxConfigured(env))
    throw new Error("Mux is not configured.");
  try {
    await muxRequest(env, `/video/v1/assets/${encodeURIComponent(assetId)}`, {
      method: "DELETE"
    });
  } catch (error) {
    if (isNotFound(error))
      return;
    throw error;
  }
}
var FINISHED_UPLOAD_STATES = ["errored", "cancelled", "timed_out"];
async function settleUpload(env, upload) {
  if (upload.asset_id) {
    await deleteMuxAsset(env, upload.asset_id);
    return true;
  }
  return FINISHED_UPLOAD_STATES.includes(upload.status ?? "");
}
async function deleteMuxVideo(env, video) {
  const { assetId, uploadId } = video;
  if (assetId) {
    await deleteMuxAsset(env, assetId);
    return;
  }
  if (!uploadId)
    return;
  let upload;
  try {
    upload = await getMuxUpload(env, uploadId);
  } catch (error) {
    if (isNotFound(error))
      return;
    throw error;
  }
  if (await settleUpload(env, upload))
    return;
  if (upload.status !== "waiting") {
    throw new Error("Mux did not report a finished upload state.");
  }
  let cancelError = null;
  try {
    await muxRequest(env, `/video/v1/uploads/${encodeURIComponent(uploadId)}/cancel`, {
      method: "PUT"
    });
  } catch (error) {
    if (!isNotFound(error))
      cancelError = error;
  }
  let after = null;
  try {
    after = await getMuxUpload(env, uploadId);
  } catch (error) {
    if (!isNotFound(error))
      throw error;
  }
  if (!after)
    return;
  if (await settleUpload(env, after))
    return;
  if (after.status === "asset_created") {
    throw new Error("Could not find the Mux asset for this upload.");
  }
  if (cancelError)
    throw cancelError;
  throw new Error("Mux did not cancel the upload.");
}
function pickMp4Url(asset, playbackId, streamBase) {
  if (!playbackId)
    return { url: null, pending: false, skippedAll: false };
  const files = asset.static_renditions?.files ?? [];
  if (!files.length)
    return { url: null, pending: true, skippedAll: false };
  const file = files.find((entry) => entry.name === "720p.mp4" && entry.status === "ready");
  if (file) {
    return { url: `${streamBase}/${playbackId}/720p.mp4`, pending: false, skippedAll: false };
  }
  const pending = files.some((entry) => ["preparing", "created", "uploading", "processing"].includes(entry.status || ""));
  return { url: null, pending, skippedAll: !pending };
}
async function syncExperienceVideo(env, db, experienceId) {
  const row = await getExperienceRow(db, experienceId);
  if (!row || row.video_provider !== "mux" || !muxConfigured(env))
    return row;
  const now = Date.now();
  let assetId = row.mux_asset_id;
  if (!assetId && row.mux_upload_id) {
    let upload;
    try {
      upload = await getMuxUpload(env, row.mux_upload_id);
    } catch {
      return row;
    }
    if (upload.asset_id) {
      assetId = upload.asset_id;
      await db.run("UPDATE experiences SET mux_asset_id = ?, updated_at = ? WHERE id = ?", [
        assetId,
        now,
        row.id
      ]);
    } else if (["errored", "cancelled", "timed_out"].includes(upload.status || "")) {
      await db.run("UPDATE experiences SET video_status = 'error', video_error = ?, status = CASE WHEN status = 'published' THEN 'draft' ELSE status END, updated_at = ? WHERE id = ?", ["The upload did not finish. Please try again.", now, row.id]);
      return getExperienceRow(db, row.id);
    } else {
      return row;
    }
  }
  if (!assetId)
    return row;
  let asset;
  try {
    asset = await getMuxAsset(env, assetId);
  } catch {
    return row;
  }
  if (asset.status === "errored") {
    await db.run("UPDATE experiences SET video_status = 'error', video_error = ?, status = CASE WHEN status = 'published' THEN 'draft' ELSE status END, updated_at = ? WHERE id = ?", ["Mux could not process this video. Try another file.", now, row.id]);
    return getExperienceRow(db, row.id);
  }
  if (asset.status !== "ready") {
    await db.run("UPDATE experiences SET video_status = 'processing', video_error = NULL, mux_asset_id = ?, updated_at = ? WHERE id = ?", [assetId, now, row.id]);
    return getExperienceRow(db, row.id);
  }
  const duration = Number(asset.duration || 0);
  if (duration > MAX_VIDEO_SECONDS) {
    try {
      await deleteMuxAsset(env, assetId);
    } catch {
      return row;
    }
    await db.run(`UPDATE experiences
       SET video_status = 'rejected', video_error = ?, mux_asset_id = NULL,
           mux_playback_id = NULL, mp4_url = NULL, video_hosted_url = NULL,
           video_host_claimed_at = NULL, video_duration = ?,
           status = CASE WHEN status = 'published' THEN 'draft' ELSE status END, updated_at = ?
       WHERE id = ?`, ["Videos must be 3 minutes or shorter. This video was removed.", duration, now, row.id]);
    return getExperienceRow(db, row.id);
  }
  const playbackId = asset.playback_ids?.find((entry) => entry.policy === "public")?.id || asset.playback_ids?.[0]?.id || null;
  const videoTrack = asset.tracks?.find((track) => track.type === "video");
  const width = videoTrack?.max_width ?? videoTrack?.width ?? null;
  const height = videoTrack?.max_height ?? videoTrack?.height ?? null;
  const mp4 = pickMp4Url(asset, playbackId, MUX_STREAM_BASE);
  let status = "processing";
  let error = null;
  if (mp4.url) {
    status = "ready";
  } else if (mp4.skippedAll) {
    status = "error";
    const tooSmall = width !== null && height !== null && Math.min(width, height) < MIN_VIDEO_SHORT_SIDE;
    error = tooSmall ? `This video is too small (${width} × ${height}). Use a video that is at least 720p.` : "Mux could not make a playable MP4 for this video. Try another file.";
  }
  await db.run(`UPDATE experiences
     SET video_status = ?, video_error = ?, mux_asset_id = ?, mux_playback_id = ?,
         mp4_url = ?, video_duration = ?, video_width = ?, video_height = ?, updated_at = ?
     WHERE id = ?`, [
    status,
    error,
    assetId,
    playbackId,
    mp4.url,
    duration || null,
    width,
    height,
    now,
    row.id
  ]);
  return getExperienceRow(db, row.id);
}
function toHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function verifyMuxWebhook(secret, rawBody, header) {
  if (!secret || !header)
    return false;
  const parts = Object.fromEntries(header.split(",").map((part) => {
    const index = part.indexOf("=");
    return index < 0 ? [part, ""] : [part.slice(0, index).trim(), part.slice(index + 1).trim()];
  }));
  const timestamp = Number(parts.t);
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300)
    return false;
  const signature = parts.v1;
  if (!signature)
    return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = toHex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${rawBody}`)));
  if (expected.length !== signature.length)
    return false;
  let diff = 0;
  for (let i = 0;i < expected.length; i++)
    diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

// src/worker/video-host.ts
var R2_REGION = "auto";
var R2_SERVICE = "s3";
var UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";
var MAX_VIDEO_BYTES = 500 * 1024 * 1024;
var encoder = new TextEncoder;
function valueOf(value) {
  return value?.trim() || "";
}
function publicBase(env) {
  const raw = valueOf(env.R2_PUBLIC_BASE_URL);
  if (!raw)
    return "";
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:")
      return "";
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return "";
  }
}
function ownVideoConfigured(env) {
  return Boolean(valueOf(env.R2_ACCOUNT_ID) && valueOf(env.R2_ACCESS_KEY_ID) && valueOf(env.R2_SECRET_ACCESS_KEY) && valueOf(env.R2_BUCKET) && publicBase(env));
}
function ownVideoKey(assetId) {
  const safe = assetId.replace(/[^A-Za-z0-9_-]/g, "");
  return safe ? `videos/${safe}.mp4` : "";
}
function objectUrl(env, key) {
  const bucket = encodeURIComponent(valueOf(env.R2_BUCKET));
  return `https://${valueOf(env.R2_ACCOUNT_ID)}.r2.cloudflarestorage.com/${bucket}/${key}`;
}
function toHex2(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha256Hex(value) {
  return toHex2(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}
async function hmacSha2562(key, value) {
  const cryptoKey = await crypto.subtle.importKey("raw", new Uint8Array(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(value));
}
async function signedHeaders(env, method, url, payloadHash) {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = amzDate.slice(0, 8);
  const host = new URL(url).host;
  const canonicalUri = new URL(url).pathname;
  const signedNames = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = [
    method,
    canonicalUri,
    "",
    `host:${host}`,
    `x-amz-content-sha256:${payloadHash}`,
    `x-amz-date:${amzDate}`,
    "",
    signedNames,
    payloadHash
  ].join(`
`);
  const scope = `${date}/${R2_REGION}/${R2_SERVICE}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    await sha256Hex(canonicalRequest)
  ].join(`
`);
  const kDate = await hmacSha2562(encoder.encode(`AWS4${valueOf(env.R2_SECRET_ACCESS_KEY)}`).buffer, date);
  const kRegion = await hmacSha2562(kDate, R2_REGION);
  const kService = await hmacSha2562(kRegion, R2_SERVICE);
  const kSigning = await hmacSha2562(kService, "aws4_request");
  const signature = toHex2(await hmacSha2562(kSigning, stringToSign));
  return {
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${valueOf(env.R2_ACCESS_KEY_ID)}/${scope}, ` + `SignedHeaders=${signedNames}, Signature=${signature}`
  };
}
async function copyVideoToHost(env, options) {
  if (!ownVideoConfigured(env))
    return null;
  const key = ownVideoKey(options.assetId);
  if (!key)
    return null;
  try {
    const source = await fetch(options.sourceUrl);
    if (!source.ok || !source.body)
      return null;
    const declared = Number(source.headers.get("content-length") || 0);
    if (declared > MAX_VIDEO_BYTES)
      return null;
    const url = objectUrl(env, key);
    const headers = await signedHeaders(env, "PUT", url, UNSIGNED_PAYLOAD);
    const init = {
      method: "PUT",
      headers: {
        ...headers,
        "Content-Type": "video/mp4",
        "Cache-Control": "public, max-age=31536000, immutable",
        ...declared > 0 ? { "Content-Length": String(declared) } : {}
      }
    };
    if (declared > 0) {
      init.body = source.body;
      init.duplex = "half";
    } else {
      const bytes = await source.arrayBuffer();
      if (!bytes.byteLength || bytes.byteLength > MAX_VIDEO_BYTES)
        return null;
      init.body = bytes;
    }
    const result = await fetch(url, init);
    return result.ok ? `${publicBase(env)}/${key}` : null;
  } catch {
    return null;
  }
}
async function deleteHostedVideo(env, assetId) {
  if (!ownVideoConfigured(env))
    return;
  const key = ownVideoKey(assetId);
  if (!key)
    return;
  try {
    const url = objectUrl(env, key);
    const headers = await signedHeaders(env, "DELETE", url, UNSIGNED_PAYLOAD);
    await fetch(url, { method: "DELETE", headers });
  } catch {}
}

// src/worker/app.ts
var MAX_IMAGE_BYTES = 3 * 1024 * 1024;
var MAX_TARGET_BYTES = 1.5 * 1024 * 1024;
var MAX_REQUEST_BYTES = 4.5 * 1024 * 1024;
var SLUG_ALPHABET = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
var CHECKOUT_SESSION_TTL_MS = 23 * 60 * 60 * 1000;
var CHECKOUT_CLAIM_TTL_MS = 60 * 1000;
var CHECKOUT_CLAIM_PREFIX = "claim:";
var CHECKOUT_WAIT_ATTEMPTS = 20;
var CHECKOUT_WAIT_MS = 100;
var HOST_CLAIM_TTL_MS = 10 * 60 * 1000;
function decodeJpegDataUrl(value, maxBytes) {
  if (typeof value !== "string" || !value.startsWith("data:image/jpeg;base64,"))
    return null;
  const base64 = value.slice("data:image/jpeg;base64,".length);
  if (!base64 || base64.length > Math.ceil(maxBytes / 3) * 4 + 16)
    return null;
  try {
    const binary = atob(base64);
    if (binary.length < 4 || binary.length > maxBytes)
      return null;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0;i < binary.length; i++)
      bytes[i] = binary.charCodeAt(i);
    if (bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255)
      return null;
    return bytes;
  } catch {
    return null;
  }
}
function isJpeg(bytes) {
  return bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
}
function randomSlug() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return [...bytes].map((b) => SLUG_ALPHABET[b % SLUG_ALPHABET.length]).join("");
}
async function uniqueSlug(db) {
  for (let attempt = 0;attempt < 8; attempt++) {
    const slug = randomSlug();
    const existing = await db.first("SELECT id FROM experiences WHERE slug = ?", [
      slug
    ]);
    if (!existing)
      return slug;
  }
  throw new Error("Could not create a unique link.");
}
function randomToken(length) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes].map((b) => SLUG_ALPHABET[b % SLUG_ALPHABET.length]).join("");
}
async function uniquePreviewToken(db) {
  for (let attempt = 0;attempt < 8; attempt++) {
    const token = randomToken(16);
    const existing = await db.first("SELECT id FROM experiences WHERE preview_token = ?", [token]);
    if (!existing)
      return token;
  }
  throw new Error("Could not create a private preview link.");
}
function sourceKey(id) {
  return `experiences/${id}/source.jpg`;
}
function targetKey(id) {
  return `experiences/${id}/target.jpg`;
}
function experienceFor(c, row) {
  return mapExperience(row, publicBaseUrl(c.req.raw, c.env));
}
async function markExperiencePaid(db, experienceId, paymentId, sessionId) {
  const now = Date.now();
  await db.run(`UPDATE experiences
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
       AND (revocation_reason IS NULL OR payment_id IS DISTINCT FROM ?)`, [paymentId, sessionId, now, now, experienceId, paymentId]);
}
async function revokeExperiencePayment(db, paymentId, reason) {
  const now = Date.now();
  const guard = reason === "dispute" ? "payment_status = 'paid'" : "(payment_status = 'paid' OR revocation_reason IS DISTINCT FROM 'refund')";
  await db.run(`UPDATE experiences
     SET payment_status = 'unpaid',
         revocation_reason = ?,
         paid_at = NULL,
         checkout_session_id = NULL,
         checkout_url = NULL,
         checkout_started_at = NULL,
         status = CASE WHEN status = 'published' THEN 'disabled' ELSE status END,
         updated_at = ?
     WHERE payment_id = ? AND ${guard}`, [reason, now, paymentId]);
}
async function restoreExperiencePayment(db, paymentId) {
  const now = Date.now();
  await db.run(`UPDATE experiences
     SET payment_status = 'paid',
         revocation_reason = NULL,
         paid_at = ?,
         updated_at = ?
     WHERE payment_id = ? AND payment_status = 'unpaid' AND revocation_reason = 'dispute'`, [now, now, paymentId]);
}
async function ownerPassActive(db, ownerSub, now) {
  return (await readPassState(db, ownerSub, now)).active;
}
async function publicAccessAllowed(db, row, now, paywall = true) {
  if (!paywall)
    return true;
  if (row.payment_status === "paid")
    return true;
  if (await ownerPassActive(db, row.owner_sub, now))
    return true;
  await suspendOwnerProjects(db, row.owner_sub, now);
  return false;
}
async function suspendOwnerProjects(db, ownerSub, now) {
  await db.run(`UPDATE experiences
     SET status = 'disabled', suspended_for_billing = 1, updated_at = ?
     WHERE owner_sub = ? AND status = 'published' AND payment_status <> 'paid'`, [now, ownerSub]);
}
async function restoreSuspendedProjects(db, ownerSub, now) {
  await db.run(`UPDATE experiences
     SET status = 'published', suspended_for_billing = 0, updated_at = ?
     WHERE owner_sub = ? AND suspended_for_billing = 1 AND status = 'disabled'
       AND payment_status <> 'paid'`, [now, ownerSub]);
  await db.run(`UPDATE experiences SET suspended_for_billing = 0
     WHERE owner_sub = ? AND suspended_for_billing = 1 AND payment_status = 'paid'`, [ownerSub]);
}
async function ownerPassState(db, ownerSub, now, paywall = true) {
  const state = await readPassState(db, ownerSub, now);
  if (!paywall || state.active)
    await restoreSuspendedProjects(db, ownerSub, now);
  else
    await suspendOwnerProjects(db, ownerSub, now);
  return state;
}
async function syncPassEffect(db, effect, now) {
  if (effect.state.active)
    await restoreSuspendedProjects(db, effect.owner, now);
  else
    await suspendOwnerProjects(db, effect.owner, now);
}
async function applyBillingEvent(db, event, paywall = true) {
  const now = Date.now();
  const syncEffect = async (effect) => {
    if (effect && paywall)
      await syncPassEffect(db, effect, now);
  };
  if (event.kind === "paid") {
    await markExperiencePaid(db, event.experienceId, event.paymentId, event.sessionId);
    return;
  }
  if (event.kind === "pass_paid") {
    await syncEffect(await applyPassPurchase(db, {
      provider: event.provider,
      ownerId: event.ownerId,
      packageKey: event.packageKey,
      paymentId: event.paymentId,
      sessionId: event.sessionId,
      eventAt: event.eventAt,
      now
    }));
    return;
  }
  if (event.kind === "revoked") {
    if (!(event.reason === "refund" && event.partial)) {
      await revokeExperiencePayment(db, event.paymentId, event.reason);
    }
    await syncEffect(event.reason === "refund" ? await applyPassRefund(db, event.paymentId, event.eventAt, now) : await applyPassDisputeRemoval(db, event.paymentId, event.disputeId ?? event.paymentId, event.eventAt, now));
    return;
  }
  await restoreExperiencePayment(db, event.paymentId);
  await syncEffect(await applyPassDisputeRestore(db, event.paymentId, event.disputeId, event.eventAt, now));
}
function buildTargetJson(row, meta, baseUrl, targetImagePath = `${baseUrl}/api/public/experiences/${row.slug}/target.jpg`) {
  const crop = meta.crop;
  return {
    type: "PLANAR",
    properties: {
      top: crop.top,
      left: crop.left,
      width: crop.width,
      height: crop.height,
      isRotated: false,
      originalWidth: crop.originalWidth,
      originalHeight: crop.originalHeight
    },
    imagePath: targetImagePath,
    metadata: null,
    name: `stillplay-${row.id}`,
    resources: {
      originalImage: "source.jpg",
      croppedImage: "target.jpg",
      thumbnailImage: "target.jpg",
      luminanceImage: "target.jpg"
    },
    created: row.target_updated_at || row.created_at,
    updated: row.target_updated_at || row.updated_at
  };
}
function publicExperienceFor(row, meta, slug, baseUrl, targetImagePath) {
  return {
    slug,
    title: row.title,
    caption: row.caption,
    mp4Url: row.video_hosted_url || row.mp4_url || "",
    fallbackMp4Url: row.video_hosted_url && row.mp4_url ? row.mp4_url : "",
    videoWidth: row.video_width,
    videoHeight: row.video_height,
    fitMode: row.fit_mode,
    theme: "white",
    target: buildTargetJson(row, meta, baseUrl, targetImagePath)
  };
}
function isRecord2(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function createApp(authenticate = currentUser, options = {}) {
  const app = new Hono;
  function runInBackground(c, task) {
    if (options.background) {
      options.background(task);
      return;
    }
    try {
      c.executionCtx.waitUntil(task);
    } catch {}
  }
  function startHostCopy(c, db, row) {
    if (!ownVideoConfigured(c.env))
      return;
    if (row.video_provider !== "mux" || row.video_status !== "ready")
      return;
    if (!row.mp4_url || !row.mux_asset_id || row.video_hosted_url)
      return;
    const assetId = row.mux_asset_id;
    const sourceUrl = row.mp4_url;
    const claimedAt = Date.now();
    const task = (async () => {
      const claimed = await db.first(`UPDATE experiences SET video_host_claimed_at = ?
         WHERE id = ? AND mux_asset_id = ? AND video_hosted_url IS NULL
           AND (video_host_claimed_at IS NULL OR video_host_claimed_at < ?)
         RETURNING id`, [claimedAt, row.id, assetId, claimedAt - HOST_CLAIM_TTL_MS]);
      if (!claimed)
        return;
      const hosted = await copyVideoToHost(c.env, { assetId, sourceUrl });
      if (hosted) {
        const saved = await db.first(`UPDATE experiences
           SET video_hosted_url = ?, video_host_claimed_at = NULL
           WHERE id = ? AND mux_asset_id = ? AND mp4_url = ? AND video_hosted_url IS NULL
             AND video_host_claimed_at = ?
           RETURNING id`, [hosted, row.id, assetId, sourceUrl, claimedAt]);
        if (!saved)
          await deleteHostedVideo(c.env, assetId);
        return;
      }
      await db.run("UPDATE experiences SET video_host_claimed_at = NULL WHERE id = ? AND video_host_claimed_at = ?", [row.id, claimedAt]);
    })().catch(async (error) => {
      console.error("Video host copy failed", error instanceof Error ? error.message : error);
      try {
        await db.run("UPDATE experiences SET video_host_claimed_at = NULL WHERE id = ? AND video_host_claimed_at = ?", [row.id, claimedAt]);
      } catch {}
    });
    runInBackground(c, task);
  }
  app.get("/api/health", (c) => c.json({ ok: true }));
  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  app.all("/api/auth/*", async (c) => {
    const auth = c.env.AUTH;
    if (!auth)
      return c.json({ error: "Sign-in setup is unavailable." }, 503);
    let response;
    try {
      response = await auth.handler(c.req.raw);
    } catch (error) {
      console.error("Auth handler failed", error instanceof Error ? error.message : error);
      const origin = appOrigin(c.req.raw, c.env) ?? new URL(c.req.url).origin;
      const location = new URL("/", origin);
      location.searchParams.set("error", "auth_unavailable");
      response = new Response(null, {
        status: 302,
        headers: { Location: location.toString() }
      });
    }
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "private, no-store");
    return new Response(response.body, { status: response.status, headers });
  });
  app.get("/api/health/readiness", (c) => {
    const mux = muxConfigured(c.env);
    const database = Boolean(c.env.DB);
    const storage = Boolean(c.env.FILES);
    return c.json({
      ok: database && storage,
      demo: !mux,
      mux,
      database,
      storage,
      mode: sessionMode(c.req.raw, c.env)
    });
  });
  app.get("/api/session", async (c) => {
    const user = await authenticate(c.req.raw, c.env);
    let pass = { active: false, expiresAt: null };
    if (user && c.env.DB) {
      await ensureSchema(c.env.DB);
      pass = await ownerPassState(c.env.DB, user.id, Date.now(), paywallEnabled(c.env));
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
      imageBaseUrl: MUX_IMAGE_BASE
    });
  });
  const serveAr = async (c) => {
    if (!c.env.ASSETS)
      return c.text("AR page not found.", 404);
    let response = await c.env.ASSETS.fetch(new Request(new URL("/ar.html", c.req.url), {
      method: "GET",
      headers: c.req.raw.headers
    }));
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (location) {
        response = await c.env.ASSETS.fetch(new Request(new URL(location, c.req.url), {
          method: "GET",
          headers: c.req.raw.headers
        }));
      }
    }
    if (!response.ok)
      return c.text("AR page not found.", 404);
    const headers = new Headers(response.headers);
    headers.set("X-Robots-Tag", "noindex, nofollow");
    headers.set("Cache-Control", "no-cache");
    return new Response(response.body, { status: response.status, headers });
  };
  app.get("/e/preview/:token", serveAr);
  app.get("/e/preview/:token/", serveAr);
  app.get("/e/:slug", serveAr);
  app.get("/e/:slug/", serveAr);
  app.get("/api/public/experiences/:slug", async (c) => {
    const slug = c.req.param("slug");
    if (slug === DEMO_SLUG) {
      c.header("Cache-Control", "public, max-age=30");
      return c.json({ experience: DEMO_EXPERIENCE });
    }
    if (!c.env.DB)
      return c.json({ error: "This experience is unavailable." }, 404);
    await ensureSchema(c.env.DB);
    const row = await getExperienceRowBySlug(c.env.DB, slug);
    if (!row || row.status !== "published" || !row.slug) {
      return c.json({ error: "This experience is unavailable." }, 404);
    }
    if (!await publicAccessAllowed(c.env.DB, row, Date.now(), paywallEnabled(c.env))) {
      return c.json({ error: "This experience is unavailable." }, 404);
    }
    const meta = parseTargetMeta(row.target_meta);
    if (!meta || !row.mp4_url) {
      return c.json({ error: "This experience is unavailable." }, 404);
    }
    const base = publicBaseUrl(c.req.raw, c.env);
    const experience = publicExperienceFor(row, meta, row.slug, base, `${base}/api/public/experiences/${row.slug}/target.jpg`);
    c.header("Cache-Control", "public, max-age=30");
    return c.json({ experience });
  });
  app.get("/api/public/experiences/:slug/target.jpg", async (c) => {
    const slug = c.req.param("slug");
    if (!c.env.DB || !c.env.FILES)
      return c.json({ error: "Not found." }, 404);
    await ensureSchema(c.env.DB);
    const row = await getExperienceRowBySlug(c.env.DB, slug);
    if (!row || row.status !== "published" || !row.target_meta) {
      return c.json({ error: "Not found." }, 404);
    }
    if (!await publicAccessAllowed(c.env.DB, row, Date.now(), paywallEnabled(c.env))) {
      return c.json({ error: "Not found." }, 404);
    }
    const file = await c.env.FILES.get(targetKey(row.id));
    if (!file)
      return c.json({ error: "Not found." }, 404);
    return new Response(file.bytes, {
      headers: {
        "Content-Type": file.contentType,
        "Cache-Control": "public, max-age=60",
        "Access-Control-Allow-Origin": "*"
      }
    });
  });
  app.get("/api/public/preview/:token", async (c) => {
    if (!c.env.DB)
      return c.json({ error: "This experience is unavailable." }, 404);
    await ensureSchema(c.env.DB);
    const token = c.req.param("token");
    const row = await getExperienceRowByPreviewToken(c.env.DB, token);
    const meta = row ? parseTargetMeta(row.target_meta) : null;
    if (!row || !meta || !row.mp4_url) {
      return c.json({ error: "This experience is unavailable." }, 404);
    }
    const base = publicBaseUrl(c.req.raw, c.env);
    const experience = publicExperienceFor(row, meta, row.slug ?? "preview", base, `${base}/api/public/preview/${token}/target.jpg`);
    c.header("Cache-Control", "private, no-store");
    return c.json({ experience });
  });
  app.get("/api/public/preview/:token/target.jpg", async (c) => {
    if (!c.env.DB || !c.env.FILES)
      return c.json({ error: "Not found." }, 404);
    await ensureSchema(c.env.DB);
    const row = await getExperienceRowByPreviewToken(c.env.DB, c.req.param("token"));
    if (!row || !row.target_meta)
      return c.json({ error: "Not found." }, 404);
    const file = await c.env.FILES.get(targetKey(row.id));
    if (!file)
      return c.json({ error: "Not found." }, 404);
    return new Response(file.bytes, {
      headers: {
        "Content-Type": file.contentType,
        "Cache-Control": "private, no-store",
        "Access-Control-Allow-Origin": "*"
      }
    });
  });
  app.post("/api/webhooks/mux", async (c) => {
    if (!c.env.DB || !c.env.MUX_WEBHOOK_SECRET) {
      return c.json({ error: "Webhook is not configured." }, 503);
    }
    const rawBody = await c.req.text();
    const valid = await verifyMuxWebhook(c.env.MUX_WEBHOOK_SECRET, rawBody, c.req.header("mux-signature") || null);
    if (!valid)
      return c.json({ error: "Invalid signature." }, 401);
    let payload = null;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return c.json({ error: "Invalid payload." }, 400);
    }
    const data = payload?.data || {};
    await ensureSchema(c.env.DB);
    let row = null;
    if (typeof data.passthrough === "string") {
      row = await getExperienceRow(c.env.DB, data.passthrough);
    }
    if (!row && typeof data.upload_id === "string") {
      row = await findExperienceByMuxUpload(c.env.DB, data.upload_id);
    }
    if (!row && typeof data.id === "string") {
      row = await findExperienceByMuxUpload(c.env.DB, data.id) || await findExperienceByMuxAsset(c.env.DB, data.id);
    }
    if (!row && typeof data.asset_id === "string") {
      row = await findExperienceByMuxAsset(c.env.DB, data.asset_id);
    }
    if (row) {
      const synced = await syncExperienceVideo(c.env, c.env.DB, row.id);
      if (synced)
        startHostCopy(c, c.env.DB, synced);
    }
    return c.json({ ok: true });
  });
  app.post("/api/webhooks/dodo", async (c) => {
    if (!c.env.DB)
      return c.json({ error: "Webhook is not configured." }, 503);
    const billing = billingEngineFor(c.req.raw, c.env);
    if (!billing || billing.mode === "test") {
      return c.json({ error: "Webhook is not configured." }, 503);
    }
    const rawBody = await c.req.text();
    const result = await billing.verifyWebhook(rawBody, {
      id: c.req.header("webhook-id") ?? null,
      timestamp: c.req.header("webhook-timestamp") ?? null,
      signature: c.req.header("webhook-signature") ?? null
    });
    if (!result.ok) {
      return result.error === "invalid_payload" ? c.json({ error: "Invalid payload." }, 400) : c.json({ error: "Invalid signature." }, 401);
    }
    if (result.event) {
      await ensureSchema(c.env.DB);
      await applyBillingEvent(c.env.DB, result.event, paywallEnabled(c.env));
    }
    return c.json({ received: true });
  });
  const ownerMiddleware = async (c, next) => {
    const user = await authenticate(c.req.raw, c.env);
    if (!user)
      return c.json({ error: "Sign in required." }, 401);
    if (!["GET", "HEAD"].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env);
      if (!origin || !isSameOriginRequest(c.req.raw, origin)) {
        return c.json({ error: "Cross-origin request refused." }, 403);
      }
    }
    if (!c.env.DB || !c.env.FILES) {
      return c.json({ error: "This app is still being set up. Please try again later." }, 503);
    }
    await ensureSchema(c.env.DB);
    c.set("user", user);
    c.set("db", c.env.DB);
    c.set("files", c.env.FILES);
    await next();
  };
  app.use("/api/experiences", ownerMiddleware);
  app.use("/api/experiences/*", ownerMiddleware);
  app.use("/api/billing", ownerMiddleware);
  app.use("/api/billing/*", ownerMiddleware);
  const limitMiddleware = bodyLimit({
    maxSize: MAX_REQUEST_BYTES,
    onError: (c) => c.json({ error: "Request is too large." }, 413)
  });
  app.use("/api/experiences", limitMiddleware);
  app.use("/api/experiences/*", limitMiddleware);
  app.get("/api/experiences", async (c) => {
    const rows = await c.get("db").all(`SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE owner_sub = ? ORDER BY updated_at DESC, id DESC LIMIT 500`, [c.get("user").id]);
    return c.json({ experiences: rows.map((row) => experienceFor(c, row)) });
  });
  app.post("/api/experiences", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (!isRecord2(body))
      return c.json({ error: "Invalid request." }, 400);
    if (body.title !== undefined && (typeof body.title !== "string" || body.title.trim().length > 80)) {
      return c.json({ error: "Title must be 80 characters or fewer." }, 400);
    }
    const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : "Untitled project";
    const id = crypto.randomUUID();
    const previewToken = await uniquePreviewToken(c.get("db"));
    const now = Date.now();
    await c.get("db").run(`INSERT INTO experiences (id, owner_sub, title, preview_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`, [id, c.get("user").id, title, previewToken, now, now]);
    const row = await getExperienceRow(c.get("db"), id, c.get("user").id);
    return c.json({ experience: experienceFor(c, row) }, 201);
  });
  app.get("/api/experiences/:id", async (c) => {
    const row = await getExperienceRow(c.get("db"), c.req.param("id"), c.get("user").id);
    return row ? c.json({ experience: experienceFor(c, row) }) : c.json({ error: "Project not found." }, 404);
  });
  app.patch("/api/experiences/:id", async (c) => {
    const existing = await getExperienceRow(c.get("db"), c.req.param("id"), c.get("user").id);
    if (!existing)
      return c.json({ error: "Project not found." }, 404);
    const body = await c.req.json().catch(() => null);
    if (!isRecord2(body))
      return c.json({ error: "Invalid request." }, 400);
    const allowed = [
      "title",
      "mode",
      "cardSize",
      "theme",
      "borderStyle",
      "borderColor",
      "caption",
      "fitMode"
    ];
    if (Object.keys(body).some((key) => !allowed.includes(key))) {
      return c.json({ error: "Unknown field." }, 400);
    }
    const sets = [];
    const values = [];
    if ("title" in body) {
      if (typeof body.title !== "string" || !body.title.trim() || body.title.trim().length > 80) {
        return c.json({ error: "Title must be between 1 and 80 characters." }, 400);
      }
      sets.push("title = ?");
      values.push(body.title.trim());
    }
    if ("mode" in body) {
      if (body.mode !== "together" && body.mode !== "front_back") {
        return c.json({ error: "Invalid layout mode." }, 400);
      }
      sets.push("layout_mode = ?");
      values.push(body.mode);
    }
    if ("cardSize" in body) {
      if (!CARD_SIZES.some((size) => size.id === body.cardSize)) {
        return c.json({ error: "Invalid card size." }, 400);
      }
      sets.push("card_size = ?");
      values.push(body.cardSize);
    }
    if ("theme" in body) {
      if (!["cream", "white", "ink", "forest", "blush"].includes(body.theme)) {
        return c.json({ error: "Invalid theme." }, 400);
      }
      sets.push("theme = ?");
      values.push(body.theme);
    }
    if ("borderStyle" in body) {
      if (!["none", "hairline", "double", "dashed"].includes(body.borderStyle)) {
        return c.json({ error: "Invalid border style." }, 400);
      }
      sets.push("border_style = ?");
      values.push(body.borderStyle);
    }
    if ("borderColor" in body) {
      if (!["ink", "forest", "clay", "slate"].includes(body.borderColor)) {
        return c.json({ error: "Invalid border color." }, 400);
      }
      sets.push("border_color = ?");
      values.push(body.borderColor);
    }
    if ("caption" in body) {
      if (typeof body.caption !== "string" || body.caption.trim().length > 60) {
        return c.json({ error: "Caption must be 60 characters or fewer." }, 400);
      }
      sets.push("caption = ?");
      values.push(body.caption.trim());
    }
    if ("fitMode" in body) {
      if (body.fitMode !== "fill" && body.fitMode !== "fit") {
        return c.json({ error: "Invalid video fit." }, 400);
      }
      sets.push("fit_mode = ?");
      values.push(body.fitMode);
    }
    if (!sets.length)
      return c.json({ error: "Nothing to update." }, 400);
    const clearsTarget = "cardSize" in body && isLandscapeCard(existing.card_size) !== isLandscapeCard(body.cardSize);
    if (clearsTarget) {
      sets.push("target_meta = NULL", "target_updated_at = NULL");
      sets.push("status = CASE WHEN status = 'published' THEN 'draft' ELSE status END");
    }
    sets.push("updated_at = ?");
    values.push(Date.now(), c.req.param("id"), c.get("user").id);
    const row = await c.get("db").first(`UPDATE experiences SET ${sets.join(", ")} WHERE id = ? AND owner_sub = ? RETURNING ${EXPERIENCE_COLUMNS}`, values);
    if (row && clearsTarget)
      await c.get("files").delete(targetKey(row.id));
    return row ? c.json({ experience: experienceFor(c, row) }) : c.json({ error: "Project not found." }, 404);
  });
  app.post("/api/experiences/:id/preview-link", async (c) => {
    const row = await getExperienceRow(c.get("db"), c.req.param("id"), c.get("user").id);
    if (!row)
      return c.json({ error: "Project not found." }, 404);
    const body = await c.req.json().catch(() => ({}));
    const renew = isRecord2(body) && body.renew === true;
    if (row.preview_token && !renew)
      return c.json({ experience: experienceFor(c, row) });
    const token = await uniquePreviewToken(c.get("db"));
    await c.get("db").run("UPDATE experiences SET preview_token = ? WHERE id = ?", [token, row.id]);
    const updated = await getExperienceRow(c.get("db"), row.id, c.get("user").id);
    return c.json({ experience: experienceFor(c, updated) });
  });
  app.delete("/api/experiences/:id/preview-link", async (c) => {
    const row = await getExperienceRow(c.get("db"), c.req.param("id"), c.get("user").id);
    if (!row)
      return c.json({ error: "Project not found." }, 404);
    if (row.preview_token) {
      await c.get("db").run("UPDATE experiences SET preview_token = NULL WHERE id = ?", [row.id]);
    }
    const updated = await getExperienceRow(c.get("db"), row.id, c.get("user").id);
    return c.json({ experience: experienceFor(c, updated) });
  });
  app.post("/api/experiences/:id/checkout", async (c) => {
    const db = c.get("db");
    const userId = c.get("user").id;
    let row = await getExperienceRow(db, c.req.param("id"), userId);
    if (!row)
      return c.json({ error: "Project not found." }, 404);
    const paidResponse = (current) => c.json({ paid: true, checkoutUrl: null, experience: experienceFor(c, current) });
    const pendingUrl = (current, now) => current.payment_status !== "paid" && current.checkout_url && current.checkout_session_id && !current.checkout_session_id.startsWith(CHECKOUT_CLAIM_PREFIX) && current.checkout_started_at !== null && now - current.checkout_started_at < CHECKOUT_SESSION_TTL_MS ? current.checkout_url : null;
    if (row.payment_status === "paid")
      return paidResponse(row);
    const existingUrl = pendingUrl(row, Date.now());
    if (existingUrl)
      return c.json({ paid: false, checkoutUrl: existingUrl });
    const billing = billingEngineFor(c.req.raw, c.env);
    if (!billing)
      return c.json({ error: "Payments are not set up yet." }, 503);
    const origin = appOrigin(c.req.raw, c.env);
    if (!origin)
      return c.json({ error: "App origin is not configured." }, 503);
    for (let attempt = 0;attempt < CHECKOUT_WAIT_ATTEMPTS; attempt++) {
      const now = Date.now();
      if (row.payment_status === "paid")
        return paidResponse(row);
      const reusable = pendingUrl(row, now);
      if (reusable)
        return c.json({ paid: false, checkoutUrl: reusable });
      const claimId = `${CHECKOUT_CLAIM_PREFIX}${crypto.randomUUID()}`;
      await db.run(`UPDATE experiences
         SET checkout_session_id = ?, checkout_url = NULL, checkout_started_at = ?
         WHERE id = ? AND owner_sub = ? AND payment_status = 'unpaid'
           AND (
             checkout_session_id IS NULL
             OR checkout_started_at IS NULL
             OR checkout_started_at <= ?
             OR (checkout_session_id LIKE 'claim:%' AND checkout_started_at <= ?)
           )`, [
        claimId,
        now,
        row.id,
        userId,
        now - CHECKOUT_SESSION_TTL_MS,
        now - CHECKOUT_CLAIM_TTL_MS
      ]);
      const claimed = await getExperienceRow(db, row.id, userId);
      if (!claimed)
        return c.json({ error: "Project not found." }, 404);
      row = claimed;
      if (row.payment_status === "paid")
        return paidResponse(row);
      if (row.checkout_session_id !== claimId) {
        await new Promise((resolve) => setTimeout(resolve, CHECKOUT_WAIT_MS));
        const refreshed = await getExperienceRow(db, row.id, userId);
        if (!refreshed)
          return c.json({ error: "Project not found." }, 404);
        row = refreshed;
        continue;
      }
      let checkout;
      try {
        checkout = await billing.createCheckout({
          purpose: "project",
          experienceId: row.id,
          ownerEmail: c.get("user").email,
          origin
        });
      } catch (error) {
        console.error("Checkout failed", error instanceof Error ? error.message : error);
        await db.run(`UPDATE experiences
           SET checkout_session_id = NULL, checkout_url = NULL, checkout_started_at = NULL
           WHERE id = ? AND checkout_session_id = ? AND payment_status = 'unpaid'`, [row.id, claimId]);
        return c.json({ error: "Could not start checkout. Please try again." }, 502);
      }
      if (!checkout.url) {
        await markExperiencePaid(db, row.id, checkout.id, checkout.id);
        const updated = await getExperienceRow(db, row.id, userId);
        return c.json({ paid: true, checkoutUrl: null, experience: experienceFor(c, updated) });
      }
      await db.run(`UPDATE experiences
         SET checkout_session_id = ?, checkout_url = ?, checkout_started_at = ?
         WHERE id = ? AND checkout_session_id = ? AND payment_status = 'unpaid'`, [checkout.id, checkout.url, Date.now(), row.id, claimId]);
      const saved = await getExperienceRow(db, row.id, userId);
      if (!saved)
        return c.json({ error: "Project not found." }, 404);
      if (saved.payment_status === "paid")
        return paidResponse(saved);
      return c.json({ paid: false, checkoutUrl: saved.checkout_url ?? checkout.url });
    }
    return c.json({ error: "Checkout is already starting. Please try again." }, 409);
  });
  app.post("/api/billing/pass/checkout", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isRecord2(body))
      return c.json({ error: "Choose a pass package." }, 400);
    const pkg = passPackageFor(body.package);
    if (!pkg)
      return c.json({ error: "Choose a pass package." }, 400);
    const billing = billingEngineFor(c.req.raw, c.env);
    if (!billing)
      return c.json({ error: "Payments are not set up yet." }, 503);
    if (!billing.passes)
      return c.json({ error: "Prepaid passes are not set up yet." }, 503);
    const origin = appOrigin(c.req.raw, c.env);
    if (!origin)
      return c.json({ error: "App origin is not configured." }, 503);
    const db = c.get("db");
    const userId = c.get("user").id;
    const pendingUrl = (current, now) => current && current.package_key === pkg.key && current.checkout_url && current.checkout_session_id && !current.checkout_session_id.startsWith(CHECKOUT_CLAIM_PREFIX) && current.checkout_started_at !== null && now - current.checkout_started_at < CHECKOUT_SESSION_TTL_MS ? current.checkout_url : null;
    await db.run(`INSERT INTO pass_checkouts (owner_sub, provider, package_key, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (owner_sub) DO NOTHING`, [userId, billing.mode, pkg.key, Date.now()]);
    let row = await getPassCheckoutRow(db, userId);
    if (!row)
      return c.json({ error: "Could not start pass checkout." }, 500);
    const existingUrl = pendingUrl(row, Date.now());
    if (existingUrl) {
      return c.json({
        pass: await readPassState(db, userId, Date.now()),
        checkoutUrl: existingUrl
      });
    }
    for (let attempt = 0;attempt < CHECKOUT_WAIT_ATTEMPTS; attempt++) {
      const now = Date.now();
      row = await getPassCheckoutRow(db, userId);
      if (!row)
        return c.json({ error: "Could not start pass checkout." }, 500);
      const reusable = pendingUrl(row, now);
      if (reusable) {
        return c.json({
          pass: await readPassState(db, userId, now),
          checkoutUrl: reusable
        });
      }
      const claimId = `${CHECKOUT_CLAIM_PREFIX}${crypto.randomUUID()}`;
      await db.run(`UPDATE pass_checkouts
         SET package_key = ?, checkout_session_id = ?, checkout_url = NULL,
             checkout_started_at = ?, updated_at = ?
         WHERE owner_sub = ?
           AND (
             checkout_session_id IS NULL
             OR checkout_started_at IS NULL
             OR checkout_started_at <= ?
             OR (checkout_session_id LIKE 'claim:%' AND checkout_started_at <= ?)
             OR (package_key <> ? AND checkout_session_id NOT LIKE 'claim:%')
           )`, [
        pkg.key,
        claimId,
        now,
        now,
        userId,
        now - CHECKOUT_SESSION_TTL_MS,
        now - CHECKOUT_CLAIM_TTL_MS,
        pkg.key
      ]);
      const claimed = await getPassCheckoutRow(db, userId);
      if (!claimed)
        return c.json({ error: "Could not start pass checkout." }, 500);
      row = claimed;
      if (row.checkout_session_id !== claimId) {
        await new Promise((resolve) => setTimeout(resolve, CHECKOUT_WAIT_MS));
        continue;
      }
      let checkout;
      try {
        checkout = await billing.createCheckout({
          purpose: "pass",
          ownerId: userId,
          packageKey: pkg.key,
          ownerEmail: c.get("user").email,
          origin
        });
      } catch (error) {
        console.error("Pass checkout failed", error instanceof Error ? error.message : error);
        await db.run(`UPDATE pass_checkouts
           SET checkout_session_id = NULL, checkout_url = NULL, checkout_started_at = NULL,
               updated_at = ?
           WHERE owner_sub = ? AND checkout_session_id = ?`, [Date.now(), userId, claimId]);
        return c.json({ error: "Could not start pass checkout. Please try again." }, 502);
      }
      if (!checkout.url) {
        const started = Date.now();
        await db.run(`UPDATE pass_checkouts
           SET checkout_session_id = NULL, checkout_url = NULL, checkout_started_at = NULL,
               updated_at = ?
           WHERE owner_sub = ? AND checkout_session_id = ?`, [started, userId, claimId]);
        const effect = await applyPassPurchase(db, {
          provider: billing.mode,
          ownerId: userId,
          packageKey: pkg.key,
          paymentId: checkout.id,
          sessionId: null,
          eventAt: started,
          now: started
        });
        if (effect && paywallEnabled(c.env))
          await syncPassEffect(db, effect, started);
        return c.json({ pass: await readPassState(db, userId, Date.now()), checkoutUrl: null });
      }
      const savedAt = Date.now();
      await db.run(`UPDATE pass_checkouts
         SET checkout_session_id = ?, checkout_url = ?, checkout_started_at = ?, updated_at = ?
         WHERE owner_sub = ? AND checkout_session_id = ?`, [checkout.id, checkout.url, savedAt, savedAt, userId, claimId]);
      const saved = await getPassCheckoutRow(db, userId);
      if (!saved)
        return c.json({ error: "Could not start pass checkout." }, 500);
      if (saved.checkout_session_id === checkout.id && saved.checkout_url) {
        return c.json({
          pass: await readPassState(db, userId, Date.now()),
          checkoutUrl: saved.checkout_url
        });
      }
      return c.json({ error: "Pass checkout is already starting. Please try again." }, 409);
    }
    return c.json({ error: "Pass checkout is already starting. Please try again." }, 409);
  });
  app.post("/api/experiences/:id/video-upload", async (c) => {
    if (!muxConfigured(c.env)) {
      return c.json({
        error: "Video upload needs Mux keys. Add MUX_TOKEN_ID and MUX_TOKEN_SECRET to the server environment."
      }, 503);
    }
    const row = await getExperienceRow(c.get("db"), c.req.param("id"), c.get("user").id);
    if (!row)
      return c.json({ error: "Project not found." }, 404);
    const body = await c.req.json().catch(() => ({}));
    const fileName = isRecord2(body) && typeof body.fileName === "string" ? body.fileName.trim().slice(0, 200) : null;
    const origin = appOrigin(c.req.raw, c.env);
    if (!origin)
      return c.json({ error: "App origin is not configured." }, 503);
    let upload;
    try {
      upload = await createMuxUpload(c.env, origin, row.id);
    } catch {
      return c.json({ error: "Mux could not start the upload. Check the Mux keys and try again." }, 502);
    }
    if (!upload?.url || !upload?.id) {
      return c.json({ error: "Mux did not return an upload link." }, 502);
    }
    const now = Date.now();
    if (row.mux_asset_id || row.mux_upload_id) {
      try {
        await deleteMuxVideo(c.env, { assetId: row.mux_asset_id, uploadId: row.mux_upload_id });
      } catch {
        return c.json({
          error: "Could not remove the old video from Mux. The project was not changed. Try again."
        }, 502);
      }
    }
    await deleteHostedVideo(c.env, row.mux_asset_id ?? "");
    await c.get("db").run(`UPDATE experiences
         SET video_provider = 'mux', video_status = 'uploading', video_error = NULL,
             mux_upload_id = ?, mux_asset_id = NULL, mux_playback_id = NULL, mp4_url = NULL,
             video_hosted_url = NULL, video_host_claimed_at = NULL,
             video_duration = NULL, video_width = NULL, video_height = NULL, video_file_name = ?,
             source_kind = NULL, source_time = NULL, source_updated_at = NULL,
             target_meta = NULL, target_updated_at = NULL,
             status = CASE WHEN status = 'published' THEN 'draft' ELSE status END, updated_at = ?
         WHERE id = ?`, [upload.id, fileName, now, row.id]);
    await Promise.all([
      c.get("files").delete(sourceKey(row.id)),
      c.get("files").delete(targetKey(row.id))
    ]);
    const updated = await getExperienceRow(c.get("db"), row.id, c.get("user").id);
    return c.json({
      uploadUrl: upload.url,
      uploadId: upload.id,
      experience: experienceFor(c, updated)
    });
  });
  app.post("/api/experiences/:id/demo-video", async (c) => {
    const row = await getExperienceRow(c.get("db"), c.req.param("id"), c.get("user").id);
    if (!row)
      return c.json({ error: "Project not found." }, 404);
    const now = Date.now();
    if (row.mux_asset_id || row.mux_upload_id) {
      try {
        await deleteMuxVideo(c.env, { assetId: row.mux_asset_id, uploadId: row.mux_upload_id });
      } catch {
        return c.json({
          error: "Could not remove the old video from Mux. The project was not changed. Try again."
        }, 502);
      }
    }
    await deleteHostedVideo(c.env, row.mux_asset_id ?? "");
    await c.get("db").run(`UPDATE experiences
         SET video_provider = 'demo', video_status = 'ready', video_error = NULL,
             mux_upload_id = NULL, mux_asset_id = NULL, mux_playback_id = NULL,
             mp4_url = ?, video_hosted_url = NULL, video_host_claimed_at = NULL,
             video_duration = ?, video_width = ?,
             video_height = ?, video_file_name = ?,
             source_kind = NULL, source_time = NULL, source_updated_at = NULL,
             target_meta = NULL, target_updated_at = NULL,
             status = CASE WHEN status = 'published' THEN 'draft' ELSE status END, updated_at = ?
         WHERE id = ?`, [
      DEMO_VIDEO.mp4Url,
      DEMO_VIDEO.duration,
      DEMO_VIDEO.width,
      DEMO_VIDEO.height,
      DEMO_VIDEO.fileName,
      now,
      row.id
    ]);
    await Promise.all([
      c.get("files").delete(sourceKey(row.id)),
      c.get("files").delete(targetKey(row.id))
    ]);
    const updated = await getExperienceRow(c.get("db"), row.id, c.get("user").id);
    return c.json({ experience: experienceFor(c, updated) });
  });
  app.get("/api/experiences/:id/video-status", async (c) => {
    const row = await getExperienceRow(c.get("db"), c.req.param("id"), c.get("user").id);
    if (!row)
      return c.json({ error: "Project not found." }, 404);
    const synced = row.video_provider === "mux" ? await syncExperienceVideo(c.env, c.get("db"), row.id) : row;
    if (synced)
      startHostCopy(c, c.get("db"), synced);
    return c.json({ experience: experienceFor(c, synced || row) });
  });
  app.post("/api/experiences/:id/source", async (c) => {
    const row = await getExperienceRow(c.get("db"), c.req.param("id"), c.get("user").id);
    if (!row)
      return c.json({ error: "Project not found." }, 404);
    const body = await c.req.json().catch(() => null);
    if (!isRecord2(body))
      return c.json({ error: "Invalid request." }, 400);
    const now = Date.now();
    let bytes = null;
    let kind = "image";
    let time = null;
    if (body.kind === "image") {
      bytes = decodeJpegDataUrl(body.dataUrl, MAX_IMAGE_BYTES);
      if (!bytes) {
        return c.json({ error: "Upload a JPEG image up to 3 MB." }, 400);
      }
    } else if (body.kind === "frame") {
      if (typeof body.time !== "number" || !Number.isFinite(body.time) || body.time < 0) {
        return c.json({ error: "Pick a valid frame time." }, 400);
      }
      if (row.video_status !== "ready") {
        return c.json({ error: "Add a video first." }, 400);
      }
      if (row.video_duration && body.time > row.video_duration + 0.05) {
        return c.json({ error: "That frame is past the end of the video." }, 400);
      }
      if (typeof body.dataUrl === "string") {
        bytes = decodeJpegDataUrl(body.dataUrl, MAX_IMAGE_BYTES);
        if (!bytes) {
          return c.json({ error: "The frame was too large or not a JPEG." }, 400);
        }
      } else {
        if (!row.mux_playback_id) {
          return c.json({ error: "This video has no Mux playback yet." }, 400);
        }
        const url = muxThumbnailUrl({
          playbackId: row.mux_playback_id,
          time: body.time,
          width: 1600
        });
        let response;
        try {
          response = await fetch(url);
        } catch {
          return c.json({ error: "Could not get that frame from Mux. Try again." }, 502);
        }
        if (!response.ok) {
          return c.json({ error: "Could not get that frame from Mux. Try again." }, 502);
        }
        const buffer = new Uint8Array(await response.arrayBuffer());
        if (buffer.length > MAX_IMAGE_BYTES || !isJpeg(buffer)) {
          return c.json({ error: "The frame was too large or not a JPEG." }, 400);
        }
        bytes = buffer;
      }
      kind = "frame";
      time = body.time;
    } else {
      return c.json({ error: "Choose an image or a video frame." }, 400);
    }
    await c.get("files").put(sourceKey(row.id), bytes, "image/jpeg");
    await c.get("files").delete(targetKey(row.id));
    await c.get("db").run(`UPDATE experiences
         SET source_kind = ?, source_time = ?, source_updated_at = ?,
             target_meta = NULL, target_updated_at = NULL,
             status = CASE WHEN status = 'published' THEN 'draft' ELSE status END, updated_at = ?
         WHERE id = ?`, [kind, time, now, now, row.id]);
    const updated = await getExperienceRow(c.get("db"), row.id, c.get("user").id);
    return c.json({ experience: experienceFor(c, updated) });
  });
  app.put("/api/experiences/:id/target", async (c) => {
    const row = await getExperienceRow(c.get("db"), c.req.param("id"), c.get("user").id);
    if (!row)
      return c.json({ error: "Project not found." }, 404);
    if (!row.source_kind)
      return c.json({ error: "Add a photo or frame first." }, 400);
    const body = await c.req.json().catch(() => null);
    if (!isRecord2(body))
      return c.json({ error: "Invalid request." }, 400);
    if (!isCropRect(body.crop, getPhotoAspect(row.card_size))) {
      const shape = isLandscapeCard(row.card_size) ? "4:3 landscape" : "3:4 portrait";
      return c.json({ error: `The photo window must be a ${shape} crop inside the image.` }, 400);
    }
    const quality = body.quality;
    if (!isRecord2(quality) || !["good", "weak", "flat"].includes(quality.level) || typeof quality.score !== "number" || !Number.isFinite(quality.score) || quality.score < 0 || quality.score > 100 || !Array.isArray(quality.reasons) || quality.reasons.length > 5 || quality.reasons.some((reason) => typeof reason !== "string" || reason.length > 200)) {
      return c.json({ error: "Invalid photo check result." }, 400);
    }
    if (quality.level === "flat") {
      return c.json({ error: "This photo has too little detail to track. Pick another frame or image." }, 400);
    }
    const bytes = decodeJpegDataUrl(body.luminanceDataUrl, MAX_TARGET_BYTES);
    if (!bytes)
      return c.json({ error: "The tracking image is missing or too large." }, 400);
    const meta = {
      crop: body.crop,
      quality: {
        level: quality.level,
        score: Math.round(quality.score),
        reasons: quality.reasons
      }
    };
    const now = Date.now();
    await c.get("files").put(targetKey(row.id), bytes, "image/jpeg");
    await c.get("db").run("UPDATE experiences SET target_meta = ?, target_updated_at = ?, updated_at = ? WHERE id = ?", [
      JSON.stringify(meta),
      now,
      now,
      row.id
    ]);
    const updated = await getExperienceRow(c.get("db"), row.id, c.get("user").id);
    return c.json({ experience: experienceFor(c, updated) });
  });
  app.get("/api/experiences/:id/asset/:kind", async (c) => {
    const row = await getExperienceRow(c.get("db"), c.req.param("id"), c.get("user").id);
    if (!row)
      return c.json({ error: "Project not found." }, 404);
    const kind = c.req.param("kind");
    if (kind !== "source" && kind !== "target")
      return c.json({ error: "Not found." }, 404);
    const file = await c.get("files").get(kind === "source" ? sourceKey(row.id) : targetKey(row.id));
    if (!file)
      return c.json({ error: "Not found." }, 404);
    return new Response(file.bytes, {
      headers: {
        "Content-Type": file.contentType,
        "Cache-Control": "private, no-store"
      }
    });
  });
  app.post("/api/experiences/:id/publish", async (c) => {
    const row = await getExperienceRow(c.get("db"), c.req.param("id"), c.get("user").id);
    if (!row)
      return c.json({ error: "Project not found." }, 404);
    const now = Date.now();
    const paywall = paywallEnabled(c.env);
    const hasAccess = !paywall || row.payment_status === "paid" || await ownerPassActive(c.get("db"), row.owner_sub, now);
    if (!hasAccess) {
      await suspendOwnerProjects(c.get("db"), row.owner_sub, now);
      return c.json({
        error: "Publishing is locked. Buy a prepaid pass or pay for this project before you publish it."
      }, 402);
    }
    const meta = parseTargetMeta(row.target_meta);
    if (row.video_status !== "ready" || !row.mp4_url) {
      return c.json({ error: "Wait for the video to finish processing first." }, 400);
    }
    if (!row.source_kind || !row.source_updated_at) {
      return c.json({ error: "Add a photo or pick a frame first." }, 400);
    }
    if (!meta || !row.target_updated_at) {
      return c.json({ error: "Save the photo crop and tracking target first." }, 400);
    }
    if (meta.quality.level === "flat") {
      return c.json({ error: "This photo has too little detail to track." }, 400);
    }
    if (!isCropRect(meta.crop, getPhotoAspect(row.card_size))) {
      return c.json({ error: "The photo window does not match the card orientation. Save the photo window again." }, 400);
    }
    const [sourcePresent, targetPresent] = await Promise.all([
      c.get("files").head(sourceKey(row.id)),
      c.get("files").head(targetKey(row.id))
    ]);
    if (!sourcePresent || !targetPresent) {
      return c.json({ error: "The photo files are missing. Save the photo again." }, 400);
    }
    const slug = row.slug || await uniqueSlug(c.get("db"));
    const viaPass = paywall && row.payment_status !== "paid";
    await c.get("db").run("UPDATE experiences SET status = 'published', slug = ?, suspended_for_billing = 0, pass_published = ?, updated_at = ? WHERE id = ?", [slug, viaPass ? 1 : 0, now, row.id]);
    const updated = await getExperienceRow(c.get("db"), row.id, c.get("user").id);
    return c.json({ experience: experienceFor(c, updated) });
  });
  app.post("/api/experiences/:id/disable", async (c) => {
    const row = await getExperienceRow(c.get("db"), c.req.param("id"), c.get("user").id);
    if (!row)
      return c.json({ error: "Project not found." }, 404);
    if (row.status !== "published") {
      return c.json({ error: "Only a published project can be disabled." }, 400);
    }
    await c.get("db").run("UPDATE experiences SET status = 'disabled', suspended_for_billing = 0, updated_at = ? WHERE id = ?", [Date.now(), row.id]);
    const updated = await getExperienceRow(c.get("db"), row.id, c.get("user").id);
    return c.json({ experience: experienceFor(c, updated) });
  });
  app.delete("/api/experiences/:id", async (c) => {
    const row = await getExperienceRow(c.get("db"), c.req.param("id"), c.get("user").id);
    if (!row)
      return c.json({ error: "Project not found." }, 404);
    if (row.mux_asset_id || row.mux_upload_id) {
      try {
        await deleteMuxVideo(c.env, { assetId: row.mux_asset_id, uploadId: row.mux_upload_id });
      } catch (error) {
        console.error("Mux cleanup failed", error instanceof Error ? error.message : error);
        return c.json({
          error: "Could not delete the video from Mux. The project was not deleted. Try again."
        }, 502);
      }
    }
    await Promise.all([
      c.get("files").delete(sourceKey(row.id)),
      c.get("files").delete(targetKey(row.id))
    ]);
    await deleteHostedVideo(c.env, row.mux_asset_id ?? "");
    await c.get("db").run("DELETE FROM experiences WHERE id = ? AND owner_sub = ?", [row.id, c.get("user").id]);
    return c.json({ ok: true });
  });
  app.notFound((c) => c.req.path === "/api" || c.req.path.startsWith("/api/") ? c.json({ error: "Endpoint not found." }, 404) : c.env.ASSETS ? c.env.ASSETS.fetch(c.req.raw) : c.text("Not found.", 404));
  app.onError((error, c) => {
    console.error(error);
    return c.json({ error: "Something went wrong. Please try again." }, 500);
  });
  return app;
}

// src/worker/handler.ts
function createHandler(authenticate, options) {
  const app = createApp(authenticate, options);
  return async (request, env, executionCtx) => {
    try {
      return await app.fetch(request, env, executionCtx);
    } catch {
      return Response.json({ error: "The app is unavailable. Please try again later." }, {
        status: 503,
        headers: { "Cache-Control": "private, no-store" }
      });
    }
  };
}

// src/worker/vercel.ts
import { attachDatabasePool } from "@vercel/functions";
import { neon } from "@neondatabase/serverless";
import { Pool } from "pg";

// src/worker/betterauth.ts
import { betterAuth } from "better-auth";
function createAuthEngine(config) {
  const ownerEmail = normalizeEmail(config.ownerEmail);
  const auth = betterAuth({
    baseURL: config.origin,
    secret: config.secret,
    database: config.database,
    trustedOrigins: [config.origin],
    socialProviders: {
      google: {
        clientId: config.googleClientId,
        clientSecret: config.googleClientSecret,
        prompt: "select_account",
        requireEmailVerification: true
      }
    },
    account: {
      accountLinking: { enabled: false }
    },
    user: {
      validateUserInfo: ({ user }) => {
        const email = typeof user.email === "string" ? normalizeEmail(user.email) : "";
        if (!email || email !== ownerEmail) {
          return {
            error: "not_allowed",
            errorDescription: "This Google account is not allowed to sign in."
          };
        }
        if (user.emailVerified !== true) {
          return {
            error: "email_not_verified",
            errorDescription: "This Google account is not allowed to sign in."
          };
        }
        return;
      }
    },
    onAPIError: {
      errorURL: `${new URL(config.origin).origin}/`
    }
  });
  return {
    handler: (request) => auth.handler(request),
    async getSession(request) {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session)
        return null;
      return {
        user: {
          id: session.user.id,
          email: session.user.email,
          name: session.user.name || undefined,
          emailVerified: session.user.emailVerified
        }
      };
    }
  };
}

// src/worker/pg.ts
function placeholders(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}
function postgresDatabase(client) {
  return {
    async all(sql, params = []) {
      return client.query(placeholders(sql), params);
    },
    async first(sql, params = []) {
      const rows = await client.query(placeholders(sql), params);
      return rows[0] ?? null;
    },
    async run(sql, params = []) {
      await client.query(placeholders(sql), params);
    }
  };
}
function postgresFiles(client) {
  return {
    async put(key, bytes, contentType) {
      await client.query(`INSERT INTO files (key, content_type, data, updated_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (key) DO UPDATE SET
           content_type = EXCLUDED.content_type,
           data = EXCLUDED.data,
           updated_at = EXCLUDED.updated_at`, [key, contentType, Buffer.from(bytes).toString("base64"), Date.now()]);
    },
    async get(key) {
      const rows = await client.query("SELECT content_type, data FROM files WHERE key = $1", [key]);
      const row = rows[0];
      if (!row)
        return null;
      return {
        bytes: new Uint8Array(Buffer.from(row.data, "base64")),
        contentType: row.content_type
      };
    },
    async head(key) {
      const rows = await client.query("SELECT key FROM files WHERE key = $1", [key]);
      return rows.length > 0;
    },
    async delete(key) {
      await client.query("DELETE FROM files WHERE key = $1", [key]);
    }
  };
}

// src/worker/vercel.ts
function neonClient(url) {
  const sql = neon(url);
  return {
    async query(text, params = []) {
      return await sql.query(text, params);
    }
  };
}
function createAuthPool(connectionString) {
  const pool = new Pool({
    connectionString,
    max: 2,
    idleTimeoutMillis: 1e4,
    connectionTimeoutMillis: 1e4,
    allowExitOnIdle: true
  });
  pool.on("error", (error) => {
    console.error("Postgres pool error", error instanceof Error ? error.message : error);
  });
  attachDatabasePool(pool);
  return pool;
}
function envFromValues(values, createClient = neonClient) {
  const origin = normalizeOrigin(values.APP_ORIGIN);
  const ownerEmail = values.OWNER_EMAIL?.trim();
  const googleClientId = values.GOOGLE_CLIENT_ID?.trim();
  const googleClientSecret = values.GOOGLE_CLIENT_SECRET?.trim();
  const secret = values.BETTER_AUTH_SECRET?.trim();
  const env = {
    APP_ORIGIN: origin,
    OWNER_EMAIL: ownerEmail,
    GOOGLE_CLIENT_ID: googleClientId,
    GOOGLE_CLIENT_SECRET: googleClientSecret,
    BETTER_AUTH_SECRET: secret,
    MUX_TOKEN_ID: values.MUX_TOKEN_ID,
    MUX_TOKEN_SECRET: values.MUX_TOKEN_SECRET,
    MUX_WEBHOOK_SECRET: values.MUX_WEBHOOK_SECRET,
    R2_ACCOUNT_ID: values.R2_ACCOUNT_ID?.trim(),
    R2_ACCESS_KEY_ID: values.R2_ACCESS_KEY_ID?.trim(),
    R2_SECRET_ACCESS_KEY: values.R2_SECRET_ACCESS_KEY?.trim(),
    R2_BUCKET: values.R2_BUCKET?.trim(),
    R2_PUBLIC_BASE_URL: values.R2_PUBLIC_BASE_URL?.trim(),
    DODO_API_KEY: values.DODO_API_KEY?.trim(),
    DODO_PRODUCT_ID: values.DODO_PRODUCT_ID?.trim(),
    DODO_PASS_1M_PRODUCT_ID: values.DODO_PASS_1M_PRODUCT_ID?.trim(),
    DODO_PASS_3M_PRODUCT_ID: values.DODO_PASS_3M_PRODUCT_ID?.trim(),
    DODO_PASS_12M_PRODUCT_ID: values.DODO_PASS_12M_PRODUCT_ID?.trim(),
    DODO_WEBHOOK_SECRET: values.DODO_WEBHOOK_SECRET?.trim(),
    DODO_API_BASE_URL: values.DODO_API_BASE_URL?.trim(),
    PAYWALL_ENABLED: values.PAYWALL_ENABLED?.trim()
  };
  const databaseUrl = values.DATABASE_URL?.trim();
  if (databaseUrl) {
    const client = createClient(databaseUrl);
    env.DB = postgresDatabase(client);
    env.FILES = postgresFiles(client);
    env.POSTGRES = true;
    if (origin && ownerEmail && googleClientId && googleClientSecret && secret) {
      try {
        env.AUTH = createAuthEngine({
          origin,
          ownerEmail,
          googleClientId,
          googleClientSecret,
          secret,
          database: createAuthPool(databaseUrl)
        });
      } catch (error) {
        console.error("Sign-in setup failed", error instanceof Error ? error.message : error);
      }
    }
  }
  return env;
}
var cached;
function vercelEnv() {
  cached ??= envFromValues(process.env);
  return cached;
}

// src/worker/vercel-entry.ts
function createVercelFunction(authenticate, getEnv = vercelEnv) {
  const handle = createHandler(authenticate, {
    background: (task) => {
      waitUntil(task);
    }
  });
  return {
    fetch(request) {
      return handle(request, getEnv());
    }
  };
}
var vercel_entry_default = createVercelFunction();
export {
  vercel_entry_default as default,
  createVercelFunction
};
