import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchDesktopUpdateInfo, resolveDesktopUpdateInfoConfig } from '../src/desktop-update-info.ts'

const headSha = 'a'.repeat(40)
const config = () => resolveDesktopUpdateInfoConfig({ repo: 'deepseek-ai/deepseek-harness', branch: 'master' })!
const head = () => Response.json([{ sha: headSha }])
const manifest = () => Response.json({ content: Buffer.from(JSON.stringify({ version: '9.9.9' })).toString('base64') })

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('resolveDesktopUpdateInfoConfig', () => {
  it('stays unconfigured when the manifest ships no option', () => {
    expect(resolveDesktopUpdateInfoConfig(undefined)).toBeUndefined()
  })

  it('defaults the service and timeout from a minimal reference', () => {
    expect(resolveDesktopUpdateInfoConfig({ repo: 'owner/name', branch: 'main' }))
      .toEqual({ apiBase: 'https://api.github.com', repo: 'owner/name', branch: 'main', timeoutMs: 15_000 })
  })

  it.each([
    ['null', null],
    ['a string', 'owner/name'],
    ['an unvalidated repo', { repo: 'owner name', branch: 'master' }],
    ['an empty branch', { repo: 'owner/name', branch: ' ' }],
    ['an http service', { repo: 'owner/name', branch: 'master', apiBase: 'http://updates.example.com/' }],
    ['a credentialed service', { repo: 'owner/name', branch: 'master', apiBase: 'https://user@updates.example.com/' }],
    ['a short timeout', { repo: 'owner/name', branch: 'master', timeoutMs: 500 }],
  ])('rejects %s', (_, input) => {
    expect(() => resolveDesktopUpdateInfoConfig(input)).toThrow()
  })
})

describe('fetchDesktopUpdateInfo', () => {
  it('reports the upstream version and distance for a known build commit', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(head())
      .mockResolvedValueOnce(manifest())
      .mockResolvedValueOnce(Response.json({ status: 'diverged', behind_by: 8, ahead_by: 281 }))
    vi.stubGlobal('fetch', fetchMock)
    const info = await fetchDesktopUpdateInfo(config(), 'b'.repeat(40), '0.4.0-alpha.1')
    expect(info).toEqual({ ok: true, currentVersion: '0.4.0-alpha.1', currentCommit: 'b'.repeat(40),
      upstreamVersion: '9.9.9', upstreamCommit: headSha, behind: 281 })
    expect(String(fetchMock.mock.calls[2]![0])).toBe(
      `https://api.github.com/repos/deepseek-ai/deepseek-harness/compare/${'b'.repeat(40)}...master`)
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ headers: { 'user-agent': 'dsh-desktop-update-check', accept: 'application/vnd.github+json' } })
  })

  it('keeps the distance unknown when the build commit is unreported or unknown upstream', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(head())
      .mockResolvedValueOnce(manifest())
      .mockResolvedValueOnce(new Response(null, { status: 404 })))
    expect(await fetchDesktopUpdateInfo(config(), 'c'.repeat(40), '0.4.0-alpha.1'))
      .toEqual({ ok: true, currentVersion: '0.4.0-alpha.1', currentCommit: 'c'.repeat(40), upstreamVersion: '9.9.9', upstreamCommit: headSha })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(head()).mockResolvedValueOnce(manifest()))
    expect(await fetchDesktopUpdateInfo(config(), undefined, '0.4.0-alpha.1'))
      .toEqual({ ok: true, currentVersion: '0.4.0-alpha.1', upstreamVersion: '9.9.9', upstreamCommit: headSha })
  })

  it('answers a dead service with an unavailable result instead of throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('fetch failed') }))
    expect(await fetchDesktopUpdateInfo(config(), undefined, '0.4.0-alpha.1'))
      .toEqual({ ok: false, currentVersion: '0.4.0-alpha.1', error: 'upstream lookup unavailable' })
  })

  it('answers an unreachable head with the manifest error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 })))
    expect(await fetchDesktopUpdateInfo(config(), undefined, '0.4.0-alpha.1'))
      .toEqual({ ok: false, currentVersion: '0.4.0-alpha.1', error: 'upstream head lookup answered 503' })
  })

  it('times out a hung lookup without leaking the timer', async () => {
    vi.useFakeTimers()
    const hung = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    }))
    vi.stubGlobal('fetch', hung)
    const pending = fetchDesktopUpdateInfo({ ...config(), timeoutMs: 1_000 }, undefined, '0.4.0-alpha.1')
    await vi.advanceTimersByTimeAsync(1_100)
    expect(await pending).toEqual({ ok: false, currentVersion: '0.4.0-alpha.1', error: 'upstream lookup unavailable' })
  })
})
