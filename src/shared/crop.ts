import type { CropRect } from './types'

export const TARGET_ASPECT = 3 / 4
export const LANDSCAPE_TARGET_ASPECT = 4 / 3

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value))

/**
 * Pick a crop at the given aspect (3:4 portrait by default, 4:3 for landscape).
 * zoom is 1..3. offsetX/offsetY are -1..1 and move the crop within the
 * available space.
 */
export function cropFromView(
  width: number,
  height: number,
  zoom = 1,
  offsetX = 0,
  offsetY = 0,
  aspect = TARGET_ASPECT,
): CropRect {
  const safeZoom = clamp(zoom, 1, 3)
  const baseW = Math.min(width, height * aspect)
  const baseH = baseW / aspect
  const cropW = baseW / safeZoom
  const cropH = baseH / safeZoom
  const slackX = Math.max(0, width - cropW)
  const slackY = Math.max(0, height - cropH)
  const centerX = width / 2 + clamp(offsetX, -1, 1) * (slackX / 2)
  const centerY = height / 2 + clamp(offsetY, -1, 1) * (slackY / 2)
  const w = Math.min(width, Math.max(1, Math.round(cropW)))
  const h = Math.min(height, Math.max(1, Math.round(cropH)))
  const left = clamp(Math.round(centerX - cropW / 2), 0, width - w)
  const top = clamp(Math.round(centerY - cropH / 2), 0, height - h)
  return {
    left,
    top,
    width: w,
    height: h,
    originalWidth: width,
    originalHeight: height,
  }
}

export function isCropRect(value: unknown, aspect = TARGET_ASPECT): value is CropRect {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const c = value as Record<string, unknown>
  const keys = ['left', 'top', 'width', 'height', 'originalWidth', 'originalHeight']
  if (Object.keys(c).some((k) => !keys.includes(k))) return false
  if (!keys.every((k) => typeof c[k] === 'number' && Number.isFinite(c[k]))) return false
  const left = c.left as number
  const top = c.top as number
  const width = c.width as number
  const height = c.height as number
  const ow = c.originalWidth as number
  const oh = c.originalHeight as number
  if (left < 0 || top < 0 || width <= 0 || height <= 0 || ow <= 0 || oh <= 0) return false
  if (left + width > ow + 1 || top + height > oh + 1) return false
  const ratio = width / height
  return Math.abs(ratio - aspect) < Math.max(0.02, 0.02 * aspect)
}
