import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFImage, type PDFPage } from 'pdf-lib'
import QRCode from 'qrcode'
import {
  INSTRUCTION_TEXT,
  getCardLayout,
  getCardSize,
  getTheme,
  type Rect,
  type SideLayout,
} from '../shared/layout'
import { QR_ERROR_CORRECTION, rasterizeQr, type QrMatrix } from '../shared/qr'
import { analyzeLuminance } from '../shared/trackability'
import type {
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
  caption: string
  qrUrl: string
}

export type PrintAssets = {
  photo: HTMLCanvasElement
  photoJpeg: Uint8Array
  qr: QrMatrix
}

export type CardSide = 'single' | 'front' | 'back'

const DPI = 300
const BLEED = 0.125
const MARK_MARGIN = 0.25
const MARK_GAP = 0.04
const MARK_LEN = 0.16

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

export async function makeCroppedPhoto(
  source: CanvasImageSource,
  crop: CropRect,
  width = 1200,
  height = 1600,
): Promise<{ canvas: HTMLCanvasElement; jpegBytes: Uint8Array }> {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')!
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(source, crop.left, crop.top, crop.width, crop.height, 0, 0, width, height)
  const blob = await canvasToBlob(canvas, 'image/jpeg', 0.93)
  return { canvas, jpegBytes: new Uint8Array(await blob.arrayBuffer()) }
}

export function makeLuminance(
  source: CanvasImageSource,
  crop: CropRect,
): { dataUrl: string; quality: TargetQuality } {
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
    const value = Math.round(
      0.299 * image.data[p]! + 0.587 * image.data[p + 1]! + 0.114 * image.data[p + 2]!,
    )
    gray[i] = value
    image.data[p] = value
    image.data[p + 1] = value
    image.data[p + 2] = value
    image.data[p + 3] = 255
  }
  const quality = analyzeLuminance(gray, width, height)
  ctx.putImageData(image, 0, 0)
  return { dataUrl: canvas.toDataURL('image/jpeg', 0.9), quality }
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
  return canvasToBlob(assets.photo, 'image/png')
}

export async function qrPngBlob(matrix: QrMatrix, pixelSize = 1024): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = pixelSize
  canvas.height = pixelSize
  const ctx = canvas.getContext('2d')!
  const image = new ImageData(new Uint8ClampedArray(rasterizeQr(matrix, pixelSize)), pixelSize, pixelSize)
  ctx.putImageData(image, 0, 0)
  return canvasToBlob(canvas, 'image/png')
}

