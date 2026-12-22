import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type {
  ImageAttachmentLimits,
  ImageAttachmentRef,
  SaveImageAttachment,
  StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { probeImageHeader } from '../src/image-probe.ts'
import * as imageAuxiliary from '../src/index.ts'

type ScriptEntry = Error | StreamChunk[]

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly entries: ScriptEntry[]) {
    super()
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.entries.shift()
    if (entry instanceof Error) throw entry
    if (entry === undefined) {
      // Hang until the caller's signal aborts, then surface its reason.
      await new Promise<never>((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          const reason: unknown = options.signal?.reason
          reject(reason instanceof Error ? reason : new Error('the analysis was aborted'))
        }, { once: true })
      })
      throw new Error('the abort signal fired without rejecting the wait')
    }
    yield* entry
  }
}

/** Minimal 8x5 IHDR PNG header; the probe reads only the fixed offsets. */
function pngBytes(width: number, height: number): Uint8Array {
  const data = new Uint8Array(33)
  data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  data[12] = 0x49; data[13] = 0x48; data[14] = 0x44; data[15] = 0x52
  data[19] = width
  data[23] = height
  return data
}

/** Attachment provider double: in-memory content-addressed objects under one temp directory. */
class FakeAttachmentStore extends AttachmentStore {
  readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 1024 * 1024,
    maxImagesPerMessage: 10,
    maxMessageImageBytes: 10 * 1024 * 1024,
    maxImagePixels: 16_000_000,
    maxImageDimension: 4096,
    mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
  }

  private readonly files = new Map<string, Uint8Array>()

  constructor(ctx: Context, options: {
    root: string
    failReads?: boolean
    hostPaths?: boolean
    nonErrorReads?: boolean
  }) {
    super(ctx)
    this.root = options.root
    this.failReads = options.failReads ?? false
    this.hostPaths = options.hostPaths ?? true
    this.nonErrorReads = options.nonErrorReads ?? false
  }

  private readonly root: string
  private readonly failReads: boolean
  private readonly hostPaths: boolean
  private readonly nonErrorReads: boolean

  /** Store one image's bytes and publish them at their content-addressed host path. */
  async addImage(bytes: Uint8Array): Promise<ImageAttachmentRef> {
    const hex = createHash('sha256').update(bytes).digest('hex')
    this.files.set(hex, bytes)
    await writeFile(join(this.root, hex), bytes)
    const header = probeImageHeader(bytes)
    return {
      attachmentId: brandString<AttachmentId>(`sha256:${hex}`),
      mediaType: header.mediaType,
      bytes: bytes.byteLength,
      width: header.width,
      height: header.height,
    }
  }

  /** Publish bytes under a name that does not match their digest, to exercise the integrity check. */
  async addMisnamedImage(bytes: Uint8Array, hex: string): Promise<string> {
    await writeFile(join(this.root, hex), bytes)
    return `sha256:${hex}`
  }

  /** Publish a directory where an image object should be, to exercise non-ENOENT read failures. */
  async addDirectory(hex: string): Promise<string> {
    await mkdir(join(this.root, hex))
    return `sha256:${hex}`
  }

  validateImage(_input: SaveImageAttachment): Promise<void> {
    return Promise.reject(new Error('not used'))
  }

  saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    return Promise.reject(new Error('not used'))
  }

  /** Admit raw bytes like the real store: content-addressed publish + probed metadata. */
  override async saveImages(inputs: readonly SaveImageAttachment[]): Promise<readonly ImageAttachmentRef[]> {
    const refs: ImageAttachmentRef[] = []
    for (const input of inputs) {
      const hex = createHash('sha256').update(input.data).digest('hex')
      this.files.set(hex, input.data)
      await writeFile(join(this.root, hex), input.data)
      const header = probeImageHeader(input.data)
      refs.push({
        attachmentId: brandString<AttachmentId>(`sha256:${hex}`),
        mediaType: header.mediaType,
        bytes: input.data.byteLength,
        width: header.width,
        height: header.height,
      })
    }
    return refs
  }

  override imageHostPath(ref: ImageAttachmentRef): string | undefined {
    if (!this.hostPaths) return undefined
    return join(this.root, String(ref.attachmentId).slice('sha256:'.length))
  }

  async readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment> {
    signal?.throwIfAborted()
    if (this.failReads) throw new Error('store refused the rebuilt reference')
    if (this.nonErrorReads) throw 'store failure surfaced as a bare string'
    const hex = String(ref.attachmentId).slice('sha256:'.length)
    const data = this.files.get(hex)
    if (data === undefined) throw new Error('object missing in the store double')
    const header = probeImageHeader(data)
    if (header.mediaType !== ref.mediaType || data.byteLength !== ref.bytes
      || header.width !== ref.width || header.height !== ref.height) {
      throw new Error('store double metadata mismatch')
    }
    return { ref, data }
  }
}

