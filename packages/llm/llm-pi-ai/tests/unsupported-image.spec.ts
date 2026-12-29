import { afterEach, describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { DEFAULT_UNSUPPORTED_IMAGE_MODE, resolveProfiles } from '../src/config.ts'
import {
  ANALYZE_IMAGE_TOOL_NAME,
  projectUnsupportedImages,
  unsupportedImagePlaceholderText,
} from '../src/unsupported-image.ts'
import { memoryAuth } from './auth-double.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

afterEach(async () => {
  await closeMockServers()
})

function refOf(id: string): ImageAttachmentRef {
  return {
    attachmentId: brandString<AttachmentId>(id),
    mediaType: 'image/png',
    bytes: 1,
    width: 1,
    height: 1,
  }
}

const FIRST_REF = refOf(`sha256:${'a'.repeat(64)}`)
const SECOND_REF = refOf(`sha256:${'b'.repeat(64)}`)

function imageMessage(ref: ImageAttachmentRef, text: string): RequestMessage {
  return createUserMessage({
    content: [
      { type: 'text', text },
      { type: 'image', attachment: ref },
    ],
    source: { kind: 'user' },
  })
}

/** Direct adapter over the real profile resolver, with a fixed key per call. */
function adapterOf(providers: Record<string, PiAiProviderProfile>): PiAiAdapter {
  return new PiAiAdapter({
    profiles: () => resolveProfiles(providers),
    resolveApiKey: () => Promise.resolve('test-key'),
    auth: memoryAuth(),
  })
}

async function drain(adapter: PiAiAdapter, options: Parameters<PiAiAdapter['stream']>[0]): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

describe('unsupported image placeholder projection', () => {
  it('returns a text-only request list unchanged by identity', () => {
    const messages: RequestMessage[] = [
      createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }),
    ]
    expect(projectUnsupportedImages(messages)).toBe(messages)
  })

  it('replaces every image occurrence with a numbered tool placeholder, keeping text and order', () => {
    const messages: RequestMessage[] = [
      imageMessage(FIRST_REF, 'look at this'),
      createUserMessage({ content: [{ type: 'text', text: 'and this one' }], source: { kind: 'user' } }),
      imageMessage(SECOND_REF, 'and this'),
      imageMessage(FIRST_REF, 'same image again'),
    ]
    const projected = projectUnsupportedImages(messages)
    expect(projected).not.toBe(messages)
    expect(projected).toHaveLength(4)
    expect(projected[1]).toBe(messages[1])
    expect(projected[0]?.content).toEqual([
      { type: 'text', text: 'look at this' },
      { type: 'text', text: unsupportedImagePlaceholderText(1, FIRST_REF) },
    ])
    expect(projected[2]?.content).toEqual([
      { type: 'text', text: 'and this' },
      { type: 'text', text: unsupportedImagePlaceholderText(2, SECOND_REF) },
    ])
    expect(projected[3]?.content).toEqual([
      { type: 'text', text: 'same image again' },
      { type: 'text', text: unsupportedImagePlaceholderText(3, FIRST_REF) },
    ])
  })

  it('names the analyze_image tool and the exact attachment id in the placeholder', () => {
    const text = unsupportedImagePlaceholderText(1, FIRST_REF)
    expect(text).toContain(ANALYZE_IMAGE_TOOL_NAME)
    expect(text).toContain(String(FIRST_REF.attachmentId))
    expect(text).toContain('#1')
    expect(text).toContain('attachmentId=')
    expect(text).toContain('不支持视觉输入')
  })

  it('marks an occurrence without a durable reference as impossible to analyze later', () => {
    const text = unsupportedImagePlaceholderText(2, refOf(''))
    expect(text).toContain('#2')
    expect(text).toContain('无法事后分析')
    expect(text).not.toContain(ANALYZE_IMAGE_TOOL_NAME)
  })

  it('projects images by default; only an explicit error mode refuses', () => {
    expect(DEFAULT_UNSUPPORTED_IMAGE_MODE).toBe('placeholder')
    expect(resolveProfiles({ openai: {} }).get('openai')?.unsupportedImageMode).toBe('placeholder')
    expect(resolveProfiles({ openai: { unsupportedImageMode: 'error' } }).get('openai')?.unsupportedImageMode)
      .toBe('error')
    expect(() => resolveProfiles({ openai: { unsupportedImageMode: 'describe' as never } }))
      .toThrow(/unsupportedImageMode must be "error" or "placeholder"/)
  })

  it('advertises the placeholder fallback by default and drops it only for an explicit error mode', async () => {
    const placeholder = adapterOf({
      'text-only': {
        api: 'openai-completions',
        baseURL: 'https://api.example.com/v1',
        models: [{ id: 'text-model', input: ['text'] }],
      },
    })
    expect(await placeholder.resolveModel('text-only', 'text-model'))
      .toMatchObject({ inputModalities: ['text'], imageFallback: 'placeholder' })
    expect(await placeholder.listModels('text-only'))
      .toEqual([{ provider: 'text-only', id: 'text-model', name: 'text-model', inputModalities: ['text'], imageFallback: 'placeholder' }])
    const refusing = adapterOf({
      'text-only': {
        api: 'openai-completions',
        baseURL: 'https://api.example.com/v1',
        unsupportedImageMode: 'error',
        models: [{ id: 'text-model', input: ['text'] }],
      },
    })
    expect(await refusing.resolveModel('text-only', 'text-model')).not.toHaveProperty('imageFallback')
  })
})

