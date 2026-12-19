import { cropFromView } from '../shared/crop'
import {
  INSTRUCTION_TEXT,
  getBorderColor,
  getCardLayout,
  getCardSize,
  getTheme,
  type Rect,
  type SideLayout,
} from '../shared/layout'
import { rasterizeQr, type QrMatrix } from '../shared/qr'
import { analyzeLuminance } from '../shared/trackability'
import type {
  BorderColor,
  BorderStyle,
  CardSizeId,
  CropRect,
  LayoutMode,
  TargetQuality,
  ThemeId,
} from '../shared/types'

export type PrintOptions = {
  mode: LayoutMode
  cardSize: CardSizeId
  theme: ThemeId
  borderStyle?: BorderStyle
  borderColor?: BorderColor
  caption: string
  qrUrl: string
}

export type PrintAssets = {
  photo: HTMLCanvasElement
  qr: QrMatrix
}

export type CardSide = 'single' | 'front' | 'back'

const DPI = 300

// Border strokes in inches for the card canvas.
type BorderStroke = { inset: number; thickness: number; dash?: [number, number] }
const BORDER_STROKES: Record<Exclude<BorderStyle, 'none'>, BorderStroke[]> = {
  hairline: [{ inset: 0.16, thickness: 0.03 }],
  double: [
    { inset: 0.16, thickness: 0.03 },
    { inset: 0.215, thickness: 0.015 },
  ],
  dashed: [{ inset: 0.16, thickness: 0.035, dash: [0.14, 0.09] }],
}

export function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob)
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(url)
      resolve(image)
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('The image could not be read.'))
    }
    image.src = url
  })
}

export async function loadImageFromUrl(url: string): Promise<HTMLImageElement> {
  const response = await fetch(url)
  if (!response.ok) throw new Error('The image could not be loaded.')
  return loadImageFromBlob(await response.blob())
}

function canvasToBlob(canvas: HTMLCanvasElement, type = 'image/png', quality?: number) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('The image could not be created.'))),
      type,
      quality,
    )
  })
}

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function pngCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = PNG_CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

// Browsers do not write a DPI chunk for canvas PNGs, so add pHYs before IDAT.
async function withPngDpi(blob: Blob, dpi: number): Promise<Blob> {
  const source = new Uint8Array(await blob.arrayBuffer())
  const isPngIhdr =
    source.length >= 33 &&
    source[0] === 0x89 &&
    source[1] === 0x50 &&
    source[12] === 0x49 &&
    source[13] === 0x48 &&
    source[14] === 0x44 &&
    source[15] === 0x52
  if (!isPngIhdr) return blob
  const pixelsPerMetre = Math.round(dpi / 0.0254)
  const chunk = new Uint8Array(21)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, 9)
  chunk.set([0x70, 0x48, 0x59, 0x73], 4)
  view.setUint32(8, pixelsPerMetre)
  view.setUint32(12, pixelsPerMetre)
  chunk[16] = 1
  view.setUint32(17, pngCrc32(chunk.subarray(4, 17)))
  const output = new Uint8Array(source.length + chunk.length)
  output.set(source.subarray(0, 33), 0)
  output.set(chunk, 33)
  output.set(source.subarray(33), 33 + chunk.length)
  return new Blob([output], { type: 'image/png' })
}

export function makeCroppedPhoto(
  source: CanvasImageSource,
  crop: CropRect,
  width = 1200,
  height = 1600,
): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')!
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(source, crop.left, crop.top, crop.width, crop.height, 0, 0, width, height)
  return canvas
}

function drawCropGray(source: CanvasImageSource, crop: CropRect) {
  const landscape = crop.width > crop.height
  const width = landscape ? 640 : 480
  const height = landscape ? 480 : 640
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(source, crop.left, crop.top, crop.width, crop.height, 0, 0, width, height)
  const image = ctx.getImageData(0, 0, width, height)
  const gray = new Uint8ClampedArray(width * height)
  for (let i = 0; i < gray.length; i++) {
    const p = i * 4
    gray[i] = Math.round(
      0.299 * image.data[p]! + 0.587 * image.data[p + 1]! + 0.114 * image.data[p + 2]!,
    )
  }
  return { canvas, ctx, image, gray, width, height }
}

