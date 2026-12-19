import { createAuthClient } from 'better-auth/react'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { cropFromView } from '../shared/crop'
import { DEMO_EXPERIENCE } from '../shared/demo'
import {
  LANDSCAPE_CARD_SIZES,
  PORTRAIT_CARD_SIZES,
  THEMES,
  getPhotoAspect,
  isLandscapeCard,
} from '../shared/layout'
import { makeQrMatrix } from '../shared/qr'
import type {
  CardSizeId,
  CropRect,
  Experience,
  LayoutMode,
  Session,
  TargetQuality,
  ThemeId,
  VideoFit,
} from '../shared/types'
import {
  buildPrintPdf,
  buildTestSheetPdf,
  canvasPngBlob,
  downloadBlob,
  loadImageFromBlob,
  loadImageFromUrl,
  makeCroppedPhoto,
  makeLuminance,
  qrPngBlob,
  qrSvgText,
  renderCardSide,
  renderPreview,
  stillPngBlob,
  type CardSide,
  type PrintAssets,
  type PrintOptions,
} from './print'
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

function bytesToBlob(bytes: Uint8Array, type: string): Blob {
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  return new Blob([copy], { type })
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
    body: 'Download 300-DPI PNGs and PDFs with bleed, cut marks, and a flip-alignment test sheet.',
  },
  {
    title: 'QR built in',
    body: 'The card gets a high error correction QR code. You can also export the QR as SVG or PNG for your own design.',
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
    a: 'Portrait and landscape cards in 4 × 6 in, 5 × 7 in, and A6. Landscape cards use a 4:3 photo window. All sizes include simple paper colours and an optional short caption.',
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
              <li>Print-ready PDFs</li>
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
            <h2>Print at 100%. Cut on the marks.</h2>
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
              <span>PNG and PDF files</span>
            </div>
          </div>
          <p className="landing-print-note">
            Each PDF includes bleed, cut marks, and a flip-alignment test sheet for front-and-back
            cards. Keep the QR at least 25 mm wide on the printed card.
          </p>
        </section>

        <section className="landing-banner">
          <div>
            <span className="eyebrow">Try it</span>
            <h2>See a card play on your phone.</h2>
            <p>
              Open the demo card PDF on a screen or print it at 100%, then point your phone at the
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

function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [experiences, setExperiences] = useState<Experience[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [error, setError] = useState<string>(() => callbackErrorFromUrl())
  const [actionError, setActionError] = useState<{
    section: ActionErrorSection
    message: string
  } | null>(null)
  const [creating, setCreating] = useState(false)

  const [uploading, setUploading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(0)
  const [sourceBusy, setSourceBusy] = useState(false)
  const [targetBusy, setTargetBusy] = useState(false)
  const [publishBusy, setPublishBusy] = useState(false)
  const [downloadBusy, setDownloadBusy] = useState('')
  const [copied, setCopied] = useState(false)
  const [patchState, setPatchState] = useState<
    Partial<Record<'title' | 'layout', 'saving' | 'saved'>>
  >({})
  const patchPending = useRef<Record<'title' | 'layout', number>>({ title: 0, layout: 0 })
  const patchSavedTimers = useRef<Record<'title' | 'layout', number | null>>({
    title: null,
    layout: null,
  })
  const [activeStep, setActiveStep] = useState<StepId>('video')
  const stepTabsRef = useRef<HTMLDivElement>(null)
  const scrollToTabsOnStepChange = useRef(false)

  const [frameTime, setFrameTime] = useState(0.5)
  const [framePreviewTime, setFramePreviewTime] = useState(0.5)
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
  const [previewBusy, setPreviewBusy] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [captionDraft, setCaptionDraft] = useState('')

  const cropCanvasRef = useRef<HTMLCanvasElement>(null)
  const videoPreviewRef = useRef<HTMLVideoElement>(null)
  const videoFileInputRef = useRef<HTMLInputElement>(null)
  const imageFileInputRef = useRef<HTMLInputElement>(null)

  const experience = experiences.find((item) => item.id === selectedId) ?? null
  const videoReady = Boolean(
    experience && experience.video.status === 'ready' && experience.video.mp4Url,
  )
  const enabled = Boolean(loaded && session?.user && session.database && session.storage)

  function updateExperience(updated: Experience) {
    setExperiences((previous) =>
      previous.map((item) => (item.id === updated.id ? updated : item)),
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
          setSelectedId((previous) => previous || result.experiences[0]?.id || null)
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
          updateExperience(result.experience)
        } catch {
          // Keep polling; the next tick may succeed.
        }
      })()
    }, 3000)
    return () => window.clearInterval(timer)
  }, [experience?.id, experience?.video.status])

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
    if (!video || !videoReady || experience?.video.playbackId) {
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
    framePreviewTime,
  ])

  const qrUrl = useMemo(() => {
    if (!experience || !session) return ''
    if (experience.slug) return `${session.publicBaseUrl}/e/${experience.slug}`
    return `${session.publicBaseUrl}/e/preview`
  }, [experience?.slug, session?.publicBaseUrl])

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
      theme: experience.layout.theme,
      caption: captionDraft.trim(),
      qrUrl,
    }
  }, [
    experience?.layout.mode,
    experience?.layout.cardSize,
    experience?.layout.theme,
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
        const { canvas } = await makeCroppedPhoto(
          sourceImage,
          savedCrop,
          landscape ? 800 : 600,
          landscape ? 600 : 800,
        )
        const assets: PrintAssets = {
          photo: canvas,
          photoJpeg: new Uint8Array(),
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
    printOptions?.theme,
    printOptions?.caption,
    qrUrl,
  ])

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
    setUploading(true)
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
      setUploading(false)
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

  async function useFrame() {
    if (!experience || sourceBusy) return
    if (!confirmReplace('photo')) return
    setSourceBusy(true)
    setActionError(null)
    try {
      let dataUrl: string | undefined
      if (!experience.video.playbackId) {
        const video = videoPreviewRef.current
        if (!video) throw new Error('Could not read that frame.')
        dataUrl = await captureVideoFrame(video, frameTime)
      }
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/source`,
        jsonInit('POST', { kind: 'frame', time: frameTime, dataUrl }),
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
    if (!experience) return
    if (!window.confirm(`Delete “${experience.title}”? This cannot be undone.`)) return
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

  async function withFullAssets<T>(fn: (assets: PrintAssets) => Promise<T>): Promise<T> {
    if (!sourceImage || !savedCrop || !qrUrl) throw new Error('Save the photo window first.')
    const landscape = savedCrop.width > savedCrop.height
    const { canvas, jpegBytes } = await makeCroppedPhoto(
      sourceImage,
      savedCrop,
      landscape ? 1600 : 1200,
      landscape ? 1200 : 1600,
    )
    return fn({ photo: canvas, photoJpeg: jpegBytes, qr: makeQrMatrix(qrUrl) })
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

  function downloadQrSvg() {
    void runDownload('qrsvg', async () => {
      const svg = await qrSvgText(qrUrl)
      downloadBlob(new Blob([svg], { type: 'image/svg+xml' }), 'qr.svg')
    })
  }

  function downloadQrPng() {
    void runDownload('qrpng', async () => {
      downloadBlob(await qrPngBlob(makeQrMatrix(qrUrl), 1024), 'qr.png')
    })
  }

  function downloadPrintPdf() {
    if (!printOptions) return
    void runDownload('pdf', async () => {
      await withFullAssets(async (assets) => {
        const bytes = await buildPrintPdf(printOptions, assets)
        downloadBlob(bytesToBlob(bytes, 'application/pdf'), 'print.pdf')
      })
    })
  }

  function downloadCardPng(side: CardSide) {
    if (!printOptions) return
    void runDownload(`card-${side}`, async () => {
      await withFullAssets(async (assets) => {
        const canvas = renderCardSide(side, printOptions, assets, 300)
        downloadBlob(await canvasPngBlob(canvas), `${side === 'single' ? 'card' : side}-300dpi.png`)
      })
    })
  }

  function downloadTestSheet() {
    if (!printOptions) return
    void runDownload('test', async () => {
      const bytes = await buildTestSheetPdf(printOptions)
      downloadBlob(bytesToBlob(bytes, 'application/pdf'), 'alignment-test.pdf')
    })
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
      const { canvas, jpegBytes } = await makeCroppedPhoto(image, crop, 1200, 1600)
      const assets: PrintAssets = {
        photo: canvas,
        photoJpeg: jpegBytes,
        qr: makeQrMatrix(qrUrl),
      }
      const bytes = await buildPrintPdf(
        {
          mode: 'together',
          cardSize: '4x6',
          theme: 'cream',
          caption: DEMO_EXPERIENCE.caption,
          qrUrl,
        },
        assets,
      )
      downloadBlob(bytesToBlob(bytes, 'application/pdf'), 'demo-card.pdf')
    }, 'test')
  }

  const quality = experience?.target.meta?.quality ?? null
  const canPublish = Boolean(
    experience &&
      videoReady &&
      experience.source.hasSource &&
      experience.target.hasTarget &&
      quality &&
      quality.level !== 'flat',
  )
  const isDraftQr = Boolean(experience && experience.status !== 'published')
  const isDisabled = experience?.status === 'disabled'
  const frameThumbUrl = experience?.video.playbackId
    ? `${session?.imageBaseUrl || 'https://image.mux.com'}/${experience.video.playbackId}/thumbnail.jpg?time=${framePreviewTime}&width=480&fit_mode=preserve`
    : localFrameUrl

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

  const activeStepIndex = STEPS.findIndex((step) => step.id === activeStep)
  const previousStep = activeStepIndex > 0 ? STEPS[activeStepIndex - 1] : null
  const nextStep = activeStepIndex < STEPS.length - 1 ? STEPS[activeStepIndex + 1] : null
  const isPublished = experience?.status === 'published'
  const photoDone = Boolean(quality && quality.level !== 'flat' && experience?.target.hasTarget)
  const stepDone: Record<StepId, boolean> = {
    video: videoReady,
    photo: photoDone,
    layout: false,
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
              <span>{experiences.length}</span>
            </div>
            {!experiences.length ? (
              <p className="muted small">No projects yet. Create one to start.</p>
            ) : (
              <ul className="project-list">
                {experiences.map((item) => (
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
                    <button className="quiet danger" onClick={() => void removeExperience()}>
                      Delete project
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
                        src={experience.video.mp4Url}
                        controls
                        playsInline
                        preload="metadata"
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

                  {(experience.video.status === 'uploading' || uploading) && (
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

                  {!videoReady ? (
                    <p className="muted">Add a video first.</p>
                  ) : (
                    <>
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
                            {frameThumbUrl && (
                              <img
                                className="frame-thumb"
                                src={frameThumbUrl}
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
                        </div>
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
                    </>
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

                      <span className="label">Paper and border colour</span>
                      <div className="themes">
                        {THEMES.map((theme) => (
                          <button
                            key={theme.id}
                            className={`theme-swatch ${experience.layout.theme === theme.id ? 'active' : ''}`}
                            style={{ background: theme.paper, color: theme.ink }}
                            onClick={() => void patchExperience({ theme: theme.id as ThemeId })}
                            aria-label={theme.label}
                            aria-pressed={experience.layout.theme === theme.id}
                            title={theme.label}
                          >
                            {theme.label}
                          </button>
                        ))}
                      </div>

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
                        (cropOutOfDate || isDraftQr) && (
                          <div className="preview-flags">
                            {cropOutOfDate && (
                              <p className="preview-flag preview-flag-warn" role="status">
                                Crop changed. Save the photo window in step 2 to update this preview.
                              </p>
                            )}
                            {isDraftQr && (
                              <p className="preview-flag preview-flag-draft" role="status">
                                Draft QR. This card is not published, so the QR is not live yet.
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
                            {isDraftQr ? 'Together · one piece · Draft QR' : 'Together · one piece'}
                          </figcaption>
                        </figure>
                      )}
                      {previewUrls.front && previewUrls.back && (
                        <div className="preview-pair">
                          <figure className="preview-card">
                            <img src={previewUrls.front} alt="Front preview" />
                            <figcaption>{isDraftQr ? 'Front · Draft QR' : 'Front · QR'}</figcaption>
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
                  </ul>

                  {quality?.level === 'weak' && (
                    <p className="warning">
                      This photo has weak detail. It can be published, but tracking may be less
                      reliable. A different frame or image is safer.
                    </p>
                  )}

                  {stepError('publish')}

                  <div className="button-row">
                    <button
                      className="primary"
                      onClick={() => void publish()}
                      disabled={!canPublish || publishBusy}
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
                      {stepError('copy')}
                    </div>
                  )}
                  {isDisabled && (
                    <p className="note">
                      This project is disabled. Viewers see “unavailable” until you publish again.
                    </p>
                  )}
                  <p className="note">
                    The QR uses the final production URL, so the print files in step 5 use the
                    published link. A preview link is for testing only. If the URL changes, printed
                    QR codes stop working.
                  </p>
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
                      Print files are made in your browser. The separate QR and still also work in
                      your own design.
                    </p>
                  </div>

                  {!experience.target.hasTarget ? (
                    <p className="muted">Save the photo window first.</p>
                  ) : (
                    <>
                      {isDraftQr && !isDisabled && (
                        <p className="warning">
                          {experience.slug
                            ? 'This project is not published. Viewers see “unavailable” until you publish again in step 4.'
                            : 'This project is not published yet, so the QR in these files points to a draft placeholder. Publish in step 4 first, then download the print files.'}
                        </p>
                      )}
                      {isDisabled && (
                        <p className="warning">
                          This project is disabled. Viewers see “unavailable” until you publish again
                          in step 4.
                        </p>
                      )}
                      {stepError('downloads')}
                      <div className="download-grid">
                        <button
                          className="primary"
                          onClick={downloadPrintPdf}
                          disabled={Boolean(downloadBusy)}
                        >
                          {downloadBusy === 'pdf' ? 'Making PDF…' : 'Print PDF'}
                        </button>
                        <button
                          className="secondary"
                          onClick={downloadTestSheet}
                          disabled={Boolean(downloadBusy)}
                        >
                          {downloadBusy === 'test' ? 'Making sheet…' : 'Flip-alignment test sheet'}
                        </button>
                        <button
                          className="secondary"
                          onClick={downloadStill}
                          disabled={Boolean(downloadBusy)}
                        >
                          {downloadBusy === 'still'
                            ? 'Making PNG…'
                            : cardLandscape
                              ? 'Still PNG (4:3)'
                              : 'Still PNG (3:4)'}
                        </button>
                        <button
                          className="secondary"
                          onClick={downloadQrSvg}
                          disabled={Boolean(downloadBusy)}
                        >
                          {downloadBusy === 'qrsvg' ? 'Making SVG…' : 'QR SVG'}
                        </button>
                        <button
                          className="secondary"
                          onClick={downloadQrPng}
                          disabled={Boolean(downloadBusy)}
                        >
                          {downloadBusy === 'qrpng' ? 'Making PNG…' : 'QR PNG'}
                        </button>
                        {experience.layout.mode === 'together' ? (
                          <button
                            className="secondary"
                            onClick={() => downloadCardPng('single')}
                            disabled={Boolean(downloadBusy)}
                          >
                            {downloadBusy === 'card-single' ? 'Making PNG…' : 'Card PNG (300 DPI)'}
                          </button>
                        ) : (
                          <>
                            <button
                              className="secondary"
                              onClick={() => downloadCardPng('front')}
                              disabled={Boolean(downloadBusy)}
                            >
                              {downloadBusy === 'card-front' ? 'Making PNG…' : 'Front PNG (300 DPI)'}
                            </button>
                            <button
                              className="secondary"
                              onClick={() => downloadCardPng('back')}
                              disabled={Boolean(downloadBusy)}
                            >
                              {downloadBusy === 'card-back' ? 'Making PNG…' : 'Back PNG (300 DPI)'}
                            </button>
                          </>
                        )}
                      </div>
                      <div className="print-instructions">
                        <h3>Print at 100%</h3>
                        <ul>
                          <li>Choose Actual size or 100%. Do not use “Fit to page”.</li>
                          <li>Print on card stock. Cut on the crop marks.</li>
                          <li>
                            For front and back, print double-sided and flip on the long edge. Use the
                            alignment test sheet to check the flip.
                          </li>
                          <li>
                            Print the QR at least 25 mm (about 1 inch) wide. Keep the blank margin
                            around it.
                          </li>
                          <li>
                            The QR uses the final link. If the link changes, printed codes stop
                            working.
                          </li>
                        </ul>
                      </div>
                    </>
                  )}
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
                      Open the demo card PDF on a computer screen, or print it at 100%. Open the
                      demo page on a real phone and point the camera at the photo.
                    </p>
                  </div>
                  {stepError('test')}
                  <div className="button-row">
                    <a className="button primary" href="/e/demo" target="_blank" rel="noreferrer">
                      Open demo AR page
                    </a>
                    <button
                      className="secondary"
                      onClick={downloadDemoCard}
                      disabled={Boolean(downloadBusy)}
                    >
                      {downloadBusy === 'demo-card' ? 'Making PDF…' : 'Download demo card'}
                    </button>
                  </div>
                  <p className="note">
                    You do not need to print to test. Show the demo card PDF on a bright screen
                    with no glare. If tracking is weak on the screen, print it at 100% and try
                    again. For your own card, publish, open your public link on your phone, and
                    point at the card on screen or on paper.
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