describe('unsupported image modes in the stream path', () => {
  it('rejects an image-carrying request for a text-only model only under an explicit error mode', async () => {
    const server = await mockServer([{ events: textEvents }])
    const adapter = adapterOf({
      'text-only': {
        api: 'openai-completions',
        baseURL: server.url,
        unsupportedImageMode: 'error',
        models: [{ id: 'text-model', input: ['text'] }],
      },
    })
    await expect(drain(adapter, {
      provider: 'text-only',
      model: 'text-model',
      messages: [imageMessage(FIRST_REF, 'look at this')],
    })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CONTENT',
      message: 'pi-ai model "text-model" does not support image input',
    })
    expect(server.requests).toHaveLength(0)
  })

  it('projects placeholder text for an unconfigured text-only route, the default mode', async () => {
    const server = await mockServer([{ events: textEvents }])
    const adapter = adapterOf({
      'text-only': {
        api: 'openai-completions',
        baseURL: server.url,
        models: [{ id: 'text-model', input: ['text'] }],
      },
    })
    const chunks = await drain(adapter, {
      provider: 'text-only',
      model: 'text-model',
      messages: [imageMessage(FIRST_REF, 'look at this')],
    })
    expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'hello')).toBe(true)
    expect(server.requests).toHaveLength(1)
    const sent = server.requests[0] as { messages: { content: { type: string; text: string }[] }[] }
    expect(JSON.stringify(sent)).not.toContain('image_url')
    expect(sent.messages[0]?.content).toEqual([
      { type: 'text', text: 'look at this' },
      { type: 'text', text: unsupportedImagePlaceholderText(1, FIRST_REF) },
    ])
  })

  it('streams a mixed text and image request as placeholder text under placeholder mode', async () => {
    const server = await mockServer([{ events: textEvents }])
    const adapter = adapterOf({
      'text-only': {
        api: 'openai-completions',
        baseURL: server.url,
        unsupportedImageMode: 'placeholder',
        models: [{ id: 'text-model', input: ['text'] }],
      },
    })
    const chunks = await drain(adapter, {
      provider: 'text-only',
      model: 'text-model',
      messages: [
        imageMessage(FIRST_REF, 'look at this'),
        imageMessage(SECOND_REF, 'and this'),
      ],
    })
    expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'hello')).toBe(true)
    expect(server.requests).toHaveLength(1)
    const sent = server.requests[0] as { messages: { content: { type: string; text: string }[] }[] }
    expect(JSON.stringify(sent)).not.toContain('image_url')
    expect(sent.messages).toHaveLength(2)
    expect(sent.messages[0]?.content).toEqual([
      { type: 'text', text: 'look at this' },
      { type: 'text', text: unsupportedImagePlaceholderText(1, FIRST_REF) },
    ])
    expect(sent.messages[1]?.content).toEqual([
      { type: 'text', text: 'and this' },
      { type: 'text', text: unsupportedImagePlaceholderText(2, SECOND_REF) },
    ])
  })

  it('streams a text-only request for a text-only model unchanged under the error mode', async () => {
    const server = await mockServer([{ events: textEvents }])
    const adapter = adapterOf({
      'text-only': {
        api: 'openai-completions',
        baseURL: server.url,
        models: [{ id: 'text-model', input: ['text'] }],
      },
    })
    const chunks = await drain(adapter, {
      provider: 'text-only',
      model: 'text-model',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'plain text' }], source: { kind: 'user' } })],
    })
    expect(chunks.some(chunk => chunk.type === 'finish')).toBe(true)
    expect(JSON.stringify(server.requests[0])).toContain('plain text')
  })
})
