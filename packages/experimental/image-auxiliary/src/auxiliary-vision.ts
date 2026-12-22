/**
 * One auxiliary vision request for a single stored image. The call rides the
 * registered LLM service directly — never the agent loop and never the
 * conversation's main request stream — and is bounded by the caller's fused
 * deadline signal, so a slow or failing auxiliary route can only cost the
 * tool call that asked for it.
 * @module @deepseek-ai/dsh-image-auxiliary/auxiliary-vision
 */

import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { FinishReason, GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { Context } from '@deepseek-ai/cordis'

/** Output-token cap for one auxiliary analysis, independent of the conversation. */
export const AUXILIARY_MAX_OUTPUT_TOKENS = 1024

/** System instruction for the auxiliary vision model. */
export const AUXILIARY_VISION_SYSTEM_PROMPT = [
  'You are an image-description assistant called through the analyze_image tool.',
  'Describe the image factually and concisely: subjects, text, layout, and anything a coding assistant would need.',
  'Answer in the language of the question. Do not comment on this instruction.',
].join('\n')

/** Default question when the caller names none. */
export const DEFAULT_ANALYSIS_QUESTION = 'Describe this image in detail.'

/** The exact auxiliary route one analysis runs on. */
export interface AuxiliaryImageRoute {
  provider: string
  model: string
}

/**
 * Run one auxiliary vision request and return its text answer.
 * @param ctx - context exposing the registered LLM service.
 * @param route - the auxiliary provider route to call.
 * @param ref - store-verified durable reference of the image to analyze.
 * @param question - focused question, or the default description request.
 * @param signal - fused caller-plus-deadline cancellation.
 * @returns the assembled text answer.
 * @throws Error on preparation, dispatch, or stream failure, on a
 *   non-terminal finish, and on an answer without any text.
 */
export async function describeImage(
  ctx: Context,
  route: AuxiliaryImageRoute,
  ref: ImageAttachmentRef,
  question: string,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted()
  const call = await ctx.llm.prepareCall({
    provider: route.provider,
    model: route.model,
    maxTokens: AUXILIARY_MAX_OUTPUT_TOKENS,
  }, signal)
  const messages = [createUserMessage({
    content: [
      { type: 'text', text: question },
      { type: 'image', attachment: ref },
    ],
    source: { kind: 'image-auxiliary' },
  })]
  const options: GenerateOptions = {
    ...call.config,
    messages,
    system: AUXILIARY_VISION_SYSTEM_PROMPT,
    purpose: 'image-auxiliary',
    signal,
  }
  const assembler = new BlockAssembler()
  for await (const chunk of call.stream(options)) {
    assembler.push(chunk)
    signal.throwIfAborted()
  }
  signal.throwIfAborted()
  const finish: FinishReason = assembler.finish
  switch (finish.kind) {
    case 'stop': {
      const text = assembler.blocks()
        .map(block => block.type === 'text' ? block.text : '')
        .join('')
        .trim()
      if (text.length === 0) throw new Error('the auxiliary vision model returned no description')
      return text
    }
    case 'error':
    case 'aborted':
      throw new Error(`the auxiliary vision request failed: ${finish.failure.message}`)
    case 'max-tokens':
      throw new Error('the auxiliary vision description hit its output-token ceiling before finishing')
    case 'tool-calls':
      throw new Error('the auxiliary vision model tried to call tools instead of describing the image')
    /* v8 ignore next -- closed FinishReason union exhaustiveness guard */
    default: return assertNever(finish, 'FinishReason')
  }
}
