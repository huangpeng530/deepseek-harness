import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Fiber, Volatile } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import * as rateLimit from '../src/index.ts'

/** One adapter call the test drives by hand: started the moment the gate let it through. */
interface ControlledCall {
  readonly options: GenerateOptions
  readonly startedAt: number
  readonly push: (chunk: StreamChunk) => void
  readonly close: () => void
}

/** A push-backed async iterable, so a test decides when a stream settles. */
function streamControl(): { iterate: AsyncIterable<StreamChunk>; push: (chunk: StreamChunk) => void; close: () => void } {
  const pending: StreamChunk[] = []
  let notify: (() => void) | undefined
  let done = false
  const wake = (): void => {
    const listener = notify
    notify = undefined
    listener?.()
  }
  const iterate = (async function* () {
    while (true) {
      if (pending.length > 0) {
        yield pending.shift()!
        continue
      }
      if (done) return
      await new Promise<void>((resolve) => { notify = resolve })
    }
  })()
  return {
    iterate,
    push: (chunk) => { pending.push(chunk); wake() },
    close: () => { done = true; wake() },
  }
}

/** Records every call the gate admits, with its start time and concurrency facts. */
class ControlledAdapter extends LlmAdapter {
  readonly calls: ControlledCall[] = []
  private inflight = 0

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const control = streamControl()
    this.calls.push({ options, startedAt: Date.now(), push: control.push, close: control.close })
    this.inflight += 1
    this.peakInflight = Math.max(this.peakInflight, this.inflight)
    try {
      yield* control.iterate
    } finally {
      this.inflight -= 1
    }
  }

  peakInflight = 0
}

/** Live-config stubs: the plugin reads through `.get()`, so plain closures stand in for volatile refs. */
function liveConfig(values: {
  enabled?: boolean
  maxConcurrentRequests?: number
  minIntervalMs?: number
}): { config: rateLimit.Config; set: (patch: Partial<typeof values>) => void } {
  const state = { enabled: false, maxConcurrentRequests: 2, minIntervalMs: 0, ...values }
  const ref = <T>(read: () => T): Volatile<T> => ({ get: read }) as Volatile<T>
  return {
    config: {
      enabled: ref(() => state.enabled),
      maxConcurrentRequests: ref(() => state.maxConcurrentRequests),
      minIntervalMs: ref(() => state.minIntervalMs),
    },
    set: (patch) => { Object.assign(state, patch) },
  }
}

async function harness(config: rateLimit.Config): Promise<{ ctx: Context; pluginFiber: Fiber }> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  const pluginFiber = ctx.plugin(Object.assign(async (inner: Context) => {
    await rateLimit.apply(inner, config)
  }, { inject: [...rateLimit.inject] }))
  await pluginFiber
  return { ctx, pluginFiber }
}

function request(signal?: AbortSignal): GenerateOptions {
  return {
    provider: 'mock',
    model: 'mock',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
    ...(signal === undefined ? {} : { signal }),
  }
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

/** Let pending microtasks (gate grants, generator resumes) settle. */
function settle(): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, 5) })
}

let context: Context | undefined

afterEach(async () => {
  vi.useRealTimers()
  await context?.fiber.dispose()
  context = undefined
})

