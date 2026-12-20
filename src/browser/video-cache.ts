import type { PublicExperience } from '../shared/types'

/**
 * Application-managed local video cache for faster repeat playback.
 *
 * The full 720p MP4 is kept in the Cache API, keyed by its Mux URL, so repeat
 * views do not use Mux delivery. A small IndexedDB index stores the file size,
 * last use, and the AR target key the video was cached for. This is a playback
 * cache only: the browser may evict it, and it is separate from the user-owned
 * download in the studio.
 */

const DB_NAME = 'stillplay-video-cache'
const DB_VERSION = 1
const STORE = 'videos'
const CACHE_NAME = 'stillplay-videos-v1'
const THUMB_CACHE_NAME = 'stillplay-thumbnails-v1'
const MAX_ENTRIES = 4
const MAX_TOTAL_BYTES = 300 * 1024 * 1024
const MIN_FREE_BYTES = 8 * 1024 * 1024
const MAX_THUMBNAILS = 64
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024

type VideoEntry = {
  videoUrl: string
  targetKey: string
  title: string
  size: number
  lastUsedAt: number
}

export type CachedVideo = {
  videoUrl: string
  title: string
  size: number
  lastUsedAt: number
}

type NetworkInformationLike = {
  saveData?: boolean
  effectiveType?: string
}

let dbPromise: Promise<IDBDatabase> | null = null

function supported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof caches !== 'undefined' &&
    typeof indexedDB !== 'undefined'
  )
}

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'videoUrl' })
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error || new Error('Could not open the video cache.'))
    }).catch((error) => {
      dbPromise = null
      throw error
    })
  }
  return dbPromise
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('Video cache index failed.'))
  })
}

async function readEntry(db: IDBDatabase, videoUrl: string): Promise<VideoEntry | null> {
  const tx = db.transaction(STORE, 'readonly')
  const result = await requestResult<VideoEntry | undefined>(tx.objectStore(STORE).get(videoUrl))
  return result ?? null
}

async function readAllEntries(db: IDBDatabase): Promise<VideoEntry[]> {
  const tx = db.transaction(STORE, 'readonly')
  return requestResult<VideoEntry[]>(tx.objectStore(STORE).getAll())
}

async function writeEntry(db: IDBDatabase, entry: VideoEntry): Promise<void> {
  const tx = db.transaction(STORE, 'readwrite')
  tx.objectStore(STORE).put(entry)
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error || new Error('Video cache index write failed.'))
  })
}

async function deleteEntry(db: IDBDatabase, videoUrl: string): Promise<void> {
  const tx = db.transaction(STORE, 'readwrite')
  tx.objectStore(STORE).delete(videoUrl)
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error || new Error('Video cache index delete failed.'))
  })
}

/** Record a cache hit or fill. Index failures never fail playback. */
async function rememberVideo(
  db: IDBDatabase,
  videoUrl: string,
  size: number,
  targetKey?: string,
  title?: string,
): Promise<void> {
  try {
    const existing = await readEntry(db, videoUrl)
    await writeEntry(db, {
      videoUrl,
      targetKey: targetKey || existing?.targetKey || '',
      title: title || existing?.title || '',
      size: size || existing?.size || 0,
      lastUsedAt: Date.now(),
    })
  } catch {
    // The cache still works without the index.
  }
}

function isCrossOriginHttpUrl(value: string): boolean {
  if (!value) return false
  try {
    const url = new URL(value, window.location.href)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
    return url.origin !== window.location.origin
  } catch {
    return false
  }
}

/** Only cross-origin videos (Mux) are cached. Same-origin demo files use the HTTP cache. */
export function isCacheableVideoUrl(videoUrl: string): boolean {
  return isCrossOriginHttpUrl(videoUrl)
}

/** Key for the AR target image this experience tracks. */
export function targetKeyFor(experience: PublicExperience): string {
  const { name, updated } = experience.target
  return `${name}|${updated}`
}

/**
 * Return a local object URL for a cached video, or null when it is not cached
 * or storage is not available. The caller must revoke the URL when done.
 * The video URL is the key; targetKey is recorded with the entry.
 */
