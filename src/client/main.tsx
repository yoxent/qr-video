import { createAuthClient } from 'better-auth/react'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createRoot } from 'react-dom/client'
import {
  cacheVideo,
  clearCachedVideos,
  deleteCachedVideo,
  isCacheableVideoUrl,
  listCachedVideos,
  loadLocalThumbnail,
  lookupLocalVideo,
  type CachedVideo,
} from '../browser/video-cache'
import { cropFromView } from '../shared/crop'
import { DEMO_EXPERIENCE } from '../shared/demo'
import {
  BORDER_COLORS,
  BORDER_STYLES,
  LANDSCAPE_CARD_SIZES,
  PORTRAIT_CARD_SIZES,
  getPhotoAspect,
  isLandscapeCard,
} from '../shared/layout'
import { cardQrUrl, hasLiveQr } from '../shared/links'
import { muxThumbnailUrl } from '../shared/mux-image'
import { PASS_PACKAGES, type PassPackageKey } from '../shared/pass'
import { makeQrMatrix, type QrMatrix } from '../shared/qr'
import { bestFrames, sampleFrameTimes } from '../shared/trackability'
import type {
  CardSizeId,
  CropRect,
  Experience,
  LayoutMode,
  Session,
  TargetQuality,
  VideoFit,
} from '../shared/types'
import {
  analyzeFrameTrackability,
  canvasPngBlob,
  downloadBlob,
  loadImageFromBlob,
  loadImageFromUrl,
  makeCroppedPhoto,
  makeLuminance,
  qrPngBlob,
  renderCardSide,
  renderPreview,
  stillPngBlob,
  type CardSide,
  type PrintAssets,
  type PrintOptions,
} from './print'
import { zipFiles } from './zip'
import './style.css'

const authClient = createAuthClient()
const SIGN_IN_ERROR = 'This Google account is not allowed to sign in.'
const SIGN_IN_RETRY = 'Sign-in failed. Please try again.'

type ActionErrorSection =
  | 'title'
  | 'video'
  | 'photo'
  | 'crop'
  | 'layout'
  | 'publish'
  | 'copy'
  | 'downloads'
  | 'videoDownload'
  | 'test'

type StepId = 'video' | 'photo' | 'layout' | 'publish' | 'downloads' | 'test'

const STEPS: { id: StepId; num: string; label: string }[] = [
  { id: 'video', num: '1', label: 'Video' },
  { id: 'photo', num: '2', label: 'Photo' },
  { id: 'layout', num: '3', label: 'Layout' },
  { id: 'publish', num: '4', label: 'Publish' },
  { id: 'downloads', num: '5', label: 'Downloads' },
  { id: 'test', num: 'AR', label: 'Test' },
]

const ORIENTATION_PARTNER: Record<CardSizeId, CardSizeId> = {
  '4x6': '6x4',
  '5x7': '7x5',
  a6: 'a6l',
  '6x4': '4x6',
  '7x5': '5x7',
  a6l: 'a6',
}

/** Scroll so the step panel starts just below the sticky tab bar. */
function scrollToStepTop(step: StepId, tabs: HTMLDivElement | null) {
  const panel = document.getElementById(`step-panel-${step}`)
  if (!tabs || !panel) return
  const gap = parseFloat(getComputedStyle(tabs.parentElement ?? tabs).rowGap) || 0
  const panelTop = panel.getBoundingClientRect().top + window.scrollY
  window.scrollTo({
    top: Math.max(0, panelTop - tabs.offsetHeight - gap - 8),
    behavior: 'instant',
  })
}

function callbackErrorFromUrl(): string {
  const url = new URL(window.location.href)
  const code = url.searchParams.get('error')
  if (!code) return ''
  url.searchParams.delete('error')
  url.searchParams.delete('error_description')
  window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
  if (code === 'access_denied') return 'Google sign-in was cancelled.'
  if (code === 'not_allowed' || code === 'email_not_verified' || code === 'account_not_linked') {
    return SIGN_IN_ERROR
  }
  return SIGN_IN_RETRY
}

// The prepaid pass UI is deferred. Keep the pass code and backend; set this to true to show it again.
const PASS_UI_ENABLED = false
const PASS_BEFORE_KEY = 'stillplay-pass-before'

type CheckoutReturn = {
  status: 'success' | 'cancelled'
  projectId: string | null
  pass: boolean
  passBefore: number | null
}

function checkoutReturnFromUrl(): CheckoutReturn | null {
  const url = new URL(window.location.href)
  const status = url.searchParams.get('checkout')
  if (status !== 'success' && status !== 'cancelled') return null
  const projectId = url.searchParams.get('project')
  const pass = url.searchParams.get('pass') === '1'
  url.searchParams.delete('checkout')
  url.searchParams.delete('project')
  url.searchParams.delete('pass')
  window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
  let passBefore: number | null = null
  if (pass) {
    try {
      const stored = window.sessionStorage.getItem(PASS_BEFORE_KEY)
      window.sessionStorage.removeItem(PASS_BEFORE_KEY)
      if (stored !== null) {
        const value = Number(stored)
        if (Number.isFinite(value)) passBefore = value
      }
    } catch {
      passBefore = null
    }
  }
  return { status, projectId, pass, passBefore }
}

async function signInWithGoogle(): Promise<void> {
  try {
    const { error } = await authClient.signIn.social({
      provider: 'google',
      callbackURL: '/',
      errorCallbackURL: '/',
    })
    if (error) window.location.assign('/?error=signin_failed')
  } catch {
    window.location.assign('/?error=signin_failed')
  }
}

async function signOutOfStudio(): Promise<void> {
  try {
    await authClient.signOut()
  } finally {
    window.location.reload()
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  const body = (await response.json().catch(() => {
    throw new Error('Could not reach the studio. Please try again.')
  })) as T & { error?: string }
  if (!response.ok) throw new Error(body.error || 'The request failed. Please try again.')
  return body
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }
}

function formatDuration(seconds: number | null): string {
  if (!seconds || !Number.isFinite(seconds)) return ''
  const total = Math.round(seconds)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

function formatDate(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0) return 'Size unknown'
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function cachedVideoLabel(item: CachedVideo, current: Experience | null): string {
  if (item.title) return item.title
  if (current && item.videoUrl === current.video.mp4Url) return current.title || 'This project'
  try {
    const id = new URL(item.videoUrl).pathname.split('/').filter(Boolean)[0]
    return id ? `Video ${id.slice(0, 8)}…` : 'Video'
  } catch {
    return 'Video'
  }
}

// Small label for the Downloads step: where this project's video is served from.
function videoSourceLabel(
  video: Experience['video'],
  hostingOn: boolean,
): { text: string; hosted: boolean } | null {
  if (video.provider === 'demo') {
    return { text: 'This is the demo video. It plays from this site, not from Mux.', hosted: false }
  }
  if (video.provider !== 'mux' || video.status !== 'ready' || !video.mp4Url) return null
  if (video.hosted) {
    return { text: 'This video plays from your R2 copy.', hosted: true }
  }
  if (hostingOn) {
    return {
      text: 'This video still plays from Mux. The R2 copy is not ready yet.',
      hosted: false,
    }
  }
  return { text: 'This video plays from Mux. Copy to R2 is off.', hosted: false }
}

function probeVideo(file: File): Promise<{ duration: number; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const video = document.createElement('video')
    const timer = window.setTimeout(() => {
      cleanup()
      reject(new Error('Could not read the video file.'))
    }, 12000)
    const cleanup = () => {
      window.clearTimeout(timer)
      video.removeAttribute('src')
      video.load()
      URL.revokeObjectURL(url)
    }
    video.preload = 'metadata'
    video.onloadedmetadata = () => {
      const duration = video.duration
      const width = video.videoWidth
      const height = video.videoHeight
      cleanup()
      resolve({ duration, width, height })
    }
    video.onerror = () => {
      cleanup()
      reject(new Error('Could not read the video file.'))
    }
    video.src = url
  })
}

function uploadWithProgress(
  url: string,
  file: File,
  onProgress: (percent: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url)
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100))
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve()
      else reject(new Error('The video upload did not finish. Please try again.'))
    }
    xhr.onerror = () =>
      reject(new Error('The video upload was interrupted. Check your connection and try again.'))
    xhr.onabort = () => reject(new Error('The video upload was cancelled.'))
    xhr.send(file)
  })
}

async function fileToJpegDataUrl(file: File): Promise<string> {
  const image = await loadImageFromBlob(file)
  const encode = (maxDim: number, quality: number) => {
    const scale = Math.min(1, maxDim / Math.max(image.naturalWidth, image.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    const ctx = canvas.getContext('2d')!
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/jpeg', quality)
  }
  // Stay under the server's 3 MB image limit (about 4.2 MB as base64).
  const limit = 4_190_000
  let dataUrl = encode(2400, 0.92)
  if (dataUrl.length > limit) dataUrl = encode(1800, 0.86)
  if (dataUrl.length > limit) dataUrl = encode(1400, 0.8)
  if (dataUrl.length > limit) throw new Error('That image is too large. Use a smaller image.')
  return dataUrl
}

function captureVideoFrame(video: HTMLVideoElement, time: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
    const target = Math.max(0, Math.min(time, Math.max(0, duration - 0.05)))
    const timer = window.setTimeout(() => {
      cleanup()
      reject(new Error('Could not read that frame.'))
    }, 8000)
    const cleanup = () => {
      window.clearTimeout(timer)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('loadeddata', onReady)
    }
    const draw = () => {
      cleanup()
      if (!video.videoWidth || !video.videoHeight) {
        reject(new Error('Could not read that frame.'))
        return
      }
      const canvas = document.createElement('canvas')
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      canvas.getContext('2d')!.drawImage(video, 0, 0)
      resolve(canvas.toDataURL('image/jpeg', 0.9))
    }
    const onSeeked = () => draw()
    const onReady = () => {
      if (Math.abs(video.currentTime - target) < 0.01) draw()
      else video.currentTime = target
    }
    video.pause()
    video.addEventListener('seeked', onSeeked)
    if (video.readyState >= 1) {
      if (Math.abs(video.currentTime - target) < 0.01) {
        if (video.readyState >= 2) draw()
        else video.addEventListener('loadeddata', onReady)
      } else {
        video.currentTime = target
      }
    } else {
      video.addEventListener('loadeddata', onReady)
    }
  })
}

type FrameSuggestion = { time: number; quality: TargetQuality }

const QUALITY_SUMMARY_LABEL: Record<TargetQuality['level'], string> = {
  good: 'Good',
  weak: 'Weak',
  flat: 'Too flat',
}

// Scoring uses a 480 × 640 check, so a 480px Mux thumbnail is enough. It also
// matches the slider preview width, so both share one cache entry.
const MUX_SUGGESTION_WIDTH = 480

function waitForVideoFrame(video: HTMLVideoElement, time: number): Promise<void> {
  const duration =
    Number.isFinite(video.duration) && video.duration > 0 ? video.duration : time + 1
  const target = Math.max(0, Math.min(time, Math.max(0, duration - 0.05)))
  if (video.readyState >= 2 && Math.abs(video.currentTime - target) < 0.01) {
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    let timer = 0
    const finish = (error?: Error) => {
      window.clearTimeout(timer)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('error', onError)
      if (error) reject(error)
      else resolve()
    }
    const onSeeked = () => finish()
    const onError = () => finish(new Error('Could not read that frame.'))
    timer = window.setTimeout(() => finish(new Error('Could not read that frame.')), 8000)
    video.addEventListener('seeked', onSeeked)
    video.addEventListener('error', onError)
    video.currentTime = target
  })
}

function loadAnalysisVideo(url: string): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video')
    // Allow pixel reads when the video is served from another origin, such as Mux.
    if (isCacheableVideoUrl(url)) video.crossOrigin = 'anonymous'
    video.muted = true
    video.playsInline = true
    video.preload = 'auto'
    const timer = window.setTimeout(() => {
      cleanup()
      reject(new Error('The video did not load.'))
    }, 15000)
    const cleanup = () => {
      window.clearTimeout(timer)
      video.removeEventListener('loadeddata', onReady)
      video.removeEventListener('error', onError)
    }
    const onReady = () => {
      cleanup()
      resolve(video)
    }
    const onError = () => {
      cleanup()
      reject(new Error('The video did not load.'))
    }
    video.addEventListener('loadeddata', onReady)
    video.addEventListener('error', onError)
    video.src = url
  })
}

async function scoreMuxFrames(
  playbackId: string,
  times: number[],
  aspect: number,
): Promise<FrameSuggestion[]> {
  return Promise.all(
    times.map(async (time) => {
      const thumbUrl = muxThumbnailUrl({ playbackId, time, width: MUX_SUGGESTION_WIDTH })
      const localUrl = await loadLocalThumbnail(thumbUrl)
      try {
        const image = await loadImageFromUrl(localUrl || thumbUrl)
        return {
          time,
          quality: analyzeFrameTrackability(image, image.naturalWidth, image.naturalHeight, aspect),
        }
      } finally {
        if (localUrl) URL.revokeObjectURL(localUrl)
      }
    }),
  )
}

async function scoreVideoFrames(
  mp4Url: string,
  times: number[],
  aspect: number,
  isCancelled: () => boolean,
): Promise<FrameSuggestion[]> {
  const element = await loadAnalysisVideo(mp4Url)
  try {
    const scored: FrameSuggestion[] = []
    for (const time of times) {
      if (isCancelled()) break
      await waitForVideoFrame(element, time)
      if (!element.videoWidth || !element.videoHeight) continue
      scored.push({
        time,
        quality: analyzeFrameTrackability(element, element.videoWidth, element.videoHeight, aspect),
      })
    }
    return scored
  } finally {
    element.removeAttribute('src')
    element.load()
  }
}

const LANDING_STEPS = [
  {
    title: 'Upload a clip',
    body: 'Use a video up to 3 minutes and at least 720p, or start with the demo clip. The studio prepares a 1080p source for stills and a 720p file for AR.',
  },
  {
    title: 'Choose the photo',
    body: 'Upload an image or pick a frame from the video. Crop to a 3:4 or 4:3 window and check that the photo has enough detail to track.',
  },
  {
    title: 'Print and scan',
    body: 'Download the print files, publish a private link, and scan the QR on the printed card. Point your phone at the photo to play.',
  },
]

