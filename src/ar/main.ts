import * as THREE from 'three'
import {
  cacheVideo,
  deleteCachedVideo,
  isCacheableVideoUrl,
  lookupLocalVideo,
  targetKeyFor,
} from '../browser/video-cache'
import { getTheme } from '../shared/layout'
import type { PublicExperience } from '../shared/types'
import './style.css'

declare global {
  interface Window {
    XR8?: any
    THREE?: typeof THREE
  }
}

window.THREE = THREE

const root = document.getElementById('ar-root')!
root.innerHTML = `
  <div class="ar-shell" id="ar-shell">
    <canvas id="ar-canvas" class="ar-canvas" aria-label="Camera view"></canvas>

    <div class="ar-topbar" id="ar-topbar" hidden>
      <div class="ar-title" id="ar-title"></div>
      <div class="ar-status" id="ar-status" role="status" aria-live="polite">Starting camera…</div>
    </div>

    <div class="ar-scan-hint" id="ar-scan-hint" hidden>
      <div class="ar-scan-frame" aria-hidden="true"></div>
      <p>Point your camera at the printed photo.</p>
      <span>Keep the whole photo in view. Avoid glare.</span>
    </div>

    <div class="ar-controls" id="ar-controls" hidden>
      <button class="ar-pill" id="ar-sound" type="button" aria-pressed="false">Tap for sound</button>
      <button class="ar-pill ar-pill-quiet" id="ar-fallback" type="button">Watch video</button>
    </div>

    <div class="ar-overlay" id="ar-start">
      <div class="ar-card">
        <span class="ar-kicker">Stillplay</span>
        <h1 id="ar-start-title">Loading…</h1>
        <p id="ar-start-caption"></p>
        <div class="ar-start-actions">
          <button class="ar-primary" id="ar-start-button" type="button" disabled>Start camera</button>
          <button class="ar-secondary" id="ar-watch-button" type="button" disabled>Loading video…</button>
        </div>
        <p class="ar-fine" id="ar-start-note" role="status" aria-live="polite">Loading the experience…</p>
      </div>
    </div>

    <div class="ar-lost-banner" id="ar-lost" hidden>
      <h2>Point at the photo again</h2>
      <p>The video will continue when the photo is back in view.</p>
    </div>

    <div class="ar-overlay ar-overlay-soft" id="ar-play" hidden>
      <div class="ar-card ar-card-small">
        <h2>Ready to play</h2>
        <p>Your browser needs one tap to start the video.</p>
        <button class="ar-primary" id="ar-play-button" type="button">Play video</button>
      </div>
    </div>

    <div class="ar-overlay ar-overlay-soft" id="ar-replay" hidden>
      <div class="ar-card ar-card-small">
        <h2>Video finished</h2>
        <p>Point at the photo and play it again.</p>
        <button class="ar-primary" id="ar-replay-button" type="button">Replay</button>
      </div>
    </div>

    <div class="ar-overlay" id="ar-error" hidden>
      <div class="ar-card">
        <span class="ar-kicker">Stillplay</span>
        <h1 id="ar-error-title">AR could not start</h1>
        <p id="ar-error-message"></p>
        <div class="ar-start-actions">
          <button class="ar-primary" id="ar-error-watch" type="button">Watch video</button>
          <button class="ar-secondary" id="ar-error-reload" type="button">Try again</button>
        </div>
      </div>
    </div>

    <div class="ar-overlay" id="ar-unavailable" hidden>
      <div class="ar-card">
        <span class="ar-kicker">Stillplay</span>
        <h1>This experience is unavailable.</h1>
        <p>The link may be disabled, or the card may not be published yet.</p>
      </div>
    </div>

    <div class="ar-fallback" id="ar-fallback-view" hidden>
      <video id="ar-fallback-video" controls playsinline></video>
      <button class="ar-pill" id="ar-fallback-close" type="button">Close video</button>
    </div>
  </div>
`

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const canvas = $<HTMLCanvasElement>('ar-canvas')
const shell = $<HTMLDivElement>('ar-shell')
const topbar = $<HTMLDivElement>('ar-topbar')
const titleEl = $<HTMLDivElement>('ar-title')
const statusEl = $<HTMLDivElement>('ar-status')
const scanHint = $<HTMLDivElement>('ar-scan-hint')
const scanFrame = root.querySelector<HTMLDivElement>('.ar-scan-frame')
const controls = $<HTMLDivElement>('ar-controls')
const soundButton = $<HTMLButtonElement>('ar-sound')
const fallbackButton = $<HTMLButtonElement>('ar-fallback')
const startOverlay = $<HTMLDivElement>('ar-start')
const startTitle = $<HTMLHeadingElement>('ar-start-title')
const startCaption = $<HTMLParagraphElement>('ar-start-caption')
const startButton = $<HTMLButtonElement>('ar-start-button')
const watchButton = $<HTMLButtonElement>('ar-watch-button')
const startNote = $<HTMLParagraphElement>('ar-start-note')
const lostOverlay = $<HTMLDivElement>('ar-lost')
const playOverlay = $<HTMLDivElement>('ar-play')
const playButton = $<HTMLButtonElement>('ar-play-button')
const replayOverlay = $<HTMLDivElement>('ar-replay')
const replayButton = $<HTMLButtonElement>('ar-replay-button')
const errorOverlay = $<HTMLDivElement>('ar-error')
const errorTitle = $<HTMLHeadingElement>('ar-error-title')
const errorMessage = $<HTMLParagraphElement>('ar-error-message')
const errorWatch = $<HTMLButtonElement>('ar-error-watch')
const errorReload = $<HTMLButtonElement>('ar-error-reload')
const unavailableOverlay = $<HTMLDivElement>('ar-unavailable')
const fallbackView = $<HTMLDivElement>('ar-fallback-view')
const fallbackVideo = $<HTMLVideoElement>('ar-fallback-video')
const fallbackClose = $<HTMLButtonElement>('ar-fallback-close')

