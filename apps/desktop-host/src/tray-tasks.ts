/** Tray tooltip task counting for the Electron shell. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-jobs'

/**
 * Register the tray task counter on the owning Host context.
 * @param ctx - Booted Desktop profile context; disposal makes the counter reject.
 * @returns Counter reporting how many agents are inside a turn plus running or
 *   stopping background jobs — the same work the quit inspection counts, as a number.
 */
export function installDesktopTrayTasks(ctx: Context): () => Promise<number> {
  let stopped = false
  ctx.effect(() => () => { stopped = true })
  return async () => {
    if (stopped) throw new Error('desktop tray: Host is stopping')
    const agents = ctx.get('agents')
    const jobs = ctx.get('jobs')
    if (agents === undefined || jobs === undefined) throw new Error('desktop tray: task services are unavailable')
    const runningAgents = agents.list().filter(agent => agent.status === 'running').length
    const runningJobs = jobs.list().filter(job => job.status === 'running' || job.status === 'stopping').length
    return runningAgents + runningJobs
  }
}