export function makeLuminance(
  source: CanvasImageSource,
  crop: CropRect,
): { dataUrl: string; quality: TargetQuality } {
  const { canvas, ctx, image, gray, width, height } = drawCropGray(source, crop)
  for (let i = 0; i < gray.length; i++) {
    const p = i * 4
    const value = gray[i]!
    image.data[p] = value
    image.data[p + 1] = value
    image.data[p + 2] = value
    image.data[p + 3] = 255
  }
  const quality = analyzeLuminance(gray, width, height)
  ctx.putImageData(image, 0, 0)
  return { dataUrl: canvas.toDataURL('image/jpeg', 0.9), quality }
}

/** Score a whole frame with the same centered photo window that the crop editor starts with. */
export function analyzeFrameTrackability(
  source: CanvasImageSource,
  width: number,
  height: number,
  aspect: number,
): TargetQuality {
  const crop = cropFromView(width, height, 1, 0, 0, aspect)
  const { gray, width: w, height: h } = drawCropGray(source, crop)
  return analyzeLuminance(gray, w, h)
}

function drawQrCanvas(
  ctx: CanvasRenderingContext2D,
  matrix: QrMatrix,
  rect: Rect,
  dpi: number,
) {
  const x = rect.x * dpi
  const y = rect.y * dpi
  const size = rect.w * dpi
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(x, y, size, size)
  const total = matrix.size + 8
  const module = size / total
  ctx.fillStyle = '#000000'
  for (let my = 0; my < matrix.size; my++) {
    for (let mx = 0; mx < matrix.size; mx++) {
      if (matrix.data[my * matrix.size + mx] === 1) {
        ctx.fillRect(
          x + (mx + 4) * module,
          y + (my + 4) * module,
          Math.ceil(module) + 0.5,
          Math.ceil(module) + 0.5,
        )
      }
    }
  }
}

const SERIF_FONT = 'Georgia, "Times New Roman", serif'
const SANS_FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif'

type CanvasTextStyle = { family: string; weight: number; sizeIn: number }

/** Wrap text to maxLines, using measure() to fit each line. Truncate with an ellipsis. */
function wrapText(
  text: string,
  maxWidth: number,
  maxLines: number,
  measure: (value: string) => number,
): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const lines: string[] = []
  let current = ''
  for (const word of words) {
    const next = current ? `${current} ${word}` : word
    if (measure(next) <= maxWidth || !current) {
      current = next
    } else {
      lines.push(current)
      current = word
      if (lines.length === maxLines) break
    }
  }
  if (lines.length < maxLines && current) lines.push(current)
  if (lines.length === maxLines) {
    const consumed = lines.join(' ').split(/\s+/).length
    if (consumed < words.length) {
      let last = lines[maxLines - 1]!
      while (last.length > 1 && measure(`${last}…`) > maxWidth) {
        last = last.slice(0, -1)
      }
      lines[maxLines - 1] = `${last.trimEnd()}…`
    }
  }
  return lines
}

function drawCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  rect: Rect,
  dpi: number,
  style: CanvasTextStyle,
  color: string,
  align: CanvasTextAlign,
  lineHeightFactor: number,
  maxLines: number,
) {
  if (!text.trim()) return
  const sizePx = Math.round(style.sizeIn * dpi)
  ctx.save()
  ctx.font = `${style.weight} ${sizePx}px ${style.family}`
  ctx.fillStyle = color
  ctx.textAlign = align
  ctx.textBaseline = 'alphabetic'
  const maxWidth = rect.w * dpi
  const lines = wrapText(text, maxWidth, maxLines, (value) => ctx.measureText(value).width)
  const lineHeight = sizePx * lineHeightFactor
  const totalH = lines.length * lineHeight - (lineHeight - sizePx)
  const startY = rect.y * dpi + Math.max(0, (rect.h * dpi - totalH) / 2)
  const x = align === 'center' ? (rect.x + rect.w / 2) * dpi : rect.x * dpi
  lines.forEach((line, index) => {
    ctx.fillText(line, x, startY + sizePx + index * lineHeight)
  })
  ctx.restore()
}

