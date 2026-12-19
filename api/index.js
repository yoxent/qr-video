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
  return normalizeOrigin(env.APP_ORIGIN) || (isLocalPreview(request, env) ? new URL(request.url).origin : null);
}
function publicBaseUrl(request, env) {
  return appOrigin(request, env) || new URL(request.url).origin;
}
function isSameOriginRequest(request, origin) {
  return request.headers.get("origin") === origin;
}

// src/worker/db.ts
var schema = [
  `CREATE TABLE IF NOT EXISTS experiences (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    slug TEXT UNIQUE,
    video_status TEXT NOT NULL DEFAULT 'none',
    video_error TEXT,
    video_provider TEXT,
    mux_asset_id TEXT,
    mux_upload_id TEXT,
    mux_playback_id TEXT,
    mp4_url TEXT,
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
    caption TEXT NOT NULL DEFAULT '',
    fit_mode TEXT NOT NULL DEFAULT 'fill',
    created_at DOUBLE PRECISION NOT NULL,
    updated_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS experiences_owner_updated ON experiences(owner_sub, updated_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS experiences_mux_upload ON experiences(mux_upload_id)`,
  `CREATE INDEX IF NOT EXISTS experiences_mux_asset ON experiences(mux_asset_id)`,
  `CREATE TABLE IF NOT EXISTS files (
    key TEXT PRIMARY KEY,
    content_type TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at DOUBLE PRECISION NOT NULL
  )`
];
var ready = new WeakMap;
function ensureSchema(db) {
  let pending = ready.get(db);
  if (!pending) {
    pending = (async () => {
      for (const sql of schema)
        await db.run(sql);
    })().catch((error) => {
      ready.delete(db);
      throw error;
    });
    ready.set(db, pending);
  }
  return pending;
}
var EXPERIENCE_COLUMNS = "id, owner_sub, title, status, slug, video_status, video_error, video_provider, mux_asset_id, mux_upload_id, mux_playback_id, mp4_url, video_duration, video_width, video_height, video_file_name, source_kind, source_time, source_updated_at, target_meta, target_updated_at, layout_mode, card_size, theme, caption, fit_mode, created_at, updated_at";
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
    video: {
      status: row.video_status,
      error: row.video_error,
      provider: row.video_provider === "mux" || row.video_provider === "demo" ? row.video_provider : null,
      assetId: row.mux_asset_id,
      uploadId: row.mux_upload_id,
      playbackId: row.mux_playback_id,
      mp4Url: row.mp4_url,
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
      caption: row.caption,
      fitMode: row.fit_mode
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
async function findExperienceByMuxUpload(db, uploadId) {
  return db.first(`SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE mux_upload_id = ?`, [uploadId]);
}
async function findExperienceByMuxAsset(db, assetId) {
  return db.first(`SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE mux_asset_id = ?`, [assetId]);
}

// src/worker/mux.ts
var MAX_VIDEO_SECONDS = 180;
var MIN_VIDEO_SHORT_SIDE = 720;
var MUX_IMAGE_BASE = "https://image.mux.com";
var MUX_API_BASE = "https://api.mux.com";
var MUX_STREAM_BASE = "https://stream.mux.com";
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
    throw new Error(message);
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
async function deleteMuxAsset(env, assetId) {
  if (!muxConfigured(env))
    return;
  try {
    await muxRequest(env, `/video/v1/assets/${encodeURIComponent(assetId)}`, {
      method: "DELETE"
    });
  } catch {}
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
    await deleteMuxAsset(env, assetId);
    await db.run(`UPDATE experiences
       SET video_status = 'rejected', video_error = ?, mux_asset_id = NULL,
           mux_playback_id = NULL, mp4_url = NULL, video_duration = ?,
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

// src/worker/app.ts
var MAX_IMAGE_BYTES = 3 * 1024 * 1024;
var MAX_TARGET_BYTES = 1.5 * 1024 * 1024;
var MAX_REQUEST_BYTES = 4.5 * 1024 * 1024;
var SLUG_ALPHABET = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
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
function sourceKey(id) {
  return `experiences/${id}/source.jpg`;
}
function targetKey(id) {
  return `experiences/${id}/target.jpg`;
}
function experienceFor(c, row) {
  return mapExperience(row, publicBaseUrl(c.req.raw, c.env));
}
function buildTargetJson(row, meta, baseUrl) {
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
    imagePath: `${baseUrl}/api/public/experiences/${row.slug}/target.jpg`,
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
function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function createApp(authenticate = currentUser) {
  const app = new Hono;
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
  app.get("/api/session", async (c) => c.json({
    user: await authenticate(c.req.raw, c.env),
    mode: sessionMode(c.req.raw, c.env),
    database: Boolean(c.env.DB),
    storage: Boolean(c.env.FILES),
    mux: muxConfigured(c.env),
    publicBaseUrl: publicBaseUrl(c.req.raw, c.env),
    imageBaseUrl: MUX_IMAGE_BASE
  }));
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
    const meta = parseTargetMeta(row.target_meta);
    if (!meta || !row.mp4_url) {
      return c.json({ error: "This experience is unavailable." }, 404);
    }
    const base = publicBaseUrl(c.req.raw, c.env);
    const experience = {
      slug: row.slug,
      title: row.title,
      caption: row.caption,
      mp4Url: row.mp4_url,
      videoWidth: row.video_width,
      videoHeight: row.video_height,
      fitMode: row.fit_mode,
      theme: row.theme,
      target: buildTargetJson(row, meta, base)
    };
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
    if (row)
      await syncExperienceVideo(c.env, c.env.DB, row.id);
    return c.json({ ok: true });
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
  const limitMiddleware = bodyLimit({
    maxSize: MAX_REQUEST_BYTES,
    onError: (c) => c.json({ error: "Request is too large." }, 413)
  });
  app.use("/api/experiences", limitMiddleware);
  app.use("/api/experiences/*", limitMiddleware);
  app.get("/api/experiences", async (c) => {
    const rows = await c.get("db").all(`SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE owner_sub = ? ORDER BY updated_at DESC, id DESC LIMIT 100`, [c.get("user").id]);
    return c.json({ experiences: rows.map((row) => experienceFor(c, row)) });
  });
  app.post("/api/experiences", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (!isRecord(body))
      return c.json({ error: "Invalid request." }, 400);
    if (body.title !== undefined && (typeof body.title !== "string" || body.title.trim().length > 80)) {
      return c.json({ error: "Title must be 80 characters or fewer." }, 400);
    }
    const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : "Untitled project";
    const id = crypto.randomUUID();
    const now = Date.now();
    await c.get("db").run(`INSERT INTO experiences (id, owner_sub, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`, [id, c.get("user").id, title, now, now]);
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
    if (!isRecord(body))
      return c.json({ error: "Invalid request." }, 400);
    const allowed = ["title", "mode", "cardSize", "theme", "caption", "fitMode"];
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
    const fileName = isRecord(body) && typeof body.fileName === "string" ? body.fileName.trim().slice(0, 200) : null;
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
    if (row.mux_asset_id)
      await deleteMuxAsset(c.env, row.mux_asset_id);
    await c.get("db").run(`UPDATE experiences
         SET video_provider = 'mux', video_status = 'uploading', video_error = NULL,
             mux_upload_id = ?, mux_asset_id = NULL, mux_playback_id = NULL, mp4_url = NULL,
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
    if (row.mux_asset_id)
      await deleteMuxAsset(c.env, row.mux_asset_id);
    await c.get("db").run(`UPDATE experiences
         SET video_provider = 'demo', video_status = 'ready', video_error = NULL,
             mux_upload_id = NULL, mux_asset_id = NULL, mux_playback_id = NULL,
             mp4_url = ?, video_duration = ?, video_width = ?,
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
    return c.json({ experience: experienceFor(c, synced || row) });
  });
  app.post("/api/experiences/:id/source", async (c) => {
    const row = await getExperienceRow(c.get("db"), c.req.param("id"), c.get("user").id);
    if (!row)
      return c.json({ error: "Project not found." }, 404);
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body))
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
        const url = new URL(`${MUX_IMAGE_BASE}/${row.mux_playback_id}/thumbnail.jpg`);
        url.searchParams.set("time", String(body.time));
        url.searchParams.set("width", "1600");
        url.searchParams.set("fit_mode", "preserve");
        let response;
        try {
          response = await fetch(url.toString());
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
    if (!isRecord(body))
      return c.json({ error: "Invalid request." }, 400);
    if (!isCropRect(body.crop, getPhotoAspect(row.card_size))) {
      const shape = isLandscapeCard(row.card_size) ? "4:3 landscape" : "3:4 portrait";
      return c.json({ error: `The photo window must be a ${shape} crop inside the image.` }, 400);
    }
    const quality = body.quality;
    if (!isRecord(quality) || !["good", "weak", "flat"].includes(quality.level) || typeof quality.score !== "number" || !Number.isFinite(quality.score) || quality.score < 0 || quality.score > 100 || !Array.isArray(quality.reasons) || quality.reasons.length > 5 || quality.reasons.some((reason) => typeof reason !== "string" || reason.length > 200)) {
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
    const now = Date.now();
    await c.get("db").run("UPDATE experiences SET status = 'published', slug = ?, updated_at = ? WHERE id = ?", [
      slug,
      now,
      row.id
    ]);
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
    await c.get("db").run("UPDATE experiences SET status = 'disabled', updated_at = ? WHERE id = ?", [
      Date.now(),
      row.id
    ]);
    const updated = await getExperienceRow(c.get("db"), row.id, c.get("user").id);
    return c.json({ experience: experienceFor(c, updated) });
  });
  app.delete("/api/experiences/:id", async (c) => {
    const row = await getExperienceRow(c.get("db"), c.req.param("id"), c.get("user").id);
    if (!row)
      return c.json({ error: "Project not found." }, 404);
    await Promise.all([
      c.get("files").delete(sourceKey(row.id)),
      c.get("files").delete(targetKey(row.id))
    ]);
    if (row.mux_asset_id)
      await deleteMuxAsset(c.env, row.mux_asset_id);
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
function createHandler(authenticate) {
  const app = createApp(authenticate);
  return async (request, env) => {
    try {
      return await app.fetch(request, env);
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
    MUX_WEBHOOK_SECRET: values.MUX_WEBHOOK_SECRET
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
  const handle = createHandler(authenticate);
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
