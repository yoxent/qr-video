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
const MAX_ENTRIES = 4
const MAX_TOTAL_BYTES = 300 * 1024 * 1024
const MIN_FREE_BYTES = 8 * 1024 * 1024

type VideoEntry = {
  videoUrl: string
  targetKey: string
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
): Promise<void> {
  try {
    const existing = await readEntry(db, videoUrl)
    await writeEntry(db, {
      videoUrl,
      targetKey: targetKey || existing?.targetKey || '',
      size: size || existing?.size || 0,
      lastUsedAt: Date.now(),
    })
  } catch {
    // The cache still works without the index.
  }
}

/** Only cross-origin videos (Mux) are cached. Same-origin demo files use the HTTP cache. */
export function isCacheableVideoUrl(videoUrl: string): boolean {
  if (!videoUrl) return false
  try {
    const url = new URL(videoUrl, window.location.href)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
    return url.origin !== window.location.origin
  } catch {
    return false
  }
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
}): Promise<string | null> {
  const { videoUrl, targetKey } = options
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
    await rememberVideo(await openDb(), videoUrl, blob.size, targetKey)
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

/**
 * Download the full video once and keep it in the Cache API. Runs in the
 * background and never throws. Skips when data saver or low space is reported.
 */
export async function cacheVideo(options: {
  videoUrl: string
  targetKey?: string
}): Promise<boolean> {
  const { videoUrl, targetKey } = options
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
      await rememberVideo(db, videoUrl, 0, targetKey)
      return true
    }

    const response = await fetch(videoUrl)
    if (!response.ok || response.status !== 200) return false
    const declared = Number(response.headers.get('content-length') || 0)
    if (declared > MAX_TOTAL_BYTES) return false
    const blob = await response.blob()
    if (!blob.size || blob.size > MAX_TOTAL_BYTES) return false
    if (!(await hasRoomFor(blob.size))) return false

    const stored = new Response(blob, {
      status: 200,
      headers: { 'Content-Type': response.headers.get('content-type') || 'video/mp4' },
    })
    await cache.put(videoUrl, stored)
    await rememberVideo(db, videoUrl, blob.size, targetKey)
    await pruneCache(db, videoUrl)
    return true
  } catch {
    return false
  }
}
