import { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { cropFromView } from '../shared/crop'
import { DEMO_EXPERIENCE } from '../shared/demo'
import { CARD_SIZES, THEMES } from '../shared/layout'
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

function probeVideoDuration(file: File): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const video = document.createElement('video')
    const timer = window.setTimeout(() => {
      cleanup()
      reject(new Error('Could not read the video length.'))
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
      cleanup()
      resolve(duration)
    }
    video.onerror = () => {
      cleanup()
      reject(new Error('Could not read the video.'))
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
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [creating, setCreating] = useState(false)

  const [uploading, setUploading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(0)
  const [sourceBusy, setSourceBusy] = useState(false)
  const [targetBusy, setTargetBusy] = useState(false)
  const [publishBusy, setPublishBusy] = useState(false)
  const [downloadBusy, setDownloadBusy] = useState('')
  const [copied, setCopied] = useState(false)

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
    setActionError('')
    setCopied(false)
  }, [experience?.id])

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
        if (live) setActionError('Could not load the photo. Try adding it again.')
      }
    })()
    return () => {
      live = false
    }
  }, [experience?.id, sourceHasSource, sourceUpdatedAt])

  // Compute the live 3:4 crop and its trackability check.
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
    )
    const result = makeLuminance(sourceImage, crop)
    setCropResult({ crop, quality: result.quality, luminanceDataUrl: result.dataUrl })
  }, [sourceImage, zoom, offsetX, offsetY])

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
        const { canvas } = await makeCroppedPhoto(sourceImage, savedCrop, 600, 800)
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

  async function patchExperience(patch: Record<string, unknown>) {
    if (!experience) return
    setActionError('')
    try {
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}`,
        jsonInit('PATCH', patch),
      )
      updateExperience(result.experience)
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not save that change.')
    }
  }

  async function saveTitle() {
    if (!experience) return
    const next = titleDraft.trim()
    if (!next) {
      setTitleDraft(experience.title)
      return
    }
    if (next !== experience.title) await patchExperience({ title: next })
  }

  async function saveCaption() {
    if (!experience) return
    const next = captionDraft.trim()
    if (next !== experience.layout.caption) await patchExperience({ caption: next })
  }

  async function handleVideoFile(file: File) {
    if (!experience || uploading) return
    setActionError('')
    if (file.size > 2 * 1024 * 1024 * 1024) {
      setActionError('That video is larger than 2 GB. Use a shorter or smaller file.')
      return
    }
    try {
      const duration = await probeVideoDuration(file)
      if (Number.isFinite(duration) && duration > 180) {
        setActionError('Videos must be 3 minutes or shorter. Choose a shorter clip.')
        return
      }
    } catch {
      // Some phone formats hide their duration until upload. Mux checks it again.
    }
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
      setActionError(e instanceof Error ? e.message : 'The video upload failed.')
    } finally {
      setUploading(false)
    }
  }

  async function useDemoVideo() {
    if (!experience) return
    setActionError('')
    try {
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/demo-video`,
        { method: 'POST' },
      )
      updateExperience(result.experience)
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not load the demo clip.')
    }
  }

  async function handleImageFile(file: File) {
    if (!experience || sourceBusy) return
    setSourceBusy(true)
    setActionError('')
    try {
      const dataUrl = await fileToJpegDataUrl(file)
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/source`,
        jsonInit('POST', { kind: 'image', dataUrl }),
      )
      updateExperience(result.experience)
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not use that image.')
    } finally {
      setSourceBusy(false)
    }
  }

  async function useDemoPhoto() {
    if (!experience || sourceBusy) return
    setSourceBusy(true)
    setActionError('')
    try {
      const response = await fetch('/demo/target.png')
      if (!response.ok) throw new Error('The demo photo could not be loaded.')
      const blob = await response.blob()
      const dataUrl = await fileToJpegDataUrl(new File([blob], 'demo-photo.png', { type: 'image/png' }))
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/source`,
        jsonInit('POST', { kind: 'image', dataUrl }),
      )
      updateExperience(result.experience)
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not use the demo photo.')
    } finally {
      setSourceBusy(false)
    }
  }

  async function useFrame() {
    if (!experience || sourceBusy) return
    setSourceBusy(true)
    setActionError('')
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
      setActionError(e instanceof Error ? e.message : 'Could not use that frame.')
    } finally {
      setSourceBusy(false)
    }
  }

  async function saveTarget() {
    if (!experience || !cropResult || targetBusy) return
    if (cropResult.quality.level === 'flat') return
    setTargetBusy(true)
    setActionError('')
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
      setActionError(e instanceof Error ? e.message : 'Could not save the photo window.')
    } finally {
      setTargetBusy(false)
    }
  }

  async function publish() {
    if (!experience || publishBusy) return
    setPublishBusy(true)
    setActionError('')
    try {
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/publish`,
        { method: 'POST' },
      )
      updateExperience(result.experience)
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not publish this experience.')
    } finally {
      setPublishBusy(false)
    }
  }

  async function disable() {
    if (!experience || publishBusy) return
    setPublishBusy(true)
    setActionError('')
    try {
      const result = await request<{ experience: Experience }>(
        `/api/experiences/${experience.id}/disable`,
        { method: 'POST' },
      )
      updateExperience(result.experience)
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not disable this experience.')
    } finally {
      setPublishBusy(false)
    }
  }

  async function removeExperience() {
    if (!experience) return
    if (!window.confirm(`Delete “${experience.title}”? This cannot be undone.`)) return
    setActionError('')
    try {
      await request(`/api/experiences/${experience.id}`, { method: 'DELETE' })
      const remaining = experiences.filter((item) => item.id !== experience.id)
      setExperiences(remaining)
      setSelectedId(remaining[0]?.id ?? null)
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not delete this project.')
    }
  }

  async function copyLink() {
    if (!experience?.publicUrl) return
    try {
      await navigator.clipboard.writeText(experience.publicUrl)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      setActionError('Could not copy the link. Select and copy it instead.')
    }
  }

  async function withFullAssets<T>(fn: (assets: PrintAssets) => Promise<T>): Promise<T> {
    if (!sourceImage || !savedCrop || !qrUrl) throw new Error('Save the photo window first.')
    const { canvas, jpegBytes } = await makeCroppedPhoto(sourceImage, savedCrop, 1200, 1600)
    return fn({ photo: canvas, photoJpeg: jpegBytes, qr: makeQrMatrix(qrUrl) })
  }

  async function runDownload(key: string, fn: () => Promise<void>) {
    if (downloadBusy) return
    setDownloadBusy(key)
    setActionError('')
    try {
      await fn()
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not make that download.')
    } finally {
      setDownloadBusy('')
    }
  }

  function downloadStill() {
    void runDownload('still', async () => {
      await withFullAssets(async (assets) => {
        downloadBlob(await stillPngBlob(assets), 'still-3x4.png')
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
    })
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

  return (
    <main className="studio">
      <header className="topbar">
        <a className="wordmark" href="/">
          Stillplay <span>Studio</span>
        </a>
        <div className="account">
          {session?.mode === 'local' ? (
            <span className="badge">Local preview</span>
          ) : session?.user ? (
            <>
              <span className="account-name">{session.user.name || session.user.email || 'Signed in'}</span>
              <form method="post" action="/auth/freebuff/signout">
                <button className="quiet">Sign out</button>
              </form>
            </>
          ) : session?.mode === 'freebuff' ? (
            <a className="button" href="/auth/freebuff/signin?returnTo=%2F">
              Sign in with Freebuff
            </a>
          ) : null}
        </div>
      </header>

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
            {creating ? 'Creating…' : 'New experience'}
          </button>
        )}
      </div>

      {session?.mode === 'local' && (
        <p className="notice">
          Local preview. Projects are stored in the local database on this computer.
        </p>
      )}
      {session && !enabled && (
        <p className="notice">
          {session.mode === 'setup' || !session.database || !session.storage
            ? 'This app is still being set up. Please try again later.'
            : 'Sign in with Freebuff to keep your own projects.'}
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
                <h2>Create your first experience</h2>
                <p>
                  Add a video, pick a still, and print a card. You can test the AR view with the
                  demo clip before you add Mux keys.
                </p>
                <button className="primary" onClick={() => void createExperience()} disabled={creating}>
                  {creating ? 'Creating…' : 'New experience'}
                </button>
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
                  </div>
                  <div className="project-head-actions">
                    <span className="muted small">
                      {experience.slug ? `Link: /e/${experience.slug}` : 'Not published yet'}
                    </span>
                    <button className="quiet danger" onClick={() => void removeExperience()}>
                      Delete project
                    </button>
                  </div>
                </section>

                {actionError && (
                  <p role="alert" className="error">
                    {actionError}
                  </p>
                )}

                <section className="panel">
                  <div className="panel-head">
                    <span className="step">1</span>
                    <div>
                      <h2>Video</h2>
                      <p className="muted small">Up to 3 minutes. Mux makes a 1080p source and a 720p MP4 for AR.</p>
                    </div>
                  </div>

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
                    <label className={`button ${!session?.mux || uploading ? 'disabled' : ''}`}>
                      {uploading ? 'Uploading…' : 'Upload video'}
                      <input
                        type="file"
                        accept="video/*,.mov,.mp4,.m4v,.webm,.3gp,.mkv"
                        hidden
                        disabled={!session?.mux || uploading}
                        onChange={(event) => {
                          const file = event.target.files?.[0]
                          event.target.value = ''
                          if (file) void handleVideoFile(file)
                        }}
                      />
                    </label>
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
                    A new video clears the current photo and tracking target. Common phone formats
                    are accepted.
                  </p>
                </section>

                <section className="panel">
                  <div className="panel-head">
                    <span className="step">2</span>
                    <div>
                      <h2>Photo and tracking target</h2>
                      <p className="muted small">
                        Pick a frame or upload an image. Crop it to a portrait 3:4 window. The QR
                        stays outside this window.
                      </p>
                    </div>
                  </div>

                  {!videoReady ? (
                    <p className="muted">Add a video first.</p>
                  ) : (
                    <>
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
                            <label className={`button ${sourceBusy ? 'disabled' : ''}`}>
                              Upload image
                              <input
                                type="file"
                                accept="image/jpeg,image/png,image/webp,image/*"
                                hidden
                                disabled={sourceBusy}
                                onChange={(event) => {
                                  const file = event.target.files?.[0]
                                  event.target.value = ''
                                  if (file) void handleImageFile(file)
                                }}
                              />
                            </label>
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
                              width={300}
                              height={400}
                              className="crop-preview"
                              aria-label="Cropped photo preview"
                            />
                            <span className="crop-caption">3:4 photo window</span>
                          </div>
                          <div className="crop-controls">
                            <div className="quality-row">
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
                            <p className="note">
                              The tracking target is the 3:4 photo window only. Keep the QR outside
                              it.
                            </p>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </section>

                <section className="panel">
                  <div className="panel-head">
                    <span className="step">3</span>
                    <div>
                      <h2>Card layout</h2>
                      <p className="muted small">
                        Choose one piece with two panels, or a front and back. Portrait only.
                      </p>
                    </div>
                  </div>

                  <div className="layout-grid">
                    <div className="layout-controls">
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
                        onChange={(event) =>
                          void patchExperience({ cardSize: event.target.value as CardSizeId })
                        }
                      >
                        {CARD_SIZES.map((size) => (
                          <option key={size.id} value={size.id}>
                            {size.label}
                          </option>
                        ))}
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
                            onClick={() => void patchExperience({ fitMode: value })}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <p className="note">
                        Fill crops the video to the 3:4 window. Fit shows the whole video with
                        black bars.
                      </p>
                    </div>

                    <div className="preview-area">
                      {previewBusy && <p className="muted small">Updating preview…</p>}
                      {!previewBusy && !previewUrls.single && !previewUrls.front && (
                        <div className="preview-empty">
                          <p>Save the photo window to see the card preview.</p>
                        </div>
                      )}
                      {previewUrls.single && (
                        <figure className="preview-card">
                          <img src={previewUrls.single} alt="Card preview" />
                          <figcaption>Together · one piece</figcaption>
                        </figure>
                      )}
                      {previewUrls.front && previewUrls.back && (
                        <div className="preview-pair">
                          <figure className="preview-card">
                            <img src={previewUrls.front} alt="Front preview" />
                            <figcaption>Front · QR</figcaption>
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

                <section className="panel">
                  <div className="panel-head">
                    <span className="step">4</span>
                    <div>
                      <h2>Downloads</h2>
                      <p className="muted small">
                        Print files are made in your browser. The separate QR and still also work in
                        your own design.
                      </p>
                    </div>
                  </div>

                  {!experience.target.hasTarget ? (
                    <p className="muted">Save the photo window first.</p>
                  ) : (
                    <>
                      {isDraftQr && !isDisabled && (
                        <p className="warning">
                          {experience.slug
                            ? 'This experience is not published. Viewers see “unavailable” until you publish again.'
                            : 'This QR points to a draft placeholder. Publish to get the final link, then download the print files again.'}
                        </p>
                      )}
                      {isDisabled && (
                        <p className="warning">
                          This experience is disabled. Viewers see “unavailable” until you publish
                          again.
                        </p>
                      )}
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
                          {downloadBusy === 'still' ? 'Making PNG…' : 'Still PNG (3:4)'}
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

                <section className="panel">
                  <div className="panel-head">
                    <span className="step">5</span>
                    <div>
                      <h2>Publish and play</h2>
                      <p className="muted small">
                        The public page is hidden from search engines and uses an unguessable link.
                      </p>
                    </div>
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
                    </div>
                  )}
                  {isDisabled && (
                    <p className="note">
                      This experience is disabled. Viewers see “unavailable” until you publish
                      again.
                    </p>
                  )}
                  <p className="note">
                    The QR uses the final production URL. A preview link is for testing only. If the
                    URL changes, printed QR codes stop working.
                  </p>
                </section>

                <section className="panel test-panel">
                  <div className="panel-head">
                    <span className="step">AR</span>
                    <div>
                      <h2>Test on your phone</h2>
                      <p className="muted small">
                        Open the demo card PDF on a computer screen, or print it at 100%. Open
                        the demo page on a real phone and point the camera at the photo.
                      </p>
                    </div>
                  </div>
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
              </>
            )}
          </div>
        </div>
      )}
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