let config: PublicExperience | null = null
let video: HTMLVideoElement | null = null
let engineStarted = false
let targetSeen = false
let lostTimer: number | null = null
let anchor: THREE.Group | null = null
let videoPlane: THREE.Mesh | null = null
let videoTexture: THREE.VideoTexture | null = null
let engineErrorShown = false
// Object URL for the locally cached copy of this target's video, when present.
let localVideoUrl: string | null = null
let cacheRequested = false
// Remote URL in use. It starts as the main URL and switches to the Mux URL
// when the main URL (the R2 copy) cannot load.
let activeVideoUrl = ''
let fallbackTried = false

// Fill the local cache once playback actually starts, so a viewer who never
// plays the video does not cause an extra Mux download.
function cacheVideoAfterStart() {
  if (cacheRequested || localVideoUrl || !config) return
  cacheRequested = true
  void cacheVideo({
    videoUrl: activeVideoUrl || config.mp4Url,
    targetKey: targetKeyFor(config),
    title: config.title,
  })
}

function setStatus(text: string) {
  statusEl.textContent = text
}

function targetAspectOf(experience: PublicExperience): number {
  const { width, height } = experience.target.properties
  return width > 0 && height > 0 ? width / height : 0.75
}

function show(el: HTMLElement, visible: boolean) {
  el.hidden = !visible
}

function showUnavailable() {
  show(startOverlay, false)
  show(unavailableOverlay, true)
}

function showError(title: string, message: string) {
  if (engineErrorShown) return
  engineErrorShown = true
  errorTitle.textContent = title
  errorMessage.textContent = message
  // The fallback plays the same video file, so hide it when the video is not ready.
  errorWatch.hidden = !video
  show(errorOverlay, true)
  show(lostOverlay, false)
  show(playOverlay, false)
  show(replayOverlay, false)
  show(scanHint, false)
  if (video) video.pause()
}

function openFallback() {
  if (!config || !video) return
  video.pause()
  try {
    window.XR8?.stop?.()
  } catch {
    // The normal video still works if the AR engine cannot stop cleanly.
  }
  fallbackVideo.src = localVideoUrl || activeVideoUrl || config.mp4Url
  fallbackVideo.muted = false
  show(fallbackView, true)
  show(startOverlay, false)
  show(errorOverlay, false)
  void fallbackVideo.play().catch((error: unknown) => {
    const name = error instanceof DOMException ? error.name : ''
    // A blocked autoplay is not a bad file; only retry on a playback failure.
    if (name === 'NotAllowedError' || name === 'AbortError') return
    retryFallbackOnMux()
  })
}

