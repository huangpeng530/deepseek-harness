import { describe, expect, it } from 'vitest'
import { probeImageHeader } from '../src/image-probe.ts'

/** Write the signature bytes into the header prefix. */
function writeSignature(data: Uint8Array, signature: readonly number[]): void {
  data.set(signature)
}

/** Assemble a minimal 8x5 IHDR PNG header; the probe reads only the fixed offsets. */
function pngBytes(width: number, height: number, length = 33): Uint8Array {
  const data = new Uint8Array(length)
  writeSignature(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  data[11] = 0x0d
  data[12] = 0x49; data[13] = 0x48; data[14] = 0x44; data[15] = 0x52
  data[16] = width >>> 24 & 0xff; data[17] = width >>> 16 & 0xff; data[18] = width >>> 8 & 0xff; data[19] = width & 0xff
  data[20] = height >>> 24 & 0xff; data[21] = height >>> 16 & 0xff; data[22] = height >>> 8 & 0xff; data[23] = height & 0xff
  return data
}

/** Assemble a minimal GIF89a logical screen descriptor. */
function gifBytes(width: number, height: number): Uint8Array {
  const data = new Uint8Array(13)
  writeSignature(data, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  data[6] = width & 0xff; data[7] = width >>> 8 & 0xff
  data[8] = height & 0xff; data[9] = height >>> 8 & 0xff
  return data
}

/** Assemble a minimal RIFF/WEBP container around one named chunk. */
function webpBytes(chunk: 'VP8 ' | 'VP8L' | 'VP8X', body: Uint8Array): Uint8Array {
  const data = new Uint8Array(12 + 8 + body.length)
  writeSignature(data, [0x52, 0x49, 0x46, 0x46])
  data.set([0x57, 0x45, 0x42, 0x50], 8)
  data.set(chunk.split('').map(char => char.charCodeAt(0)), 12)
  data[16] = body.length & 0xff; data[17] = body.length >>> 8 & 0xff
  data.set(body, 20)
  return data
}

/** Assemble a lossy VP8 keyframe header carrying the start code and dimensions. */
function vp8LossyBody(width: number, height: number): Uint8Array {
  const body = new Uint8Array(10)
  body[0] = 0x30; body[1] = 0x01; body[2] = 0x00
  body[3] = 0x9d; body[4] = 0x01; body[5] = 0x2a
  body[6] = width & 0xff; body[7] = width >>> 8 & 0xff
  body[8] = height & 0xff; body[9] = height >>> 8 & 0xff
  return body
}

/** Assemble a lossless VP8L header: signature byte plus packed minus-one dimensions. */
function vp8LosslessBody(width: number, height: number): Uint8Array {
  const body = new Uint8Array(5)
  body[0] = 0x2f
  const bits = (width - 1) | (height - 1) << 14
  body[1] = bits & 0xff; body[2] = (bits >>> 8) & 0xff; body[3] = (bits >>> 16) & 0xff; body[4] = (bits >>> 24) & 0xff
  return body
}

/** Assemble an extended VP8X header with 24-bit minus-one canvas dimensions. */
function vp8ExtendedBody(width: number, height: number): Uint8Array {
  const body = new Uint8Array(10)
  body[4] = (width - 1) & 0xff; body[5] = (width - 1) >>> 8 & 0xff; body[6] = (width - 1) >>> 16 & 0xff
  body[7] = (height - 1) & 0xff; body[8] = (height - 1) >>> 8 & 0xff; body[9] = (height - 1) >>> 16 & 0xff
  return body
}

/** Assemble a JPEG with one APP1 segment before a minimal SOF0 frame header. */
function jpegBytes(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08,
    height >>> 8 & 0xff, height & 0xff, width >>> 8 & 0xff, width & 0xff, 0x01, 0x00,
  ])
}

