/** Read-only upstream version lookup; results never authorize downloads or installation. */

/** Deployment-selected upstream reference; one repo and branch, never a URL the renderer chose. */
export interface DesktopUpdateInfoConfig {
  readonly apiBase: string
  readonly repo: string
  readonly branch: string
  readonly timeoutMs: number
}

/** One lookup result; ok=false retains no upstream fields so the UI cannot render a partial fact. */
export interface DesktopUpdateInfo {
  readonly ok: boolean
  readonly currentVersion: string
  readonly currentCommit?: string
  readonly upstreamVersion?: string
  readonly upstreamCommit?: string
  readonly behind?: number
  readonly error?: string
}

const DEFAULT_API_BASE = 'https://api.github.com'
export const DEFAULT_UPDATE_INFO_REPO = 'deepseek-ai/deepseek-harness'
export const DEFAULT_UPDATE_INFO_BRANCH = 'master'
export const DEFAULT_UPDATE_INFO_TIMEOUT_MS = 15_000

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/**
 * Resolve deployment-selected upstream reference without guessing a service.
 * @param input - Optional manifest options; every field is validated, never a free URL.
 * @returns Validated lookup options, or undefined when unconfigured.
 */
export function resolveDesktopUpdateInfoConfig(input: unknown): DesktopUpdateInfoConfig | undefined {
  if (input === undefined) return undefined
  const value = record(input)
  if (value === undefined) throw new Error('desktop update info: configuration must be an object')
  const apiBase = value.apiBase
  const repo = value.repo
  const branch = value.branch
  const timeoutMs = value.timeoutMs
  if (apiBase !== undefined) {
    const url = new URL(String(apiBase))
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
      throw new Error('desktop update info: apiBase must be an HTTPS origin without credentials')
    }
  }
  if (typeof repo !== 'string' || !/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/iu.test(repo)) {
    throw new Error('desktop update info: repo must be "owner/name"')
  }
  if (typeof branch !== 'string' || branch.trim() === '' || branch.length > 255) {
    throw new Error('desktop update info: branch must be a nonempty name')
  }
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs)
    || timeoutMs < 1_000 || timeoutMs > 120_000)) {
    throw new Error('desktop update info: timeoutMs must be an integer from 1000 through 120000')
  }
  return {
    apiBase: apiBase === undefined ? DEFAULT_API_BASE : new URL(String(apiBase)).origin,
    repo, branch,
    timeoutMs: timeoutMs === undefined ? DEFAULT_UPDATE_INFO_TIMEOUT_MS : timeoutMs,
  }
}

/**
 * Fetch the upstream head version and, when the local build commit is known upstream,
 * how many upstream commits it lacks.
 * @param config - Validated reference; the local identity is never reported back to the service.
 * @param currentCommit - Installed build commit; when absent the distance stays unknown.
 * @param currentVersion - Installed product version, echoed for the UI.
 * @returns One result; transport and schema failures resolve with ok=false, never reject.
 */
export async function fetchDesktopUpdateInfo(
  config: DesktopUpdateInfoConfig,
  currentCommit: string | undefined,
  currentVersion: string,
): Promise<DesktopUpdateInfo> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), config.timeoutMs)
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'dsh-desktop-update-check' }
  const failure = (error: string): DesktopUpdateInfo => ({ ok: false, currentVersion, error })
  try {
    const commitsUrl = new URL(`/repos/${config.repo}/commits?per_page=1`, config.apiBase)
    commitsUrl.searchParams.set('sha', config.branch)
    const commits = await fetch(commitsUrl, { headers, signal: controller.signal, cache: 'no-store' })
    if (!commits.ok) return failure(`upstream head lookup answered ${commits.status}`)
    const headItems: unknown = await commits.json()
    const head = Array.isArray(headItems) && headItems.length > 0 ? record(headItems[0]) : undefined
    const upstreamCommit = head?.sha
    if (typeof upstreamCommit !== 'string' || upstreamCommit.length !== 40) {
      return failure('upstream head lookup returned no commit')
    }
    const contentUrl = new URL(`/repos/${config.repo}/contents/package.json?ref=${encodeURIComponent(config.branch)}`, config.apiBase)
    const content = await fetch(contentUrl, { headers, signal: controller.signal, cache: 'no-store' })
    if (!content.ok) return failure(`upstream manifest lookup answered ${content.status}`)
    const body = record(await content.json())
    const manifest = body?.content !== undefined ? record(JSON.parse(Buffer.from(String(body.content), 'base64').toString('utf8'))) : undefined
    const upstreamVersion = manifest?.version
    if (typeof upstreamVersion !== 'string') return failure('upstream manifest has no version')
    let behind: number | undefined
    if (currentCommit !== undefined) {
      const compareUrl = new URL(
        `/repos/${config.repo}/compare/${encodeURIComponent(currentCommit)}...${encodeURIComponent(config.branch)}`,
        config.apiBase)
      const compare = await fetch(compareUrl, { headers, signal: controller.signal, cache: 'no-store' })
      if (compare.ok) {
        const verdict = record(await compare.json())
        // base(local build)...head(upstream branch): ahead_by counts commits the upstream
        // branch has that the local build lacks — the "commits behind" figure.
        if (typeof verdict?.ahead_by === 'number') behind = verdict.ahead_by
      }
    }
    return { ok: true, currentVersion, ...(currentCommit === undefined ? {} : { currentCommit }),
      upstreamVersion, upstreamCommit, ...(behind === undefined ? {} : { behind }) }
  } catch {
    return failure('upstream lookup unavailable')
  } finally {
    clearTimeout(timer)
  }
}