// Drop the bad local copy and switch the element to the Mux URL. Returns false
// when the element was not using the local copy.
async function dropLocalCopy(el: HTMLVideoElement): Promise<boolean> {
  if (!config || !localVideoUrl || el.src !== localVideoUrl) return false
  const badUrl = localVideoUrl
  localVideoUrl = null
  el.src = activeVideoUrl || config.mp4Url
  el.load()
  await deleteCachedVideo(activeVideoUrl || config.mp4Url)
  URL.revokeObjectURL(badUrl)
  return true
}

// Switch to the Mux URL when the main URL fails. Returns false when there is
// no other URL to try.
function useFallbackUrl(): boolean {
  if (!config || fallbackTried) return false
  const fallback = config.fallbackMp4Url || ''
  if (!fallback || fallback === activeVideoUrl) return false
  fallbackTried = true
  activeVideoUrl = fallback
  return true
}

function retryFallbackOnMux() {
  if (!config) return
  if (localVideoUrl && fallbackVideo.src === localVideoUrl) {
    void dropLocalCopy(fallbackVideo).then((switched) => {
      if (switched) void fallbackVideo.play().catch(() => undefined)
    })
    return
  }
  if (useFallbackUrl()) {
    fallbackVideo.src = activeVideoUrl
    fallbackVideo.load()
    void fallbackVideo.play().catch(() => undefined)
  }
}

function closeFallback() {
  fallbackVideo.pause()
  fallbackVideo.removeAttribute('src')
  fallbackVideo.load()
  window.location.reload()
}

function waitForXR8(timeoutMs = 15000): Promise<any> {
  if (window.XR8) return Promise.resolve(window.XR8)
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      window.removeEventListener('xrloaded', onLoaded)
      reject(new Error('The AR engine did not load.'))
    }, timeoutMs)
    const onLoaded = () => {
      window.clearTimeout(timer)
      if (window.XR8) resolve(window.XR8)
      else reject(new Error('The AR engine did not load.'))
    }
    window.addEventListener('xrloaded', onLoaded, { once: true })
  })
}

function syncCanvasSize() {
  const width = window.innerWidth
  const height = window.innerHeight
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width
    canvas.height = height
  }
}

const fullWindowCanvasModule = {
  name: 'stillplay-full-window-canvas',
  onAttach: () => {
    syncCanvasSize()
    window.addEventListener('resize', syncCanvasSize)
    window.visualViewport?.addEventListener('resize', syncCanvasSize)
  },
  onDeviceOrientationChange: () => {
    window.requestAnimationFrame(syncCanvasSize)
  },
  onDetach: () => {
    window.removeEventListener('resize', syncCanvasSize)
    window.visualViewport?.removeEventListener('resize', syncCanvasSize)
  },
}

function updateSoundLabel() {
  if (!video) return
  soundButton.textContent = video.muted ? 'Tap for sound' : 'Sound on'
  soundButton.setAttribute('aria-pressed', String(!video.muted))
}

function hidePlayOverlays() {
  show(playOverlay, false)
  show(replayOverlay, false)
}

function attemptPlay() {
  if (!video || !targetSeen) return
  if (video.ended) {
    show(replayOverlay, true)
    return
  }
  const result = video.play()
  if (result && typeof result.catch === 'function') {
    result.catch(() => {
      if (targetSeen && !video?.ended) show(playOverlay, true)
    })
  }
}

function markSeen() {
  targetSeen = true
  if (lostTimer !== null) {
    window.clearTimeout(lostTimer)
    lostTimer = null
  }
  show(lostOverlay, false)
  show(scanHint, false)
  if (!video) return
  if (video.ended) {
    show(replayOverlay, true)
    setStatus('Video finished')
    return
  }
  if (video.paused) attemptPlay()
}

function markLost() {
  targetSeen = false
  if (anchor) anchor.visible = false
  if (lostTimer !== null) window.clearTimeout(lostTimer)
  lostTimer = window.setTimeout(() => {
    lostTimer = null
    if (targetSeen || !video) return
    if (!video.ended) {
      video.pause()
      show(lostOverlay, true)
      setStatus('Paused · point at the photo again')
    }
  }, 550)
}