interface HarnessOptions {
  readonly config?: imageAuxiliary.Config
  readonly entries?: ScriptEntry[]
  readonly withStore?: boolean
  readonly withDefaults?: boolean
  readonly failReads?: boolean
  readonly hostPaths?: boolean
  readonly nonErrorReads?: boolean
}

interface Harness {
  ctx: Context
  adapter: ScriptedAdapter
  tool: ToolDefinition
  addImage: (bytes: Uint8Array) => Promise<ImageAttachmentRef>
  dispose: () => Promise<void>
}

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const {
    config = {}, entries = [], withStore = true, withDefaults = true, failReads = false, hostPaths = true,
    nonErrorReads = false,
  } = options
  const ctx = new Context()
  const adapter = new ScriptedAdapter(entries)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  ctx.llm.registerAdapter(['aux', 'aux2'], adapter)
  if (withDefaults) {
    await ctx.plugin(AgentDefaultModelConfig, { provider: 'aux', model: 'aux-model' })
  }
  const root = await mkdtemp(join(tmpdir(), 'image-auxiliary-'))
  if (withStore) {
    await ctx.plugin(FakeAttachmentStore, { root, failReads, hostPaths, nonErrorReads })
  }
  await ctx.plugin(Object.assign(async (inner: Context) => {
    imageAuxiliary.apply(inner, config)
  }, { inject: imageAuxiliary.inject }))
  const tool = ctx.tools.get('analyze_image')
  if (tool === undefined) throw new Error('analyze_image was not registered')
  return {
    ctx,
    adapter,
    tool,
    addImage: bytes => (ctx.get('attachments') as FakeAttachmentStore).addImage(bytes),
    dispose: () => rm(root, { recursive: true, force: true }),
  }
}

function execOf(signal: AbortSignal): ToolRunContext {
  return {
    callId: brandString<ToolCallId>('call-1'),
    rootCallId: brandString<ToolCallId>('call-1'),
    name: 'analyze_image',
    arguments: {},
    signal,
    token: Symbol('execution'),
    deferContext: () => {},
    concludeTurn: () => {},
  } as unknown as ToolRunContext
}

function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

let active: Harness | undefined

afterEach(async () => {
  await active?.dispose()
  active = undefined
})

