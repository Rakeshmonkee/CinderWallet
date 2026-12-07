// make-icons.mjs — rasterise the Cinder mark into the PNGs Chrome wants.
//
// Chrome rejects SVG in the manifest, so the design the provider announces over
// EIP-6963 (dark rounded square, mint "C") is drawn here by hand: a rounded-rect
// and an arc evaluated per subpixel, then written as a minimal PNG. No native
// graphics library, so the result is identical on any machine.
//
//   node scripts/make-icons.mjs
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'public', 'icons')

const BG = [0x0c, 0x0c, 0x0e]
const ACCENT = [0x3d, 0xdc, 0x97]
const SIZES = [16, 32, 48, 128]
const SS = 4 // subpixels per axis

// Geometry in the 32-unit design space, matching provider.js.
const CORNER_RADIUS = 8
const RING_RADIUS = 7
const RING_WIDTH = 3.4
const GAP_DEGREES = 45 // the C opens to the right, between -45° and +45°

const deg = (rad) => (rad * 180) / Math.PI

/** Distance from a point to a rounded rectangle with the given half-extents. */
function roundedRectDistance(x, y, half, radius) {
  const qx = Math.abs(x) - (half - radius)
  const qy = Math.abs(y) - (half - radius)
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0))
  const inside = Math.min(Math.max(qx, qy), 0)
  return outside + inside - radius
}

/** Distance to the arc centreline, capped by the two round caps. */
function arcDistance(x, y) {
  const cx = 16
  const cy = 16
  const dx = x - cx
  const dy = y - cy
  const radial = Math.abs(Math.hypot(dx, dy) - RING_RADIUS)

  const angle = (deg(Math.atan2(dy, dx)) + 360) % 360
  const onArc = angle >= GAP_DEGREES && angle <= 360 - GAP_DEGREES

  // Round caps: circles at the two ends of the drawn sweep.
  let capDistance = Infinity
  for (const a of [GAP_DEGREES, 360 - GAP_DEGREES]) {
    const rad = (a * Math.PI) / 180
    const px = cx + Math.cos(rad) * RING_RADIUS
    const py = cy + Math.sin(rad) * RING_RADIUS
    capDistance = Math.min(capDistance, Math.hypot(x - px, y - py))
  }

  return onArc ? Math.min(radial, capDistance) : capDistance
}

function render(size) {
  const pixels = Buffer.alloc(size * size * 4)
  const unit = 32 / size // design units per pixel
  const half = 16
  const stroke = RING_WIDTH / 2

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let bgHits = 0
      let fgHits = 0

      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          // Sample at the subpixel centre, in design units.
          const x = (px + (sx + 0.5) / SS) * unit
          const y = (py + (sy + 0.5) / SS) * unit

          if (roundedRectDistance(x - half, y - half, half, CORNER_RADIUS) <= 0) {
            if (arcDistance(x, y) <= stroke) fgHits++
            else bgHits++
          }
        }
      }

      const total = SS * SS
      const alpha = Math.round(((bgHits + fgHits) / total) * 255)
      const at = (py * size + px) * 4
      if (alpha === 0) continue

      // Blend the stroke over the background by coverage.
      const fgShare = fgHits / Math.max(1, bgHits + fgHits)
      for (let c = 0; c < 3; c++) {
        pixels[at + c] = Math.round(BG[c] + (ACCENT[c] - BG[c]) * fgShare)
      }
      pixels[at + 3] = alpha
    }
  }
  return pixels
}

// ---- minimal PNG writer --------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let c = 0xffffffff
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([length, body, crc])
}

function encodePng(size, pixels) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // colour type: RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  // One filter byte (0 = none) per scanline.
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

mkdirSync(OUT, { recursive: true })
for (const size of SIZES) {
  const file = join(OUT, `icon${size}.png`)
  writeFileSync(file, encodePng(size, render(size)))
  console.log(`wrote ${file} (${size}x${size})`)
}
