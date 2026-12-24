import { Context } from '@deepseek-ai/cordis'
import { type JobId, JobRegistry } from '@deepseek-ai/dsh-jobs'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { JobStatus, JobView } from '@deepseek-ai/dsh-jobs'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installDesktopTrayTasks } from '../src/tray-tasks.ts'

type AgentState = { id: SessionId; status: 'idle' | 'running'; inbox: { nextTurn: object[]; nextStep: object[] } }

let ctx: Context
let count: ReturnType<typeof installDesktopTrayTasks>
const agents: AgentState[] = []
const jobs = new Map<SessionId | undefined, JobStatus[]>()

/** A registry whose only served member is the global roster the counter reads. */
class RosterOnlyJobRegistry extends JobRegistry {
  readonly events = { subscribe: () => () => {} }
  start(): never { throw new Error('unsupported') }
  list(caller?: SessionId): JobView[] {
    return (jobs.get(caller) ?? []).map((status, index) => ({
      id: brandString<JobId>(`bash-${index + 1}`),
      kind: 'bash',
      label: 'sleep 60',
      ...caller === undefined ? {} : { owner: caller },
      status,
      startedAt: 0,
      output: { total: 0, earliest: 0 },
    }))
  }
  get(): never { throw new Error('unsupported') }
  read(): never { throw new Error('unsupported') }
  readAt(): never { throw new Error('unsupported') }
  kill(): never { throw new Error('unsupported') }
  wait(): never { throw new Error('unsupported') }
  remove(): never { throw new Error('unsupported') }
  attachController(): () => void { return () => {} }
  detach(): never { throw new Error('unsupported') }
}

function agent(id: string, status: 'idle' | 'running' = 'idle'): AgentState {
  return { id: brandString<SessionId>(id), status, inbox: { nextTurn: [], nextStep: [] } }
}

beforeEach(() => {
  agents.length = 0
  jobs.clear()
  ctx = new Context()
  ctx.provide('agents', { list: () => agents } as never)
  new RosterOnlyJobRegistry(ctx)
  count = installDesktopTrayTasks(ctx)
})

afterEach(async () => { await ctx.fiber.dispose() })

describe('Desktop Host tray task count', () => {
  it('reports zero for idle sessions and quiet jobs', async () => {
    agents.push(agent('quiet'))
    expect(await count()).toBe(0)
  })

  it('counts running agents together with running and stopping jobs', async () => {
    agents.push(agent('busy', 'running'), agent('quiet'))
    jobs.set(undefined, ['running', 'stopping', 'completed'])
    expect(await count()).toBe(3)
  })

  it('does not count pending inbox input as running work', async () => {
    const owner = agent('queued')
    owner.inbox.nextTurn.push({ queued: true })
    agents.push(owner)
    expect(await count()).toBe(0)
  })

  it('does not classify unavailable task services as zero', async () => {
    const empty = new Context()
    try {
      await expect(installDesktopTrayTasks(empty)()).rejects.toThrow('task services are unavailable')
    } finally { await empty.fiber.dispose() }
  })

  it('refuses counting after disposal', async () => {
    expect(await count()).toBe(0)
    await ctx.fiber.dispose()
    await expect(count()).rejects.toThrow('Host is stopping')
  })
})
