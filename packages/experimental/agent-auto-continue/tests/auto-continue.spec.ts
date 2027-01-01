import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage, LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ResolvedRetryPolicy, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import { type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import type { AutoContinueInternals } from '../src/index.ts'
import * as autoContinue from '../src/index.ts'

type ScriptEntry = Error | StreamChunk[]

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly entries: ScriptEntry[]) {
    super()
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.entries.shift()
    if (entry === undefined) throw new Error('auto-continue test script exhausted')
    if (entry instanceof Error) throw entry
    yield* entry
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    // No provider policy: every request failure reaches the plugin's backstop.
    return undefined
  }
}

function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** A reply the provider cut off at its output-token ceiling. */
function maxTokensResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ]
}

function toolCallResponse(name: string): StreamChunk[] {
  const id = brandString<ToolCallId>('stop')
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: '{}' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: '{}' } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

interface HarnessOptions {
  readonly config?: autoContinue.Config
  readonly internals?: AutoContinueInternals
}

async function harness(
  adapter: ScriptedAdapter,
  { config = {}, internals = {} }: HarnessOptions = {},
): Promise<{ ctx: Context }> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(Object.assign(async (inner: Context) => {
    await autoContinue.apply(inner, config, internals)
  }, { inject: autoContinue.inject }))
  await ctx.plugin(AgentLoop, {})
  ctx.llm.registerAdapter(['mock'], adapter)
  return { ctx }
}

function waitForIdle(_ctx: Context, agent: Agent): Promise<void> {
  return agent.whenIdle()
}

/** Resolve at the session's next `turn/end`, classified by its durable reason. */
function waitForTurnEnd(ctx: Context, agent: Agent): Promise<{ kind: string; cause?: string }> {
  return new Promise((resolve) => {
    const dispose = ctx.on('session/event', (session, event) => {
      if (session !== agent.session || event.type !== 'turn/end') return
      dispose()
      const reason = event.data.reason
      resolve(reason.kind === 'aborted' ? { kind: reason.kind, cause: reason.reason.kind } : { kind: reason.kind })
    })
  })
}