function drawSideCanvas(
  ctx: CanvasRenderingContext2D,
  side: SideLayout,
  options: PrintOptions,
  assets: PrintAssets,
  dpi: number,
) {
  const theme = getTheme(options.theme)
  if (side.photo) {
    const r = side.photo
    ctx.drawImage(assets.photo, r.x * dpi, r.y * dpi, r.w * dpi, r.h * dpi)
    ctx.save()
    ctx.strokeStyle = theme.ink
    ctx.globalAlpha = 0.32
    ctx.lineWidth = Math.max(1, 0.035 * dpi)
    ctx.strokeRect(r.x * dpi, r.y * dpi, r.w * dpi, r.h * dpi)
    ctx.restore()
  }
  if (side.qr) drawQrCanvas(ctx, assets.qr, side.qr, dpi)
  if (side.caption && options.caption.trim()) {
    const isFront = options.mode === 'front_back' && Boolean(side.qr) && !side.photo
    drawCanvasText(
      ctx,
      options.caption,
      side.caption,
      dpi,
      { family: SERIF_FONT, weight: 600, sizeIn: isFront ? 0.2 : 0.16 },
      theme.ink,
      isFront ? 'center' : 'left',
      1.18,
      2,
    )
  }
  if (side.instruction) {
    drawCanvasText(
      ctx,
      INSTRUCTION_TEXT,
      side.instruction,
      dpi,
      { family: SANS_FONT, weight: 600, sizeIn: 0.1 },
      theme.muted,
      options.mode === 'front_back' ? 'center' : 'left',
      1.2,
      2,
    )
  }
}

function drawCanvasBorder(
  ctx: CanvasRenderingContext2D,
  options: PrintOptions,
  width: number,
  height: number,
  dpi: number,
) {
  const style = options.borderStyle ?? 'none'
  if (style === 'none') return
  ctx.save()
  ctx.strokeStyle = getBorderColor(options.borderColor ?? 'ink').hex
  for (const stroke of BORDER_STROKES[style]) {
    const inset = stroke.inset * dpi
    ctx.lineWidth = stroke.thickness * dpi
    ctx.setLineDash(stroke.dash ? stroke.dash.map((value) => value * dpi) : [])
    ctx.strokeRect(inset, inset, width - inset * 2, height - inset * 2)
  }
  ctx.restore()
}

export function renderCardSide(
  side: CardSide,
  options: PrintOptions,
  assets: PrintAssets,
  dpi = DPI,
): HTMLCanvasElement {
  const { width, height } = getCardSize(options.cardSize)
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(width * dpi)
  canvas.height = Math.round(height * dpi)
  const ctx = canvas.getContext('2d')!
  const theme = getTheme(options.theme)
  ctx.fillStyle = theme.paper
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  drawCanvasBorder(ctx, options, canvas.width, canvas.height, dpi)
  const layout = getCardLayout(options.mode, options.cardSize, Boolean(options.caption.trim()))
  const sideLayout =
    options.mode === 'together' ? layout.single : side === 'front' ? layout.front : layout.back
  if (sideLayout) drawSideCanvas(ctx, sideLayout, options, assets, dpi)
  return canvas
}

export function renderPreview(
  side: CardSide,
  options: PrintOptions,
  assets: PrintAssets,
  targetHeight = 520,
): HTMLCanvasElement {
  const { height } = getCardSize(options.cardSize)
  return renderCardSide(side, options, assets, targetHeight / height)
}

export async function canvasPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return withPngDpi(await canvasToBlob(canvas, 'image/png'), DPI)
}

export async function stillPngBlob(assets: PrintAssets): Promise<Blob> {
  return withPngDpi(await canvasToBlob(assets.photo, 'image/png'), DPI)
}

export async function qrPngBlob(matrix: QrMatrix, pixelSize = 1200): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = pixelSize
  canvas.height = pixelSize
  const ctx = canvas.getContext('2d')!
  const image = new ImageData(new Uint8ClampedArray(rasterizeQr(matrix, pixelSize)), pixelSize, pixelSize)
  ctx.putImageData(image, 0, 0)
  return withPngDpi(await canvasToBlob(canvas, 'image/png'), DPI)
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
