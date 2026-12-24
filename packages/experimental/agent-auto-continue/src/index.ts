/**
 * Turn-level automatic continuation for recoverable agent failures, riding the
 * agent loop's request-recovery waterfall and the durable turn boundaries.
 *
 * Two compensations, both bounded per episode (the span between genuine
 * turn completions):
 *
 * 1. Transient model-request failures (`timeout`, `server_error`,
 *    `overloaded`, `unknown` classes) answer `{ kind: 'retry' }` up to
 *    `maxTransientRetries` times per episode. A stall — a turn that ends in
 *    error after exhausting the budget — never clears its own budget; only a
 *    turn that genuinely completes resets it.
 * 2. A turn that ends through a non-user cancellation or an uncovered
 *    transient failure schedules a backoff continuation: a live agent is
 *    nudged with a followup, an absent one is resumed through
 *    `ctx.agents.resume`. At most `maxResumes` per episode, and never while a
 *    human turn is driving the session.
 * 3. A turn that ends because a step hit its output-token ceiling
 *    (`turn/end` reason `{ kind: 'max-tokens' }`) schedules a
 *    continue-from-truncation followup through the same mechanism, at most
 *    `maxTokenLimitContinuations` per session per episode. Three consecutive
 *    truncated turns trip the breaker for the episode and the decision is
 *    recorded as a debug log.
 *
 * @module @deepseek-ai/dsh-agent-auto-continue
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, RequestFinishAction } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { FinishReason, LlmFailure } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** The continuation request this plugin sent to one interrupted Session. */
    'agent-auto-continue': { readonly kind: 'agent-auto-continue' }
  }
}

export const name = 'agent-auto-continue'
export const inject = ['agents']

/**
 * The failure-code classes this plugin treats as turn-recoverable, mapped from
 * the request vocabulary: `timeout` → `TIMEOUT`, `server_error` → `SERVER`,
 * `overloaded` → `SERVER`/`RATE_LIMIT` (provider overload surfaces under both),
 * and `unknown` → `UNKNOWN`/`TRANSPORT`.
 */
export const TRANSIENT_RETRYABLE_CODES: readonly string[] = Object.freeze([
  'TIMEOUT',
  'SERVER',
  'TRANSPORT',
  'RATE_LIMIT',
  'UNKNOWN',
])

/** Backoff before one continuation: initial delay, doubling, capped. */
const INITIAL_RESUME_DELAY_MS = 5_000
const MAX_RESUME_DELAY_MS = 60_000
/** Cancellable wait before one in-turn retry, so a stalled route does not hammer. */
const RETRY_DELAY_MS = 1_000
const CONTINUATION_TEXT = 'Your previous turn was interrupted by a recoverable failure before it completed. Continue exactly where you left off.'
/** Followup asking the model to resume a reply cut off by its output-token ceiling. */
const TOKEN_CONTINUATION_TEXT = '继续，从截断处接着输出，不要重复已有内容。'

/** Runtime configuration; every field defaults on and can switch its behavior off. */
export interface Config {
  /** Master switch (default true). */
  enabled?: boolean
  /** Transient retries per episode before the default behavior wins (default 5). */
  maxTransientRetries?: number
  /** Continuation resumes per session per episode (default 2). */
  maxResumes?: number
  /** Continue-from-truncation followups per session per episode (default 3). */
  maxTokenLimitContinuations?: number
}

/** Runtime schema for {@link Config}. */
export const Config = z.object({
  enabled: z.boolean().default(true)
    .description('Master switch for turn-level automatic continuation.'),
  maxTransientRetries: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(5)
    .description('Transient retries per episode before the default failure behavior wins.'),
  maxResumes: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(2)
    .description('Continuation resumes per session per episode.'),
  maxTokenLimitContinuations: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(3)
    .description('Continue-from-truncation followups per session per episode.'),
}) as unknown as z<Config>

interface ResolvedConfig {
  readonly enabled: boolean
  readonly maxTransientRetries: number
  readonly maxResumes: number
  readonly maxTokenLimitContinuations: number
}

