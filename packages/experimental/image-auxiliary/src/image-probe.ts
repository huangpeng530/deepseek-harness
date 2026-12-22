/**
 * Header-only image inspection used to rebuild a durable reference from an
 * attachment id alone. The `analyze_image` tool receives only the id, but the
 * attachment store verifies reads against the reference's media type and
 * dimensions, so the tool re-derives those fields from the content-addressed
 * object's own bytes before asking the store to verify them. The store stays
 * the integrity authority; a probe disagreement is refused, never guessed
 * away.
 * @module @deepseek-ai/dsh-image-auxiliary/image-probe
 */

import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'

/** Intrinsic header metadata of one stored normalized image. */
export interface ProbedImageHeader {
  mediaType: ImageMediaType
  width: number
  height: number
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

/** Read one byte; every call site has already checked the length bound it depends on. */
function byteAt(data: Uint8Array, offset: number): number {
  return data[offset] as number
}

function startsWith(data: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (data.length < offset + signature.length) return false
  return signature.every((byte, index) => byteAt(data, offset + index) === byte)
}

function ascii(data: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...data.slice(offset, offset + length))
}

function bigEndian(data: Uint8Array, offset: number): number {
  return (byteAt(data, offset) << 24 | byteAt(data, offset + 1) << 16
    | byteAt(data, offset + 2) << 8 | byteAt(data, offset + 3)) >>> 0
}

function littleEndian(data: Uint8Array, offset: number): number {
  return byteAt(data, offset) | byteAt(data, offset + 1) << 8
}

function probePng(data: Uint8Array): ProbedImageHeader {
  // The IHDR chunk is mandatory and always first; width and height are
  // fixed-offset big-endian fields inside it.
  if (data.length < 24) throw new Error('PNG image header is truncated')
  return { mediaType: 'image/png', width: bigEndian(data, 16), height: bigEndian(data, 20) }
}

function probeGif(data: Uint8Array): ProbedImageHeader {
  // The logical screen descriptor follows the six-byte signature directly.
  if (data.length < 10) throw new Error('GIF image header is truncated')
  return { mediaType: 'image/gif', width: littleEndian(data, 6), height: littleEndian(data, 8) }
}

function probeWebp(data: Uint8Array): ProbedImageHeader {
  if (data.length < 25) throw new Error('WebP image header is truncated')
  const chunk = ascii(data, 12, 4)
  if (chunk === 'VP8 ') {
    // Lossy keyframe: the three-byte frame tag precedes the start code, then
    // two 14-bit little-endian dimensions.
    if (data.length < 30) throw new Error('WebP image header is truncated')
    if (byteAt(data, 23) !== 0x9d || byteAt(data, 24) !== 0x01 || byteAt(data, 25) !== 0x2a) {
      throw new Error('WebP lossy keyframe start code is missing')
    }
    return { mediaType: 'image/webp', width: littleEndian(data, 26) & 0x3fff, height: littleEndian(data, 28) & 0x3fff }
  }
  if (chunk === 'VP8L') {
    // Lossless: one signature byte, then two 14-bit minus-one dimensions
    // packed with a one-bit marker between them.
    if (byteAt(data, 20) !== 0x2f) throw new Error('WebP lossless signature is missing')
    const bits = littleEndian(data, 21) | byteAt(data, 23) << 16
    return { mediaType: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') {
    // Extended: the canvas size is stored minus one as 24-bit fields behind
    // the four-byte flags word.
    if (data.length < 30) throw new Error('WebP image header is truncated')
    return {
      mediaType: 'image/webp',
      width: (byteAt(data, 24) | byteAt(data, 25) << 8 | byteAt(data, 26) << 16) + 1,
      height: (byteAt(data, 27) | byteAt(data, 28) << 8 | byteAt(data, 29) << 16) + 1,
    }
  }
  throw new Error(`unsupported WebP chunk "${chunk}"`)
}

/** Standalone JPEG markers that carry no length field of their own. */
function standaloneMarker(marker: number): boolean {
  return marker === 0x01 || marker >= 0xd0 && marker <= 0xd7
}

/** Start-of-frame markers that carry the image dimensions; DHT, JPG, and DAC excluded. */
function frameMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
}

function probeJpeg(data: Uint8Array): ProbedImageHeader {
  let offset = 2
  while (offset + 2 <= data.length) {
    // Markers may be padded with fill bytes; skip any run of 0xFF first.
    while (offset < data.length && byteAt(data, offset) === 0xff) offset++
    if (offset >= data.length) break
    const marker = byteAt(data, offset)
    offset += 1
    if (standaloneMarker(marker)) continue
    if (offset + 2 > data.length) break
    const length = (byteAt(data, offset) << 8 | byteAt(data, offset + 1)) >>> 0
    if (frameMarker(marker)) {
      if (offset + 7 > data.length) throw new Error('JPEG frame header is truncated')
      return {
        mediaType: 'image/jpeg',
        height: byteAt(data, offset + 3) << 8 | byteAt(data, offset + 4),
        width: byteAt(data, offset + 5) << 8 | byteAt(data, offset + 6),
      }
    }
    offset += length
  }
  throw new Error('JPEG image header carries no frame marker')
}

/**
 * Parse one stored image's header without decoding pixels.
 * @param data - complete encoded image bytes.
 * @returns the media type and intrinsic dimensions.
 * @throws Error when the bytes carry no supported image header.
 */
export function probeImageHeader(data: Uint8Array): ProbedImageHeader {
  if (startsWith(data, PNG_SIGNATURE)) return probePng(data)
  // 'GIF8' covers both versions; the two bytes after it are the version suffix.
  if (startsWith(data, [0x47, 0x49, 0x46, 0x38]) && (ascii(data, 4, 2) === '7a' || ascii(data, 4, 2) === '9a')) {
    return probeGif(data)
  }
  if (ascii(data, 0, 4) === 'RIFF' && ascii(data, 8, 4) === 'WEBP') return probeWebp(data)
  if (data.length >= 2 && byteAt(data, 0) === 0xff && byteAt(data, 1) === 0xd8) return probeJpeg(data)
  throw new Error('unsupported or malformed image data')
}