describe('image-auxiliary plugin', () => {
  it('returns the auxiliary model description for a stored image', async () => {
    const ref = pngBytes(8, 5)
    const harnessResult = active = await harness({ entries: [textResponse('A red square on white.')] })
    const image = await harnessResult.addImage(ref)
    const result = await harnessResult.tool.execute(
      { attachmentId: String(image.attachmentId), question: 'What is in this image?' },
      execOf(new AbortController().signal),
    )
    expect(result).toBe('A red square on white.')
    const request = harnessResult.adapter.requests[0]
    expect(request?.provider).toBe('aux')
    expect(request?.model).toBe('aux-model')
    expect(request?.maxTokens).toBe(imageAuxiliary.AUXILIARY_MAX_OUTPUT_TOKENS)
    expect(request?.purpose).toBe('image-auxiliary')
    expect(request?.system).toBe(imageAuxiliary.AUXILIARY_VISION_SYSTEM_PROMPT)
    const content = request?.messages[0]?.content
    expect(content).toEqual([
      { type: 'text', text: 'What is in this image?' },
      { type: 'image', attachment: image },
    ])
  })

  it('asks for a full description when the call names no question', async () => {
    const harnessResult = active = await harness({ entries: [textResponse('A chart.')] })
    const image = await harnessResult.addImage(pngBytes(2, 3))
    const result = await harnessResult.tool.execute(
      { attachmentId: String(image.attachmentId) },
      execOf(new AbortController().signal),
    )
    expect(result).toBe('A chart.')
    expect(harnessResult.adapter.requests[0]?.messages[0]?.content[0]).toEqual({
      type: 'text',
      text: imageAuxiliary.DEFAULT_ANALYSIS_QUESTION,
    })
  })

  it('uses the configured auxiliary route over the main selection', async () => {
    const harnessResult = active = await harness({
      config: { provider: 'aux2', model: 'aux-model-2' },
      entries: [textResponse('ok')],
    })
    const image = await harnessResult.addImage(pngBytes(2, 3))
    await harnessResult.tool.execute(
      { attachmentId: String(image.attachmentId) },
      execOf(new AbortController().signal),
    )
    expect(harnessResult.adapter.requests[0]?.provider).toBe('aux2')
    expect(harnessResult.adapter.requests[0]?.model).toBe('aux-model-2')
  })

  it('returns timeout text and keeps the call bounded by the configured deadline', async () => {
    const harnessResult = active = await harness({
      config: { timeoutMs: 50 },
      entries: [],
    })
    const image = await harnessResult.addImage(pngBytes(2, 3))
    const result = await harnessResult.tool.execute(
      { attachmentId: String(image.attachmentId) },
      execOf(new AbortController().signal),
    )
    expect(result).toContain('timed out after 50 ms')
    expect(result).toContain('The main conversation is unaffected')
  })

  it('returns failure text when the auxiliary provider errors', async () => {
    const harnessResult = active = await harness({ entries: [new Error('provider exploded')] })
    const image = await harnessResult.addImage(pngBytes(2, 3))
    const result = await harnessResult.tool.execute(
      { attachmentId: String(image.attachmentId) },
      execOf(new AbortController().signal),
    )
    expect(result).toContain('analyze_image failed')
    expect(result).toContain('provider exploded')
  })

  it.each([
    ['max-tokens finish', [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'partial' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'partial' } },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ] as StreamChunk[], 'output-token ceiling'],
    ['tool-calls finish', [
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ] as StreamChunk[], 'tried to call tools'],
    ['error finish', [
      { type: 'finish', reason: { kind: 'error', failure: { message: 'upstream 500', code: 'SERVER' } } },
    ] as StreamChunk[], 'upstream 500'],
    ['aborted finish', [
      { type: 'finish', reason: { kind: 'aborted', failure: { message: 'stream dropped', code: 'TRANSPORT' } } },
    ] as StreamChunk[], 'stream dropped'],
    ['empty stop', [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ] as StreamChunk[], 'returned no description'],
    ['reasoning-only stop', [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'thinking' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'thinking' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ] as StreamChunk[], 'returned no description'],
  ])('reports a %s as failure text', async (_name, entry, expected) => {
    const harnessResult = active = await harness({ entries: [entry] })
    const image = await harnessResult.addImage(pngBytes(2, 3))
    const result = await harnessResult.tool.execute(
      { attachmentId: String(image.attachmentId) },
      execOf(new AbortController().signal),
    )
    expect(result).toContain('analyze_image failed')
    expect(result).toContain(expected)
  })

  it('reports a missing stored object as failure text', async () => {
    const harnessResult = active = await harness({})
    const result = await harnessResult.tool.execute(
      { attachmentId: `sha256:${'c'.repeat(64)}` },
      execOf(new AbortController().signal),
    )
    expect(result).toContain('no stored image object exists')
  })

  it('reports an object whose bytes do not match the attachment id as failure text', async () => {
    const harnessResult = active = await harness({})
    const store = harnessResult.ctx.get('attachments') as FakeAttachmentStore
    const misnamed = await store.addMisnamedImage(pngBytes(2, 3), 'f'.repeat(64))
    const result = await harnessResult.tool.execute(
      { attachmentId: misnamed },
      execOf(new AbortController().signal),
    )
    expect(result).toContain('failed its integrity check')
  })

  it('reports a failed object read as failure text', async () => {
    const harnessResult = active = await harness({})
    const store = harnessResult.ctx.get('attachments') as FakeAttachmentStore
    const directory = await store.addDirectory('a'.repeat(10) + 'f'.repeat(54))
    const result = await harnessResult.tool.execute(
      { attachmentId: directory },
      execOf(new AbortController().signal),
    )
    expect(result).toContain('analyze_image failed')
  })

  it('reports a backend without host file paths as failure text', async () => {
    const harnessResult = active = await harness({ hostPaths: false })
    const result = await harnessResult.tool.execute(
      { attachmentId: `sha256:${'c'.repeat(64)}` },
      execOf(new AbortController().signal),
    )
    expect(result).toContain('does not expose host file paths')
  })

  it('reports a store that refuses the rebuilt reference as failure text', async () => {
    const harnessResult = active = await harness({ failReads: true, entries: [textResponse('never')] })
    const image = await harnessResult.addImage(pngBytes(2, 3))
    const result = await harnessResult.tool.execute(
      { attachmentId: String(image.attachmentId) },
      execOf(new AbortController().signal),
    )
    expect(result).toContain('store refused the rebuilt reference')
  })

  it('renders a non-Error store failure as failure text', async () => {
    const harnessResult = active = await harness({ nonErrorReads: true, entries: [textResponse('never')] })
    const image = await harnessResult.addImage(pngBytes(2, 3))
    const result = await harnessResult.tool.execute(
      { attachmentId: String(image.attachmentId) },
      execOf(new AbortController().signal),
    )
    expect(result).toContain('store failure surfaced as a bare string')
  })

  it('renders results as text content and opts into concurrent dispatch', async () => {
    const harnessResult = active = await harness({})
    const args = { attachmentId: `sha256:${'1'.repeat(64)}` }
    expect(harnessResult.tool.output.render(args, 'described')).toEqual([{ type: 'text', text: 'described' }])
    expect(harnessResult.tool.isConcurrencySafe?.(args)).toBe(true)
    // Invalid arguments are exclusive: the classifier refuses rather than opts in.
    expect(harnessResult.tool.isConcurrencySafe?.({ question: 7 })).toBe(false)
  })

  it('admits a local image file by path and returns the auxiliary description', async () => {
    const harnessResult = active = await harness({ entries: [textResponse('Blue rectangle.')] })
    const dir = await mkdtemp(join(tmpdir(), 'image-auxiliary-path-'))
    try {
      const imagePath = join(dir, 'rendered.png')
      await writeFile(imagePath, pngBytes(8, 5))
      const result = await harnessResult.tool.execute(
        { path: imagePath, question: 'What is in this image?' },
        execOf(new AbortController().signal),
      )
      expect(result).toBe('Blue rectangle.')
      const content = harnessResult.adapter.requests[0]?.messages[0]?.content
      expect(content?.[0]).toEqual({ type: 'text', text: 'What is in this image?' })
      expect(content?.[1]?.type).toBe('image')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports a missing local image file as failure text', async () => {
    const harnessResult = active = await harness({})
    const result = await harnessResult.tool.execute(
      { path: join(tmpdir(), 'image-auxiliary-absent', 'missing.png') },
      execOf(new AbortController().signal),
    )
    expect(result).toContain('no image file exists at')
    expect(harnessResult.adapter.requests).toHaveLength(0)
  })

  it('rejects neither-provided and both-provided argument shapes with the same text', async () => {
    const harnessResult = active = await harness({})
    const both = await harnessResult.tool.execute(
      { attachmentId: `sha256:${'2'.repeat(64)}`, path: join(tmpdir(), 'x.png') },
      execOf(new AbortController().signal),
    )
    const neither = await harnessResult.tool.execute(
      { question: 'what' },
      execOf(new AbortController().signal),
    )
    for (const result of [both, neither]) {
      expect(result).toContain('provide exactly one of attachmentId')
    }
    expect(harnessResult.adapter.requests).toHaveLength(0)
  })

  it('reports an ill-formed attachment id as failure text', async () => {
    const harnessResult = active = await harness({})
    const result = await harnessResult.tool.execute(
      { attachmentId: 'not-an-id' },
      execOf(new AbortController().signal),
    )
    expect(result).toContain('not a durable image reference')
    expect(harnessResult.adapter.requests).toHaveLength(0)
  })

  it('reports an empty attachment id as failure text', async () => {
    const harnessResult = active = await harness({})
    const result = await harnessResult.tool.execute(
      { attachmentId: '' },
      execOf(new AbortController().signal),
    )
    expect(result).toContain('not a durable image reference')
    expect(harnessResult.adapter.requests).toHaveLength(0)
  })

  it('lets the tool schema reject malformed arguments before the body runs', async () => {
    const harnessResult = active = await harness({})
    await expect(harnessResult.tool.execute('analyze_image', execOf(new AbortController().signal)))
      .rejects.toThrow(/invalid arguments/)
    await expect(harnessResult.tool.execute({}, execOf(new AbortController().signal)))
      .resolves.toContain('provide exactly one of attachmentId')
    await expect(harnessResult.tool.execute(
      { attachmentId: `sha256:${'d'.repeat(64)}`, question: 7 },
      execOf(new AbortController().signal),
    )).rejects.toThrow(/"question" must be a string/)
    expect(harnessResult.adapter.requests).toHaveLength(0)
  })

  it('reports a caller cancellation as cancellation text', async () => {
    const harnessResult = active = await harness({ entries: [textResponse('never')] })
    const image = await harnessResult.addImage(pngBytes(2, 3))
    const controller = new AbortController()
    controller.abort('caller cancelled')
    const result = await harnessResult.tool.execute(
      { attachmentId: String(image.attachmentId) },
      execOf(controller.signal),
    )
    expect(result).toContain('was cancelled')
  })

  it('reports a missing attachment service as failure text', async () => {
    const harnessResult = active = await harness({ withStore: false, entries: [textResponse('never')] })
    const result = await harnessResult.tool.execute(
      { attachmentId: `sha256:${'e'.repeat(64)}` },
      execOf(new AbortController().signal),
    )
    expect(result).toContain('no attachment service is mounted')
  })

  it('reports an absent main model selection as failure text', async () => {
    const harnessResult = active = await harness({ withDefaults: false, entries: [textResponse('never')] })
    const image = await harnessResult.addImage(pngBytes(2, 3))
    const result = await harnessResult.tool.execute(
      { attachmentId: String(image.attachmentId) },
      execOf(new AbortController().signal),
    )
    expect(result).toContain('no auxiliary vision route is available')
  })

  it('registers no tool when the master switch is off', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(Object.assign(async (inner: Context) => {
      imageAuxiliary.apply(inner, { enabled: false })
    }, { inject: imageAuxiliary.inject }))
    expect(ctx.tools.get('analyze_image')).toBeUndefined()
  })

  it('rejects an unpaired route override and an out-of-range timeout at apply time', () => {
    expect(() => { imageAuxiliary.apply(new Context(), { provider: 'aux' }) })
      .toThrow('image-auxiliary: provider and model must be configured together')
    expect(() => { imageAuxiliary.apply(new Context(), { model: 'm' }) })
      .toThrow('image-auxiliary: provider and model must be configured together')
    expect(() => { imageAuxiliary.apply(new Context(), { provider: '', model: 'm' }) })
      .toThrow('image-auxiliary: provider must be a non-empty string')
    expect(() => { imageAuxiliary.apply(new Context(), { provider: 'p', model: '' }) })
      .toThrow('image-auxiliary: model must be a non-empty string')
    expect(() => { imageAuxiliary.apply(new Context(), { timeoutMs: 0 }) })
      .toThrow('image-auxiliary: timeoutMs must be a positive integer')
    expect(() => { imageAuxiliary.apply(new Context(), { timeoutMs: Number.MAX_SAFE_INTEGER }) })
      .toThrow('image-auxiliary: timeoutMs must be a positive integer')
  })
})
