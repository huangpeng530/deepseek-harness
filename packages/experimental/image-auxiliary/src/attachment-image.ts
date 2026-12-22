/**
 * Resolve an attachment id into store-verified image bytes and a durable
 * reference. The attachment store verifies reads against the reference's own
 * metadata, and the `analyze_image` tool receives only the id, so the
 * resolution re-derives the reference fields from the content-addressed
 * object and lets the store confirm them.
 * @module @deepseek-ai/dsh-image-auxiliary/attachment-image
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import { probeImageHeader } from './image-probe.ts'

/** Format of a durable image attachment id minted by the attachment store. */
const ATTACHMENT_ID_PATTERN = /^sha256:([0-9a-f]{64})$/

/** Store-verified image ready for an auxiliary vision request. */
export interface ResolvedAttachmentImage {
  /** The verified durable reference, with its probed media type and dimensions. */
  ref: ImageAttachmentRef
  /** The verified bytes; a normalized copy of the originally attached image. */
  data: Uint8Array
}

/**
 * Check the id's shape without touching storage.
 * @param attachmentId - untrusted tool argument.
 * @returns the id's sha256 hex digest.
 * @throws Error when the id is not a well-formed image attachment reference.
 */
export function attachmentIdDigest(attachmentId: string): string {
  const match = ATTACHMENT_ID_PATTERN.exec(attachmentId)
  if (match?.[1] === undefined) {
    throw new Error(
      `attachment id "${attachmentId}" is not a durable image reference;`
      + ' pass the attachment=<...> value from an image placeholder, which looks like "sha256:<64 hex characters>"',
    )
  }
  return match[1]
}

/**
 * Read the content-addressed stored object for one attachment id and rebuild
 * its durable reference. The store's host path is derived from the id alone,
 * the digest check proves the bytes are the stored object, and the header
 * probe supplies the metadata fields the store verifies against.
 * @param attachments - the mounted attachment provider.
 * @param attachmentId - durable image reference id from an image placeholder.
 * @param signal - cancellation for the read and verification work.
 * @returns verified bytes and reference.
 * @throws Error when the id is malformed, the backend exposes no host path,
 *   the object is missing or corrupt, or the store rejects the rebuilt reference.
 */
export async function resolveStoredImage(
  attachments: AttachmentStore,
  attachmentId: string,
  signal: AbortSignal,
): Promise<ResolvedAttachmentImage> {
  signal.throwIfAborted()
  const digest = attachmentIdDigest(attachmentId)
  // Only the id is known here; every other reference field is a placeholder
  // this function derives from the bytes below. Backends whose host paths
  // depend on more than the id answer `undefined` and are refused.
  const hostPath = attachments.imageHostPath({
    attachmentId: brandString<AttachmentId>(attachmentId),
    mediaType: 'image/png',
    bytes: 0,
    width: 0,
    height: 0,
  })
  if (hostPath === undefined) {
    throw new Error(
      'the mounted attachment backend does not expose host file paths,'
      + ' so analyze_image cannot read the stored image; ask the user to attach the image again',
    )
  }
  let data: Uint8Array
  try {
    data = await readFile(hostPath, { signal })
  } catch (error: unknown) {
    signal.throwIfAborted()
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error(`no stored image object exists for ${attachmentId}; it may have been pruned`)
    }
    throw error
  }
  const actual = createHash('sha256').update(data).digest('hex')
  if (actual !== digest) {
    throw new Error(`stored attachment object failed its integrity check for ${attachmentId}`)
  }
  const header = probeImageHeader(data)
  const ref: ImageAttachmentRef = {
    attachmentId: brandString<AttachmentId>(attachmentId),
    mediaType: header.mediaType,
    bytes: data.byteLength,
    width: header.width,
    height: header.height,
  }
  // The store is the integrity authority: it re-derives the header itself and
  // refuses the rebuilt reference when the two disagree.
  const stored = await attachments.readImage(ref, signal)
  return { ref: stored.ref, data: stored.data }
}

/**
 * Read one local image file and admit it into the attachment store, so an
 * image the agent wrote itself (a rendered chart, a screenshot it saved) can
 * ride the same verified-reference path as a conversation attachment. The
 * store's own admission policy — media type, byte limits, content addressing
 * — stays the single gate; this function only locates and reads the bytes.
 * @param attachments - the mounted attachment provider.
 * @param imagePath - untrusted tool argument: a local image file path.
 * @param signal - cancellation for the read and admission work.
 * @returns store-admitted verified bytes and reference.
 * @throws Error when the file is missing, unreadable, or not a supported image.
 */
export async function resolveLocalImage(
  attachments: AttachmentStore,
  imagePath: string,
  signal: AbortSignal,
): Promise<ResolvedAttachmentImage> {
  signal.throwIfAborted()
  let data: Uint8Array
  try {
    data = await readFile(imagePath, { signal })
  } catch (error: unknown) {
    signal.throwIfAborted()
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error(`no image file exists at "${imagePath}"`)
    }
    throw error
  }
  const header = probeImageHeader(data)
  const [admitted] = await attachments.saveImages([{
    data,
    mediaType: header.mediaType,
    name: basename(imagePath),
  }])
  if (admitted === undefined) {
    throw new Error(`the attachment store returned no reference for the admitted image at "${imagePath}"`)
  }
  const stored = await attachments.readImage(admitted, signal)
  return { ref: stored.ref, data: stored.data }
}
