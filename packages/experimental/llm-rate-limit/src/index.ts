/**
 * Host-side access-rate control for every streaming model call, riding the
 * LLM runtime's `llm/stream` waterfall — the single seam every model request
 * (agent-loop steps, retries, compaction, auxiliary calls) crosses before an
 * adapter is dispatched.
 *
 * Two independently configurable limits, both opt-in through the entry's
 * `enabled` switch (default off, which is a zero-overhead passthrough):
 *
 * 1. `maxConcurrentRequests` — how many model calls may be in flight at once.
 *    Extra calls queue FIFO and start as earlier streams settle.
 * 2. `minIntervalMs` — the minimum spacing between two request starts. When
 *    positive, starts are scheduled at the earliest time no earlier request
 *    has reserved; a queued call waits for its reserved slot.
 *
 * A queued call keeps its place until its request signal aborts — an aborted
 * waiter leaves the queue immediately, so a cancelled turn never holds the
 * gate open — or until the plugin is disposed, which rejects every queued
 * caller and drains the in-flight streams before the fiber settles.
 *
 * Limits are live configuration: every field is a volatile schema field, so a
 * settings edit commits into the running fiber and the gate reads the new
 * value on its next pump without a remount.
 *
 * @module @deepseek-ai/dsh-llm-rate-limit
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
// Type-only: the `loader/volatile-update` event the live-config pump rides.
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

export const name = 'llm-rate-limit'
export const inject: readonly string[] = []

/** Runtime configuration; every field is live (volatile) and switchable. */
export interface Config {
  /** Master switch (default false). Off is a direct passthrough. */
  enabled: Volatile<boolean>
  /** Simultaneous LLM requests in flight (1–8, default 2). */
  maxConcurrentRequests: Volatile<number>
  /** Minimum spacing between two request starts in ms (0–60000, default 0 = unbounded). */
  minIntervalMs: Volatile<number>
}

/** Runtime schema for {@link Config}. */
export const Config = z.object({
  enabled: z.boolean().default(false).volatile()
    .description('Master switch for LLM access-rate limiting.'),
  maxConcurrentRequests: z.number().step(1).min(1).max(8).default(2).volatile()
    .description('Upper bound on model requests in flight at once.'),
  minIntervalMs: z.number().step(1).min(0).max(60_000).default(0).volatile()
    .description('Minimum interval in milliseconds between two request starts; 0 disables the spacing.'),
}) as unknown as z<Config>

/** The limits one pump pass reads. */
interface Limits {
  readonly enabled: boolean
  readonly maxConcurrentRequests: number
  readonly minIntervalMs: number
}

/**
 * Read one config field that may arrive as a live volatile ref, a plain
 * value, or not at all (a direct `apply()` caller), so the gate never
 * assumes the Loader's config shape.
 */
function readField<T>(field: Volatile<T | undefined> | T | undefined): T | undefined {
  if (field === undefined) return undefined
  if (typeof field === 'object' && field !== null
    && 'get' in field && typeof (field as Volatile<T | undefined>).get === 'function') {
    return (field as Volatile<T | undefined>)?.get() as unknown as T | undefined
  }
  return field as T | undefined
}

/**
 * Clamp raw field reads into the documented bounds, so a hand-edited profile
 * can never wedge the gate with a zero cap or a negative interval.
 */
export function sanitizeLimits(raw: {
  enabled?: boolean | undefined
  maxConcurrentRequests?: number | undefined
  minIntervalMs?: number | undefined
}): Limits {
  return {
    enabled: raw.enabled === true,
    maxConcurrentRequests: Math.min(Math.max(Math.floor(raw.maxConcurrentRequests ?? 2), 1), 8),
    minIntervalMs: Math.min(Math.max(Math.floor(raw.minIntervalMs ?? 0), 0), 60_000),
  }
}

/** One queued caller waiting for its turn. */
interface Waiter {
  readonly signal: AbortSignal | undefined
  readonly resolve: (release: () => void) => void
  readonly reject: (error: unknown) => void
  onAbort: () => void
}

/** The terminal failure a queued caller settles with when it never starts. */
function gateFailure(message: string): Error & { readonly code: 'ABORTED' } {
  return Object.assign(new Error(message), { code: 'ABORTED' as const })
}

/**
 * The FIFO gate behind both limits. Concurrency slots and start-time
 * reservations are granted only to the queue head, so ordering is stable;
 * every grant re-reads the live limits, so an edit applies from the next
 * grant on.
 */
class RateLimitGate {
  /** Calls currently in flight (slot held, stream not yet settled). */
  private active = 0
  /** Earliest time the next granted call may start; a grant reserves `interval` beyond it. */
  private nextStartAt = 0
  private pumpTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private readonly queue: Waiter[] = []

  constructor(private readonly limits: () => Limits) {}

