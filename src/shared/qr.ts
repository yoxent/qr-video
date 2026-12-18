import QRCode from 'qrcode'

export type QrMatrix = {
  size: number
  data: Uint8Array
}

/** High error correction keeps the code readable on printed cards. */
export const QR_ERROR_CORRECTION = 'H' as const

export function makeQrMatrix(text: string): QrMatrix {
  const qr = QRCode.create(text, { errorCorrectionLevel: QR_ERROR_CORRECTION })
  return {
    size: qr.modules.size,
    data: Uint8Array.from(qr.modules.data),
  }
}

/** Rasterize a QR matrix to RGBA pixels with a four-module blank margin. */
export function rasterizeQr(
  matrix: QrMatrix,
  pixelSize: number,
  margin = 4,
): Uint8ClampedArray {
  const total = matrix.size + margin * 2
  const out = new Uint8ClampedArray(pixelSize * pixelSize * 4)
  for (let y = 0; y < pixelSize; y++) {
    const my = Math.floor((y * total) / pixelSize) - margin
    for (let x = 0; x < pixelSize; x++) {
      const mx = Math.floor((x * total) / pixelSize) - margin
      const dark =
        mx >= 0 &&
        my >= 0 &&
        mx < matrix.size &&
        my < matrix.size &&
        matrix.data[my * matrix.size + mx] === 1
      const i = (y * pixelSize + x) * 4
      const value = dark ? 0 : 255
      out[i] = value
      out[i + 1] = value
      out[i + 2] = value
      out[i + 3] = 255
    }
  }
  return out
}