function updateTarget(detail: any) {
  if (!anchor || !detail) return
  anchor.position.set(detail.position.x, detail.position.y, detail.position.z)
  anchor.quaternion.set(
    detail.rotation.x,
    detail.rotation.y,
    detail.rotation.z,
    detail.rotation.w,
  )
  anchor.scale.setScalar(detail.scale || 1)
  anchor.visible = true
  markSeen()
}

function buildSceneModule(XR8: any) {
  return {
    name: 'stillplay-scene',
    onStart: () => {
      if (!config || !video) return
      const { scene } = XR8.Threejs.xrScene()
      anchor = new THREE.Group()
      anchor.visible = false
      scene.add(anchor)

      const targetAspect = targetAspectOf(config)
      const vw = video.videoWidth || config.videoWidth || 720
      const vh = video.videoHeight || config.videoHeight || 960
      const videoAspect = vw / vh

      if (config.fitMode === 'fit') {
        const backing = new THREE.Mesh(
          new THREE.PlaneGeometry(targetAspect, 1),
          new THREE.MeshBasicMaterial({ color: 0x000000 }),
        )
        backing.position.z = -0.002
        anchor.add(backing)
      }

      videoTexture = new THREE.VideoTexture(video)
      videoTexture.colorSpace = THREE.SRGBColorSpace
      videoTexture.minFilter = THREE.LinearFilter
      videoTexture.magFilter = THREE.LinearFilter
      videoTexture.generateMipmaps = false
      videoTexture.wrapS = THREE.ClampToEdgeWrapping
      videoTexture.wrapT = THREE.ClampToEdgeWrapping

      let planeW = targetAspect
      let planeH = 1
      if (config.fitMode === 'fill') {
        if (videoAspect > targetAspect) {
          const repeatX = targetAspect / videoAspect
          videoTexture.repeat.set(repeatX, 1)
          videoTexture.offset.set((1 - repeatX) / 2, 0)
        } else if (videoAspect < targetAspect) {
          const repeatY = videoAspect / targetAspect
          videoTexture.repeat.set(1, repeatY)
          videoTexture.offset.set(0, (1 - repeatY) / 2)
        }
      } else if (videoAspect > targetAspect) {
        planeW = targetAspect
        planeH = targetAspect / videoAspect
      } else {
        planeH = 1
        planeW = videoAspect
      }

      videoPlane = new THREE.Mesh(
        new THREE.PlaneGeometry(planeW, planeH),
        new THREE.MeshBasicMaterial({ map: videoTexture, toneMapped: false }),
      )
      videoPlane.position.z = 0.001
      anchor.add(videoPlane)
    },
    onCameraStatusChange: ({ status, reason }: { status: string; reason?: string }) => {
      if (status === 'requesting') {
        setStatus('Allow camera access')
      } else if (status === 'hasVideo') {
        setStatus('Point at the photo')
        show(scanHint, true)
      } else if (status === 'failed') {
        const message =
          reason === 'DENY_CAMERA'
            ? 'Camera access was denied. Allow camera access in your browser settings, or watch the video.'
            : reason === 'NO_CAMERA'
              ? 'No usable camera was found. You can watch the video instead.'
              : 'The camera could not start. Check camera permissions, or watch the video.'
        showError('Camera could not start', message)
      }
    },
    onException: (error: unknown) => {
      console.error('[Stillplay AR]', error)
      showError(
        'AR could not start',
        'This browser could not run the AR view. Open the link in Safari or Chrome, or watch the video.',
      )
    },
    listeners: [
      {
        event: 'reality.imagescanning',
        process: () => {
          if (!targetSeen) setStatus('Point at the photo')
        },
      },
      {
        event: 'reality.imagefound',
        process: ({ detail }: { detail: any }) => updateTarget(detail),
      },
      {
        event: 'reality.imageupdated',
        process: ({ detail }: { detail: any }) => updateTarget(detail),
      },
      {
        event: 'reality.imagelost',
        process: () => markLost(),
      },
    ],
  }
}

