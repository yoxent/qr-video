import type { BorderColor, BorderStyle, CardSizeId, LayoutMode, ThemeId } from './types'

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
  { id: '6x4', label: '6 × 4 in', width: 6, height: 4 },
  { id: '7x5', label: '7 × 5 in', width: 7, height: 5 },
  { id: 'a6l', label: 'A6 landscape (148 × 105 mm)', width: 148 / 25.4, height: 105 / 25.4 },
]

export const PORTRAIT_CARD_SIZES = CARD_SIZES.filter((size) => size.height > size.width)
export const LANDSCAPE_CARD_SIZES = CARD_SIZES.filter((size) => size.width > size.height)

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

export type BorderStyleOption = {
  id: Exclude<BorderStyle, 'none'>
  label: string
}

// Border styles stay thin so a border adds little ink to the card.
export const BORDER_STYLES: BorderStyleOption[] = [
  { id: 'hairline', label: 'Thin line' },
  { id: 'double', label: 'Double line' },
  { id: 'dashed', label: 'Dashed line' },
]

export type BorderColorOption = {
  id: BorderColor
  label: string
  hex: string
}

export const BORDER_COLORS: BorderColorOption[] = [
  { id: 'ink', label: 'Ink', hex: '#232b28' },
  { id: 'forest', label: 'Forest', hex: '#2f5a48' },
  { id: 'clay', label: 'Clay', hex: '#9a5b3f' },
  { id: 'slate', label: 'Slate', hex: '#41546b' },
]

export function getBorderColor(id: BorderColor): BorderColorOption {
  return BORDER_COLORS.find((color) => color.id === id) ?? BORDER_COLORS[0]!
}

const PORTRAIT_PHOTO_ASPECT = 3 / 4
const LANDSCAPE_PHOTO_ASPECT = 4 / 3

/** True when the card is wider than it is tall. */
export function isLandscapeCard(id: CardSizeId): boolean {
  const { width, height } = getCardSize(id)
  return width > height
}

/** The photo window aspect (width / height) for a card size: 3:4 or 4:3. */
export function getPhotoAspect(id: CardSizeId): number {
  return isLandscapeCard(id) ? LANDSCAPE_PHOTO_ASPECT : PORTRAIT_PHOTO_ASPECT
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

/** Largest rectangle of the given aspect that fits inside maxW by maxH. */
function photoSize(
  maxW: number,
  maxH: number,
  aspect: number,
): { w: number; h: number } {
  let w = maxW
  let h = w / aspect
  if (h > maxH) {
    h = maxH
    w = h * aspect
  }
  return { w, h }
}

/** Front: QR and words. Back: photo and optional caption. */
function frontBackLayout(
  W: number,
  H: number,
  qrSize: number,
  aspect: number,
  hasCaption: boolean,
): CardLayout {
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
  const size = photoSize(W - 2 * MARGIN, H - 2 * MARGIN - captionSpace, aspect)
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

function portraitTogether(W: number, H: number, hasCaption: boolean): CardLayout {
  const stripH = H > 6.1 ? 1.35 : 1.25
  const size = photoSize(W - 2 * MARGIN, H - 2 * MARGIN - stripH - GAP, PORTRAIT_PHOTO_ASPECT)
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

function landscapeTogether(W: number, H: number, hasCaption: boolean): CardLayout {
  // Photo on the left, QR and words in a column on the right.
  const columnW = W > 6.2 ? 1.5 : 1.35
  const size = photoSize(
    W - 2 * MARGIN - columnW - GAP,
    H - 2 * MARGIN,
    LANDSCAPE_PHOTO_ASPECT,
  )
  const photo: Rect = {
    x: MARGIN,
    y: (H - size.h) / 2,
    w: size.w,
    h: size.h,
  }
  const colX = W - MARGIN - columnW
  const qrSize = W > 6.2 ? 1.15 : 1.0
  const qr: Rect = {
    x: colX + (columnW - qrSize) / 2,
    y: MARGIN,
    w: qrSize,
    h: qrSize,
  }
  const instructionY = H - MARGIN - 0.4
  const captionY = qr.y + qrSize + 0.18
  const caption: Rect | undefined = hasCaption
    ? {
        x: colX,
        y: captionY,
        w: columnW,
        h: Math.min(0.9, Math.max(0.3, instructionY - 0.1 - captionY)),
      }
    : undefined
  const instruction: Rect = hasCaption
    ? { x: colX, y: instructionY, w: columnW, h: 0.4 }
    : {
        x: colX,
        y: qr.y + qrSize + (H - MARGIN - (qr.y + qrSize) - 0.4) / 2,
        w: columnW,
        h: 0.4,
      }
  return { single: { photo, qr, caption, instruction } }
}

export function getCardLayout(
  mode: LayoutMode,
  cardSizeId: CardSizeId,
  hasCaption: boolean,
): CardLayout {
  const { width: W, height: H, id } = getCardSize(cardSizeId)
  const landscape = isLandscapeCard(id)
  if (mode === 'together') {
    return landscape ? landscapeTogether(W, H, hasCaption) : portraitTogether(W, H, hasCaption)
  }
  const qrSize = (landscape ? W > 6.2 : H > 6.1) ? 1.8 : 1.6
  return frontBackLayout(
    W,
    H,
    qrSize,
    landscape ? LANDSCAPE_PHOTO_ASPECT : PORTRAIT_PHOTO_ASPECT,
    hasCaption,
  )
}

export const INSTRUCTION_TEXT = 'Scan · Point at the photo'
