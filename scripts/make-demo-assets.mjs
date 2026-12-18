import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { PNG } from 'pngjs'

const W = 1200
const H = 1600
mkdirSync('public/demo', { recursive: true })

const png = new PNG({ width: W, height: H })
const px = (x, y, r, g, b, a = 255) => {
  if (x < 0 || y < 0 || x >= W || y >= H) return
  const i = (y * W + x) * 4
  pxData[i] = r
  pxData[i + 1] = g
  pxData[i + 2] = b
  pxData[i + 3] = a
}
const pxData = png.data
const rect = (x, y, w, h, r, g, b) => {
  for (let yy = Math.max(0, y); yy < Math.min(H, y + h); yy++)
    for (let xx = Math.max(0, x); xx < Math.min(W, x + w); xx++)
      px(xx, yy, r, g, b)
}
const circle = (cx, cy, rad, r, g, b) => {
  for (let y = Math.max(0, cy - rad); y < Math.min(H, cy + rad); y++)
    for (let x = Math.max(0, cx - rad); x < Math.min(W, cx + rad); x++)
      if ((x - cx) ** 2 + (y - cy) ** 2 <= rad * rad) px(x, y, r, g, b)
}
const ring = (cx, cy, rad, thick, r, g, b) => {
  for (let y = Math.max(0, cy - rad); y < Math.min(H, cy + rad); y++)
    for (let x = Math.max(0, cx - rad); x < Math.min(W, cx + rad); x++) {
      const d = Math.hypot(x - cx, y - cy)
      if (d <= rad && d >= rad - thick) px(x, y, r, g, b)
    }
}

// Base gradient.
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const t = y / H
    const s = x / W
    const r = Math.round(18 + 190 * t + 35 * s)
    const g = Math.round(62 + 120 * (1 - t) + 30 * s)
    const b = Math.round(74 + 95 * (1 - s) + 20 * t)
    px(x, y, Math.min(255, r), Math.min(255, g), Math.min(255, b))
  }
}

// Large high-contrast panels.
rect(0, 0, W, 210, 244, 236, 218)
rect(0, 1390, W, 210, 244, 236, 218)
rect(70, 250, 500, 500, 232, 104, 72)
rect(630, 250, 500, 500, 24, 40, 62)
rect(70, 810, 500, 500, 244, 196, 84)
rect(630, 810, 500, 500, 238, 232, 214)

// Checker and stripe blocks.
for (let y = 0; y < 10; y++)
  for (let x = 0; x < 10; x++)
    rect(90 + x * 46, 270 + y * 46, 46, 46, ...(x + y) % 2 ? [20, 28, 34] : [248, 242, 228])
for (let i = 0; i < 18; i++)
  rect(650 + i * 26, 270, 13, 460, ...(i % 2 ? [246, 238, 220] : [214, 76, 66]))
for (let i = 0; i < 14; i++)
  rect(90, 830 + i * 34, 460, 17, ...(i % 2 ? [28, 36, 44] : [246, 238, 220]))
for (let y = 0; y < 8; y++)
  for (let x = 0; x < 8; x++) {
    const cx = 650 + x * 62 + 30
    const cy = 830 + y * 62 + 30
    circle(cx, cy, 22, ...((x * 3 + y) % 3 === 0 ? [30, 40, 50] : (x + y) % 2 ? [214, 76, 66] : [32, 112, 112]))
  }

// Rings and dots.
for (let i = 0; i < 5; i++) ring(320, 500, 210 - i * 38, 14, ...(i % 2 ? [250, 244, 228] : [24, 34, 44]))
for (let i = 0; i < 5; i++) ring(880, 1060, 210 - i * 38, 14, ...(i % 2 ? [214, 76, 66] : [24, 34, 44]))
for (let y = 0; y < 12; y++)
  for (let x = 0; x < 18; x++)
    circle(80 + x * 62, 1480 + (y % 2) * 40, 12, 24, 34, 44)

// Deterministic speckle detail.
let seed = 1337
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296)
for (let i = 0; i < 900; i++) {
  const x = Math.floor(rnd() * W)
  const y = Math.floor(rnd() * H)
  const s = 3 + Math.floor(rnd() * 9)
  rect(x, y, s, s, Math.floor(rnd() * 255), Math.floor(rnd() * 255), Math.floor(rnd() * 255))
}

const glyphs = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  G: ['01111', '10000', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
}
const text = (str, x, y, scale, r, g, b) => {
  let cx = x
  for (const ch of str) {
    const glyph = glyphs[ch] || glyphs[' ']
    glyph.forEach((row, gy) => {
      ;[...row].forEach((bit, gx) => {
        if (bit === '1') rect(cx + gx * scale, y + gy * scale, scale, scale, r, g, b)
      })
    })
    cx += 6 * scale
  }
}
text('STILLPLAY', 90, 58, 18, 24, 34, 44)
text('DEMO TARGET', 90, 150, 7, 24, 34, 44)
text('POINT CAMERA HERE', 90, 1460, 8, 24, 34, 44)
text('KEEP THE WHOLE PHOTO IN VIEW', 90, 1532, 4, 24, 34, 44)

writeFileSync('public/demo/target.png', PNG.sync.write(png))

const target = {
  type: 'PLANAR',
  properties: {
    top: 0,
    left: 0,
    width: W,
    height: H,
    isRotated: false,
    originalWidth: W,
    originalHeight: H,
  },
  imagePath: '/demo/target-luminance.jpg',
  metadata: null,
  name: 'demo-target',
  resources: {
    originalImage: 'target.png',
    croppedImage: 'target.png',
    thumbnailImage: 'target.png',
    luminanceImage: 'target-luminance.jpg',
  },
  created: Date.now(),
  updated: Date.now(),
}
writeFileSync('public/demo/target.json', `${JSON.stringify(target, null, 2)}\n`)

execFileSync('ffmpeg', [
  '-y', '-i', 'public/demo/target.png',
  '-vf', 'scale=480:640:flags=lanczos,format=gray',
  '-q:v', '2', 'public/demo/target-luminance.jpg',
], { stdio: 'inherit' })

const sampleVideo = 'assets/videos/ThisIsBlast.mp4'
if (!existsSync(sampleVideo)) {
  console.error(`Missing ${sampleVideo}. Add the sample video and run again.`)
  process.exit(1)
}
// The source is 10:27, over the 3-minute limit. Use the first 3 minutes.
execFileSync('ffmpeg', [
  '-y',
  '-ss', '0', '-t', '179.5',
  '-i', sampleVideo,
  '-vf', 'scale=720:1280:flags=lanczos,fps=30',
  '-c:v', 'libx264', '-preset', 'medium', '-crf', '26', '-pix_fmt', 'yuv420p',
  '-c:a', 'aac', '-b:a', '96k',
  '-movflags', '+faststart',
  'public/demo/demo.mp4',
], { stdio: 'inherit' })

console.log('Demo assets created.')