async function startAR() {
  if (engineStarted || !config || !video) return
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    showError(
      'Camera is not available',
      'Open this link over HTTPS in Safari or Chrome to use the camera. You can watch the video instead.',
    )
    return
  }
  const testCanvas = document.createElement('canvas')
  if (!testCanvas.getContext('webgl') && !testCanvas.getContext('webgl2')) {
    showError(
      'AR is not supported here',
      'This browser does not support WebGL. Open the link in Safari or Chrome, or watch the video.',
    )
    return
  }

  engineStarted = true
  startButton.disabled = true
  startNote.textContent = 'Starting the camera…'
  try {
    const XR8 = await waitForXR8()
    syncCanvasSize()
    show(startOverlay, false)
    show(topbar, true)
    show(controls, true)
    show(scanHint, true)
    setStatus('Allow camera access')

    XR8.XrController.configure({
      disableWorldTracking: true,
      imageTargetData: [config.target],
    })
    XR8.addCameraPipelineModules([
      fullWindowCanvasModule,
      XR8.GlTextureRenderer.pipelineModule(),
      XR8.Threejs.pipelineModule(),
      XR8.XrController.pipelineModule(),
      buildSceneModule(XR8),
    ])
    await Promise.resolve(
      XR8.run({
        canvas,
        allowedDevices: XR8.XrConfig.device().ANY,
      }),
    )
  } catch (error) {
    console.error('[Stillplay AR]', error)
    engineStarted = false
    startButton.disabled = false
    startNote.textContent = 'AR could not start. You can still watch the video.'
    showError(
      'AR could not start',
      'The AR view could not start on this device. Open the link in Safari or Chrome, or watch the video.',
    )
  }
}

function wireVideo() {
  if (!video) return
  video.addEventListener('playing', () => {
    hidePlayOverlays()
    show(lostOverlay, false)
    setStatus('Playing')
  })
  video.addEventListener('waiting', () => {
    if (targetSeen) setStatus('Buffering video…')
  })
  video.addEventListener('pause', () => {
    if (!video || video.ended) return
    if (targetSeen) setStatus('Paused')
  })
  video.addEventListener('ended', () => {
    show(replayOverlay, true)
    show(playOverlay, false)
    setStatus('Video finished')
  })
  video.addEventListener('error', () => {
    const el = video
    if (!el) return
    if (localVideoUrl && el.src === localVideoUrl) {
      void dropLocalCopy(el).then((switched) => {
        if (switched && targetSeen) attemptPlay()
      })
      return
    }
    if (useFallbackUrl()) {
      el.src = activeVideoUrl
      el.load()
      if (targetSeen) attemptPlay()
      return
    }
    showError(
      'Video could not load',
      'The video file did not load. Check your connection and try again.',
    )
  })
}

async function loadVideo(url: string): Promise<HTMLVideoElement> {
  const el = document.createElement('video')
  el.className = 'ar-video-source'
  // Only the cross-origin Mux URL needs CORS mode; the local blob copy does not.
  const remote = isCacheableVideoUrl(url)
  if (remote) el.crossOrigin = 'anonymous'
  el.playsInline = true
  el.muted = true
  // A Mux video loads only its metadata until playback starts, so the page
  // does not download the file twice (once before the tap, once for play).
  el.preload = remote ? 'metadata' : 'auto'
  el.setAttribute('playsinline', '')
  el.setAttribute('webkit-playsinline', '')
  el.src = url
  document.body.appendChild(el)
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('Video timed out.')), 20000)
      const done = () => {
        window.clearTimeout(timer)
        resolve()
      }
      const fail = () => {
        window.clearTimeout(timer)
        reject(new Error('Video could not load.'))
      }
      if (el.readyState >= 1) return done()
      el.addEventListener('loadedmetadata', done, { once: true })
      el.addEventListener('error', fail, { once: true })
    })
    return el
  } catch (error) {
    el.remove()
    throw error
  }
}

