/**
 * Auxiliary single-image vision calls for model routes that cannot accept
 * image input, riding the registered LLM service directly.
 *
 * Isolation contract: the main conversation's request stream never depends on
 * an auxiliary call. The `analyze_image` tool reads the stored image, sends
 * one bounded auxiliary request on the configured (or current main) route,
 * and every failure — malformed id, missing object, provider error, or the
 * hard timeout — comes back as plain tool-result text. The tool throws
 * nothing and never touches the agent loop, so a broken auxiliary route costs
 * one tool call, not the turn.
 *
 * @module @deepseek-ai/dsh-image-auxiliary
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { AgentDefaultModelConfig } from '@deepseek-ai/dsh-agent-default-model'
import { MAX_TIMER_DELAY_MS, deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AuxiliaryImageRoute } from './auxiliary-vision.ts'
import {
  AUXILIARY_MAX_OUTPUT_TOKENS,
  AUXILIARY_VISION_SYSTEM_PROMPT,
  DEFAULT_ANALYSIS_QUESTION,
  describeImage,
} from './auxiliary-vision.ts'
import { resolveLocalImage, resolveStoredImage } from './attachment-image.ts'

export { AUXILIARY_MAX_OUTPUT_TOKENS, AUXILIARY_VISION_SYSTEM_PROMPT, DEFAULT_ANALYSIS_QUESTION }
export type { AuxiliaryImageRoute }

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** The one-shot auxiliary analysis request this plugin sent. */
    'image-auxiliary': { readonly kind: 'image-auxiliary' }
  }
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'image-auxiliary': true
  }
}

export const name = 'image-auxiliary'
export const inject = ['tools', 'llm']

/** The Host tool this plugin registers. */
export const ANALYZE_IMAGE_TOOL_NAME = 'analyze_image'

/** Capability-owned timeout reason code for auxiliary image requests. */
export const IMAGE_AUXILIARY_TIMEOUT_CODE = 'IMAGE_AUXILIARY_TIMEOUT'

/** Default hard deadline for one auxiliary analysis. */
export const DEFAULT_ANALYSIS_TIMEOUT_MS = 120_000

/** Runtime configuration; every field defaults and can switch the tool off. */
export interface Config {
  /** Master switch (default true). */
  enabled?: boolean
  /** Auxiliary provider route; omission uses the current main provider. Must pair with `model`. */
  provider?: string
  /** Auxiliary model id; omission uses the current main model. Must pair with `provider`. */
  model?: string
  /** Hard end-to-end auxiliary request deadline in milliseconds (default 120000). */
  timeoutMs?: number
}

/** Runtime schema for {@link Config}. */
export const Config = z.object({
  enabled: z.boolean().default(true)
    .description('Master switch for the analyze_image auxiliary vision tool.'),
  provider: z.string()
    .description('Auxiliary provider route; omission uses the current main provider. Must pair with model.'),
  model: z.string()
    .description('Auxiliary model id; omission uses the current main model. Must pair with provider.'),
  timeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_ANALYSIS_TIMEOUT_MS)
    .description('Hard end-to-end auxiliary request deadline in milliseconds.'),
}) as unknown as z<Config>

interface ResolvedConfig {
  readonly enabled: boolean
  readonly provider?: string
  readonly model?: string
  readonly timeoutMs: number
}