function resolveConfig(config: Config): ResolvedConfig {
  const enabled = config.enabled ?? true
  const maxTransientRetries = config.maxTransientRetries ?? 5
  const maxResumes = config.maxResumes ?? 2
  const maxTokenLimitContinuations = config.maxTokenLimitContinuations ?? 3
  if (!Number.isSafeInteger(maxTransientRetries) || maxTransientRetries < 0) {
    throw new Error('agent-auto-continue: maxTransientRetries must be a non-negative safe integer')
  }
  if (!Number.isSafeInteger(maxResumes) || maxResumes < 0) {
    throw new Error('agent-auto-continue: maxResumes must be a non-negative safe integer')
  }
  if (!Number.isSafeInteger(maxTokenLimitContinuations) || maxTokenLimitContinuations < 0) {
    throw new Error('agent-auto-continue: maxTokenLimitContinuations must be a non-negative safe integer')
  }
  return { enabled, maxTransientRetries, maxResumes, maxTokenLimitContinuations }
}

/** Which per-episode continuation budget one scheduled continuation spends. */
type ContinuationBudgetKey = 'resumes' | 'tokenContinuations'

/** One session's bounded counters since the last genuine turn completion. */
interface EpisodeState {
  transientRetries: number
  resumes: number
  tokenContinuations: number
}

/** Non-serializable hooks used to make timing deterministic in tests. */
export interface AutoContinueInternals {
  /** In-turn retry wait override (milliseconds). */
  retryDelayMs?: number
  /** Initial continuation backoff override (milliseconds). */
  resumeInitialDelayMs?: number
  /** Continuation backoff ceiling override (milliseconds). */
  resumeMaxDelayMs?: number
}