async function boot() {
  const previewMatch = window.location.pathname.match(/^\/e\/preview\/([^/]+)\/?$/)
  const slugMatch = window.location.pathname.match(/^\/e\/([^/]+)\/?$/)
  let dataUrl = ''
  try {
    if (previewMatch) {
      dataUrl = `/api/public/preview/${encodeURIComponent(decodeURIComponent(previewMatch[1]!))}`
    } else if (slugMatch) {
      dataUrl = `/api/public/experiences/${encodeURIComponent(decodeURIComponent(slugMatch[1]!))}`
    }
  } catch {
    dataUrl = ''
  }
  if (!dataUrl) {
    showUnavailable()
    return
  }
  try {
    const response = await fetch(dataUrl, {
      headers: { Accept: 'application/json' },
    })
    if (response.status === 404) {
      showUnavailable()
      return
    }
    if (!response.ok) {
      showError(
        'Could not load this card',
        'The server did not answer. Check your connection and try again.',
      )
      return
    }
    const body = (await response.json()) as { experience?: PublicExperience }
    if (!body.experience) {
      showError('Could not load this card', 'The card data was not valid. Reload the page.')
      return
    }
    config = body.experience
    if (scanFrame) scanFrame.style.aspectRatio = String(targetAspectOf(config))
  } catch {
    // A network error does not mean the card is off. Let the viewer retry.
    showError('Could not load this card', 'Check your internet connection and try again.')
    return
  }

  document.title = `${config.title} · Stillplay`
  const theme = getTheme(config.theme)
  shell.style.setProperty('--ar-paper', theme.paper)
  shell.style.setProperty('--ar-ink', theme.ink)
  startTitle.textContent = config.title
  startCaption.textContent = config.caption || 'Point your camera at the printed photo.'
  titleEl.textContent = config.title
  startNote.textContent = 'Loading the video…'

  const activeConfig = config
  activeVideoUrl = activeConfig.mp4Url
  localVideoUrl = await lookupLocalVideo({
    videoUrl: activeConfig.mp4Url,
    targetKey: targetKeyFor(activeConfig),
    title: activeConfig.title,
  })

  let videoEl: HTMLVideoElement | null = null
  try {
    videoEl = await loadVideo(localVideoUrl || activeVideoUrl)
  } catch {
    if (localVideoUrl) {
      // The local copy failed to load. Remove it and use the remote URL.
      const badUrl = localVideoUrl
      localVideoUrl = null
      URL.revokeObjectURL(badUrl)
      await deleteCachedVideo(activeVideoUrl)
      try {
        videoEl = await loadVideo(activeVideoUrl)
      } catch {
        videoEl = null
      }
    }
  }
  if (!videoEl && useFallbackUrl()) {
    try {
      videoEl = await loadVideo(activeVideoUrl)
    } catch {
      videoEl = null
    }
  }
  if (!videoEl) {
    startButton.disabled = true
    watchButton.disabled = true
    startNote.textContent = 'The video could not load. Check your connection and reload.'
    showError(
      'Video could not load',
      'The video file did not load. Check your connection and try again.',
    )
    return
  }
  video = videoEl
  wireVideo()
  video.addEventListener('playing', cacheVideoAfterStart, { once: true })
  startButton.disabled = false
  watchButton.disabled = false
  watchButton.textContent = 'Watch video'
  startNote.textContent = 'Allow camera access when your browser asks.'
}

startButton.addEventListener('click', () => void startAR())
watchButton.addEventListener('click', openFallback)
fallbackButton.addEventListener('click', openFallback)
fallbackVideo.addEventListener('playing', cacheVideoAfterStart, { once: true })
fallbackVideo.addEventListener('error', retryFallbackOnMux)
errorWatch.addEventListener('click', openFallback)
errorReload.addEventListener('click', () => window.location.reload())
fallbackClose.addEventListener('click', closeFallback)
playButton.addEventListener('click', () => {
  show(playOverlay, false)
  attemptPlay()
})
replayButton.addEventListener('click', () => {
  if (!video) return
  video.currentTime = 0
  show(replayOverlay, false)
  if (targetSeen) attemptPlay()
  else {
    show(lostOverlay, true)
    setStatus('Point at the photo to play again')
  }
})
soundButton.addEventListener('click', () => {
  if (!video) return
  video.muted = !video.muted
  updateSoundLabel()
  if (!video.muted && targetSeen && video.paused && !video.ended) attemptPlay()
})

window.addEventListener('pagehide', (event) => {
  try {
    window.XR8?.stop?.()
  } catch {
    // Ignore cleanup errors.
  }
  // Safari keeps the page in the back/forward cache; keep the blob URL alive
  // so the restored page can still play the local copy.
  if (event.persisted) return
  if (localVideoUrl) {
    URL.revokeObjectURL(localVideoUrl)
    localVideoUrl = null
  }
})

void boot()