function resolveConfig(config: Config): ResolvedConfig {
  const enabled = config.enabled ?? true
  const provider = config.provider
  const model = config.model
  const timeoutMs = config.timeoutMs ?? DEFAULT_ANALYSIS_TIMEOUT_MS
  if ((provider === undefined) !== (model === undefined)) {
    throw new Error('image-auxiliary: provider and model must be configured together')
  }
  if (provider !== undefined && provider.length === 0) {
    throw new Error('image-auxiliary: provider must be a non-empty string')
  }
  if (model !== undefined && model.length === 0) {
    throw new Error('image-auxiliary: model must be a non-empty string')
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`image-auxiliary: timeoutMs must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  return {
    enabled,
    ...provider === undefined ? {} : { provider },
    ...model === undefined ? {} : { model },
    timeoutMs,
  }
}

/** Model-facing analysis arguments; the tool schema guarantees their types. */
interface AnalyzeImageArgs {
  attachmentId?: string
  path?: string
  question?: string
}

/**
 * Resolve the auxiliary route: the configured pair, or the current main
 * selection read lazily so the plugin can mount before a default model exists.
 */
function resolveRoute(ctx: Context, resolved: ResolvedConfig): AuxiliaryImageRoute | string {
  if (resolved.provider !== undefined && resolved.model !== undefined) {
    return { provider: resolved.provider, model: resolved.model }
  }
  const defaults: AgentDefaultModelConfig | undefined = ctx.get('agentDefaultModel')
  if (defaults === undefined) {
    return 'no auxiliary vision route is available: configure image-auxiliary provider and model,'
      + ' or select a default model first.'
  }
  const selection = defaults.currentSelection()
  return { provider: selection.provider, model: selection.model }
}

/** The plain-text failure this tool returns instead of throwing. */
function failureText(
  resolved: ResolvedConfig,
  callerSignal: AbortSignal,
  deadlineSignal: AbortSignal,
  label: string,
  error: unknown,
): string {
  if (timeoutOf(deadlineSignal, IMAGE_AUXILIARY_TIMEOUT_CODE) !== undefined) {
    return `analyze_image failed: the auxiliary vision call for ${label} timed out after ${resolved.timeoutMs} ms.`
      + ' The main conversation is unaffected. Ask the user to check the auxiliary vision route,'
      + ' raise the image-auxiliary timeoutMs, or describe the image in text.'
  }
  if (callerSignal.aborted) {
    return 'analyze_image was cancelled before it finished; the image was not analyzed.'
  }
  const reason = error instanceof Error ? error.message : String(error)
  return `analyze_image failed: ${reason} The main conversation is unaffected.`
    + ' Ask the user to switch to a vision-capable channel or describe the image in text.'
}

/** Execute one analyze_image call; every outcome is returned text, never a throw. */
async function executeAnalyzeImage(
  ctx: Context,
  resolved: ResolvedConfig,
  args: unknown,
  exec: ToolRunContext,
): Promise<string> {
  // The tool schema has validated the argument types; exactly-one-of reaches
  // its own model-correctable text below, and the empty-id case reaches the
  // id-format check, which returns its own model-correctable text.
  const { attachmentId, path: imagePath, question } = args as AnalyzeImageArgs
  if ((attachmentId === undefined) === (imagePath === undefined)) {
    return 'analyze_image failed: provide exactly one of attachmentId (the sha256:<...> value from'
      + ' an image placeholder) or path (a local image file to analyze).'
  }
  const label = attachmentId ?? `the file "${imagePath}"`
  using analysisDeadline = deadline(exec.signal, resolved.timeoutMs, IMAGE_AUXILIARY_TIMEOUT_CODE)
  try {
    const attachments: AttachmentStore | undefined = ctx.get('attachments')
    if (attachments === undefined) {
      return 'analyze_image failed: no attachment service is mounted, so images cannot be read.'
        + ' The main conversation is unaffected.'
    }
    const route = resolveRoute(ctx, resolved)
    if (typeof route === 'string') return `analyze_image failed: ${route}`
    const image = imagePath === undefined
      ? await resolveStoredImage(attachments, attachmentId ?? '', analysisDeadline.signal)
      : await resolveLocalImage(attachments, imagePath, analysisDeadline.signal)
    return await describeImage(ctx, route, image.ref, question ?? DEFAULT_ANALYSIS_QUESTION, analysisDeadline.signal)
  } catch (error: unknown) {
    return failureText(resolved, exec.signal, analysisDeadline.signal, label, error)
  }
}

/**
 * Register the analyze_image Host tool. Registration is skipped entirely when
 * `enabled` is false, so the tool disappears from every model's catalog.
 * @param ctx - plugin context owning the tool registry.
 * @param config - runtime configuration; omission selects the documented defaults.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved = resolveConfig(config)
  if (!resolved.enabled) return
  ctx.tools.register(defineTool({
    name: ANALYZE_IMAGE_TOOL_NAME,
    host: 'independent',
    description: 'Analyze one image through an auxiliary vision model and return a text description.'
      + ' Two sources: an image placeholder that says the current model channel does not accept visual'
      + ' input (pass its attachment=<...> value as attachmentId), or a local image file the agent itself'
      + ' wrote or located (pass its absolute path as path). Optionally add a focused question. The call is'
      + ' bounded and fails soft — on failure, tell the user to switch to a vision-capable channel or'
      + ' describe the image in text.',
    parameters: {
      attachmentId: {
        type: 'string',
        description: 'Durable attachment id from an image placeholder, of the form "sha256:<64 hex characters>".'
          + ' Provide exactly one of attachmentId or path.',
      },
      path: {
        type: 'string',
        description: 'Absolute path of a local image file (PNG, JPEG, GIF, or WebP) to analyze.'
          + ' Provide exactly one of attachmentId or path.',
      },
      question: {
        type: 'string',
        description: 'Optional focused question about the image; omission asks for a full description.',
      },
    },
    output: {
      schema: { type: 'string' as const },
      render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
    },
    timeoutMs: resolved.timeoutMs,
    isConcurrencySafe: () => true,
    execute: (args, exec) => executeAnalyzeImage(ctx, resolved, args, exec),
  }))
}