describe('llm-rate-limit', () => {
  it('blocks a request past the concurrency cap and admits it when a stream settles', async () => {
    const { config } = liveConfig({ enabled: true, maxConcurrentRequests: 1 })
    ;({ ctx: context } = await harness(config))
    const adapter = new ControlledAdapter()
    context.llm.registerAdapter(['mock'], adapter)

    const first = collect(context.llm.stream(request()))
    const second = collect(context.llm.stream(request()))
    await settle()
    // The cap holds one in flight; the second waits without holding a call.
    expect(adapter.calls).toHaveLength(1)
    expect(adapter.peakInflight).toBe(1)

    adapter.calls[0]!.close()
    await first
    await settle()
    // The freed slot admits exactly one queued caller.
    expect(adapter.calls).toHaveLength(2)
    expect(adapter.peakInflight).toBe(1)
    adapter.calls[1]!.close()
    expect(await second).toEqual([])
  })

  it('keeps concurrent calls under the cap while slots free up one by one', async () => {
    const { config } = liveConfig({ enabled: true, maxConcurrentRequests: 2 })
    ;({ ctx: context } = await harness(config))
    const adapter = new ControlledAdapter()
    context.llm.registerAdapter(['mock'], adapter)

    const streams = [collect(context.llm.stream(request())), collect(context.llm.stream(request())), collect(context.llm.stream(request()))]
    await settle()
    expect(adapter.calls).toHaveLength(2)
    expect(adapter.peakInflight).toBe(2)

    adapter.calls[0]!.close()
    await streams[0]
    await settle()
    expect(adapter.calls).toHaveLength(3)
    expect(adapter.peakInflight).toBe(2)
    adapter.calls[1]!.close()
    adapter.calls[2]!.close()
    await Promise.all(streams.slice(1))
  })

  it('queues starts behind the minimum interval and spaces them by it', async () => {
    const { config } = liveConfig({ enabled: true, maxConcurrentRequests: 4, minIntervalMs: 60 })
    ;({ ctx: context } = await harness(config))
    const adapter = new ControlledAdapter()
    context.llm.registerAdapter(['mock'], adapter)

    const streams = [
      collect(context.llm.stream(request())),
      collect(context.llm.stream(request())),
      collect(context.llm.stream(request())),
    ]
    await settle()
    // The first start is immediate; the queue holds the rest behind it.
    expect(adapter.calls).toHaveLength(1)
    await settle()
    expect(adapter.calls).toHaveLength(1)
    // Each subsequent start waits for the interval the previous start reserved.
    await vi.waitFor(() => { expect(adapter.calls).toHaveLength(2) })
    await vi.waitFor(() => { expect(adapter.calls).toHaveLength(3) })
    const starts = adapter.calls.map(call => call.startedAt)
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(45)
    expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(45)
    for (const call of adapter.calls) call.close()
    await Promise.all(streams)
  })

  it('lets an aborted queued request yield its place immediately', async () => {
    const { config } = liveConfig({ enabled: true, maxConcurrentRequests: 1 })
    ;({ ctx: context } = await harness(config))
    const adapter = new ControlledAdapter()
    context.llm.registerAdapter(['mock'], adapter)

    const first = collect(context.llm.stream(request()))
    await settle()
    expect(adapter.calls).toHaveLength(1)

    const abort = new AbortController()
    const second = collect(context.llm.stream(request(abort.signal)))
    const third = collect(context.llm.stream(request()))
    await settle()
    expect(adapter.calls).toHaveLength(1)

    // The abort wins while the first call still holds the slot: the queued
    // stream settles at once with the protocol's aborted outcome, and the
    // waiter behind it neither starts nor jumps the queue.
    abort.abort()
    const chunks = await second
    expect(chunks).toEqual([{ type: 'finish', reason: { kind: 'aborted', failure: { message: 'llm-rate-limit: request aborted while waiting for a rate-limit slot', code: 'ABORTED' } } }])
    expect(adapter.calls).toHaveLength(1)

    adapter.calls[0]!.close()
    await first
    await settle()
    // The surviving queued caller proceeds in order.
    expect(adapter.calls).toHaveLength(2)
    adapter.calls[1]!.close()
    await third
  })

  it('passes requests straight through while disabled', async () => {
    const { config } = liveConfig({ enabled: false, maxConcurrentRequests: 1, minIntervalMs: 50 })
    ;({ ctx: context } = await harness(config))
    const adapter = new ControlledAdapter()
    context.llm.registerAdapter(['mock'], adapter)

    const streams = [collect(context.llm.stream(request())), collect(context.llm.stream(request())), collect(context.llm.stream(request()))]
    await settle()
    // No queue and no spacing: every call reaches the adapter at once.
    expect(adapter.calls).toHaveLength(3)
    expect(adapter.peakInflight).toBe(3)
    for (const call of adapter.calls) call.close()
    await Promise.all(streams)
  })

  it('applies live config edits through the volatile-update pump', async () => {
    const { config, set } = liveConfig({ enabled: true, maxConcurrentRequests: 1 })
    ;({ ctx: context } = await harness(config))
    const adapter = new ControlledAdapter()
    context.llm.registerAdapter(['mock'], adapter)

    const first = collect(context.llm.stream(request()))
    const second = collect(context.llm.stream(request()))
    await settle()
    expect(adapter.calls).toHaveLength(1)

    // Raising the cap live admits the queued caller without waiting for the
    // in-flight stream to settle.
    set({ maxConcurrentRequests: 2 })
    context.emit('loader/volatile-update', [])
    await settle()
    expect(adapter.calls).toHaveLength(2)
    expect(adapter.peakInflight).toBe(2)

    adapter.calls[0]!.close()
    adapter.calls[1]!.close()
    await Promise.all([first, second])
  })

  it('switching off live drains the queue as a passthrough', async () => {
    const { config, set } = liveConfig({ enabled: true, maxConcurrentRequests: 1 })
    ;({ ctx: context } = await harness(config))
    const adapter = new ControlledAdapter()
    context.llm.registerAdapter(['mock'], adapter)

    const first = collect(context.llm.stream(request()))
    const second = collect(context.llm.stream(request()))
    await settle()
    expect(adapter.calls).toHaveLength(1)

    set({ enabled: false })
    context.emit('loader/volatile-update', [])
    await settle()
    // The queued caller starts although the first stream still runs.
    expect(adapter.calls).toHaveLength(2)

    adapter.calls[0]!.close()
    adapter.calls[1]!.close()
    await Promise.all([first, second])
  })

  it('rejects queued callers and drains in-flight streams on disposal', async () => {
    const { config } = liveConfig({ enabled: true, maxConcurrentRequests: 1 })
    const { ctx, pluginFiber } = await harness(config)
    const adapter = new ControlledAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)

    const first = collect(ctx.llm.stream(request()))
    const second = collect(ctx.llm.stream(request()))
    await settle()
    expect(adapter.calls).toHaveLength(1)

    // Disposal completes even though the first stream is still open: queued
    // callers settle aborted, in-flight occupancy drains with the tracker.
    await pluginFiber.dispose()
    const chunks = await second
    expect(chunks).toEqual([{ type: 'finish', reason: { kind: 'aborted', failure: { message: 'llm-rate-limit: the rate limiter was disposed while the request waited', code: 'ABORTED' } } }])

    adapter.calls[0]!.close()
    await first
    await ctx.fiber.dispose()
    context = ctx
  })

  it('treats an already-aborted request signal as an immediate aborted stream', async () => {
    const { config } = liveConfig({ enabled: true, maxConcurrentRequests: 1 })
    ;({ ctx: context } = await harness(config))
    const adapter = new ControlledAdapter()
    context.llm.registerAdapter(['mock'], adapter)

    const abort = new AbortController()
    abort.abort()
    const chunks = await collect(context.llm.stream(request(abort.signal)))
    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
    expect(adapter.calls).toHaveLength(0)
  })

  it('sanitizes out-of-range live values into the documented bounds', () => {
    // Bounds are part of the documented contract, so they hold for any raw read.
    expect(rateLimit.sanitizeLimits({ enabled: true, maxConcurrentRequests: 0, minIntervalMs: -5 })).toEqual({
      enabled: true, maxConcurrentRequests: 1, minIntervalMs: 0,
    })
    expect(rateLimit.sanitizeLimits({ enabled: true, maxConcurrentRequests: 99, minIntervalMs: 120_000 })).toEqual({
      enabled: true, maxConcurrentRequests: 8, minIntervalMs: 60_000,
    })
  })
})
