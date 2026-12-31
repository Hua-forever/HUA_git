/**
 * Minimal PNG encoder for screen captures.
 *
 * Only the RGB (8-bit, colour type 2) subset is produced: captures are opaque
 * desktop pixels, so there is no need for a palette or alpha channel. The
 * output is a spec-compliant PNG that any decoder reads; DSH's attachment
 * verifier re-probes the bytes, so correctness matters more than size.
 *
 * @module dsh-pc-control/png
 */
import { deflateSync } from 'node:zlib'

/** PNG file signature. */
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** CRC-32 lookup table (IEEE polynomial, as PNG specifies). */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

/**
 * Compute the CRC-32 of a byte range.
 * @param bytes - bytes to checksum.
 * @returns Unsigned 32-bit checksum.
 */
function crc32(bytes) {
  let crc = 0xffffffff
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Build one PNG chunk: length, type, payload, CRC over type+payload.
 * @param type - four ASCII letters.
 * @param data - chunk payload.
 * @returns The encoded chunk.
 */
function chunk(type, data) {
  const head = Buffer.alloc(8 + data.length)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  data.copy(head, 8)
  const crc = crc32(head.subarray(4))
  const out = Buffer.alloc(head.length + 4)
  head.copy(out, 0)
  out.writeUInt32BE(crc, head.length)
  return out
}

/**
 * Encode packed RGB pixels as a PNG.
 * @param rgb - width*height*3 bytes, row-major, top-down.
 * @param width - image width in pixels.
 * @param height - image height in pixels.
 * @param level - zlib compression level (1 fastest, 9 smallest).
 * @returns The PNG file bytes.
 */
export function encodePngRgb(rgb, width, height, level = 3) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error(`invalid image size ${width}x${height}`)
  }
  const expected = width * height * 3
  if (rgb.length !== expected) throw new Error(`pixel buffer is ${rgb.length} bytes, expected ${expected}`)

  const stride = width * 3
  const raw = Buffer.alloc((stride + 1) * height)
  for (let row = 0; row < height; row += 1) {
    const target = row * (stride + 1)
    raw[target] = 0 // filter type 0 (None)
    rgb.copy(raw, target + 1, row * stride, row * stride + stride)
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // colour type: truecolour RGB
  ihdr[10] = 0 // deflate
  ihdr[11] = 0 // adaptive filtering
  ihdr[12] = 0 // no interlace

  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Read the pixel dimensions out of a PNG.
 * @param png - PNG file bytes.
 * @returns Declared width and height.
 */
export function decodePngDimensions(png) {
  if (png.length < 33 || !png.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG file')
  if (png.toString('latin1', 12, 16) !== 'IHDR') throw new Error('PNG does not start with IHDR')
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
}

/**
 * Convert a top-down 32-bit BGRA buffer (GDI DIB order) to packed RGB.
 * @param bgra - width*height*4 bytes.
 * @param width - image width in pixels.
 * @param height - image height in pixels.
 * @returns Packed RGB bytes.
 */
export function bgraToRgb(bgra, width, height) {
  const pixels = width * height
  if (bgra.length < pixels * 4) throw new Error('BGRA buffer is smaller than the image')
  const rgb = Buffer.allocUnsafe(pixels * 3)
  for (let index = 0, source = 0, target = 0; index < pixels; index += 1, source += 4, target += 3) {
    rgb[target] = bgra[source + 2]
    rgb[target + 1] = bgra[source + 1]
    rgb[target + 2] = bgra[source]
  }
  return rgb
}