const LANDING_FEATURES = [
  {
    title: 'Plays over the photo',
    body: 'Point a phone camera at the printed photo. The video sits on the photo window and follows the card.',
  },
  {
    title: 'Print-ready files',
    body: 'Download 300-DPI PNGs of the QR code, the still photo, and the full card.',
  },
  {
    title: 'QR built in',
    body: 'The card gets a high error correction QR code. You can also export the QR as a PNG for your own design.',
  },
  {
    title: 'Two layouts',
    body: 'Put the photo and QR together on one card, or put the QR on the front and the photo on the back.',
  },
  {
    title: 'Trackability check',
    body: 'The studio checks contrast and edge detail before printing and flags photos that are too flat to track.',
  },
  {
    title: 'No app to install',
    body: 'Viewers scan the QR and the AR page opens in their phone browser. They do not need an account.',
  },
]

const LANDING_FAQ = [
  {
    q: 'Do people need an account to view a card?',
    a: 'No. They scan the QR, tap “Start camera”, and point their phone at the photo. Only the creator signs in to the studio.',
  },
  {
    q: 'What video lengths and formats work?',
    a: 'Clips up to 3 minutes and at least 720p, in common phone formats. Longer or smaller videos are rejected before they reach the card.',
  },
  {
    q: 'What card sizes can I print?',
    a: 'Portrait and landscape cards in 4 × 6 in, 5 × 7 in, and A6. Landscape cards use a 4:3 photo window. Cards print on plain white paper with an optional thin border and optional short caption.',
  },
]

function Landing({ session, error }: { session: Session | null; error: string }) {
  const canSignIn = session?.mode === 'google'
  const signIn = () => void signInWithGoogle()
  const needsSetup =
    session?.mode === 'setup' || Boolean(session && (!session.database || !session.storage))
  const demoQr = useMemo(
    () => (session ? makeQrMatrix(`${session.publicBaseUrl}/e/demo`) : null),
    [session?.publicBaseUrl],
  )
  const qrTotal = demoQr ? demoQr.size + 8 : 0

  return (
    <div className="landing">
      <header className="landing-nav">
        <a className="wordmark" href="/">
          Stillplay
        </a>
        <nav className="landing-links" aria-label="Page sections">
          <a href="#how-it-works">How it works</a>
          <a href="#features">Features</a>
          <a href="#printing">Printing</a>
          <a href="#faq">FAQ</a>
        </nav>
        <div className="landing-nav-actions">
          <a className="nav-text-link" href="/e/demo">
            Demo
          </a>
          {canSignIn ? (
            <button className="button" onClick={signIn}>
              Sign in with Google
            </button>
          ) : null}
        </div>
      </header>

      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}

      <main>
        <section className="landing-hero">
          <div className="landing-hero-copy">
            <span className="eyebrow">Photo cards that play video</span>
            <h1>Make a printed photo come alive.</h1>
            <p className="landing-lead">
              Upload a short clip, pick a still, and print a card. Scan the QR, point your phone at
              the photo, and the video plays over it.
            </p>
            <div className="landing-cta-row">
              {canSignIn ? (
                <button className="button primary large" onClick={signIn}>
                  Start creating
                </button>
              ) : null}
              <a className={`button ${canSignIn ? 'secondary' : 'primary'} large`} href="/e/demo">
                Open the demo
              </a>
            </div>
            {canSignIn ? (
              <p className="landing-note">
                Sign in with Google to save projects and make your own cards.
              </p>
            ) : needsSetup ? (
              <p className="notice">This app is still being set up. Please try again later.</p>
            ) : null}
            <ul className="landing-points" aria-label="Highlights">
              <li>4 × 6 in, 5 × 7 in, and A6</li>
              <li>Print-ready PNGs</li>
              <li>No app to install</li>
            </ul>
          </div>

          <div className="landing-hero-visual" aria-hidden="true">
            <div className="hero-card">
              <figure className="hero-photo">
                <img src="/landing/photo.jpg" alt="" />
                <span className="hero-play">
                  <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
                    <path d="M8 5v14l11-7z" />
                  </svg>
                </span>
              </figure>
              <div className="hero-strip">
                {demoQr ? (
                  <svg
                    className="hero-qr"
                    viewBox={`0 0 ${qrTotal} ${qrTotal}`}
                    shapeRendering="crispEdges"
                  >
                    <rect width={qrTotal} height={qrTotal} fill="#ffffff" />
                    {Array.from({ length: demoQr.size * demoQr.size }, (_, index) =>
                      demoQr.data[index] === 1 ? (
                        <rect
                          key={index}
                          x={4 + (index % demoQr.size)}
                          y={4 + Math.floor(index / demoQr.size)}
                          width="1"
                          height="1"
                          fill="#111111"
                        />
                      ) : null,
                    )}
                  </svg>
                ) : (
                  <span className="hero-qr hero-qr-empty" />
                )}
                <div className="hero-strip-text">
                  <strong>Demo card</strong>
                  <span>Scan · Point at the photo</span>
                </div>
              </div>
            </div>
            <span className="hero-tag hero-tag-top">Video plays over the photo</span>
            <span className="hero-tag hero-tag-bottom">Opens in the phone browser</span>
          </div>
        </section>

        <section id="how-it-works" className="landing-section">
          <div className="landing-section-head">
            <span className="eyebrow">How it works</span>
            <h2>Three steps from clip to card.</h2>
            <p>Everything happens in the studio and in your browser. No plug-in or phone app is needed.</p>
          </div>
          <ol className="landing-steps">
            {LANDING_STEPS.map((step, index) => (
              <li key={step.title} className="landing-step">
                <span className="landing-index">{String(index + 1).padStart(2, '0')}</span>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
              </li>
            ))}
          </ol>
        </section>

        <section id="features" className="landing-section">
          <div className="landing-section-head">
            <span className="eyebrow">Features</span>
            <h2>Built for the printed card.</h2>
            <p>
              From the first upload to the final print, the studio checks the details that make AR
              work.
            </p>
          </div>
          <div className="landing-features">
            {LANDING_FEATURES.map((feature, index) => (
              <article key={feature.title} className="landing-feature">
                <span className="landing-index">{String(index + 1).padStart(2, '0')}</span>
                <h3>{feature.title}</h3>
                <p>{feature.body}</p>
              </article>
            ))}
          </div>
        </section>

        <section id="printing" className="landing-section">
          <div className="landing-section-head">
            <span className="eyebrow">Printing</span>
            <h2>Print at 100%.</h2>
          </div>
          <div className="landing-specs">
            <div className="landing-spec">
              <strong>4 × 6 in</strong>
              <span>Standard photo card</span>
            </div>
            <div className="landing-spec">
              <strong>5 × 7 in</strong>
              <span>Portrait or landscape</span>
            </div>
            <div className="landing-spec">
              <strong>A6</strong>
              <span>105 × 148 mm</span>
            </div>
            <div className="landing-spec">
              <strong>300 DPI</strong>
              <span>PNG files</span>
            </div>
          </div>
          <p className="landing-print-note">
            Download the QR, still photo, and full card as 300-DPI PNGs. Keep the QR at least 25 mm
            wide on the printed card.
          </p>
        </section>

        <section className="landing-banner">
          <div>
            <span className="eyebrow">Try it</span>
            <h2>See a card play on your phone.</h2>
            <p>
              Open the demo card PNG on a screen or print it at 100%, then point your phone at the
              photo.
            </p>
          </div>
          <div className="landing-banner-actions">
            <a className="button light large" href="/e/demo">
              Open demo AR page
            </a>
            {canSignIn ? (
              <button className="button ghost-light large" onClick={signIn}>
                Sign in to make your own
              </button>
            ) : null}
          </div>
        </section>

        <section id="faq" className="landing-section">
          <div className="landing-section-head">
            <span className="eyebrow">FAQ</span>
            <h2>Common questions.</h2>
          </div>
          <div className="landing-faq">
            {LANDING_FAQ.map((item) => (
              <article key={item.q} className="landing-faq-item">
                <h3>{item.q}</h3>
                <p>{item.a}</p>
              </article>
            ))}
          </div>
        </section>
      </main>

      <footer className="landing-footer">
        <div className="landing-footer-brand">
          <a className="wordmark" href="/">
            Stillplay
          </a>
          <p>Photo cards that play video. Made for print.</p>
        </div>
        <nav className="landing-footer-links" aria-label="Footer">
          <a href="#how-it-works">How it works</a>
          <a href="#features">Features</a>
          <a href="/e/demo">Demo</a>
          {canSignIn ? <button className="quiet" onClick={signIn}>Sign in</button> : null}
        </nav>
        <span className="landing-copyright">© 2026 Stillplay</span>
      </footer>
    </div>
  )
}

function StatusBadge({ experience }: { experience: Experience }) {
  const label =
    experience.status === 'published'
      ? 'Published'
      : experience.status === 'disabled'
        ? 'Disabled'
        : 'Draft'
  return <span className={`status-badge status-${experience.status}`}>{label}</span>
}