export async function qrSvgText(url: string): Promise<string> {
  return QRCode.toString(url, {
    type: 'svg',
    errorCorrectionLevel: QR_ERROR_CORRECTION,
    margin: 4,
    width: 1024,
    color: { dark: '#000000ff', light: '#ffffffff' },
  })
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

function hexColor(hex: string) {
  const value = hex.replace('#', '')
  const full =
    value.length === 3
      ? value
          .split('')
          .map((c) => c + c)
          .join('')
      : value
  return rgb(
    parseInt(full.slice(0, 2), 16) / 255,
    parseInt(full.slice(2, 4), 16) / 255,
    parseInt(full.slice(4, 6), 16) / 255,
  )
}

type PdfFrame = { page: PDFPage; pageH: number; offset: number }

type PdfAssets = {
  serifBold: PDFFont
  sans: PDFFont
  sansBold: PDFFont
  photo: PDFImage
}

type PdfContext = PdfFrame &
  PdfAssets & {
    assets: PrintAssets
    options: PrintOptions
  }

function pdfX(frame: PdfFrame, x: number) {
  return (frame.offset + x) * 72
}
function pdfY(frame: PdfFrame, y: number) {
  return frame.pageH - (frame.offset + y) * 72
}

function pdfRect(frame: PdfFrame, rect: Rect, color: ReturnType<typeof rgb>) {
  frame.page.drawRectangle({
    x: pdfX(frame, rect.x),
    y: pdfY(frame, rect.y + rect.h),
    width: rect.w * 72,
    height: rect.h * 72,
    color,
  })
}

function wrapPdfText(
  font: PDFFont,
  text: string,
  maxWidth: number,
  size: number,
  maxLines: number,
): string[] {
  return wrapText(text, maxWidth, maxLines, (value) => font.widthOfTextAtSize(value, size))
}

function drawPdfText(
  frame: PdfFrame,
  text: string,
  rect: Rect,
  font: PDFFont,
  sizeIn: number,
  color: ReturnType<typeof rgb>,
  align: 'left' | 'center',
  lineHeightFactor: number,
  maxLines: number,
) {
  if (!text.trim()) return
  const size = sizeIn * 72
  const lines = wrapPdfText(font, text, rect.w * 72, size, maxLines)
  const lineHeight = size * lineHeightFactor
  const totalH = lines.length * lineHeight - (lineHeight - size)
  const startY = rect.y + Math.max(0, (rect.h - totalH / 72) / 2)
  lines.forEach((line, index) => {
    const width = font.widthOfTextAtSize(line, size)
    const x = align === 'center' ? rect.x + (rect.w - width / 72) / 2 : rect.x
    frame.page.drawText(line, {
      x: pdfX(frame, x),
      y: pdfY(frame, startY + sizeIn + index * (lineHeight / 72)),
      size,
      font,
      color,
    })
  })
}

function drawPdfQr(frame: PdfFrame, matrix: QrMatrix, rect: Rect) {
  pdfRect(frame, rect, rgb(1, 1, 1))
  const total = matrix.size + 8
  const module = rect.w / total
  for (let my = 0; my < matrix.size; my++) {
    for (let mx = 0; mx < matrix.size; mx++) {
      if (matrix.data[my * matrix.size + mx] !== 1) continue
      const x = rect.x + (mx + 4) * module
      const y = rect.y + (my + 4) * module
      frame.page.drawRectangle({
        x: pdfX(frame, x),
        y: pdfY(frame, y + module),
        width: module * 72,
        height: module * 72,
        color: rgb(0, 0, 0),
      })
    }
  }
}

function drawPdfSide(ctx: PdfContext, side: SideLayout) {
  const theme = getTheme(ctx.options.theme)
  const ink = hexColor(theme.ink)
  const muted = hexColor(theme.muted)
  if (side.photo) {
    const r = side.photo
    ctx.page.drawImage(ctx.photo, {
      x: pdfX(ctx, r.x),
      y: pdfY(ctx, r.y + r.h),
      width: r.w * 72,
      height: r.h * 72,
    })
    ctx.page.drawRectangle({
      x: pdfX(ctx, r.x),
      y: pdfY(ctx, r.y + r.h),
      width: r.w * 72,
      height: r.h * 72,
      borderColor: ink,
      borderWidth: 0.035 * 72,
      borderOpacity: 0.32,
    })
  }
  if (side.qr) drawPdfQr(ctx, ctx.assets.qr, side.qr)
  if (side.caption && ctx.options.caption.trim()) {
    const isFront = ctx.options.mode === 'front_back' && Boolean(side.qr) && !side.photo
    drawPdfText(
      ctx,
      ctx.options.caption,
      side.caption,
      ctx.serifBold,
      isFront ? 0.2 : 0.16,
      ink,
      isFront ? 'center' : 'left',
      1.18,
      2,
    )
  }
  if (side.instruction) {
    drawPdfText(
      ctx,
      INSTRUCTION_TEXT,
      side.instruction,
      ctx.sansBold,
      0.1,
      muted,
      ctx.options.mode === 'front_back' ? 'center' : 'left',
      1.2,
      2,
    )
  }
}

function drawCropMarks(frame: PdfFrame, width: number, height: number) {
  // Trim edges and mark positions in PDF points from the top-left of the page.
  const x0 = frame.offset * 72
  const y0 = frame.offset * 72
  const x1 = (frame.offset + width) * 72
  const y1 = (frame.offset + height) * 72
  const gap = (BLEED + MARK_GAP) * 72
  const len = MARK_LEN * 72
  const line = (ax: number, ay: number, bx: number, by: number) => {
    frame.page.drawLine({
      start: { x: ax, y: frame.pageH - ay },
      end: { x: bx, y: frame.pageH - by },
      thickness: 0.5,
      color: rgb(0, 0, 0),
    })
  }
  for (const x of [x0, x1]) {
    for (const [y, dir] of [
      [y0, -1],
      [y1, 1],
    ] as const) {
      line(x, y + dir * gap, x, y + dir * (gap + len))
    }
  }
  for (const y of [y0, y1]) {
    for (const [x, dir] of [
      [x0, -1],
      [x1, 1],
    ] as const) {
      line(x + dir * gap, y, x + dir * (gap + len), y)
    }
  }
}

async function embedPdfAssets(doc: PDFDocument, assets: PrintAssets): Promise<PdfAssets> {
  const [serifBold, sans, sansBold, photo] = await Promise.all([
    doc.embedFont(StandardFonts.TimesRomanBold),
    doc.embedFont(StandardFonts.Helvetica),
    doc.embedFont(StandardFonts.HelveticaBold),
    doc.embedJpg(assets.photoJpeg),
  ])
  return { serifBold, sans, sansBold, photo }
}

function makePdfContext(
  doc: PDFDocument,
  options: PrintOptions,
  assets: PrintAssets,
  pdfAssets: PdfAssets,
  label: string,
): PdfContext {
  const { width, height } = getCardSize(options.cardSize)
  const pageW = (width + 2 * BLEED + 2 * MARK_MARGIN) * 72
  const pageH = (height + 2 * BLEED + 2 * MARK_MARGIN) * 72
  const page = doc.addPage([pageW, pageH])
  const theme = getTheme(options.theme)
  const offset = BLEED + MARK_MARGIN
  page.drawRectangle({
    x: MARK_MARGIN * 72,
    y: MARK_MARGIN * 72,
    width: (width + 2 * BLEED) * 72,
    height: (height + 2 * BLEED) * 72,
    color: hexColor(theme.paper),
  })
  const frame: PdfFrame = { page, pageH, offset }
  page.drawText(label, {
    x: pdfX(frame, offset),
    y: pageH - 0.1 * 72,
    size: 6.5,
    font: pdfAssets.sans,
    color: rgb(0, 0, 0),
  })
  drawCropMarks(frame, width, height)
  return { ...frame, ...pdfAssets, assets, options }
}

export async function buildPrintPdf(options: PrintOptions, assets: PrintAssets): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  doc.setTitle('Stillplay print')
  doc.setCreator('Stillplay')
  const pdfAssets = await embedPdfAssets(doc, assets)
  const layout = getCardLayout(options.mode, options.cardSize, Boolean(options.caption.trim()))
  if (options.mode === 'together') {
    const ctx = makePdfContext(doc, options, assets, pdfAssets, 'PRINT AT 100% · CUT ON MARKS')
    if (layout.single) drawPdfSide(ctx, layout.single)
  } else {
    const front = makePdfContext(doc, options, assets, pdfAssets, 'FRONT · PRINT AT 100%')
    if (layout.front) drawPdfSide(front, layout.front)
    const back = makePdfContext(doc, options, assets, pdfAssets, 'BACK · FLIP ON LONG EDGE')
    if (layout.back) drawPdfSide(back, layout.back)
  }
  return doc.save()
}