function cancellableDelay(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort(): void {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function isTransient(failure: LlmFailure): boolean {
  return TRANSIENT_RETRYABLE_CODES.includes(failure.code)
}

/**
 * Install turn-level automatic continuation on the Host context.
 * @param ctx - plugin context owning the listeners and scheduled continuations.
 * @param config - runtime configuration; omission selects the documented defaults.
 * @param internals - non-serializable deterministic hooks for tests.
 * @returns when the listeners are registered.
 */
export async function apply(ctx: Context, config: Config = {}, internals: AutoContinueInternals = {}): Promise<void> {
  const resolved = resolveConfig(config)
  const lifetime = new AbortController()
  /** Per-session episode counters; deleted on genuine completion or disposal. */
  const episodes = new Map<SessionId, EpisodeState>()
  /** Armed continuation timers per session, so a newer episode boundary or disposal cancels them. */
  const pendingResumes = new Map<SessionId, ReturnType<typeof setTimeout>>()
  /** In-flight continuation promises drained on disposal. */
  const active = new Set<Promise<unknown>>()

  const retryDelayMs = internals.retryDelayMs ?? RETRY_DELAY_MS
  const resumeInitialDelayMs = internals.resumeInitialDelayMs ?? INITIAL_RESUME_DELAY_MS
  const resumeMaxDelayMs = internals.resumeMaxDelayMs ?? MAX_RESUME_DELAY_MS

  function episodeOf(sessionId: SessionId): EpisodeState {
    let episode = episodes.get(sessionId)
    if (episode === undefined) {
      episode = { transientRetries: 0, resumes: 0, tokenContinuations: 0 }
      episodes.set(sessionId, episode)
    }
    return episode
  }

  function cancelPendingResume(sessionId: SessionId): void {
    const timer = pendingResumes.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    pendingResumes.delete(sessionId)
  }

  function track<T>(operation: Promise<T>): Promise<T> {
    const tracked = operation.finally(() => active.delete(tracked))
    active.add(tracked)
    return tracked
  }

  async function recover(
    { agent, reason, signal }: { agent: Agent; reason: FinishReason; signal: AbortSignal },
    next: () => Promise<RequestFinishAction>,
  ): Promise<RequestFinishAction> {
    if (!resolved.enabled) return next()
    if (signal.aborted || ctx.fiber.uid === null || lifetime.signal.aborted) return
    // `agent/request-finish` fires for every finished attempt: only a
    // genuine error finish carries a recoverable failure.
    if (reason.kind !== 'error' || !isTransient(reason.failure)) return next()
    const episode = episodeOf(agent.id)
    if (episode.transientRetries >= resolved.maxTransientRetries) return next()
    episode.transientRetries += 1
    // A stalled route must not hammer: one cancellable wait before each retry.
    if (!await cancellableDelay(retryDelayMs, AbortSignal.any([signal, lifetime.signal]))) return
    if (signal.aborted || lifetime.signal.aborted) return
    return { kind: 'retry' }
  }

  async function fireResume(
    sessionId: SessionId,
    episode: EpisodeState,
    text: string,
    budgetKey: ContinuationBudgetKey,
  ): Promise<void> {
    if (!resolved.enabled || lifetime.signal.aborted || ctx.fiber.uid === null) return
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      // The session is not live here: the durable factory reloads it. Failures
      // only cost a log line; the budget is spent either way.
      episode[budgetKey] += 1
      try {
        await ctx.agents.resume({ resumeSessionId: sessionId })
      } catch (error: unknown) {
        ctx.logger.warn('agent-auto-continue: resuming session "%s" failed: %o', sessionId, error)
      }
      return
    }
    // A human turn is driving the session: never steal it, and never spend the
    // budget on it — the user owns the next move.
    if (agent.status === 'running'
      || agent.inbox.nextTurn.length > 0
      || agent.inbox.nextStep.length > 0) return
    episode[budgetKey] += 1
    agent.followup(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'agent-auto-continue' },
    }))
  }

  function scheduleResume(
    sessionId: SessionId,
    text: string,
    budgetKey: ContinuationBudgetKey,
    budgetLimit: number,
    logExhaustion = false,
  ): void {
    if (!resolved.enabled || lifetime.signal.aborted) return
    if (pendingResumes.has(sessionId)) return
    const episode = episodeOf(sessionId)
    if (episode[budgetKey] >= budgetLimit) {
      // The breaker for this budget has tripped for the episode: record the
      // decision so operators can see why a truncated reply stays truncated.
      if (logExhaustion) {
        ctx.logger.debug(
          'agent-auto-continue: session "%s" hit its %s budget (%d this episode); not continuing again',
          sessionId, budgetKey, budgetLimit,
        )
      }
      return
    }
    const delay = Math.min(resumeInitialDelayMs * 2 ** episode[budgetKey], resumeMaxDelayMs)
    const timer = setTimeout(() => {
      pendingResumes.delete(sessionId)
      void track(fireResume(sessionId, episode, text, budgetKey))
    }, delay)
    pendingResumes.set(sessionId, timer)
  }

  const disposeRequestError = ctx.on('agent/request-finish', (payload, next) => {
    return track(recover(payload, next))
  })

  const disposeSessionEvents = ctx.on('session/event', (session, event) => {
    if (session.header.origin === 'subagent') return
    if (event.type !== 'turn/end') return
    const reason = event.data.reason
    if (reason.kind === 'completed') {
      // Only a genuine, non-stall success opens the next episode.
      cancelPendingResume(session.id)
      episodes.delete(session.id)
      return
    }
    const interruptedBySystem = reason.kind === 'aborted'
      && (reason.reason.kind === 'parent' || reason.reason.kind === 'hook')
    if (reason.kind === 'max-tokens') {
      // The turn "completed" with a step at its output-token ceiling: the reply
      // is truncated. Ask the model to continue from where it stopped, bounded
      // per episode so a model that always saturates cannot burn tokens forever.
      scheduleResume(
        session.id,
        TOKEN_CONTINUATION_TEXT,
        'tokenContinuations',
        resolved.maxTokenLimitContinuations,
        true,
      )
      return
    }
    const uncoveredTransientFailure = reason.kind === 'error' && isTransient(reason.error)
    if (interruptedBySystem || uncoveredTransientFailure) {
      scheduleResume(session.id, CONTINUATION_TEXT, 'resumes', resolved.maxResumes)
    }
  })

  const disposeDisposed = ctx.on('agent/disposed', ({ agent }) => {
    cancelPendingResume(agent.id)
    episodes.delete(agent.id)
  })

  ctx.effect(() => async () => {
    disposeRequestError()
    disposeSessionEvents()
    disposeDisposed()
    lifetime.abort(new Error('agent-auto-continue plugin disposed'))
    for (const sessionId of [...pendingResumes.keys()]) cancelPendingResume(sessionId)
    await Promise.allSettled([...active])
  }, 'agent-auto-continue: cancel scheduled continuations and drain active ones')
}