function QrPreview({ matrix }: { matrix: QrMatrix }) {
  const total = matrix.size + 8
  return (
    <svg
      className="qr-preview"
      viewBox={`0 0 ${total} ${total}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label="QR code preview"
    >
      <rect width={total} height={total} fill="#ffffff" />
      {Array.from({ length: matrix.size * matrix.size }, (_, index) =>
        matrix.data[index] === 1 ? (
          <rect
            key={index}
            x={4 + (index % matrix.size)}
            y={4 + Math.floor(index / matrix.size)}
            width="1"
            height="1"
            fill="#000000"
          />
        ) : null,
      )}
    </svg>
  )
}

function PreviewLinkPanel({
  experience,
  ready,
  copied,
  busy,
  onCopy,
  onCreate,
  onReplace,
  onRevoke,
  notice,
}: {
  experience: Experience
  ready: boolean
  copied: boolean
  busy: boolean
  onCopy: () => void
  onCreate: () => void
  onReplace: () => void
  onRevoke: () => void
  notice: string | null
}) {
  return (
    <div className="public-link">
      <span className="label">Private preview link</span>
      {!ready ? (
        <p className="note">
          Add a video and save the photo window to test your card on a phone before you publish.
        </p>
      ) : experience.previewUrl ? (
        <>
          <div className="link-row">
            <a href={experience.previewUrl} target="_blank" rel="noreferrer">
              {experience.previewUrl}
            </a>
            <button className="secondary" onClick={onCopy}>
              {copied ? 'Copied' : 'Copy link'}
            </button>
            <a
              className="button secondary"
              href={experience.previewUrl}
              target="_blank"
              rel="noreferrer"
            >
              Open
            </a>
          </div>
          <p className="note">
            Private. Anyone with this link can open it. Draft cards use this link in their QR.
          </p>
          <div className="button-row preview-link-actions">
            <button className="secondary" onClick={onReplace} disabled={busy}>
              {busy ? 'Saving…' : 'Replace link'}
            </button>
            <button className="secondary" onClick={onRevoke} disabled={busy}>
              Turn off
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="button-row">
            <button className="secondary" onClick={onCreate} disabled={busy}>
              {busy ? 'Creating…' : 'Create preview link'}
            </button>
          </div>
          <p className="note">Private. Only people with this link can open it.</p>
        </>
      )}
      {notice && (
        <p className="warning" role="status">
          {notice}
        </p>
      )}
    </div>
  )
}

function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [checkoutReturn, setCheckoutReturn] = useState<CheckoutReturn | null>(() =>
    checkoutReturnFromUrl(),
  )
  const [experiences, setExperiences] = useState<Experience[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [error, setError] = useState<string>(() => callbackErrorFromUrl())
  const [actionError, setActionError] = useState<{
    section: ActionErrorSection
    message: string
  } | null>(null)
  const [creating, setCreating] = useState(false)
  const [projectQuery, setProjectQuery] = useState('')

  const [uploadingId, setUploadingId] = useState('')
  const uploading = Boolean(uploadingId)
  const [uploadProgress, setUploadProgress] = useState(0)
  const [sourceBusy, setSourceBusy] = useState(false)
  const [targetBusy, setTargetBusy] = useState(false)
  const [publishBusy, setPublishBusy] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [checkoutBusy, setCheckoutBusy] = useState(false)
  const [passCheckoutBusy, setPassCheckoutBusy] = useState<PassPackageKey | null>(null)
  const [previewLinkBusy, setPreviewLinkBusy] = useState(false)
  const [previewLinkNotice, setPreviewLinkNotice] = useState<{
    experienceId: string
    message: string
  } | null>(null)
  const [downloadBusy, setDownloadBusy] = useState('')
  const [previewSource, setPreviewSource] = useState<{
    key: string
    src: string
    cached: boolean
  } | null>(null)
  const previewCacheRequested = useRef('')
  const hostCopyRequested = useRef('')
  const [frameThumbSource, setFrameThumbSource] = useState<{
    url: string
    src: string
  } | null>(null)
  const [copied, setCopied] = useState(false)
  const [copiedPreview, setCopiedPreview] = useState(false)
  const [patchState, setPatchState] = useState<
    Partial<Record<'title' | 'layout', 'saving' | 'saved'>>
  >({})
  const patchPending = useRef<Record<'title' | 'layout', number>>({ title: 0, layout: 0 })
  const patchSavedTimers = useRef<Record<'title' | 'layout', number | null>>({
    title: null,
    layout: null,
  })
  const [activeStep, setActiveStep] = useState<StepId>('video')
  const [cacheList, setCacheList] = useState<{
    supported: boolean
    videos: CachedVideo[]
  } | null>(null)
  const [cacheBusy, setCacheBusy] = useState(false)
  const stepTabsRef = useRef<HTMLDivElement>(null)
  const scrollToTabsOnStepChange = useRef(false)

  const [frameTime, setFrameTime] = useState(0)
  const [framePreviewTime, setFramePreviewTime] = useState(0)
  const [frameSuggestions, setFrameSuggestions] = useState<{
    busy: boolean
    failed: boolean
    items: FrameSuggestion[]
  }>({ busy: false, failed: false, items: [] })
  const [localFrameUrl, setLocalFrameUrl] = useState('')
  const [zoom, setZoom] = useState(1)
  const [offsetX, setOffsetX] = useState(0)
  const [offsetY, setOffsetY] = useState(0)
  const [sourceImage, setSourceImage] = useState<HTMLImageElement | null>(null)
  const [cropResult, setCropResult] = useState<{
    crop: CropRect
    quality: TargetQuality
    luminanceDataUrl: string
  } | null>(null)
  const [previewUrls, setPreviewUrls] = useState<{
    single?: string
    front?: string
    back?: string
  }>({})
  const [stillPreviewUrl, setStillPreviewUrl] = useState('')
  const [previewBusy, setPreviewBusy] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [captionDraft, setCaptionDraft] = useState('')

  const cropCanvasRef = useRef<HTMLCanvasElement>(null)
  const videoPreviewRef = useRef<HTMLVideoElement>(null)
  const videoFileInputRef = useRef<HTMLInputElement>(null)
  const imageFileInputRef = useRef<HTMLInputElement>(null)

  const experience = experiences.find((item) => item.id === selectedId) ?? null
  const previewLinkNoticeText =
    previewLinkNotice && previewLinkNotice.experienceId === experience?.id
      ? previewLinkNotice.message
      : null
  const videoReady = Boolean(
    experience && experience.video.status === 'ready' && experience.video.mp4Url,
  )
  const videoSource = experience
    ? videoSourceLabel(experience.video, Boolean(session?.videoHosting))
    : null
  const enabled = Boolean(loaded && session?.user && session.database && session.storage)

  function updateExperience(updated: Experience) {
    setExperiences((previous) =>
      previous.map((item) => (item.id === updated.id ? updated : item)),
    )
  }

  // A background status check can be older than an edit saved while it ran, so
  // it only replaces the video state.
  function updateVideoFromPoll(updated: Experience) {
    setExperiences((previous) =>
      previous.map((item) =>
        item.id === updated.id
          ? {
              ...item,
              status: updated.status,
              slug: updated.slug,
              publicUrl: updated.publicUrl,
              previewUrl: updated.previewUrl,
              video: updated.video,
              updatedAt: updated.updatedAt,
            }
          : item,
      ),
    )
  }

  useEffect(() => {
    let live = true
    void (async () => {
      try {
        const current = await request<Session>('/api/session')
        if (!live) return
        setSession(current)
        if (current.user && current.database && current.storage) {
          const result = await request<{ experiences: Experience[] }>('/api/experiences')
          if (!live) return
          setExperiences(result.experiences)
          const returnedProject =
            checkoutReturn?.projectId &&
            result.experiences.some((item) => item.id === checkoutReturn.projectId)
              ? checkoutReturn.projectId
              : null
          if (checkoutReturn?.status === 'success' && !returnedProject) setCheckoutReturn(null)
          setSelectedId((previous) => previous || returnedProject || result.experiences[0]?.id || null)
        }
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : 'Could not load the studio.')
      } finally {
        if (live) setLoaded(true)
      }
    })()
    return () => {
      live = false
    }
  }, [])

  // After the payment provider sends the buyer back, poll briefly for the webhook to unlock publishing.
  useEffect(() => {
    if (!loaded || !session?.paywall || checkoutReturn?.status !== 'success') return
    const passReady = (pass: Session['pass']) =>
      checkoutReturn.pass
        ? checkoutReturn.passBefore === null
          ? pass.active
          : pass.expiresAt !== checkoutReturn.passBefore
        : false
    if (checkoutReturn.pass) {
      if (session && passReady(session.pass)) {
        setCheckoutReturn(null)
        return
      }
    } else {
      if (!selectedId || selectedId !== checkoutReturn.projectId) return
      if (experience?.id === selectedId && experience.payment.status === 'paid') {
        setCheckoutReturn(null)
        return
      }
    }
    let live = true
    let attempts = 0
    let timer: number | undefined
    const check = async () => {
      attempts += 1
      try {
        if (checkoutReturn.pass) {
          const current = await request<Session>('/api/session')
          if (!live) return
          setSession(current)
          if (passReady(current.pass)) {
            setCheckoutReturn(null)
            return
          }
        } else {
          const result = await request<{ experience: Experience }>(
            `/api/experiences/${selectedId}`,
          )
          if (!live) return
          updateExperience(result.experience)
          if (result.experience.payment.status === 'paid') {
            setCheckoutReturn(null)
            return
          }
        }
      } catch {
        // Keep polling; the next tick may succeed.
      }
      if (!live) return
      if (attempts >= 5) {
        setCheckoutReturn(null)
        setActionError({
          section: 'publish',
          message: 'Payment is still processing. Refresh the page in a moment.',
        })
        return
      }
      timer = window.setTimeout(() => void check(), 2000)
    }
    timer = window.setTimeout(() => void check(), 1200)
    return () => {
      live = false
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [
    loaded,
    checkoutReturn,
    selectedId,
    experience?.id,
    experience?.payment.status,
    session?.pass.active,
    session?.pass.expiresAt,
    session?.paywall,
  ])

  useEffect(() => {
    setActionError(null)
    setCopied(false)
    setActiveStep('video')
    window.scrollTo({ top: 0, behavior: 'instant' })
    setPatchState({})
    patchPending.current = { title: 0, layout: 0 }
    for (const key of ['title', 'layout'] as const) {
      const timer = patchSavedTimers.current[key]
      if (timer !== null) window.clearTimeout(timer)
      patchSavedTimers.current[key] = null
    }
  }, [experience?.id])

  // After a step change, show the new panel from its top and keep the active tab in view.
  useEffect(() => {
    const tabs = stepTabsRef.current
    if (!tabs) return
    if (scrollToTabsOnStepChange.current) {
      scrollToTabsOnStepChange.current = false
      scrollToStepTop(activeStep, tabs)
    }
    const tab = document.getElementById(`step-tab-${activeStep}`)
    if (!tab) return
    const tabRect = tab.getBoundingClientRect()
    const tabsRect = tabs.getBoundingClientRect()
    if (tabRect.left < tabsRect.left) {
      tabs.scrollLeft -= tabsRect.left - tabRect.left + 8
    } else if (tabRect.right > tabsRect.right) {
      tabs.scrollLeft += tabRect.right - tabsRect.right + 8
    }
  }, [activeStep])

  useEffect(() => {
    setTitleDraft(experience?.title ?? '')
  }, [experience?.title])

  useEffect(() => {
    setCaptionDraft(experience?.layout.caption ?? '')
  }, [experience?.layout.caption])

  // Poll Mux while a video is uploading or processing.
  useEffect(() => {
    if (!experience || !['uploading', 'processing'].includes(experience.video.status)) return
    const id = experience.id
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const result = await request<{ experience: Experience }>(
            `/api/experiences/${id}/video-status`,
          )
          updateVideoFromPoll(result.experience)
        } catch {
          // Keep polling; the next tick may succeed.
        }
      })()
    }, 3000)
    return () => window.clearInterval(timer)
  }, [experience?.id, experience?.video.status])

  // The server copies a ready Mux video to R2 in the background. Ask once,
  // then check the project until the copy appears, so the label changes
  // without a reload. The studio never waits for the copy.
  useEffect(() => {
    if (!session?.videoHosting) return
    if (!experience || experience.video.status !== 'ready') return
    if (experience.video.provider !== 'mux' || experience.video.hosted) return
    if (!experience.video.assetId) return
    if (hostCopyRequested.current === experience.id) return
    hostCopyRequested.current = experience.id
    const id = experience.id
    let stopped = false
    void (async () => {
      try {
        await request<{ experience: Experience }>(`/api/experiences/${id}/video-status`)
      } catch {
        // Keep the Mux URL. The next project open tries the copy again.
        hostCopyRequested.current = ''
        return
      }
      for (let attempt = 0; attempt < 20 && !stopped; attempt++) {
        await new Promise((resolve) => window.setTimeout(resolve, 3000))
        if (stopped) return
        try {
          const result = await request<{ experience: Experience }>(`/api/experiences/${id}`)
          if (result.experience.video.hosted) {
            updateVideoFromPoll(result.experience)
            return
          }
        } catch {
          // Keep checking until the limit.
        }
      }
      hostCopyRequested.current = ''
    })()
    return () => {
      stopped = true
    }
  }, [
    session?.videoHosting,
    experience?.id,
    experience?.video.status,
    experience?.video.provider,
    experience?.video.hosted,
    experience?.video.assetId,
  ])

  // Load the source image for the crop editor.
  const sourceUpdatedAt = experience?.source.updatedAt ?? null
  const sourceHasSource = experience?.source.hasSource ?? false
  useEffect(() => {
    if (!experience || !sourceHasSource || !sourceUpdatedAt) {
      setSourceImage(null)
      return
    }
    // Drop the previous photo so its preview cannot be shown for this project.
    setSourceImage(null)
    let live = true
    void (async () => {
      try {
        const image = await loadImageFromUrl(
          `/api/experiences/${experience.id}/asset/source?v=${sourceUpdatedAt}`,
        )
        if (!live) return
        setSourceImage(image)
        setZoom(1)
        setOffsetX(0)
        setOffsetY(0)
      } catch {
        if (live) {
          setActionError({
            section: 'photo',
            message: 'Could not load the photo. Try adding it again.',
          })
        }
      }
    })()
    return () => {
      live = false
    }
  }, [experience?.id, sourceHasSource, sourceUpdatedAt])

  const cardLandscape = experience ? isLandscapeCard(experience.layout.cardSize) : false
  const cardPhotoAspect = getPhotoAspect(experience?.layout.cardSize ?? '4x6')

  // Compute the live crop (3:4 portrait or 4:3 landscape) and its trackability check.
  useEffect(() => {
    if (!sourceImage) {
      setCropResult(null)
      return
    }
    const crop = cropFromView(
      sourceImage.naturalWidth,
      sourceImage.naturalHeight,
      zoom,
      offsetX,
      offsetY,
      cardPhotoAspect,
    )
    const result = makeLuminance(sourceImage, crop)
    setCropResult({ crop, quality: result.quality, luminanceDataUrl: result.dataUrl })
  }, [sourceImage, zoom, offsetX, offsetY, cardPhotoAspect])

  // Draw the cropped preview after the canvas is mounted or the crop changes.
  useEffect(() => {
    const canvas = cropCanvasRef.current
    if (!canvas || !sourceImage || !cropResult) return
    const { crop } = cropResult
    const ctx = canvas.getContext('2d')!
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(
      sourceImage,
      crop.left,
      crop.top,
      crop.width,
      crop.height,
      0,
      0,
      canvas.width,
      canvas.height,
    )
  }, [sourceImage, cropResult])

  // Start the frame picker at the beginning when a video or project changes.
  useEffect(() => {
    setFrameTime(0)
    setFramePreviewTime(0)
  }, [experience?.id, experience?.video.mp4Url, experience?.video.playbackId])

  // Resolve the preview source before setting video src, so a cached video
  // never starts a wasted Mux request first. The key blocks a stale source
  // after a project switch.
  const previewMp4Url = experience?.video.status === 'ready' ? experience.video.mp4Url : null
  const previewKey = previewMp4Url && experience ? `${experience.id}|${previewMp4Url}` : ''
  const previewReadySource =
    previewSource && previewSource.key === previewKey ? previewSource : null
  useEffect(() => {
    previewCacheRequested.current = ''
    if (!previewKey || !previewMp4Url) return
    let live = true
    let objectUrl = ''
    void lookupLocalVideo({ videoUrl: previewMp4Url, title: experience?.title }).then((cached) => {
      if (!live) {
        if (cached) URL.revokeObjectURL(cached)
        return
      }
      if (cached) objectUrl = cached
      setPreviewSource({ key: previewKey, src: cached || previewMp4Url, cached: Boolean(cached) })
    })
    return () => {
      live = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [previewKey, previewMp4Url])

  // Refresh the list of videos cached in this browser when the Downloads step opens.
  useEffect(() => {
    if (activeStep !== 'downloads') return
    let live = true
    void listCachedVideos().then((list) => {
      if (live) setCacheList(list)
    })
    return () => {
      live = false
    }
  }, [activeStep])

  // Keep the frame picker inside the current video.
  useEffect(() => {
    const max = Math.max(0.1, (experience?.video.duration || 1) - 0.05)
    setFrameTime((current) => Math.min(current, max))
  }, [experience?.id, experience?.video.duration])

  // Debounce the frame preview thumbnail.
  useEffect(() => {
    const timer = window.setTimeout(() => setFramePreviewTime(frameTime), 220)
    return () => window.clearTimeout(timer)
  }, [frameTime])

  // Capture a frame preview from videos without Mux thumbnails (the sample clip).
  useEffect(() => {
    const video = videoPreviewRef.current
    if (!video || !videoReady || experience?.video.playbackId || !previewReadySource) {
      setLocalFrameUrl('')
      return
    }
    let live = true
    void (async () => {
      try {
        const url = await captureVideoFrame(video, framePreviewTime)
        if (live) setLocalFrameUrl(url)
      } catch {
        if (live) setLocalFrameUrl('')
      }
    })()
    return () => {
      live = false
    }
  }, [
    experience?.id,
    experience?.video.mp4Url,
    experience?.video.playbackId,
    videoReady,
    previewReadySource?.src,
    framePreviewTime,
  ])

  // Score evenly spaced frames so the best tracking frames sit beside the frame picker.
  useEffect(() => {
    const video = experience?.video
    const times =
      activeStep === 'photo' && videoReady && video?.duration ? sampleFrameTimes(video.duration) : []
    if (!video || (!video.playbackId && !video.mp4Url) || !times.length) {
      setFrameSuggestions({ busy: false, failed: false, items: [] })
      return
    }
    // Wait for the local video cache check, so a cached repeat view does not
    // request thumbnails from Mux.
    if (video.mp4Url && !previewReadySource) return
    const { playbackId, mp4Url } = video
    let live = true
    setFrameSuggestions({ busy: true, failed: false, items: [] })
    void (async () => {
      let scored: FrameSuggestion[] = []
      if (previewReadySource?.cached) {
        // Repeat view: score frames in the local copy, with no Mux request.
        try {
          scored = await scoreVideoFrames(previewReadySource.src, times, cardPhotoAspect, () => !live)
        } catch {
          scored = []
        }
      } else {
        if (playbackId) {
          try {
            scored = await scoreMuxFrames(playbackId, times, cardPhotoAspect)
          } catch {
            scored = []
          }
        }
        if (live && !scored.length && mp4Url) {
          try {
            scored = await scoreVideoFrames(mp4Url, times, cardPhotoAspect, () => !live)
          } catch {
            scored = []
          }
        }
      }
      if (!live) return
      setFrameSuggestions({
        busy: false,
        failed: scored.length === 0,
        items: bestFrames(scored),
      })
    })()
    return () => {
      live = false
    }
  }, [
    activeStep,
    experience?.id,
    experience?.video.playbackId,
    experience?.video.mp4Url,
    experience?.video.duration,
    videoReady,
    previewReadySource,
    cardPhotoAspect,
  ])

  const isDraft = experience?.status === 'draft'
  const isDisabled = experience?.status === 'disabled'
  const isUnpublished = Boolean(experience && experience.status !== 'published')

  const qrUrl = useMemo(() => {
    if (!experience || !session) return ''
    return cardQrUrl({
      status: experience.status,
      slug: experience.slug,
      previewUrl: experience.previewUrl,
      publicBaseUrl: session.publicBaseUrl,
    })
  }, [experience?.status, experience?.slug, experience?.previewUrl, session?.publicBaseUrl])

  const qrLive = Boolean(qrUrl && experience && hasLiveQr(experience))
  const qrPreviewMatrix = useMemo(
    () => (qrLive && qrUrl ? makeQrMatrix(qrUrl) : null),
    [qrLive, qrUrl],
  )

  const savedCrop = experience?.target.meta?.crop ?? null
  const savedCropKey = savedCrop ? JSON.stringify(savedCrop) : ''
  const cropMatches = Boolean(
    savedCrop && cropResult && JSON.stringify(savedCrop) === JSON.stringify(cropResult.crop),
  )
  const cropOutOfDate = Boolean(experience?.target.hasTarget && cropResult && !cropMatches)

  const printOptions: PrintOptions | null = useMemo(() => {
    if (!experience) return null
    return {
      mode: experience.layout.mode,
      cardSize: experience.layout.cardSize,
      // Cards print on plain white paper to keep ink use low.
      theme: 'white',
      borderStyle: experience.layout.borderStyle,
      borderColor: experience.layout.borderColor,
      caption: captionDraft.trim(),
      qrUrl,
    }
  }, [
    experience?.layout.mode,
    experience?.layout.cardSize,
    experience?.layout.borderStyle,
    experience?.layout.borderColor,
    captionDraft,
    qrUrl,
  ])

  // Render card previews from the saved crop.
  useEffect(() => {
    if (!sourceImage || !savedCrop || !printOptions || !qrUrl) {
      setPreviewUrls({})
      setPreviewBusy(false)
      return
    }
    let live = true
    setPreviewBusy(true)
    void (async () => {
      try {
        const landscape = savedCrop.width > savedCrop.height
        const canvas = makeCroppedPhoto(
          sourceImage,
          savedCrop,
          landscape ? 800 : 600,
          landscape ? 600 : 800,
        )
        const assets: PrintAssets = {
          photo: canvas,
          qr: makeQrMatrix(qrUrl),
        }
        const next: { single?: string; front?: string; back?: string } = {}
        if (printOptions.mode === 'together') {
          next.single = renderPreview('single', printOptions, assets, 520).toDataURL('image/png')
        } else {
          next.front = renderPreview('front', printOptions, assets, 520).toDataURL('image/png')
          next.back = renderPreview('back', printOptions, assets, 520).toDataURL('image/png')
        }
        if (live) setPreviewUrls(next)
      } catch {
        if (live) setPreviewUrls({})
      } finally {
        if (live) setPreviewBusy(false)
      }
    })()
    return () => {
      live = false
    }
  }, [
    sourceImage,
    savedCropKey,
    printOptions?.mode,
    printOptions?.cardSize,
    printOptions?.borderStyle,
    printOptions?.borderColor,
    printOptions?.caption,
    qrUrl,
  ])

  // Small preview of the saved photo window for the Downloads step.
  useEffect(() => {
    if (!sourceImage || !savedCrop) {
      setStillPreviewUrl('')
      return
    }
    let live = true
    void (async () => {
      try {
        const landscape = savedCrop.width > savedCrop.height
        const canvas = makeCroppedPhoto(
          sourceImage,
          savedCrop,
          landscape ? 320 : 240,
          landscape ? 240 : 320,
        )
        if (live) setStillPreviewUrl(canvas.toDataURL('image/png'))
      } catch {
        if (live) setStillPreviewUrl('')
      }
    })()
    return () => {
      live = false
    }
  }, [sourceImage, savedCropKey])

  async function createExperience() {
    if (creating) return
    setCreating(true)
    setError('')
    try {
      const result = await request<{ experience: Experience }>(
        '/api/experiences',
        jsonInit('POST', {}),
      )
      setExperiences((previous) => [result.experience, ...previous])
      setSelectedId(result.experience.id)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not create a project.')
    } finally {
      setCreating(false)
    }
  }

  async function patchExperience(
    patch: Record<string, unknown>,
    section: ActionErrorSection = 'layout',
  ) {
    if (!experience) return false
    const feedback = section === 'title' || section === 'layout' ? section : null
    if (feedback) {
      patchPending.current[feedback] += 1
      const timer = patchSavedTimers.current[feedback]
      if (timer !== null) {
        window.clearTimeout(timer)
        patchSavedTimers.current[feedback] = null
      }
      setPatchState((previous) => ({ ...previous, [feedback]: 'saving' }))
    }
    setActionError(null)
    try {
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}`,
        jsonInit('PATCH', patch),
      )
      updateExperience(result.experience)
      if (feedback) {
        patchPending.current[feedback] = Math.max(0, patchPending.current[feedback] - 1)
        if (patchPending.current[feedback] === 0) {
          setPatchState((previous) => ({ ...previous, [feedback]: 'saved' }))
          patchSavedTimers.current[feedback] = window.setTimeout(() => {
            patchSavedTimers.current[feedback] = null
            setPatchState((previous) => ({ ...previous, [feedback]: undefined }))
          }, 2000)
        }
      }
      return true
    } catch (e) {
      if (feedback) {
        patchPending.current[feedback] = Math.max(0, patchPending.current[feedback] - 1)
        if (patchPending.current[feedback] === 0) {
          setPatchState((previous) => ({ ...previous, [feedback]: undefined }))
        }
      }
      setActionError({
        section,
        message: e instanceof Error ? e.message : 'Could not save that change.',
      })
      return false
    }
  }

  function sizeForOrientation(landscape: boolean): CardSizeId {
    if (!experience) return landscape ? '6x4' : '4x6'
    const current = experience.layout.cardSize
    return isLandscapeCard(current) === landscape ? current : ORIENTATION_PARTNER[current]
  }

  async function changeCardSize(next: CardSizeId) {
    if (!experience || next === experience.layout.cardSize) return
    const nextLandscape = isLandscapeCard(next)
    const orientationChanged = nextLandscape !== isLandscapeCard(experience.layout.cardSize)
    if (orientationChanged && experience.target.hasTarget) {
      const offline =
        experience.status === 'published'
          ? ' The public page goes offline until you publish again.'
          : ''
      const ok = window.confirm(
        `The photo window changes to ${nextLandscape ? 'landscape 4:3' : 'portrait 3:4'}. This clears the saved crop and the tracking target.${offline} Continue?`,
      )
      if (!ok) return
    }
    const saved = await patchExperience({ cardSize: next })
    if (saved && orientationChanged && experience.source.hasSource && activeStep !== 'photo') {
      goToStep('photo')
    }
  }

  async function saveTitle() {
    if (!experience) return
    const next = titleDraft.trim()
    if (!next) {
      setTitleDraft(experience.title)
      return
    }
    if (next !== experience.title) await patchExperience({ title: next }, 'title')
  }

  async function saveCaption() {
    if (!experience) return
    const next = captionDraft.trim()
    if (next !== experience.layout.caption) await patchExperience({ caption: next })
  }

  function confirmReplace(kind: 'video' | 'photo'): boolean {
    if (!experience) return true
    const hasTarget = experience.target.hasTarget
    if (!hasTarget && !experience.source.hasSource) return true
    const offline =
      experience.status === 'published'
        ? ' The public page goes offline until you publish again.'
        : ''
    const what = hasTarget
      ? kind === 'video'
        ? 'clears the current photo, the saved crop, and the tracking target'
        : 'clears the saved crop and the tracking target'
      : kind === 'video'
        ? 'clears the current photo and any crop edits'
        : 'replaces the current photo and clears any crop edits'
    const lead = kind === 'video' ? 'A new video ' : 'A new photo '
    return window.confirm(`${lead}${what}.${offline} Continue?`)
  }

  async function handleVideoFile(file: File) {
    if (!experience || uploading) return
    setActionError(null)
    if (file.size > 2 * 1024 * 1024 * 1024) {
      setActionError({
        section: 'video',
        message: 'That video is larger than 2 GB. Use a shorter or smaller file.',
      })
      return
    }
    try {
      const meta = await probeVideo(file)
      if (Number.isFinite(meta.duration) && meta.duration > 180) {
        setActionError({
          section: 'video',
          message: 'Videos must be 3 minutes or shorter. Choose a shorter clip.',
        })
        return
      }
      if (meta.width && meta.height && Math.min(meta.width, meta.height) < 720) {
        setActionError({
          section: 'video',
          message: `This video is too small (${meta.width} × ${meta.height}). Use a video that is at least 720p.`,
        })
        return
      }
    } catch {
      // Some phone formats hide metadata until upload. Mux checks it again.
    }
    if (!confirmReplace('video')) return
    setUploadingId(experience.id)
    setUploadProgress(0)
    try {
      const start = await request<{ uploadUrl: string; experience: Experience }>(
        `/api/experiences/${experience.id}/video-upload`,
        jsonInit('POST', { fileName: file.name }),
      )
      updateExperience(start.experience)
      await uploadWithProgress(start.uploadUrl, file, setUploadProgress)
      const status = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/video-status`,
      )
      updateExperience(status.experience)
    } catch (e) {
      setActionError({
        section: 'video',
        message: e instanceof Error ? e.message : 'The video upload failed.',
      })
    } finally {
      setUploadingId('')
    }
  }

  async function useDemoVideo() {
    if (!experience) return
    if (!confirmReplace('video')) return
    setActionError(null)
    try {
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/demo-video`,
        { method: 'POST' },
      )
      updateExperience(result.experience)
    } catch (e) {
      setActionError({
        section: 'video',
        message: e instanceof Error ? e.message : 'Could not load the demo clip.',
      })
    }
  }

  async function handleImageFile(file: File) {
    if (!experience || sourceBusy) return
    setSourceBusy(true)
    setActionError(null)
    try {
      const dataUrl = await fileToJpegDataUrl(file)
      if (!confirmReplace('photo')) return
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/source`,
        jsonInit('POST', { kind: 'image', dataUrl }),
      )
      updateExperience(result.experience)
    } catch (e) {
      setActionError({
        section: 'photo',
        message: e instanceof Error ? e.message : 'Could not use that image.',
      })
    } finally {
      setSourceBusy(false)
    }
  }

  async function useDemoPhoto() {
    if (!experience || sourceBusy) return
    setSourceBusy(true)
    setActionError(null)
    try {
      const response = await fetch('/demo/target.png')
      if (!response.ok) throw new Error('The demo photo could not be loaded.')
      const blob = await response.blob()
      const dataUrl = await fileToJpegDataUrl(new File([blob], 'demo-photo.png', { type: 'image/png' }))
      if (!confirmReplace('photo')) return
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/source`,
        jsonInit('POST', { kind: 'image', dataUrl }),
      )
      updateExperience(result.experience)
    } catch (e) {
      setActionError({
        section: 'photo',
        message: e instanceof Error ? e.message : 'Could not use the demo photo.',
      })
    } finally {
      setSourceBusy(false)
    }
  }

  async function useFrameAt(time: number) {
    if (!experience || sourceBusy) return
    if (!confirmReplace('photo')) return
    setFrameTime(time)
    setSourceBusy(true)
    setActionError(null)
    try {
      let dataUrl: string | undefined
      // Use the local video copy when it is cached, so the server does not
      // fetch the 1600px frame from Mux again. Same for videos without Mux.
      if (!experience.video.playbackId || previewReadySource?.cached) {
        const video = videoPreviewRef.current
        if (!video) throw new Error('Could not read that frame.')
        dataUrl = await captureVideoFrame(video, time)
      }
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/source`,
        jsonInit('POST', { kind: 'frame', time, dataUrl }),
      )
      updateExperience(result.experience)
    } catch (e) {
      setActionError({
        section: 'photo',
        message: e instanceof Error ? e.message : 'Could not use that frame.',
      })
    } finally {
      setSourceBusy(false)
    }
  }

  async function useFrame() {
    await useFrameAt(frameTime)
  }

  async function saveTarget() {
    if (!experience || !cropResult || targetBusy) return
    if (cropResult.quality.level === 'flat') return
    setTargetBusy(true)
    setActionError(null)
    try {
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/target`,
        jsonInit('PUT', {
          crop: cropResult.crop,
          quality: cropResult.quality,
          luminanceDataUrl: cropResult.luminanceDataUrl,
        }),
      )
      updateExperience(result.experience)
    } catch (e) {
      setActionError({
        section: 'crop',
        message: e instanceof Error ? e.message : 'Could not save the photo window.',
      })
    } finally {
      setTargetBusy(false)
    }
  }

  async function startCheckout() {
    if (!experience || checkoutBusy) return
    setCheckoutBusy(true)
    setActionError(null)
    try {
      const result = await request<{
        paid: boolean
        checkoutUrl: string | null
        experience?: Experience
      }>(`/api/experiences/${experience.id}/checkout`, { method: 'POST' })
      if (result.checkoutUrl) {
        window.location.assign(result.checkoutUrl)
        return
      }
      if (result.experience) updateExperience(result.experience)
      setCheckoutBusy(false)
    } catch (e) {
      setActionError({
        section: 'publish',
        message: e instanceof Error ? e.message : 'Could not start checkout. Please try again.',
      })
      setCheckoutBusy(false)
    }
  }

  async function startPassCheckout(packageKey: PassPackageKey) {
    if (passCheckoutBusy) return
    setPassCheckoutBusy(packageKey)
    setActionError(null)
    try {
      try {
        if (session?.pass.expiresAt != null) {
          window.sessionStorage.setItem(PASS_BEFORE_KEY, String(session.pass.expiresAt))
        } else {
          window.sessionStorage.removeItem(PASS_BEFORE_KEY)
        }
      } catch {
        // The return poll falls back to waiting for an active pass.
      }
      const result = await request<{
        checkoutUrl: string | null
        pass: Session['pass']
      }>('/api/billing/pass/checkout', jsonInit('POST', { package: packageKey }))
      if (result.checkoutUrl) {
        window.location.assign(result.checkoutUrl)
        return
      }
      setSession((previous) => (previous ? { ...previous, pass: result.pass } : previous))
      setPassCheckoutBusy(null)
    } catch (e) {
      setActionError({
        section: 'publish',
        message:
          e instanceof Error
            ? e.message
            : 'Could not start pass checkout. Please try again.',
      })
      setPassCheckoutBusy(null)
    }
  }

  async function publish() {
    if (!experience || publishBusy) return
    setPublishBusy(true)
    setActionError(null)
    try {
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/publish`,
        { method: 'POST' },
      )
      updateExperience(result.experience)
      setPreviewLinkNotice(null)
    } catch (e) {
      setActionError({
        section: 'publish',
        message: e instanceof Error ? e.message : 'Could not publish this project.',
      })
    } finally {
      setPublishBusy(false)
    }
  }

  async function disable() {
    if (!experience || publishBusy) return
    setPublishBusy(true)
    setActionError(null)
    try {
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/disable`,
        { method: 'POST' },
      )
      updateExperience(result.experience)
    } catch (e) {
      setActionError({
        section: 'publish',
        message: e instanceof Error ? e.message : 'Could not disable this project.',
      })
    } finally {
      setPublishBusy(false)
    }
  }

  async function removeExperience() {
    if (!experience || deleting) return
    if (
      !window.confirm(
        `Delete “${experience.title}”? This also deletes its stored video, the R2 copy, and its files. This cannot be undone.`,
      )
    ) {
      return
    }
    setDeleting(true)
    setActionError(null)
    try {
      await request(`/api/experiences/${experience.id}`, { method: 'DELETE' })
      const remaining = experiences.filter((item) => item.id !== experience.id)
      setExperiences(remaining)
      setSelectedId(remaining[0]?.id ?? null)
    } catch (e) {
      setActionError({
        section: 'title',
        message: e instanceof Error ? e.message : 'Could not delete this project.',
      })
    } finally {
      setDeleting(false)
    }
  }

  async function copyLink() {
    if (!experience?.publicUrl) return
    try {
      await navigator.clipboard.writeText(experience.publicUrl)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      setActionError({
        section: 'copy',
        message: 'Could not copy the link. Select and copy it instead.',
      })
    }
  }

  async function copyPreviewLink() {
    if (!experience?.previewUrl) return
    try {
      await navigator.clipboard.writeText(experience.previewUrl)
      setCopiedPreview(true)
      window.setTimeout(() => setCopiedPreview(false), 1800)
    } catch {
      setActionError({
        section: 'copy',
        message: 'Could not copy the link. Select and copy it instead.',
      })
    }
  }

  async function createPreviewLink() {
    if (!experience || previewLinkBusy) return
    setPreviewLinkBusy(true)
    setActionError(null)
    try {
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/preview-link`,
        { method: 'POST' },
      )
      updateExperience(result.experience)
      setPreviewLinkNotice({
        experienceId: experience.id,
        message:
          'Preview link created. Download or print draft cards to put this link in their QR.',
      })
    } catch (e) {
      setActionError({
        section: 'copy',
        message: e instanceof Error ? e.message : 'Could not create the preview link.',
      })
    } finally {
      setPreviewLinkBusy(false)
    }
  }

  async function replacePreviewLink() {
    if (!experience || previewLinkBusy) return
    if (
      !window.confirm(
        'Replace the preview link? The old link and old draft card QR codes stop working right away.',
      )
    )
      return
    setPreviewLinkBusy(true)
    setActionError(null)
    try {
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/preview-link`,
        jsonInit('POST', { renew: true }),
      )
      updateExperience(result.experience)
      setCopiedPreview(false)
      setPreviewLinkNotice({
        experienceId: experience.id,
        message:
          'Preview link replaced. Old draft cards and downloaded files no longer work. Download or print the card again to get the new QR.',
      })
    } catch (e) {
      setActionError({
        section: 'copy',
        message: e instanceof Error ? e.message : 'Could not replace the preview link.',
      })
    } finally {
      setPreviewLinkBusy(false)
    }
  }

  async function revokePreviewLink() {
    if (!experience || previewLinkBusy) return
    if (
      !window.confirm(
        'Turn off the preview link? The old link and draft card QR codes stop working right away.',
      )
    )
      return
    setPreviewLinkBusy(true)
    setActionError(null)
    try {
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/preview-link`,
        { method: 'DELETE' },
      )
      updateExperience(result.experience)
      setCopiedPreview(false)
      setPreviewLinkNotice({
        experienceId: experience.id,
        message:
          'Preview link turned off. Old draft cards and downloaded files no longer work. Create a preview link or publish to get a working QR.',
      })
    } catch (e) {
      setActionError({
        section: 'copy',
        message: e instanceof Error ? e.message : 'Could not turn off the preview link.',
      })
    } finally {
      setPreviewLinkBusy(false)
    }
  }

  async function withFullAssets<T>(fn: (assets: PrintAssets) => Promise<T>): Promise<T> {
    if (!savedCrop) throw new Error('Save the photo window first.')
    if (!sourceImage) throw new Error('The photo is still loading. Try again in a moment.')
    if (!qrUrl) throw new Error('The QR code is not ready. Refresh the page and try again.')
    const landscape = savedCrop.width > savedCrop.height
    const canvas = makeCroppedPhoto(
      sourceImage,
      savedCrop,
      landscape ? 1600 : 1200,
      landscape ? 1200 : 1600,
    )
    return fn({ photo: canvas, qr: makeQrMatrix(qrUrl) })
  }

  async function runDownload(
    key: string,
    fn: () => Promise<void>,
    section: ActionErrorSection = 'downloads',
  ) {
    if (downloadBusy) return
    setDownloadBusy(key)
    setActionError(null)
    try {
      await fn()
    } catch (e) {
      setActionError({
        section,
        message: e instanceof Error ? e.message : 'Could not make that download.',
      })
    } finally {
      setDownloadBusy('')
    }
  }

  function downloadStill() {
    void runDownload('still', async () => {
      await withFullAssets(async (assets) => {
        const landscape = assets.photo.width > assets.photo.height
        downloadBlob(await stillPngBlob(assets), landscape ? 'still-4x3.png' : 'still-3x4.png')
      })
    })
  }

  function downloadQrPng() {
    if (!qrLive) return
    void runDownload('qrpng', async () => {
      downloadBlob(await qrPngBlob(makeQrMatrix(qrUrl)), 'qr-code-300dpi.png')
    })
  }

  function downloadCardPng(side: CardSide) {
    if (!printOptions || !qrLive) return
    void runDownload(`card-${side}`, async () => {
      await withFullAssets(async (assets) => {
        const canvas = renderCardSide(side, printOptions, assets)
        downloadBlob(await canvasPngBlob(canvas), `${side === 'single' ? 'card' : side}-300dpi.png`)
      })
    })
  }

  // One file to send to a customer: QR code, still image, and card PNGs.
  function downloadFilesBundle() {
    if (!printOptions || !qrLive) return
    void runDownload('bundle', async () => {
      await withFullAssets(async (assets) => {
        const landscape = assets.photo.width > assets.photo.height
        const files: { name: string; data: Blob }[] = [
          { name: 'qr-code-300dpi.png', data: await qrPngBlob(assets.qr) },
          {
            name: landscape ? 'still-4x3.png' : 'still-3x4.png',
            data: await stillPngBlob(assets),
          },
        ]
        if (printOptions.mode === 'together') {
          files.push({
            name: 'card-300dpi.png',
            data: await canvasPngBlob(renderCardSide('single', printOptions, assets)),
          })
        } else {
          files.push({
            name: 'front-300dpi.png',
            data: await canvasPngBlob(renderCardSide('front', printOptions, assets)),
          })
          files.push({
            name: 'back-300dpi.png',
            data: await canvasPngBlob(renderCardSide('back', printOptions, assets)),
          })
        }
        const base =
          (experience?.title || 'stillplay')
            .replace(/[^a-zA-Z0-9_-]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'stillplay'
        downloadBlob(await zipFiles(files), `${base}-print-files.zip`)
      })
    })
  }

  async function clearVideoCache() {
    setCacheBusy(true)
    try {
      await clearCachedVideos()
      setCacheList(await listCachedVideos())
    } finally {
      setCacheBusy(false)
    }
  }

  function downloadVideo() {
    const mp4Url = experience?.video.mp4Url
    if (!mp4Url) return
    const rawName = experience?.video.fileName || experience?.title || 'stillplay-video'
    const base =
      rawName
        .replace(/\.[^.]+$/, '')
        .replace(/[^a-zA-Z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'stillplay-video'
    void runDownload(
      'video',
      async () => {
        const response = await fetch(mp4Url)
        if (!response.ok) {
          throw new Error('The video file could not be downloaded. Please try again.')
        }
        const blob = await response.blob()
        if (!blob.size) throw new Error('The video file was empty. Please try again.')
        downloadBlob(blob, `${base}.mp4`)
      },
      'videoDownload',
    )
  }

  function downloadDemoCard() {
    if (!session) return
    void runDownload('demo-card', async () => {
      const qrUrl = `${session.publicBaseUrl}/e/demo`
      const image = await loadImageFromUrl('/demo/target.png')
      const crop: CropRect = {
        left: 0,
        top: 0,
        width: image.naturalWidth,
        height: image.naturalHeight,
        originalWidth: image.naturalWidth,
        originalHeight: image.naturalHeight,
      }
      const canvas = makeCroppedPhoto(image, crop, 1200, 1600)
      const assets: PrintAssets = {
        photo: canvas,
        qr: makeQrMatrix(qrUrl),
      }
      const card = renderCardSide(
        'single',
        {
          mode: 'together',
          cardSize: '4x6',
          theme: 'cream',
          caption: DEMO_EXPERIENCE.caption,
          qrUrl,
        },
        assets,
      )
      downloadBlob(await canvasPngBlob(card), 'demo-card.png')
    }, 'test')
  }

  const projectFilter = projectQuery.trim().toLowerCase()
  const visibleExperiences = projectFilter
    ? experiences.filter((item) =>
        `${item.title} ${item.slug || ''}`.toLowerCase().includes(projectFilter),
      )
    : experiences
  const storedVideos = experiences.filter(
    (item) =>
      item.video.status === 'ready' && item.video.provider !== 'demo' && item.video.mp4Url,
  )
  const hostedVideos = storedVideos.filter((item) => item.video.hosted)

  const quality = experience?.target.meta?.quality ?? null
  const passActive = Boolean(session?.pass.active)
  const paywallOn = Boolean(session?.paywall)
  const passEndsLabel = session?.pass.expiresAt
    ? new Date(session.pass.expiresAt).toLocaleDateString()
    : null
  const canPublish = Boolean(
    experience &&
      videoReady &&
      experience.source.hasSource &&
      experience.target.hasTarget &&
      quality &&
      quality.level !== 'flat',
  )
  const previewReady = Boolean(
    experience && videoReady && experience.source.hasSource && experience.target.hasTarget,
  )
  const usesPreviewQr = Boolean(isDraft && experience?.previewUrl)
  const qrKindLabel = usesPreviewQr ? 'Preview QR' : isDraft ? 'Draft QR · not live' : null
  const frameThumbUrl = experience?.video.playbackId
    ? muxThumbnailUrl({
        playbackId: experience.video.playbackId,
        time: framePreviewTime,
        width: 480,
      })
    : localFrameUrl
  const frameThumbKey = frameThumbUrl || ''
  const frameThumbFromMux = Boolean(experience?.video.playbackId)
  const frameThumbResolved =
    frameThumbSource && frameThumbSource.url === frameThumbKey ? frameThumbSource : null
  // Use the thumbnail cache first. On a cached repeat view, never ask Mux for
  // the image: take a frame from the local video, or skip the image.
  useEffect(() => {
    if (!frameThumbKey) return
    let live = true
    let objectUrl = ''
    const controller = new AbortController()
    const apply = (src: string) => {
      if (live) setFrameThumbSource({ url: frameThumbKey, src })
    }
    void (async () => {
      const local = await loadLocalThumbnail(frameThumbKey, { fetchOnMiss: false })
      if (!live) {
        if (local) URL.revokeObjectURL(local)
        return
      }
      if (local) {
        objectUrl = local
        apply(local)
        return
      }
      if (!frameThumbFromMux) {
        apply(frameThumbKey)
        return
      }
      // Wait for the local video cache check before any Mux request.
      if (!previewReadySource) return
      if (previewReadySource.cached) {
        const video = videoPreviewRef.current
        if (!video) return
        try {
          apply(await captureVideoFrame(video, framePreviewTime))
        } catch {
          // Skip the thumbnail. Do not fall back to a Mux request.
        }
        return
      }
      const fetched = await loadLocalThumbnail(frameThumbKey, { signal: controller.signal })
      if (!live) {
        if (fetched) URL.revokeObjectURL(fetched)
        return
      }
      if (fetched) objectUrl = fetched
      apply(fetched || frameThumbKey)
    })()
    return () => {
      live = false
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [frameThumbKey, frameThumbFromMux, previewReadySource, framePreviewTime])

  if (!loaded) {
    return (
      <div className="app-loading">
        <span className="wordmark">Stillplay</span>
        <p className="muted small">Loading…</p>
      </div>
    )
  }

  if (!session?.user) {
    return <Landing session={session} error={error} />
  }

  const stepError = (section: ActionErrorSection) =>
    actionError?.section === section ? (
      <p role="alert" className="error">
        {actionError.message}
      </p>
    ) : null

  const passPackageButtons = PASS_PACKAGES.map((pkg) => (
    <button
      key={pkg.key}
      type="button"
      className="secondary"
      onClick={() => void startPassCheckout(pkg.key)}
      disabled={passCheckoutBusy !== null || session?.billing === 'off'}
    >
      {passCheckoutBusy === pkg.key
        ? 'Starting checkout…'
        : `${pkg.label} — US$${pkg.priceUsd} / ₱${pkg.pricePhp.toLocaleString('en-US')}`}
    </button>
  ))

  const activeStepIndex = STEPS.findIndex((step) => step.id === activeStep)
  const previousStep = activeStepIndex > 0 ? STEPS[activeStepIndex - 1] : null
  const nextStep = activeStepIndex < STEPS.length - 1 ? STEPS[activeStepIndex + 1] : null
  const isPublished = experience?.status === 'published'
  const photoDone = Boolean(quality && quality.level !== 'flat' && experience?.target.hasTarget)
  // Layout choices save as they change. Treat the step as done when the saved
  // layout is current and the earlier steps it depends on are complete.
  const layoutDone = Boolean(
    videoReady &&
      photoDone &&
      experience &&
      captionDraft.trim() === experience.layout.caption &&
      patchState.layout !== 'saving',
  )
  const stepDone: Record<StepId, boolean> = {
    video: videoReady,
    photo: photoDone,
    layout: layoutDone,
    publish: isPublished,
    downloads: isPublished,
    test: false,
  }

  function goToStep(step: StepId) {
    if (step === activeStep) {
      scrollToStepTop(step, stepTabsRef.current)
      return
    }
    scrollToTabsOnStepChange.current = true
    setActiveStep(step)
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    let next = -1
    if (event.key === 'ArrowRight') next = (activeStepIndex + 1) % STEPS.length
    else if (event.key === 'ArrowLeft') next = (activeStepIndex - 1 + STEPS.length) % STEPS.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = STEPS.length - 1
    if (next < 0) return
    event.preventDefault()
    const id = STEPS[next]!.id
    goToStep(id)
    document.getElementById(`step-tab-${id}`)?.focus()
  }

  return (
    <main className="studio">
      <header className="topbar">
        <a className="wordmark" href="/">
          Stillplay <span>Studio</span>
        </a>
        <div className="account">
          {enabled && experience && (
            <button
              className="secondary topbar-new"
              onClick={() => void createExperience()}
              disabled={creating}
            >
              {creating ? 'Creating…' : 'New project'}
            </button>
          )}
          {session?.mode === 'local' ? (
            <span className="badge">Local preview</span>
          ) : session?.user ? (
            <>
              <span className="account-name">{session.user.name || session.user.email || 'Signed in'}</span>
              <button className="quiet" onClick={() => void signOutOfStudio()}>
                Sign out
              </button>
            </>
          ) : session?.mode === 'google' ? (
            <button className="button" onClick={() => void signInWithGoogle()}>
              Sign in with Google
            </button>
          ) : null}
        </div>
      </header>
      {experience ? (
        <h1 className="sr-only">Stillplay studio</h1>
      ) : (
        <div className="hero">
          <div>
            <span className="eyebrow">Photo cards that play video</span>
            <h1>Make a printed photo come alive.</h1>
            <p>
              Upload a clip, choose a still, and print a card. When someone scans the QR and points
              their phone at the photo, the video plays on top of it.
            </p>
          </div>
          {enabled && (
            <button className="primary" onClick={() => void createExperience()} disabled={creating}>
              {creating ? 'Creating…' : 'New project'}
            </button>
          )}
        </div>
      )}

      {session?.mode === 'local' && (
        <p className="notice">
          Local preview. Projects are stored in the local database on this computer.
        </p>
      )}
      {session && !enabled && (
        <p className="notice">
          {session.mode === 'setup' || !session.database || !session.storage
            ? 'This app is still being set up. Please try again later.'
            : 'Sign in with Google to keep your own projects.'}
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}

      {enabled && (
        <div className="studio-grid">
          <aside className="projects" aria-label="Projects">
            <div className="projects-head">
              <h2>Projects</h2>
              <span>
                {projectFilter
                  ? `${visibleExperiences.length}/${experiences.length}`
                  : experiences.length}
              </span>
            </div>
            {experiences.length > 0 && (
              <input
                className="project-search"
                type="search"
                aria-label="Search projects"
                placeholder="Search projects"
                value={projectQuery}
                onChange={(event) => setProjectQuery(event.target.value)}
              />
            )}
            {!experiences.length ? (
              <p className="muted small">No projects yet. Create one to start.</p>
            ) : !visibleExperiences.length ? (
              <p className="muted small">No projects match.</p>
            ) : (
              <ul className="project-list">
                {visibleExperiences.map((item) => (
                  <li key={item.id}>
                    <button
                      className={`project-item ${item.id === selectedId ? 'active' : ''}`}
                      onClick={() => setSelectedId(item.id)}
                      aria-current={item.id === selectedId ? 'true' : undefined}
                    >
                      <span className="project-title">{item.title}</span>
                      <span className="project-meta">
                        <StatusBadge experience={item} />
                        <span>{formatDate(item.updatedAt)}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="projects-foot">
              <p className="muted small">
                {storedVideos.length} stored {storedVideos.length === 1 ? 'video' : 'videos'}
                {session?.videoHosting ? ` · ${hostedVideos.length} on R2` : ''}. Delete a
                project to remove its video.
              </p>
              <p className="muted small">
                One signed-in creator runs the studio. Viewers never sign in.
              </p>
            </div>
          </aside>

          <div className="editor">
            {!experience ? (
              <section className="panel empty-state">
                <span className="eyebrow">Start here</span>
                <h2>No projects yet</h2>
                <p>
                  Use New project to add a video, pick a still, and print a card. You can test the
                  AR view with the demo clip before you add Mux keys.
                </p>
              </section>
            ) : (
              <>
                <section className="panel project-head">
                  <div className="project-title-row">
                    <input
                      className="title-input"
                      aria-label="Project title"
                      value={titleDraft}
                      maxLength={80}
                      onChange={(event) => setTitleDraft(event.target.value)}
                      onBlur={() => void saveTitle()}
                    />
                    <StatusBadge experience={experience} />
                    <span
                      className={`save-state ${patchState.title === 'saved' ? 'saved' : ''}`}
                      role="status"
                      aria-live="polite"
                    >
                      {patchState.title === 'saving'
                        ? 'Saving…'
                        : patchState.title === 'saved'
                          ? 'Saved'
                          : ''}
                    </span>
                  </div>
                  <div className="project-head-actions">
                    <span className="muted small">
                      {experience.slug ? `Link: /e/${experience.slug}` : 'Not published yet'}
                    </span>
                    <button
                      className="quiet danger"
                      onClick={() => void removeExperience()}
                      disabled={deleting}
                    >
                      {deleting ? 'Deleting…' : 'Delete project'}
                    </button>
                  </div>
                  {stepError('title')}
                </section>

                <div
                  className="step-tabs"
                  role="tablist"
                  aria-label="Studio steps"
                  ref={stepTabsRef}
                  onKeyDown={handleTabKeyDown}
                >
                  {STEPS.map((step) => {
                    const selected = activeStep === step.id
                    const done = stepDone[step.id]
                    return (
                      <button
                        key={step.id}
                        id={`step-tab-${step.id}`}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        aria-controls={`step-panel-${step.id}`}
                        tabIndex={selected ? 0 : -1}
                        className={`step-tab ${selected ? 'active' : ''} ${done ? 'done' : ''}`}
                        onClick={() => goToStep(step.id)}
                      >
                        <span className="step-tab-num" aria-hidden="true">
                          {done ? '✓' : step.num}
                        </span>
                        <span>{step.label}</span>
                      </button>
                    )
                  })}
                </div>

                <section
                  className="panel"
                  role="tabpanel"
                  id="step-panel-video"
                  aria-labelledby="step-tab-video"
                  hidden={activeStep !== 'video'}
                >
                  <div className="panel-head">
                    <h2>Video</h2>
                    <p className="muted small">Up to 3 minutes, at least 720p. Mux makes a 1080p source and a 720p MP4 for AR.</p>
                  </div>
                  {stepError('video')}

                  {experience.video.status === 'ready' && experience.video.mp4Url && (
                    <div className="video-ready">
                      <video
                        ref={videoPreviewRef}
                        className="video-preview"
                        src={previewReadySource?.src}
                        controls
                        playsInline
                        preload="metadata"
                        onError={() => {
                          if (!previewMp4Url || !previewReadySource?.cached) return
                          const badSrc = previewReadySource.src
                          void deleteCachedVideo(previewMp4Url)
                          if (badSrc.startsWith('blob:')) URL.revokeObjectURL(badSrc)
                          setPreviewSource({ key: previewKey, src: previewMp4Url, cached: false })
                        }}
                        onPlay={() => {
                          if (!previewMp4Url || !previewReadySource || previewReadySource.cached) return
                          if (previewCacheRequested.current === previewMp4Url) return
                          previewCacheRequested.current = previewMp4Url
                          void cacheVideo({ videoUrl: previewMp4Url, title: experience?.title })
                        }}
                      />
                      <p className="muted small">
                        {experience.video.fileName || 'Video'}
                        {experience.video.duration ? ` · ${formatDuration(experience.video.duration)}` : ''}
                        {experience.video.width && experience.video.height
                          ? ` · ${experience.video.width} × ${experience.video.height}`
                          : ''}
                      </p>
                    </div>
                  )}

                  {(experience.video.status === 'uploading' || uploadingId === experience.id) && (
                    <div className="status-box">
                      <strong>Uploading video…</strong>
                      <div className="progress" aria-label="Upload progress">
                        <span style={{ width: `${uploadProgress}%` }} />
                      </div>
                      <span className="muted small">{uploadProgress}%</span>
                    </div>
                  )}
                  {experience.video.status === 'processing' && (
                    <div className="status-box">
                      <strong>Mux is processing your video…</strong>
                      <span className="muted small">This can take a minute. You can leave this page open.</span>
                    </div>
                  )}
                  {(experience.video.status === 'error' || experience.video.status === 'rejected') && (
                    <div className="status-box status-box-error">
                      <strong>Video problem</strong>
                      <span>{experience.video.error || 'The video could not be used. Try another file.'}</span>
                    </div>
                  )}

                  <div className="button-row">
                    <button
                      type="button"
                      className="button"
                      onClick={() => videoFileInputRef.current?.click()}
                      disabled={!session?.mux || uploading}
                    >
                      {uploading ? 'Uploading…' : 'Upload video'}
                    </button>
                    <input
                      ref={videoFileInputRef}
                      type="file"
                      accept="video/*,.mov,.mp4,.m4v,.webm,.3gp,.mkv"
                      hidden
                      tabIndex={-1}
                      disabled={!session?.mux || uploading}
                      onChange={(event) => {
                        const file = event.target.files?.[0]
                        event.target.value = ''
                        if (file) void handleVideoFile(file)
                      }}
                    />
                    <button className="secondary" onClick={() => void useDemoVideo()} disabled={uploading}>
                      Use demo clip
                    </button>
                  </div>
                  {!session?.mux && (
                    <p className="note">
                      Mux keys are not set. Add <code>MUX_TOKEN_ID</code> and{' '}
                      <code>MUX_TOKEN_SECRET</code> to the server environment to upload your own
                      video. The demo clip works without keys.
                    </p>
                  )}
                  <p className="note">
                    Videos must be at least 720p. A new video clears the current photo and tracking
                    target. Common phone formats are accepted.
                  </p>
                </section>

                <section
                  className="panel"
                  role="tabpanel"
                  id="step-panel-photo"
                  aria-labelledby="step-tab-photo"
                  hidden={activeStep !== 'photo'}
                >
                  <div className="panel-head">
                    <h2>Photo and tracking target</h2>
                    <p className="muted small">
                      Pick a frame or upload an image. Crop it to the{' '}
                      {cardLandscape ? 'landscape 4:3' : 'portrait 3:4'} window. The QR stays
                      outside this window.
                    </p>
                  </div>
                  {stepError('photo')}

                  <div className="orientation-row">
                        <span className="label">Photo window</span>
                        <div className="segmented">
                          <button
                            type="button"
                            className={!cardLandscape ? 'active' : ''}
                            aria-pressed={!cardLandscape}
                            onClick={() => void changeCardSize(sizeForOrientation(false))}
                          >
                            Portrait 3:4
                          </button>
                          <button
                            type="button"
                            className={cardLandscape ? 'active' : ''}
                            aria-pressed={cardLandscape}
                            onClick={() => void changeCardSize(sizeForOrientation(true))}
                          >
                            Landscape 4:3
                          </button>
                        </div>
                      </div>

                      <div className="source-actions">
                        {videoReady ? (
                          <div className="frame-picker">
                          <label htmlFor="frame-time" className="label">
                            Pick a frame
                          </label>
                          <input
                            id="frame-time"
                            type="range"
                            min={0}
                            max={Math.max(0.1, (experience.video.duration || 1) - 0.05)}
                            step={0.05}
                            value={frameTime}
                            onChange={(event) => setFrameTime(Number(event.target.value))}
                          />
                          <div className="frame-row">
                            {frameThumbResolved && (
                              <img
                                className="frame-thumb"
                                src={frameThumbResolved.src}
                                alt={`Frame at ${frameTime.toFixed(1)} seconds`}
                              />
                            )}
                            <div>
                              <p className="small">
                                Frame at {frameTime.toFixed(1)}s
                                {experience.video.duration
                                  ? ` of ${formatDuration(experience.video.duration)}`
                                  : ''}
                              </p>
                              <button
                                className="secondary"
                                onClick={() => void useFrame()}
                                disabled={sourceBusy}
                              >
                                {sourceBusy ? 'Saving…' : 'Use this frame'}
                              </button>
                            </div>
                          </div>
                          <div className="frame-suggestions">
                            <span className="label">Best frames for tracking</span>
                            {frameSuggestions.busy && (
                              <p className="note" role="status">
                                Checking frames…
                              </p>
                            )}
                            {!frameSuggestions.busy && frameSuggestions.failed && (
                              <p className="note">
                                Could not check the frames. Pick a frame with the slider.
                              </p>
                            )}
                            {!frameSuggestions.busy && frameSuggestions.items.length > 0 && (
                              <>
                                <ul className="frame-suggestion-list">
                                  {frameSuggestions.items.map((item) => (
                                    <li key={item.time}>
                                      <button
                                        type="button"
                                        className="frame-suggestion"
                                        onClick={() => void useFrameAt(item.time)}
                                        disabled={sourceBusy}
                                      >
                                        <span>Use frame at {item.time.toFixed(1)}s</span>
                                        <span className={`quality quality-${item.quality.level}`}>
                                          {QUALITY_SUMMARY_LABEL[item.quality.level]} ·{' '}
                                          {item.quality.score}/100
                                        </span>
                                      </button>
                                    </li>
                                  ))}
                                </ul>
                                <p className="note">
                                  Scores use the centered{' '}
                                  {cardLandscape ? '4:3 landscape' : '3:4 portrait'} photo window.
                                </p>
                              </>
                            )}
                          </div>
                          </div>
                        ) : (
                          <div className="frame-picker frame-picker-waiting">
                            <span className="label">Pick a frame</span>
                            <p className="muted small">
                              {experience.video.status === 'uploading' ||
                              experience.video.status === 'processing'
                                ? 'The video is still processing. You can upload an image now. The frame picker will be ready when the video is ready.'
                                : 'Add a video to pick a frame. You can upload an image and set the photo window now.'}
                            </p>
                          </div>
                        )}
                        <div className="image-picker">
                          <span className="label">Or use an image</span>
                          <div className="button-row">
                            <button
                              type="button"
                              className="button"
                              onClick={() => imageFileInputRef.current?.click()}
                              disabled={sourceBusy}
                            >
                              Upload image
                            </button>
                            <input
                              ref={imageFileInputRef}
                              type="file"
                              accept="image/jpeg,image/png,image/webp,image/*"
                              hidden
                              tabIndex={-1}
                              disabled={sourceBusy}
                              onChange={(event) => {
                                const file = event.target.files?.[0]
                                event.target.value = ''
                                if (file) void handleImageFile(file)
                              }}
                            />
                            <button
                              className="secondary"
                              onClick={() => void useDemoPhoto()}
                              disabled={sourceBusy}
                            >
                              Use demo photo
                            </button>
                          </div>
                          <p className="note">JPEG, PNG, or WebP. Large images are resized in your browser.</p>
                        </div>
                      </div>

                      {experience.source.hasSource && sourceImage && cropResult && (
                        <div className="crop-editor">
                          <div className="crop-preview-wrap">
                            <canvas
                              ref={cropCanvasRef}
                              width={cardLandscape ? 400 : 300}
                              height={cardLandscape ? 300 : 400}
                              className={`crop-preview ${cardLandscape ? 'landscape' : ''}`}
                              aria-label="Cropped photo preview"
                            />
                            <span className="crop-caption">
                              {cardLandscape
                                ? '4:3 landscape photo window'
                                : '3:4 portrait photo window'}
                            </span>
                          </div>
                          <div className="crop-controls">
                            <div className="quality-row" role="status" aria-live="polite" aria-atomic="true">
                              <span className={`quality quality-${cropResult.quality.level}`}>
                                {cropResult.quality.level === 'good'
                                  ? 'Good detail'
                                  : cropResult.quality.level === 'weak'
                                    ? 'Weak detail'
                                    : 'Too flat'}
                              </span>
                              <span className="muted small">Score {cropResult.quality.score}/100</span>
                            </div>
                            {cropResult.quality.level === 'flat' && (
                              <p className="warning">
                                This photo has too little detail to track. Pick another frame or
                                image.
                              </p>
                            )}
                            {cropResult.quality.level === 'weak' && (
                              <p className="warning">
                                This photo may track poorly. Another frame or image with more detail
                                will work better.
                              </p>
                            )}
                            {cropResult.quality.reasons.length > 0 && (
                              <ul className="reasons">
                                {cropResult.quality.reasons.map((reason) => (
                                  <li key={reason}>{reason}</li>
                                ))}
                              </ul>
                            )}
                            <label className="label" htmlFor="zoom">
                              Zoom
                            </label>
                            <input
                              id="zoom"
                              type="range"
                              min={1}
                              max={3}
                              step={0.01}
                              value={zoom}
                              onChange={(event) => setZoom(Number(event.target.value))}
                            />
                            <label className="label" htmlFor="offset-x">
                              Move left / right
                            </label>
                            <input
                              id="offset-x"
                              type="range"
                              min={-1}
                              max={1}
                              step={0.01}
                              value={offsetX}
                              onChange={(event) => setOffsetX(Number(event.target.value))}
                            />
                            <label className="label" htmlFor="offset-y">
                              Move up / down
                            </label>
                            <input
                              id="offset-y"
                              type="range"
                              min={-1}
                              max={1}
                              step={0.01}
                              value={offsetY}
                              onChange={(event) => setOffsetY(Number(event.target.value))}
                            />
                            <div className="button-row">
                              <button
                                className="primary"
                                onClick={() => void saveTarget()}
                                disabled={
                                  targetBusy ||
                                  cropResult.quality.level === 'flat' ||
                                  (experience.target.hasTarget && cropMatches)
                                }
                              >
                                {targetBusy
                                  ? 'Saving…'
                                  : experience.target.hasTarget && cropMatches
                                    ? 'Photo window saved'
                                    : 'Save photo window'}
                              </button>
                              {experience.target.hasTarget && !cropMatches && (
                                <span className="muted small">Unsaved crop changes</span>
                              )}
                            </div>
                            {stepError('crop')}
                            <p className="note">
                              The tracking target is the{' '}
                              {cardLandscape ? '4:3 landscape' : '3:4 portrait'} photo window only.
                              Keep the QR outside it.
                            </p>
                          </div>
                        </div>
                      )}
                </section>

                <section
                  className="panel"
                  role="tabpanel"
                  id="step-panel-layout"
                  aria-labelledby="step-tab-layout"
                  hidden={activeStep !== 'layout'}
                >
                  <div className="panel-head">
                    <h2>Card layout</h2>
                    <p className="muted small">
                      Choose one piece with two panels, or a front and back. Portrait or landscape.
                    </p>
                  </div>

                  <div className="layout-grid">
                    <div className="layout-controls">
                      <span
                        className={`save-state ${patchState.layout === 'saved' ? 'saved' : ''}`}
                        role="status"
                        aria-live="polite"
                      >
                        {patchState.layout === 'saving'
                          ? 'Saving…'
                          : patchState.layout === 'saved'
                            ? 'Saved'
                            : ''}
                      </span>
                      {stepError('layout')}
                      <span className="label">Layout</span>
                      <div className="segmented">
                        {(
                          [
                            ['together', 'Together'],
                            ['front_back', 'Front and back'],
                          ] as [LayoutMode, string][]
                        ).map(([value, label]) => (
                          <button
                            key={value}
                            className={experience.layout.mode === value ? 'active' : ''}
                            aria-pressed={experience.layout.mode === value}
                            onClick={() => void patchExperience({ mode: value })}
                          >
                            {label}
                          </button>
                        ))}
                      </div>

                      <label className="label" htmlFor="card-size">
                        Card size
                      </label>
                      <select
                        id="card-size"
                        value={experience.layout.cardSize}
                        onChange={(event) => void changeCardSize(event.target.value as CardSizeId)}
                      >
                        <optgroup label="Portrait">
                          {PORTRAIT_CARD_SIZES.map((size) => (
                            <option key={size.id} value={size.id}>
                              {size.label}
                            </option>
                          ))}
                        </optgroup>
                        <optgroup label="Landscape">
                          {LANDSCAPE_CARD_SIZES.map((size) => (
                            <option key={size.id} value={size.id}>
                              {size.label}
                            </option>
                          ))}
                        </optgroup>
                      </select>

                      <span className="label">Border</span>
                      <div className="segmented">
                        <button
                          type="button"
                          className={experience.layout.borderStyle === 'none' ? 'active' : ''}
                          aria-pressed={experience.layout.borderStyle === 'none'}
                          onClick={() => void patchExperience({ borderStyle: 'none' })}
                        >
                          No border
                        </button>
                        <button
                          type="button"
                          className={experience.layout.borderStyle !== 'none' ? 'active' : ''}
                          aria-pressed={experience.layout.borderStyle !== 'none'}
                          onClick={() => {
                            if (experience.layout.borderStyle === 'none') {
                              void patchExperience({ borderStyle: 'hairline' })
                            }
                          }}
                        >
                          Border
                        </button>
                      </div>
                      {experience.layout.borderStyle !== 'none' && (
                        <>
                          <span className="label">Border style</span>
                          <div className="segmented">
                            {BORDER_STYLES.map((style) => (
                              <button
                                key={style.id}
                                type="button"
                                className={
                                  experience.layout.borderStyle === style.id ? 'active' : ''
                                }
                                aria-pressed={experience.layout.borderStyle === style.id}
                                onClick={() =>
                                  void patchExperience({ borderStyle: style.id })
                                }
                              >
                                {style.label}
                              </button>
                            ))}
                          </div>
                          <span className="label">Border colour</span>
                          <div className="border-colors">
                            {BORDER_COLORS.map((color) => (
                              <button
                                key={color.id}
                                type="button"
                                className={`border-swatch ${
                                  experience.layout.borderColor === color.id ? 'active' : ''
                                }`}
                                aria-pressed={experience.layout.borderColor === color.id}
                                onClick={() =>
                                  void patchExperience({ borderColor: color.id })
                                }
                              >
                                <span
                                  className="border-dot"
                                  style={{ background: color.hex }}
                                  aria-hidden="true"
                                />
                                {color.label}
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                      <p className="note">
                        Cards print on plain white paper to keep ink use low. A border adds only a
                        thin line.
                      </p>

                      <label className="label" htmlFor="caption">
                        Short caption (optional)
                      </label>
                      <input
                        id="caption"
                        type="text"
                        maxLength={60}
                        value={captionDraft}
                        placeholder="A few words for the card"
                        onChange={(event) => setCaptionDraft(event.target.value)}
                        onBlur={() => void saveCaption()}
                      />
                      <span className="muted small">{captionDraft.length}/60</span>

                      <span className="label">Video in the photo window</span>
                      <div className="segmented">
                        {(
                          [
                            ['fill', 'Fill the window'],
                            ['fit', 'Fit inside'],
                          ] as [VideoFit, string][]
                        ).map(([value, label]) => (
                          <button
                            key={value}
                            className={experience.layout.fitMode === value ? 'active' : ''}
                            aria-pressed={experience.layout.fitMode === value}
                            onClick={() => void patchExperience({ fitMode: value })}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <p className="note">
                        Fill crops the video to the {cardLandscape ? '4:3 landscape' : '3:4 portrait'}{' '}
                        window. Fit shows the whole video with black bars.
                      </p>
                    </div>

                    <div className={`preview-area ${cropOutOfDate ? 'stale' : ''}`}>
                      {(previewUrls.single || previewUrls.front || previewUrls.back) &&
                        (cropOutOfDate || isUnpublished) && (
                          <div className="preview-flags">
                            {cropOutOfDate && (
                              <p className="preview-flag preview-flag-warn" role="status">
                                Crop changed. Save the photo window in step 2 to update this preview.
                              </p>
                            )}
                            {isUnpublished && (
                              <p className="preview-flag preview-flag-draft" role="status">
                                {usesPreviewQr
                                  ? 'Preview QR. This draft card opens your private preview link.'
                                  : isDraft
                                    ? 'No live QR. Create a private preview link in step 4 to test this draft, or publish for the final public QR.'
                                    : 'Public QR. This page stays offline until you publish again.'}
                              </p>
                            )}
                          </div>
                        )}
                      {previewBusy && <p className="muted small">Updating preview…</p>}
                      {!previewBusy && !previewUrls.single && !previewUrls.front && (
                        <div className="preview-empty">
                          <p>Save the photo window to see the card preview.</p>
                        </div>
                      )}
                      {previewUrls.single && (
                        <figure className="preview-card">
                          <img src={previewUrls.single} alt="Card preview" />
                          <figcaption>
                            {qrKindLabel
                              ? `Together · one piece · ${qrKindLabel}`
                              : 'Together · one piece'}
                          </figcaption>
                        </figure>
                      )}
                      {previewUrls.front && previewUrls.back && (
                        <div className="preview-pair">
                          <figure className="preview-card">
                            <img src={previewUrls.front} alt="Front preview" />
                            <figcaption>
                              {qrKindLabel ? `Front · ${qrKindLabel}` : 'Front · QR'}
                            </figcaption>
                          </figure>
                          <figure className="preview-card">
                            <img src={previewUrls.back} alt="Back preview" />
                            <figcaption>Back · photo</figcaption>
                          </figure>
                        </div>
                      )}
                    </div>
                  </div>
                </section>

                <section
                  className="panel"
                  role="tabpanel"
                  id="step-panel-publish"
                  aria-labelledby="step-tab-publish"
                  hidden={activeStep !== 'publish'}
                >
                  <div className="panel-head">
                    <h2>Publish and play</h2>
                    <p className="muted small">
                      Publish first, then download the print files in the next step. The public
                      page is hidden from search engines and uses an unguessable link.
                    </p>
                  </div>

                  <ul className="checklist">
                    <li className={videoReady ? 'done' : ''}>
                      <span aria-hidden="true">{videoReady ? '✓' : '·'}</span>
                      Video ready
                    </li>
                    <li className={experience.source.hasSource ? 'done' : ''}>
                      <span aria-hidden="true">{experience.source.hasSource ? '✓' : '·'}</span>
                      Photo or frame chosen
                    </li>
                    <li className={experience.target.hasTarget ? 'done' : ''}>
                      <span aria-hidden="true">{experience.target.hasTarget ? '✓' : '·'}</span>
                      Photo window saved
                    </li>
                    <li className={quality && quality.level !== 'flat' ? 'done' : ''}>
                      <span aria-hidden="true">{quality && quality.level !== 'flat' ? '✓' : '·'}</span>
                      Photo has enough detail
                    </li>
                    {paywallOn && (
                      <li
                        className={
                          experience.payment.status === 'paid' || passActive ? 'done' : ''
                        }
                      >
                        <span aria-hidden="true">
                          {experience.payment.status === 'paid' || passActive ? '✓' : '·'}
                        </span>
                        Publishing unlocked
                      </li>
                    )}
                  </ul>

                  {paywallOn && PASS_UI_ENABLED && passActive && experience.payment.status !== 'paid' && (
                    <>
                      <p className="note">
                        Prepaid pass active{passEndsLabel ? ` until ${passEndsLabel}` : ''}. You can
                        publish any project while the pass is active. Add another package to extend
                        it.
                      </p>
                      <div className="button-row">{passPackageButtons}</div>
                    </>
                  )}

                  {quality?.level === 'weak' && (
                    <p className="warning">
                      This photo has weak detail. It can be published, but tracking may be less
                      reliable. A different frame or image is safer.
                    </p>
                  )}

                  {stepError('publish')}

                  {paywallOn && experience.payment.status !== 'paid' && !passActive && (
                    <div className="paywall">
                      <p>
                        <strong>Publishing is locked.</strong>{' '}
                        {PASS_UI_ENABLED
                          ? 'Buy a prepaid pass to publish any project for a set time, or pay once for this project forever. Editing and the private preview stay free.'
                          : 'Pay once for this project forever to publish it. Editing and the private preview stay free.'}
                      </p>
                      {PASS_UI_ENABLED && session && session.pass.expiresAt !== null && (
                        <p className="warning">
                          Your pass ended on{' '}
                          {new Date(session.pass.expiresAt).toLocaleDateString()}. Pass-published
                          projects are offline. Buy a pass again to bring them back online.
                        </p>
                      )}
                      {session?.billing === 'test' && (
                        <p className="note">Test payment mode is on. No money is charged.</p>
                      )}
                      {session?.billing === 'off' && (
                        <p className="warning">
                          Payments are not set up on this server yet. Add the Dodo Payments
                          settings to unlock publishing.
                        </p>
                      )}
                      {PASS_UI_ENABLED && <div className="button-row">{passPackageButtons}</div>}
                      <div className="button-row">
                        <button
                          type="button"
                          className="primary"
                          onClick={() => void startCheckout()}
                          disabled={checkoutBusy || session?.billing === 'off'}
                        >
                          {checkoutBusy
                            ? 'Starting checkout…'
                            : session?.billing === 'test'
                              ? 'Pay once (test mode)'
                              : 'Pay once for this project'}
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="button-row">
                    <button
                      className="primary"
                      onClick={() => void publish()}
                      disabled={
                        !canPublish ||
                        publishBusy ||
                        (paywallOn && experience.payment.status !== 'paid' && !passActive)
                      }
                    >
                      {publishBusy
                        ? 'Publishing…'
                        : experience.status === 'published'
                          ? 'Publish changes'
                          : isDisabled
                            ? 'Publish again'
                            : 'Publish'}
                    </button>
                    {experience.status === 'published' && (
                      <button
                        className="secondary"
                        onClick={() => void disable()}
                        disabled={publishBusy}
                      >
                        Disable
                      </button>
                    )}
                  </div>

                  <PreviewLinkPanel
                    experience={experience}
                    ready={previewReady}
                    copied={copiedPreview}
                    busy={previewLinkBusy}
                    onCopy={() => void copyPreviewLink()}
                    onCreate={() => void createPreviewLink()}
                    onReplace={() => void replacePreviewLink()}
                    onRevoke={() => void revokePreviewLink()}
                    notice={previewLinkNoticeText}
                  />

                  {experience.publicUrl && (
                    <div className="public-link">
                      <span className="label">Public link</span>
                      <div className="link-row">
                        <a href={experience.publicUrl} target="_blank" rel="noreferrer">
                          {experience.publicUrl}
                        </a>
                        <button className="secondary" onClick={() => void copyLink()}>
                          {copied ? 'Copied' : 'Copy link'}
                        </button>
                        <a
                          className="button secondary"
                          href={experience.publicUrl}
                          target="_blank"
                          rel="noreferrer"
                        >
                          Open
                        </a>
                      </div>
                    </div>
                  )}
                  {stepError('copy')}
                  {isDisabled && (
                    <p className="note">
                      This project is disabled. Viewers see “unavailable” until you publish again.
                    </p>
                  )}
                  {!previewLinkNoticeText &&
                    (usesPreviewQr ? (
                      <p className="note">
                        After you publish, the QR uses the final public link. Download the files
                        again after you publish.
                      </p>
                    ) : isDraft && !experience.slug ? (
                      <p className="note">
                        The preview link is off, so the draft QR has no live link. Create a preview
                        link above or publish for the final public QR.
                      </p>
                    ) : (
                      <p className="note">
                        The QR uses the public link. If the link changes, old printed QR codes stop
                        working.
                      </p>
                    ))}
                </section>

                <section
                  className="panel"
                  role="tabpanel"
                  id="step-panel-downloads"
                  aria-labelledby="step-tab-downloads"
                  hidden={activeStep !== 'downloads'}
                >
                  <div className="panel-head">
                    <h2>Downloads</h2>
                    <p className="muted small">
                      Download the print files for this card and your video below.
                    </p>
                  </div>

                  {!experience.target.hasTarget ? (
                    <p className="muted">Save the photo window first.</p>
                  ) : (
                    <>
                      {isDraft && (
                        <p className="warning">
                          {usesPreviewQr
                            ? 'Draft files are for testing only. Their QR opens your private preview link. If you replace or turn off that link, download these files again. After you publish in step 4, download them again for the final public QR.'
                            : experience.slug
                              ? 'This project is not published. The preview link is off, so the QR uses the public link. Viewers see “unavailable” until you publish again in step 4.'
                              : 'This project is not published yet, and the preview link is off, so these files have no live QR. Create a preview link in step 4, or publish for the final public QR.'}
                        </p>
                      )}
                      {isDisabled && (
                        <p className="warning">
                          This project is disabled. Viewers see “unavailable” until you publish again
                          in step 4.
                        </p>
                      )}
                      {stepError('downloads')}
                      <div className="download-primary">
                        <article className="download-card">
                          <div className="download-preview download-preview-qr">
                            {qrPreviewMatrix ? (
                              <QrPreview matrix={qrPreviewMatrix} />
                            ) : (
                              <span className="muted small">No live QR</span>
                            )}
                          </div>
                          <div className="download-card-body">
                            <h3>QR code</h3>
                            {qrLive ? (
                              <>
                                <p className="muted small">PNG · 300 DPI · front-facing QR</p>
                                <button
                                  className="primary"
                                  onClick={downloadQrPng}
                                  disabled={Boolean(downloadBusy)}
                                >
                                  {downloadBusy === 'qrpng' ? 'Making PNG…' : 'Download QR code'}
                                </button>
                              </>
                            ) : (
                              <>
                                <p className="muted small">The QR needs a live link first.</p>
                                <button
                                  className="primary"
                                  onClick={() => goToStep('publish')}
                                >
                                  Go to Publish
                                </button>
                              </>
                            )}
                          </div>
                        </article>
                        <article className="download-card">
                          <div className="download-preview download-preview-still">
                            {stillPreviewUrl ? (
                              <img src={stillPreviewUrl} alt="Still image preview" />
                            ) : (
                              <span className="muted small">No still yet</span>
                            )}
                          </div>
                          <div className="download-card-body">
                            <h3>Still image</h3>
                            <p className="muted small">
                              PNG · {cardLandscape ? '4:3 landscape' : '3:4 portrait'} photo window
                            </p>
                            <button
                              className="primary"
                              onClick={downloadStill}
                              disabled={Boolean(downloadBusy)}
                            >
                              {downloadBusy === 'still' ? 'Making PNG…' : 'Download still image'}
                            </button>
                          </div>
                        </article>
                      </div>
                      <div className="button-row">
                        <button
                          className="primary"
                          onClick={downloadFilesBundle}
                          disabled={Boolean(downloadBusy) || !qrLive}
                        >
                          {downloadBusy === 'bundle'
                            ? 'Making files…'
                            : 'Download all files (ZIP)'}
                        </button>
                        <span className="muted small">
                          QR code, still image, and card PNGs in one file to send to a customer.
                        </span>
                      </div>
                      <details className="download-more">
                        <summary>More PNG options</summary>
                        <div className="download-more-body">
                          <p className="muted small">
                            Download the full card as a PNG with the photo, QR, caption, and border.
                          </p>
                          {!qrLive && <p className="muted small">Needs a live QR.</p>}
                          <div className="download-grid">
                            {experience.layout.mode === 'together' ? (
                              <button
                                className="secondary"
                                onClick={() => downloadCardPng('single')}
                                disabled={Boolean(downloadBusy) || !qrLive}
                              >
                                {downloadBusy === 'card-single'
                                  ? 'Making PNG…'
                                  : 'Card PNG (300 DPI)'}
                              </button>
                            ) : (
                              <>
                                <button
                                  className="secondary"
                                  onClick={() => downloadCardPng('front')}
                                  disabled={Boolean(downloadBusy) || !qrLive}
                                >
                                  {downloadBusy === 'card-front'
                                    ? 'Making PNG…'
                                    : 'Front PNG (300 DPI)'}
                                </button>
                                <button
                                  className="secondary"
                                  onClick={() => downloadCardPng('back')}
                                  disabled={Boolean(downloadBusy) || !qrLive}
                                >
                                  {downloadBusy === 'card-back'
                                    ? 'Making PNG…'
                                    : 'Back PNG (300 DPI)'}
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      </details>
                      <div className="print-instructions">
                        <h3>Print at 100%</h3>
                        <ul>
                          <li>Choose Actual size or 100%. Do not use “Fit to page”.</li>
                          <li>Print on card stock.</li>
                          <li>
                            For front and back, line up the front and back PNGs before you print
                            double-sided.
                          </li>
                          <li>
                            Print the QR at least 25 mm (about 1 inch) wide. Keep the blank margin
                            around it.
                          </li>
                          <li>
                            The QR points to the current card link. If that link changes, old
                            printed codes stop working.
                          </li>
                        </ul>
                      </div>
                    </>
                  )}
                  {videoReady && experience.video.mp4Url && (
                    <div className="download-video">
                      <h3>Keep your video</h3>
                      {videoSource && (
                        <span
                          className={`video-source${videoSource.hosted ? ' video-source-hosted' : ''}`}
                        >
                          {videoSource.text}
                        </span>
                      )}
                      <p className="muted small">
                        Save a 720p MP4 copy of your video. It plays in common video players and
                        stays yours, even if this project is deleted or your pass ends. This is a
                        separate file, not the browser playback cache.
                      </p>
                      <button
                        className="secondary"
                        onClick={downloadVideo}
                        disabled={Boolean(downloadBusy)}
                      >
                        {downloadBusy === 'video' ? 'Preparing video…' : 'Download video (MP4)'}
                      </button>
                      {stepError('videoDownload')}
                    </div>
                  )}
                  <div className="cache-manager">
                    <h3>Videos cached in this browser</h3>
                    <p className="muted small">
                      The AR view and the preview keep a copy of each played video in this
                      browser, so repeat playback is faster and uses less data. The browser
                      may remove copies by itself. Clear the cache to free space; the next
                      play loads the video again.
                    </p>
                    {cacheList && !cacheList.supported && (
                      <p className="muted small">This browser does not allow video caching.</p>
                    )}
                    {cacheList?.supported && cacheList.videos.length === 0 && (
                      <p className="muted small">No videos are cached in this browser.</p>
                    )}
                    {cacheList && cacheList.videos.length > 0 && (
                      <>
                        <ul className="cache-list">
                          {cacheList.videos.map((item) => (
                            <li key={item.videoUrl}>
                              <span>{cachedVideoLabel(item, experience)}</span>
                              <span className="muted small">
                                {formatBytes(item.size)}
                                {item.lastUsedAt
                                  ? ` · last used ${formatDate(item.lastUsedAt)}`
                                  : ''}
                              </span>
                            </li>
                          ))}
                        </ul>
                        <button
                          className="secondary"
                          onClick={() => void clearVideoCache()}
                          disabled={cacheBusy}
                        >
                          {cacheBusy ? 'Clearing…' : 'Clear cached videos'}
                        </button>
                      </>
                    )}
                  </div>
                </section>

                <section
                  className="panel test-panel"
                  role="tabpanel"
                  id="step-panel-test"
                  aria-labelledby="step-tab-test"
                  hidden={activeStep !== 'test'}
                >
                  <div className="panel-head">
                    <h2>Test on your phone</h2>
                    <p className="muted small">
                      Test your own card with a private preview link before you publish, or try the
                      demo card.
                    </p>
                  </div>
                  {stepError('test')}
                  <PreviewLinkPanel
                    experience={experience}
                    ready={previewReady}
                    copied={copiedPreview}
                    busy={previewLinkBusy}
                    onCopy={() => void copyPreviewLink()}
                    onCreate={() => void createPreviewLink()}
                    onReplace={() => void replacePreviewLink()}
                    onRevoke={() => void revokePreviewLink()}
                    notice={previewLinkNoticeText}
                  />
                  {stepError('copy')}
                  {!previewLinkNoticeText &&
                    (experience.previewUrl ? (
                      <p className="note">
                        Open the preview link on your phone or scan the QR on a draft card, then
                        point the camera at the card on a bright screen or on paper. The preview
                        shows your saved photo window, even before you publish.
                      </p>
                    ) : isDraft ? (
                      <p className="note">
                        Create a preview link above to test this draft on a phone, or publish in
                        step 4 for the final public QR.
                      </p>
                    ) : (
                      <p className="note">Create a preview link above to test on a phone.</p>
                    ))}
                  <div className="button-row">
                    <a className="button primary" href="/e/demo" target="_blank" rel="noreferrer">
                      Open demo AR page
                    </a>
                    <button
                      className="secondary"
                      onClick={downloadDemoCard}
                      disabled={Boolean(downloadBusy)}
                    >
                      {downloadBusy === 'demo-card' ? 'Making PNG…' : 'Download demo card'}
                    </button>
                  </div>
                  <p className="note">
                    You do not need to print to test the demo. Show the demo card PNG on a bright
                    screen with no glare. If tracking is weak on the screen, print it at 100% and
                    try again.
                  </p>
                </section>

                <div className="wizard-nav">
                  {previousStep ? (
                    <button className="secondary" onClick={() => goToStep(previousStep.id)}>
                      Back to {previousStep.label}
                    </button>
                  ) : null}
                  {nextStep ? (
                    <button className="primary" onClick={() => goToStep(nextStep.id)}>
                      Next: {nextStep.label}
                    </button>
                  ) : null}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