export async function buildTestSheetPdf(options: PrintOptions): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  doc.setTitle('Stillplay alignment test')
  doc.setCreator('Stillplay')
  const { width, height } = getCardSize(options.cardSize)
  const pageW = (width + 2 * BLEED + 2 * MARK_MARGIN) * 72
  const pageH = (height + 2 * BLEED + 2 * MARK_MARGIN) * 72
  const offset = BLEED + MARK_MARGIN
  const theme = getTheme(options.theme)
  const [sans, sansBold] = await Promise.all([
    doc.embedFont(StandardFonts.Helvetica),
    doc.embedFont(StandardFonts.HelveticaBold),
  ])
  const labels = ['FRONT', 'BACK']
  for (const label of labels) {
    const page = doc.addPage([pageW, pageH])
    page.drawRectangle({
      x: MARK_MARGIN * 72,
      y: MARK_MARGIN * 72,
      width: (width + 2 * BLEED) * 72,
      height: (height + 2 * BLEED) * 72,
      color: hexColor(theme.paper),
    })
    const frame: PdfFrame = { page, pageH, offset }
    const cx = offset + width / 2
    const cy = offset + height / 2
    const ink = hexColor(theme.ink)
    page.drawLine({
      start: { x: pdfX(frame, offset + 0.45), y: pdfY(frame, cy) },
      end: { x: pdfX(frame, offset + width - 0.45), y: pdfY(frame, cy) },
      thickness: 0.8,
      color: ink,
    })
    page.drawLine({
      start: { x: pdfX(frame, cx), y: pdfY(frame, offset + 0.45) },
      end: { x: pdfX(frame, cx), y: pdfY(frame, offset + height - 0.45) },
      thickness: 0.8,
      color: ink,
    })
    page.drawCircle({
      x: pdfX(frame, cx),
      y: pdfY(frame, cy),
      size: 0.35 * 72,
      borderColor: ink,
      borderWidth: 0.8,
    })
    const labelWidth = sansBold.widthOfTextAtSize(label, 12)
    page.drawText(label, {
      x: pdfX(frame, cx) - labelWidth / 2,
      y: pdfY(frame, cy - 0.55),
      size: 12,
      font: sansBold,
      color: ink,
    })
    page.drawText('Print double-sided at 100%. Hold the pages to light. The crosses must overlap.', {
      x: pdfX(frame, offset),
      y: pageH - 0.1 * 72,
      size: 6.5,
      font: sans,
      color: rgb(0, 0, 0),
    })
    drawCropMarks(frame, width, height)
  }
  return doc.save()
}