  /**
   * Reserve one start: waits for a concurrency slot and the interval, then
   * answers with the idempotent release that ends the call's occupancy.
   * Rejects when the request signal aborts while queued (the caller's slot
   * request yields the gate immediately) or when the gate is disposed.
   */
  acquire(signal: AbortSignal | undefined): Promise<() => void> {
    if (this.disposed) {
      return Promise.reject(gateFailure('llm-rate-limit: the rate limiter was disposed before the request started'))
    }
    if (signal?.aborted === true) {
      return Promise.reject(gateFailure('llm-rate-limit: request aborted before it could start'))
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        resolve,
        reject,
        onAbort: () => {
          const index = this.queue.indexOf(waiter)
          if (index >= 0) this.queue.splice(index, 1)
          reject(gateFailure('llm-rate-limit: request aborted while waiting for a rate-limit slot'))
          // The aborted waiter's turn may already be due for its successor.
          this.pump()
        },
      }
      this.queue.push(waiter)
      signal?.addEventListener('abort', waiter.onAbort, { once: true })
      this.pump()
    })
  }

  /** Reconsider the queue: the limits, the in-flight set, or the clock moved. */
  refresh(): void {
    this.pump()
  }

  /**
   * Stop admitting: reject every queued caller, cancel the interval timer,
   * and let the owner drain the in-flight streams it still tracks.
   */
  dispose(): void {
    this.disposed = true
    if (this.pumpTimer !== undefined) {
      clearTimeout(this.pumpTimer)
      this.pumpTimer = undefined
    }
    const queued = [...this.queue]
    this.queue.length = 0
    for (const waiter of queued) {
      waiter.signal?.removeEventListener('abort', waiter.onAbort)
      waiter.reject(gateFailure('llm-rate-limit: the rate limiter was disposed while the request waited'))
    }
  }

  /** Grant turns to the queue head while a slot is free and its start is due. */
  private pump(): void {
    if (this.pumpTimer !== undefined) {
      clearTimeout(this.pumpTimer)
      this.pumpTimer = undefined
    }
    while (this.queue.length > 0) {
      // A disposed gate answers through `dispose()`; nothing new is granted.
      if (this.disposed) return
      const limits = this.limits()
      // A disabled limiter is a passthrough: drain the queue without bounds.
      const max = limits.enabled ? limits.maxConcurrentRequests : Number.POSITIVE_INFINITY
      if (this.active >= max) return
      const now = Date.now()
      const startAt = Math.max(now, this.nextStartAt)
      if (startAt > now) {
        this.pumpTimer = setTimeout(() => {
          this.pumpTimer = undefined
          this.pump()
        }, startAt - now)
        return
      }
      const waiter = this.queue.shift()
      if (waiter === undefined) return
      this.active += 1
      // Reserve the interval this start owed; the next start waits for it.
      this.nextStartAt = startAt + (limits.enabled ? limits.minIntervalMs : 0)
      waiter.signal?.removeEventListener('abort', waiter.onAbort)
      let released = false
      waiter.resolve(() => {
        // The grant is idempotent: an aborted consumer and its `finally` can
        // both reach here, but the slot frees exactly once.
        if (released) return
        released = true
        this.active = Math.max(0, this.active - 1)
        this.pump()
      })
    }
  }
}

/**
 * Install the rate limiter on the Host context.
 * @param ctx - plugin context owning the `llm/stream` listener and its drains.
 * @param config - live configuration; each field is read per request, so a
 *   settings edit applies without a remount.
 * @returns when the listener is registered.
 */
export async function apply(ctx: Context, config?: Partial<Config>): Promise<void> {
  const limits = (): Limits => sanitizeLimits({
    enabled: readField(config?.enabled),
    maxConcurrentRequests: readField(config?.maxConcurrentRequests),
    minIntervalMs: readField(config?.minIntervalMs),
  })
  const gate = new RateLimitGate(limits)
  /** In-flight gated streams, tracked so disposal drains them. */
  const pending = new Set<{ done: Promise<void>; settle: () => void }>()

  /**
   * Wrap one gated stream so disposal can wait for it: the tracker settles
   * when the consumer finishes iterating (normally, on error, or on abort),
   * and `dispose()` settles every straggler whose consumer never returned.
   */
  function track(stream: AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    let settle = (): void => {}
    const done = new Promise<void>((resolve) => { settle = resolve })
    const entry = { done, settle }
    pending.add(entry)
    return (async function* () {
      try {
        yield* stream
      } finally {
        pending.delete(entry)
        settle()
      }
    })()
  }

  /**
   * Gate one call: wait for the gate, then delegate, and release the slot in
   * a `finally` so every exit — completion, failure, consumer abort — makes
   * way for the next caller. A wait that ends in abort or disposal yields the
   * stream protocol's terminal aborted outcome instead of throwing through
   * the consumer, mirroring how an adapter surfaces the same condition.
   */
  async function* gatedStream(
    options: GenerateOptions,
    next: () => AsyncIterable<StreamChunk>,
  ): AsyncIterable<StreamChunk> {
    let release: (() => void) | undefined
    try {
      release = await gate.acquire(options.signal)
    } catch (error: unknown) {
      const failure = error instanceof Error && error.message.length > 0
        ? { message: error.message, code: 'ABORTED' as const }
        : gateFailure('llm-rate-limit: request never started')
      yield { type: 'finish', reason: { kind: 'aborted', failure } }
      return
    }
    try {
      yield* next()
    } finally {
      release()
    }
  }

  const disposeListener = ctx.on('llm/stream', (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>) => {
    // Zero-overhead passthrough while the limiter is off: no queue, no timer,
    // no wrapping — the runtime's own iterable flows through untouched.
    if (!limits().enabled) return next()
    return track(gatedStream(options, next))
  })

  // A live edit can loosen the limits or switch the limiter off; the next
  // pump then grants what the new values allow (a switch-off drains the queue).
  const disposeVolatileUpdate = ctx.on('loader/volatile-update', () => { gate.refresh() })

  ctx.effect(() => async () => {
    disposeListener()
    disposeVolatileUpdate()
    gate.dispose()
    // Disposal settles every tracker, so this drain always terminates: queued
    // callers were rejected, and in-flight streams only wait for their
    // consumers to reach the end their `finally` already guarantees.
    for (const entry of [...pending]) entry.settle()
    await Promise.allSettled([...pending].map(entry => entry.done))
  }, 'llm-rate-limit: stop admitting, reject queued callers, and drain in-flight streams')
}