export async function lookupLocalVideo(options: {
  videoUrl: string
  targetKey?: string
  title?: string
}): Promise<string | null> {
  const { videoUrl, targetKey, title } = options
  if (!supported() || !isCacheableVideoUrl(videoUrl)) return null
  try {
    const cache = await caches.open(CACHE_NAME)
    const response = await cache.match(videoUrl)
    if (!response || !response.ok) {
      if (response) await cache.delete(videoUrl)
      return null
    }
    const blob = await response.blob()
    if (!blob.size) {
      await cache.delete(videoUrl)
      return null
    }
    await rememberVideo(await openDb(), videoUrl, blob.size, targetKey, title)
    return URL.createObjectURL(blob)
  } catch {
    return null
  }
}

async function hasRoomFor(bytes: number): Promise<boolean> {
  if (!navigator.storage?.estimate) return true
  try {
    const { quota = 0, usage = 0 } = await navigator.storage.estimate()
    if (!quota) return true
    return quota - usage > Math.max(bytes * 1.5, MIN_FREE_BYTES)
  } catch {
    return true
  }
}

async function pruneCache(db: IDBDatabase, keepUrl: string): Promise<void> {
  const cache = await caches.open(CACHE_NAME)
  const entries = (await readAllEntries(db)).sort((a, b) => a.lastUsedAt - b.lastUsedAt)
  let count = entries.length
  let total = entries.reduce((sum, entry) => sum + (entry.size || 0), 0)
  for (const entry of entries) {
    if (count <= MAX_ENTRIES && total <= MAX_TOTAL_BYTES) break
    if (entry.videoUrl === keepUrl) continue
    await cache.delete(entry.videoUrl).catch(() => undefined)
    await deleteEntry(db, entry.videoUrl).catch(() => undefined)
    count -= 1
    total -= entry.size || 0
  }
}

async function countStreamBytes(body: ReadableStream<Uint8Array>): Promise<number> {
  const reader = body.getReader()
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
  }
  return total
}

async function pruneThumbnails(cache: Cache, keepUrl: string): Promise<void> {
  const keys = await cache.keys()
  let excess = keys.length - MAX_THUMBNAILS
  for (const request of keys) {
    if (excess <= 0) break
    if (request.url === keepUrl) continue
    await cache.delete(request).catch(() => undefined)
    excess -= 1
  }
}

/**
 * Return a local object URL for a Mux image thumbnail. On a cache miss the
 * image is fetched once and stored, so repeat loads do not contact Mux.
 * Pass fetchOnMiss: false to check the cache only and make no network request.
 * Returns null when the image cannot be used from cache. The caller must
 * revoke the returned URL when done.
 */
export async function loadLocalThumbnail(
  thumbnailUrl: string,
  options?: { fetchOnMiss?: boolean; signal?: AbortSignal },
): Promise<string | null> {
  if (!supported() || !isCrossOriginHttpUrl(thumbnailUrl)) return null
  try {
    const cache = await caches.open(THUMB_CACHE_NAME)
    const cached = await cache.match(thumbnailUrl)
    if (cached?.ok) {
      const cachedBlob = await cached.blob()
      if (cachedBlob.size) return URL.createObjectURL(cachedBlob)
      await cache.delete(thumbnailUrl)
    }
    if (options?.fetchOnMiss === false) return null
    const response = await fetch(thumbnailUrl, { signal: options?.signal })
    if (!response.ok || response.status !== 200) return null
    const blob = await response.blob()
    if (!blob.size || blob.size > MAX_THUMBNAIL_BYTES) return null
    await cache.put(
      thumbnailUrl,
      new Response(blob, {
        status: 200,
        headers: { 'Content-Type': response.headers.get('content-type') || 'image/jpeg' },
      }),
    )
    await pruneThumbnails(cache, thumbnailUrl)
    return URL.createObjectURL(blob)
  } catch {
    return null
  }
}

/**
 * List the videos stored in this browser's playback cache, newest use first.
 * Entries come from the Cache API; the index adds title, size, and last use.
 */
