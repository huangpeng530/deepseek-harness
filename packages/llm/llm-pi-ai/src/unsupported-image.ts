/**
 * Deterministic text projection for image content a selected model cannot
 * accept. Under the profile's `placeholder` unsupported-image mode, every
 * image occurrence becomes text that names the `analyze_image` auxiliary
 * tool, so a text-only route completes the turn instead of failing it and the
 * model can still reach the image through the auxiliary vision channel.
 * @module dsh-llm-pi-ai/unsupported-image
 */

import type { ContentBlock, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'

/** Name of the auxiliary vision tool that placeholders direct the model to. */
export const ANALYZE_IMAGE_TOOL_NAME = 'analyze_image'

/**
 * Build the model-visible replacement for one unsupported image occurrence.
 * The attachment id is the durable reference the `analyze_image` tool takes,
 * the same identity the image handle texts carry. An occurrence without a
 * durable reference cannot be analyzed after the fact, so its placeholder
 * says so instead of naming an id no tool could resolve.
 * @param occurrence - one-based position of this image across the request.
 * @param ref - the occurrence's durable normalized attachment reference.
 * @returns deterministic placeholder text.
 */
export function unsupportedImagePlaceholderText(occurrence: number, ref: ImageAttachmentRef): string {
  if (ref.attachmentId.length === 0) {
    return `[图片 #${occurrence}（当前模型通道不支持视觉输入；此图片没有可引用的持久标识，无法事后分析，请告知用户改用支持视觉的通道或文字描述图片内容）]`
  }
  const attachmentId = String(ref.attachmentId)
  return `[图片 #${occurrence} attachment=${attachmentId}（当前模型通道不支持视觉输入，请调用 ${ANALYZE_IMAGE_TOOL_NAME} 工具分析，传入 attachmentId="${attachmentId}"；若工具失败请告知用户改用支持视觉的通道或文字描述图片内容）]`
}

/**
 * Project every image occurrence into deterministic placeholder text for one
 * request whose selected model cannot accept image input. Occurrences are
 * numbered across the whole request in message order, so a model can tell
 * multiple images apart and cite the right attachment id.
 * @param messages - complete request history.
 * @returns the original list without images, otherwise shallow message copies with placeholders.
 */
export function projectUnsupportedImages(messages: readonly RequestMessage[]): readonly RequestMessage[] {
  if (!messages.some(message => message.content.some(block => block.type === 'image'))) return messages
  let occurrence = 0
  return messages.map((message) => {
    if (!message.content.some(block => block.type === 'image')) return message
    const content = message.content.map((block): ContentBlock => {
      if (block.type !== 'image') return block
      occurrence += 1
      return { type: 'text', text: unsupportedImagePlaceholderText(occurrence, block.attachment) }
    })
    return { ...message, content }
  })
}