function followup(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

let context: Context | undefined

afterEach(async () => {
  vi.useRealTimers()
  await context?.fiber.dispose()
  context = undefined
})

describe('transient retry budget', () => {
  it('stops retrying at the per-episode budget, keeps a stall counted, and resets only on a genuine success', async () => {
    vi.useFakeTimers()
    const serverError = () => new LlmError('provider unavailable', 'SERVER')
    // Turn 1: initial request + five retries, then the stall. Turn 2: one
    // request declined without a retry. Turn 3: success resets the episode.
    // Turn 4: one failure is retried again.
    const adapter = new ScriptedAdapter([
      serverError(), serverError(), serverError(), serverError(), serverError(), serverError(),
      serverError(),
      textResponse('episode reset'),
      serverError(),
      textResponse('recovered after reset'),
    ])
    ;({ ctx: context } = await harness(adapter, { config: { maxResumes: 0 }, internals: { retryDelayMs: 100 } }))
    const agent = (await context.agents.create({
      sessionId: brandString<SessionId>('budget-breaker'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })).agent

    let end = waitForTurnEnd(context, agent)
    followup(agent, 'go')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await end).toEqual({ kind: 'error' })
    expect(adapter.requests).toHaveLength(6)

    // The stalled turn did not clear its own budget: the next failure is terminal.
    await waitForIdle(context, agent)
    end = waitForTurnEnd(context, agent)
    followup(agent, 'again')
    await waitForIdle(context, agent)
    expect(await end).toEqual({ kind: 'error' })
    expect(adapter.requests).toHaveLength(7)

    // A genuine, non-stall success opens the next episode.
    end = waitForTurnEnd(context, agent)
    followup(agent, 'succeed')
    await waitForIdle(context, agent)
    expect(await end).toEqual({ kind: 'completed' })
    expect(adapter.requests).toHaveLength(8)

    end = waitForTurnEnd(context, agent)
    followup(agent, 'one failure')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await end).toEqual({ kind: 'completed' })
    expect(adapter.requests).toHaveLength(10)
    await waitForIdle(context, agent)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end')).toHaveLength(4)
  })

  it('delegates non-transient failures without spending the budget', async () => {
    const adapter = new ScriptedAdapter([new LlmError('bad key', 'AUTH')])
    ;({ ctx: context } = await harness(adapter, { internals: { retryDelayMs: 100 } }))
    const agent = (await context.agents.create({
      sessionId: brandString<SessionId>('auth-delegates'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })).agent
    const idle = waitForIdle(context, agent)
    followup(agent, 'go')
    await idle
    expect(adapter.requests).toHaveLength(1)
    expect(agent.session.snapshotEvents().at(-1)).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'AUTH' } } },
    })
  })

  it('runs nothing when disabled', async () => {
    vi.useFakeTimers()
    const adapter = new ScriptedAdapter([new LlmError('provider unavailable', 'SERVER')])
    ;({ ctx: context } = await harness(adapter, { config: { enabled: false }, internals: { retryDelayMs: 100 } }))
    const agent = (await context.agents.create({
      sessionId: brandString<SessionId>('disabled'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })).agent
    const idle = waitForIdle(context, agent)
    followup(agent, 'go')
    await idle
    await vi.advanceTimersByTimeAsync(120_000)
    expect(adapter.requests).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end')).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects negative budget configuration', async () => {
    const ctx = new Context()
    new PersistedSessionDataService(ctx)
    new SessionProjectionRegistry(ctx)
    await expect(async () => {
      await autoContinue.apply(ctx, { maxTransientRetries: -1 })
    }).rejects.toThrow(/maxTransientRetries must be a non-negative safe integer/)
    await expect(async () => {
      await autoContinue.apply(ctx, { maxResumes: -1 })
    }).rejects.toThrow(/maxResumes must be a non-negative safe integer/)
    await expect(async () => {
      await autoContinue.apply(ctx, { maxTokenLimitContinuations: -1 })
    }).rejects.toThrow(/maxTokenLimitContinuations must be a non-negative safe integer/)
    await ctx.fiber.dispose()
  })
})