export async function listCachedVideos(): Promise<{
  supported: boolean
  videos: CachedVideo[]
}> {
  if (!supported()) return { supported: false, videos: [] }
  try {
    const cache = await caches.open(CACHE_NAME)
    const keys = await cache.keys()
    let entries: VideoEntry[] = []
    try {
      entries = await readAllEntries(await openDb())
    } catch {
      entries = []
    }
    const byUrl = new Map(entries.map((entry) => [entry.videoUrl, entry]))
    const videos = keys.map((request) => {
      const entry = byUrl.get(request.url)
      return {
        videoUrl: request.url,
        title: entry?.title || '',
        size: entry?.size || 0,
        lastUsedAt: entry?.lastUsedAt || 0,
      }
    })
    videos.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    return { supported: true, videos }
  } catch {
    return { supported: false, videos: [] }
  }
}

/** Remove all cached videos, thumbnails, and index rows in this browser. */
export async function clearCachedVideos(): Promise<void> {
  if (!supported()) return
  try {
    await caches.delete(CACHE_NAME)
  } catch {
    // Best effort: the browser can still evict the cache.
  }
  try {
    await caches.delete(THUMB_CACHE_NAME)
  } catch {
    // Thumbnails are small; a failed delete is not a blocker.
  }
  try {
    const db = await openDb()
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).clear()
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error || new Error('Video cache index clear failed.'))
    })
  } catch {
    // Without the index the cache still lists entries with an unknown size.
  }
}

/** Remove a cached video and its index row. Used when the local copy fails. */
export async function deleteCachedVideo(videoUrl: string): Promise<void> {
  if (!supported() || !isCacheableVideoUrl(videoUrl)) return
  try {
    const cache = await caches.open(CACHE_NAME)
    await cache.delete(videoUrl)
  } catch {
    // Best effort: lookupLocalVideo also drops an unreadable entry.
  }
  try {
    await deleteEntry(await openDb(), videoUrl)
  } catch {
    // The index row is optional.
  }
}

/**
 * Download the full video once and keep it in the Cache API. Runs in the
 * background and never throws. Skips when data saver or low space is reported.
 */
export async function cacheVideo(options: {
  videoUrl: string
  targetKey?: string
  title?: string
}): Promise<boolean> {
  const { videoUrl, targetKey, title } = options
  if (!supported() || !isCacheableVideoUrl(videoUrl)) return false
  if (typeof navigator.onLine === 'boolean' && !navigator.onLine) return false
  const connection = (navigator as Navigator & { connection?: NetworkInformationLike }).connection
  if (connection?.saveData) return false
  if (connection?.effectiveType && ['slow-2g', '2g'].includes(connection.effectiveType)) {
    return false
  }
  try {
    const cache = await caches.open(CACHE_NAME)
    const db = await openDb()
    if (await cache.match(videoUrl)) {
      await rememberVideo(db, videoUrl, 0, targetKey, title)
      return true
    }

    const response = await fetch(videoUrl)
    if (!response.ok || response.status !== 200 || !response.body) return false
    const declared = Number(response.headers.get('content-length') || 0)
    if (declared > MAX_TOTAL_BYTES) return false
    if (!(await hasRoomFor(declared))) return false

    // Stream the body straight into the cache. Buffering the whole video with
    // response.blob() would hold the full MP4 in memory during AR playback.
    const stored = new Response(response.body, {
      status: 200,
      headers: { 'Content-Type': response.headers.get('content-type') || 'video/mp4' },
    })
    await cache.put(videoUrl, stored)
    let size = declared
    if (!size) {
      // Content-Length was missing; count the stored bytes without buffering.
      const saved = await cache.match(videoUrl)
      size = saved?.body ? await countStreamBytes(saved.body) : 0
      if (!size || size > MAX_TOTAL_BYTES) {
        await cache.delete(videoUrl).catch(() => undefined)
        return false
      }
    }
    await rememberVideo(db, videoUrl, size, targetKey, title)
    await pruneCache(db, videoUrl)
    return true
  } catch {
    return false
  }
}
