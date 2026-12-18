import type { TargetQuality } from './types'

/**
 * A simple, explainable check for a 3:4 tracking image.
 * It looks for contrast, edges, and detail spread across the image.
 * The cut-offs are deliberately conservative: only clearly flat images are blocked.
 */
export function analyzeLuminance(
  gray: Uint8ClampedArray,
  width = 480,
  height = 640,
): TargetQuality {
  const n = width * height
  if (gray.length < n) {
    return { level: 'flat', score: 0, reasons: ['The image could not be read.'] }
  }

  let sum = 0
  for (let i = 0; i < n; i++) sum += gray[i]!
  const mean = sum / n
  let variance = 0
  for (let i = 0; i < n; i++) {
    const d = gray[i]! - mean
    variance += d * d
  }
  const std = Math.sqrt(variance / n)

  const grid = 4
  const cellEdges = new Array<number>(grid * grid).fill(0)
  const cellPixels = new Array<number>(grid * grid).fill(0)
  let edgeCount = 0
  let edgeTotal = 0

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x
      const gx =
        -gray[i - width - 1]! +
        gray[i - width + 1]! -
        2 * gray[i - 1]! +
        2 * gray[i + 1]! -
        gray[i + width - 1]! +
        gray[i + width + 1]!
      const gy =
        -gray[i - width - 1]! -
        2 * gray[i - width]! -
        gray[i - width + 1]! +
        gray[i + width - 1]! +
        2 * gray[i + width]! +
        gray[i + width + 1]!
      const mag = Math.abs(gx) + Math.abs(gy)
      const cell = Math.floor((y * grid) / height) * grid + Math.floor((x * grid) / width)
      cellPixels[cell]!++
      edgeTotal++
      if (mag > 72) {
        edgeCount++
        cellEdges[cell]!++
      }
    }
  }

  const edgeDensity = edgeTotal ? edgeCount / edgeTotal : 0
  let coveredCells = 0
  for (let c = 0; c < grid * grid; c++) {
    if (cellPixels[c]! > 0 && cellEdges[c]! / cellPixels[c]! > 0.012) coveredCells++
  }

  const reasons: string[] = []
  let level: TargetQuality['level'] = 'good'

  if (std < 10 || edgeDensity < 0.008 || coveredCells < 2) {
    level = 'flat'
  } else if (std < 22 || edgeDensity < 0.025 || coveredCells < 5) {
    level = 'weak'
  }

  if (std < 22) reasons.push('Low contrast. Use a more detailed photo or frame.')
  if (edgeDensity < 0.025) reasons.push('Few edges. Avoid plain walls, sky, or smooth areas.')
  if (coveredCells < 5) reasons.push('Detail is in one area. Pick a frame with detail across the photo.')
  if (mean < 28) reasons.push('The image is very dark.')
  if (mean > 228) reasons.push('The image is very bright.')

  const score = Math.round(
    100 *
      Math.min(
        1,
        0.4 * Math.min(1, std / 55) +
          0.4 * Math.min(1, edgeDensity / 0.07) +
          0.2 * Math.min(1, coveredCells / 12),
      ),
  )

  return { level, score, reasons }
}