describe('probeImageHeader', () => {
  it('reads PNG intrinsic dimensions from the IHDR header', () => {
    expect(probeImageHeader(pngBytes(640, 480))).toEqual({ mediaType: 'image/png', width: 640, height: 480 })
  })

  it('reads GIF dimensions from the logical screen descriptor', () => {
    expect(probeImageHeader(gifBytes(320, 200))).toEqual({ mediaType: 'image/gif', width: 320, height: 200 })
    const gif87 = gifBytes(8, 4)
    gif87[4] = 0x37; gif87[5] = 0x61
    expect(probeImageHeader(gif87)).toEqual({ mediaType: 'image/gif', width: 8, height: 4 })
  })

  it('reads lossy, lossless, and extended WebP dimensions', () => {
    expect(probeImageHeader(webpBytes('VP8 ', vp8LossyBody(0x3fff, 300))))
      .toEqual({ mediaType: 'image/webp', width: 0x3fff, height: 300 })
    expect(probeImageHeader(webpBytes('VP8L', vp8LosslessBody(100, 50))))
      .toEqual({ mediaType: 'image/webp', width: 100, height: 50 })
    expect(probeImageHeader(webpBytes('VP8X', vp8ExtendedBody(70000, 2))))
      .toEqual({ mediaType: 'image/webp', width: 70000, height: 2 })
  })

  it('skips padding and non-frame JPEG segments before the SOF marker', () => {
    expect(probeImageHeader(jpegBytes(1920, 1080)))
      .toEqual({ mediaType: 'image/jpeg', width: 1920, height: 1080 })
  })

  it('refuses truncated or unsupported headers with a named reason', () => {
    expect(() => probeImageHeader(pngBytes(1, 1, 16))).toThrow('PNG image header is truncated')
    expect(() => probeImageHeader(gifBytes(1, 1).slice(0, 8))).toThrow('GIF image header is truncated')
    expect(() => probeImageHeader(webpBytes('VP8 ', new Uint8Array(3)))).toThrow('WebP image header is truncated')
    expect(() => probeImageHeader(webpBytes('VP8 ', new Uint8Array(5)))).toThrow('WebP image header is truncated')
    expect(() => probeImageHeader(webpBytes('VP8L', new Uint8Array(0)))).toThrow('WebP image header is truncated')
    expect(() => probeImageHeader(webpBytes('VP8X', new Uint8Array(5)))).toThrow('WebP image header is truncated')
    const badKeyframe = vp8LossyBody(10, 10)
    badKeyframe[3] = 0x00
    expect(() => probeImageHeader(webpBytes('VP8 ', badKeyframe))).toThrow('start code is missing')
    const badLossless = vp8LosslessBody(10, 10)
    badLossless[0] = 0x00
    expect(() => probeImageHeader(webpBytes('VP8L', badLossless))).toThrow('lossless signature is missing')
    const exotic = webpBytes('VP8X', vp8ExtendedBody(10, 10))
    exotic.set([0x58, 0x58, 0x58, 0x58], 12)
    expect(() => probeImageHeader(exotic)).toThrow('unsupported WebP chunk "XXXX"')
    expect(() => probeImageHeader(new Uint8Array([0xff, 0xd8, 0xff, 0x01, 0x00]))).toThrow('carries no frame marker')
    expect(() => probeImageHeader(new Uint8Array([0xff, 0xd8, 0xff, 0x01, 0xff, 0xc0])))
      .toThrow('carries no frame marker')
    expect(() => probeImageHeader(new Uint8Array([0xff, 0xd8, 0xff, 0xff, 0xff]))).toThrow('carries no frame marker')
    const truncatedFrame = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08])
    expect(() => probeImageHeader(truncatedFrame)).toThrow('JPEG frame header is truncated')
    expect(() => probeImageHeader(new Uint8Array([1, 2, 3, 4]))).toThrow('unsupported or malformed image data')
    expect(() => probeImageHeader(new Uint8Array())).toThrow('unsupported or malformed image data')
  })
})
