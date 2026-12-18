import type { CardSizeId, LayoutMode, ThemeId } from './types'

export type CardSize = {
  id: CardSizeId
  label: string
  width: number
  height: number
}

export const CARD_SIZES: CardSize[] = [
  { id: '4x6', label: '4 × 6 in', width: 4, height: 6 },
  { id: '5x7', label: '5 × 7 in', width: 5, height: 7 },
  { id: 'a6', label: 'A6 (105 × 148 mm)', width: 105 / 25.4, height: 148 / 25.4 },
]

export type Theme = {
  id: ThemeId
  label: string
  paper: string
  ink: string
  muted: string
}

export const THEMES: Theme[] = [
  { id: 'cream', label: 'Cream', paper: '#f5efe2', ink: '#262d2b', muted: '#6d6a60' },
  { id: 'white', label: 'White', paper: '#ffffff', ink: '#1c1c1c', muted: '#666666' },
  { id: 'ink', label: 'Ink', paper: '#161a19', ink: '#f4f0e6', muted: '#b9b6ac' },
  { id: 'forest', label: 'Forest', paper: '#1f3a34', ink: '#f3efe4', muted: '#c0d0c7' },
  { id: 'blush', label: 'Blush', paper: '#f3dfd8', ink: '#3a2a28', muted: '#7d625d' },
]

export function getCardSize(id: CardSizeId): CardSize {
  return CARD_SIZES.find((size) => size.id === id) ?? CARD_SIZES[0]!
}

export function getTheme(id: ThemeId): Theme {
  return THEMES.find((theme) => theme.id === id) ?? THEMES[0]!
}

export type Rect = { x: number; y: number; w: number; h: number }

export type SideLayout = {
  photo?: Rect
  qr?: Rect
  caption?: Rect
  instruction?: Rect
}

export type CardLayout = {
  front?: SideLayout
  back?: SideLayout
  single?: SideLayout
}

const MARGIN = 0.25
const GAP = 0.15
const PHOTO_ASPECT = 3 / 4

/** Largest 3:4 rectangle that fits inside maxW by maxH. */
function photoSize(maxW: number, maxH: number): { w: number; h: number } {
  let w = maxW
  let h = w / PHOTO_ASPECT
  if (h > maxH) {
    h = maxH
    w = h * PHOTO_ASPECT
  }
  return { w, h }
}

export function getCardLayout(
  mode: LayoutMode,
  cardSizeId: CardSizeId,
  hasCaption: boolean,
): CardLayout {
  const { width: W, height: H } = getCardSize(cardSizeId)

  if (mode === 'together') {
    const stripH = H > 6.1 ? 1.35 : 1.25
    const size = photoSize(W - 2 * MARGIN, H - 2 * MARGIN - stripH - GAP)
    const photo: Rect = {
      x: (W - size.w) / 2,
      y: MARGIN,
      w: size.w,
      h: size.h,
    }
    const stripY = H - MARGIN - stripH
    const qrSize = H > 6.1 ? 1.1 : 1.0
    const qr: Rect = {
      x: MARGIN + 0.05,
      y: stripY + (stripH - qrSize) / 2,
      w: qrSize,
      h: qrSize,
    }
    const textX = qr.x + qrSize + 0.18
    const textW = W - MARGIN - textX
    const caption: Rect | undefined = hasCaption
      ? { x: textX, y: stripY + 0.08, w: textW, h: 0.42 }
      : undefined
    const instruction: Rect = hasCaption
      ? { x: textX, y: stripY + stripH - 0.32, w: textW, h: 0.22 }
      : { x: textX, y: stripY + (stripH - 0.22) / 2, w: textW, h: 0.22 }
    return { single: { photo, qr, caption, instruction } }
  }

  // Front: QR and words. Back: photo and optional caption.
  const qrSize = H > 6.1 ? 1.8 : 1.6
  const captionH = hasCaption ? 0.5 : 0
  const blockH = captionH + (hasCaption ? 0.15 : 0) + qrSize + 0.2 + 0.25
  const startY = (H - blockH) / 2
  const qr: Rect = {
    x: (W - qrSize) / 2,
    y: startY + (hasCaption ? captionH + 0.15 : 0),
    w: qrSize,
    h: qrSize,
  }
  const front: SideLayout = {
    qr,
    caption: hasCaption
      ? { x: MARGIN, y: startY, w: W - 2 * MARGIN, h: captionH }
      : undefined,
    instruction: { x: MARGIN, y: qr.y + qrSize + 0.2, w: W - 2 * MARGIN, h: 0.25 },
  }

  const captionSpace = hasCaption ? 0.52 : 0
  const size = photoSize(W - 2 * MARGIN, H - 2 * MARGIN - captionSpace)
  const blockTop = (H - size.h - captionSpace) / 2
  const photo: Rect = {
    x: (W - size.w) / 2,
    y: blockTop,
    w: size.w,
    h: size.h,
  }
  const back: SideLayout = {
    photo,
    caption: hasCaption
      ? { x: MARGIN, y: blockTop + size.h + 0.12, w: W - 2 * MARGIN, h: 0.4 }
      : undefined,
  }
  return { front, back }
}

export const INSTRUCTION_TEXT = 'Scan · Point at the photo'