describe('continuation after a non-user interruption', () => {
  function stopTurnTool(agent: Agent): void {
    context!.tools.register(defineContentToolFixture({
      name: 'stop_turn',
      description: 'cancels the turn as a parent would',
      parameters: {},
      async execute() {
        agent.cancel({ kind: 'parent' })
        return [{ type: 'text', text: 'stopping' }]
      },
    }))
  }

  it('continues an interrupted session with backoff and stops at the per-episode resume budget', async () => {
    vi.useFakeTimers()
    const adapter = new ScriptedAdapter([
      toolCallResponse('stop_turn'),
      toolCallResponse('stop_turn'),
      toolCallResponse('stop_turn'),
    ])
    ;({ ctx: context } = await harness(adapter, { internals: { resumeInitialDelayMs: 1_000, resumeMaxDelayMs: 4_000 } }))
    const agent = (await context.agents.create({
      sessionId: brandString<SessionId>('resume-budget'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })).agent
    stopTurnTool(agent)

    let end = waitForTurnEnd(context, agent)
    followup(agent, 'go')
    expect(await end).toEqual({ kind: 'aborted', cause: 'parent' })
    expect(adapter.requests).toHaveLength(1)
    await waitForIdle(context, agent)

    // First continuation after the initial backoff.
    end = waitForTurnEnd(context, agent)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await end).toEqual({ kind: 'aborted', cause: 'parent' })
    expect(adapter.requests).toHaveLength(2)
    await waitForIdle(context, agent)

    // Second continuation after the doubled backoff.
    end = waitForTurnEnd(context, agent)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await end).toEqual({ kind: 'aborted', cause: 'parent' })
    expect(adapter.requests).toHaveLength(3)

    // The episode budget is spent: further interruptions stay uninterrupted.
    await vi.advanceTimersByTimeAsync(60_000)
    await waitForIdle(context, agent)
    expect(adapter.requests).toHaveLength(3)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end')).toHaveLength(3)
  })

  it('abandons the continuation while a human turn is driving the session', async () => {
    vi.useFakeTimers()
    const adapter = new ScriptedAdapter([
      toolCallResponse('stop_turn'),
      textResponse('never reached'),
    ])
    ;({ ctx: context } = await harness(adapter, { internals: { resumeInitialDelayMs: 1_000, resumeMaxDelayMs: 4_000 } }))
    const agent = (await context.agents.create({
      sessionId: brandString<SessionId>('human-present'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })).agent
    stopTurnTool(agent)

    const end = waitForTurnEnd(context, agent)
    followup(agent, 'go')
    expect(await end).toEqual({ kind: 'aborted', cause: 'parent' })

    // The user queues their own input before the backoff fires: the plugin
    // must neither wake the driver nor spend the resume budget.
    agent.send(createUserMessage({ content: [{ type: 'text', text: 'I am here' }], source: { kind: 'user' } }), 'next-turn', false)
    await vi.advanceTimersByTimeAsync(60_000)
    await waitForIdle(context, agent)

    expect(adapter.requests).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end')).toHaveLength(1)
    expect(agent.inbox.nextTurn).toHaveLength(1)
  })

  it('does not continue a user-cancelled turn', async () => {
    vi.useFakeTimers()
    const adapter = new ScriptedAdapter([toolCallResponse('cancel_user'), textResponse('never reached')])
    ;({ ctx: context } = await harness(adapter, { internals: { resumeInitialDelayMs: 1_000, resumeMaxDelayMs: 4_000 } }))
    const agent = (await context.agents.create({
      sessionId: brandString<SessionId>('user-cancel'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })).agent
    context.tools.register(defineContentToolFixture({
      name: 'cancel_user',
      description: 'cancels the turn on behalf of the user',
      parameters: {},
      async execute() {
        agent.cancel({ kind: 'user' })
        return [{ type: 'text', text: 'stopping' }]
      },
    }))

    const end = waitForTurnEnd(context, agent)
    followup(agent, 'go')
    expect(await end).toEqual({ kind: 'aborted', cause: 'user' })
    await vi.advanceTimersByTimeAsync(60_000)
    await waitForIdle(context, agent)

    expect(adapter.requests).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('continuation after an output-token truncation', () => {
  it('continues a truncated turn with the plugin followup and resets the budget on a genuine completion', async () => {
    vi.useFakeTimers()
    const adapter = new ScriptedAdapter([
      maxTokensResponse('part one'),
      textResponse('part two'),
      maxTokensResponse('part three'),
      textResponse('part four'),
    ])
    ;({ ctx: context } = await harness(adapter, { internals: { resumeInitialDelayMs: 1_000, resumeMaxDelayMs: 4_000 } }))
    const agent = (await context.agents.create({
      sessionId: brandString<SessionId>('token-truncated'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })).agent

    let end = waitForTurnEnd(context, agent)
    followup(agent, 'go')
    expect(await end).toEqual({ kind: 'max-tokens' })
    await waitForIdle(context, agent)

    // The plugin schedules the truncation continuation after its backoff.
    end = waitForTurnEnd(context, agent)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await end).toEqual({ kind: 'completed' })
    expect(adapter.requests).toHaveLength(2)
    await waitForIdle(context, agent)

    expect(agent.session.snapshotEvents()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'user/message',
        data: expect.objectContaining({
          source: { kind: 'agent-auto-continue' },
          content: expect.arrayContaining([
            expect.objectContaining({ type: 'text', text: '继续，从截断处接着输出，不要重复已有内容。' }),
          ]),
        }),
      }),
    ]))

    // The genuine completion opened the next episode: a fresh truncation continues again.
    end = waitForTurnEnd(context, agent)
    followup(agent, 'again')
    expect(await end).toEqual({ kind: 'max-tokens' })
    await waitForIdle(context, agent)
    end = waitForTurnEnd(context, agent)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await end).toEqual({ kind: 'completed' })
    expect(adapter.requests).toHaveLength(4)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('trips the breaker after three consecutive truncated turns and logs the decision', async () => {
    vi.useFakeTimers()
    const adapter = new ScriptedAdapter([
      maxTokensResponse('one'),
      maxTokensResponse('two'),
      maxTokensResponse('three'),
      maxTokensResponse('four'),
    ])
    ;({ ctx: context } = await harness(adapter, { internals: { resumeInitialDelayMs: 1_000, resumeMaxDelayMs: 4_000 } }))
    const agent = (await context.agents.create({
      sessionId: brandString<SessionId>('token-breaker'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })).agent
    const debug = vi.spyOn(context.logger, 'debug')

    let end = waitForTurnEnd(context, agent)
    followup(agent, 'go')
    expect(await end).toEqual({ kind: 'max-tokens' })
    await waitForIdle(context, agent)

    // Three backoff continuations, each ending truncated again.
    for (let round = 0; round < 3; round += 1) {
      end = waitForTurnEnd(context, agent)
      await vi.advanceTimersByTimeAsync(1_000 * 2 ** round)
      expect(await end).toEqual({ kind: 'max-tokens' })
      await waitForIdle(context, agent)
    }

    // The per-episode budget is spent: the fourth truncation stays put.
    await vi.advanceTimersByTimeAsync(60_000)
    await waitForIdle(context, agent)
    expect(adapter.requests).toHaveLength(4)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end')).toHaveLength(4)
    expect(vi.getTimerCount()).toBe(0)
    expect(debug).toHaveBeenCalledWith(
      expect.stringContaining('hit its %s budget'),
      'token-breaker', 'tokenContinuations', 3,
    )
  })

  it('abandons the truncation continuation while a human turn is driving the session', async () => {
    vi.useFakeTimers()
    const adapter = new ScriptedAdapter([maxTokensResponse('cut off'), textResponse('never reached')])
    ;({ ctx: context } = await harness(adapter, { internals: { resumeInitialDelayMs: 1_000, resumeMaxDelayMs: 4_000 } }))
    const agent = (await context.agents.create({
      sessionId: brandString<SessionId>('token-human-present'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })).agent

    const end = waitForTurnEnd(context, agent)
    followup(agent, 'go')
    expect(await end).toEqual({ kind: 'max-tokens' })
    await waitForIdle(context, agent)

    // The user queues their own input before the backoff fires: the plugin
    // must neither wake the driver nor spend the truncation budget.
    agent.send(createUserMessage({ content: [{ type: 'text', text: 'I am here' }], source: { kind: 'user' } }), 'next-turn', false)
    await vi.advanceTimersByTimeAsync(60_000)
    await waitForIdle(context, agent)

    expect(adapter.requests).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end')).toHaveLength(1)
    expect(agent.inbox.nextTurn).toHaveLength(1)
  })

  it('does not continue a normally completed turn', async () => {
    vi.useFakeTimers()
    const adapter = new ScriptedAdapter([textResponse('all of it fit')])
    ;({ ctx: context } = await harness(adapter, { internals: { resumeInitialDelayMs: 1_000, resumeMaxDelayMs: 4_000 } }))
    const agent = (await context.agents.create({
      sessionId: brandString<SessionId>('token-normal'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })).agent

    const end = waitForTurnEnd(context, agent)
    followup(agent, 'go')
    expect(await end).toEqual({ kind: 'completed' })
    await vi.advanceTimersByTimeAsync(60_000)
    await waitForIdle(context, agent)

    expect(adapter.requests).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end')).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
