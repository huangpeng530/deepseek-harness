import { z } from 'zod'
import { SearchIndex, containment, estimateTokens } from './search.js'

export const TIERS = ['permanent', 'longterm', 'frequent', 'shortterm']

const TIER_WEIGHT = { permanent: 1, frequent: 0.9, longterm: 0.6, shortterm: 0.4 }
const TIER_PRIORITY = { permanent: 0, frequent: 1, longterm: 2, shortterm: 3 }
// Eviction preference among equal effective counts: short-term goes first,
// then long-term, then frequent. Permanent is never auto-evicted.
const TIER_EVICTION_RANK = { shortterm: 0, longterm: 1, frequent: 2 }
const DAY = 86400000

const recordSchema = z.object({
  id: z.string(),
  tier: z.enum(TIERS),
  content: z.string().min(1),
  tags: z.array(z.string()).default([]),
  source: z.string().nullable().default(null),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastAccessedAt: z.number(),
  accessCount: z.number().default(0),
  expiresAt: z.number().nullable().default(null),
  stale: z.boolean().default(false),
})

const metaSchema = z.object({
  lastCleanupAt: z.number().default(0),
  savedCount: z.number().default(0),
  deletedCount: z.number().default(0),
  evictedCount: z.number().default(0),
})

function buildSpec() {
  const tables = {}
  for (const tier of TIERS) tables[tier] = { valueSchema: recordSchema }
  return {
    name: 'dsh_memory',
    version: 1,
    layout: 'per-record',
    tables,
    global: {
      schema: metaSchema,
      initial: { lastCleanupAt: 0, savedCount: 0, deletedCount: 0, evictedCount: 0 },
    },
  }
}

export class MemoryStore {
  constructor(config) {
    this.config = config
    this.domain = null
    this.byId = new Map() // id -> record (validated in-memory cache)
    this.index = new SearchIndex()
    this.meta = { lastCleanupAt: 0, savedCount: 0, deletedCount: 0, evictedCount: 0 }
    this._digest = null
    this._digestAt = 0
  }

  async open(ctx) {
    if (!ctx?.storageDomain) {
      throw new Error('ctx.storageDomain is not available; dsh-memory requires @deepseek-ai/dsh-storage-domain')
    }
    this.domain = await ctx.storageDomain.open(buildSpec())
    for (const tier of TIERS) {
      for (const [id, rec] of this.domain.table(tier).entries()) {
        const prev = this.byId.get(id)
        if (!prev || TIER_PRIORITY[tier] < TIER_PRIORITY[prev.tier]) this.byId.set(id, rec)
      }
    }
    for (const rec of this.byId.values()) this.index.add(rec.id, rec.content, rec.tags)
    this.meta = this.domain.global.get() ?? this.meta
  }

  async close() {
    const domain = this.domain
    this.domain = null
    if (domain) await domain.close()
  }

  #norm(rec) {
    return {
      id: String(rec.id),
      tier: TIERS.includes(rec.tier) ? rec.tier : 'longterm',
      content: String(rec.content),
      tags: Array.isArray(rec.tags)
        ? [...new Set(rec.tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 12)
        : [],
      source: rec.source == null ? null : String(rec.source),
      createdAt: Math.floor(rec.createdAt),
      updatedAt: Math.floor(rec.updatedAt),
      lastAccessedAt: Math.floor(rec.lastAccessedAt),
      accessCount: Math.max(0, Math.floor(rec.accessCount || 0)),
      expiresAt: rec.expiresAt == null ? null : Math.floor(rec.expiresAt),
      stale: !!rec.stale,
    }
  }

  async #write(rec) {
    const prev = this.byId.get(rec.id)
    if (prev && prev.tier !== rec.tier) await this.domain.table(prev.tier).delete(rec.id)
    await this.domain.table(rec.tier).put(rec.id, rec)
    this.byId.set(rec.id, rec)
    this.index.add(rec.id, rec.content, rec.tags)
    this._digest = null
  }

  async #delete(rec) {
    await this.domain.table(rec.tier).delete(rec.id)
    this.byId.delete(rec.id)
    this.index.remove(rec.id)
    this._digest = null
    this.meta = { ...this.meta, deletedCount: this.meta.deletedCount + 1 }
    await this.domain.global.set(this.meta)
  }

  async #touch(rec, now) {
    const next = { ...rec, accessCount: rec.accessCount + 1, lastAccessedAt: now }
    let promoted = false
    if (
      next.tier !== 'permanent' &&
      next.tier !== 'frequent' &&
      next.accessCount >= this.config.promotion.accessThreshold
    ) {
      next.tier = 'frequent'
      promoted = true
    }
    await this.#write(next)
    return promoted
  }

  #baseScore(rec, now) {
    const ageDays = (now - rec.lastAccessedAt) / DAY
    const halfLife = rec.tier === 'shortterm' ? 3 : rec.tier === 'frequent' ? 14 : 30
    const recency = Math.exp(-Math.max(0, ageDays) / halfLife)
    const frequency = Math.min(1, Math.log1p(rec.accessCount) / Math.log1p(50))
    return 0.35 * TIER_WEIGHT[rec.tier] + 0.25 * recency + 0.2 * frequency
  }

  /** Select scored records without touching access stats. Internal. */
  #select(query, opts, now) {
    const tier = opts?.tier && TIERS.includes(opts.tier) ? opts.tier : null
    const includeStale = !!opts?.includeStale
    let pool = [...this.byId.values()].filter(
      (r) =>
        (!tier || r.tier === tier) &&
        (includeStale || !r.stale) &&
        !(r.tier === 'shortterm' && r.expiresAt != null && r.expiresAt < now),
    )
    const q = String(query ?? '').trim()
    if (!q) {
      return pool
        .map((rec) => ({ rec, score: this.#baseScore(rec, now), match: null }))
        .sort((a, b) => b.score - a.score || b.rec.updatedAt - a.rec.updatedAt)
    }
    const useIndex = this.config.search.engine === 'index'
    const hits = useIndex ? this.index.match(q) : new Map()
    const ql = q.toLowerCase()
    for (const rec of pool) {
      if (hits.has(rec.id)) continue
      if (
        rec.content.toLowerCase().includes(ql) ||
        rec.tags.some((t) => t.toLowerCase().includes(ql))
      ) {
        hits.set(rec.id, 0.5)
      }
    }
    pool = pool.filter((r) => hits.has(r.id))
    return pool
      .map((rec) => {
        const base = this.#baseScore(rec, now)
        const m = hits.get(rec.id) ?? 0
        return { rec, score: 0.6 * m + 0.4 * base, match: m }
      })
      .sort((a, b) => b.score - a.score || b.rec.updatedAt - a.rec.updatedAt)
  }

  async save(input = {}, now = Date.now()) {
    let content = String(input.content ?? '').trim()
    if (!content) throw new Error('content is required')
    const tier = input.tier ?? 'longterm'
    if (!TIERS.includes(tier)) throw new Error(`unknown tier: ${tier}`)
    const tags = Array.isArray(input.tags) ? input.tags : []
    const norm = content.replace(/\s+/g, ' ').toLowerCase()

    // exact duplicate within the same tier -> refresh in place.
    // Restating a memory counts as a use (accessCount + 1).
    for (const rec of this.byId.values()) {
      if (rec.tier === tier && rec.content.replace(/\s+/g, ' ').toLowerCase() === norm) {
        const next = this.#norm({
          ...rec,
          tags: [...new Set([...rec.tags, ...tags])],
          updatedAt: now,
          lastAccessedAt: now,
          accessCount: rec.accessCount + 1,
          source: input.source ?? rec.source,
        })
        await this.#write(next)
        return { action: 'duplicate', record: { ...next }, evicted: [] }
      }
    }

    // conflict merge — correcting an existing memory in place.
    // Corrections count as a use too (accessCount + 1).
    if (this.config.merge.enabled) {
      let best = null
      let bestSim = 0
      for (const rec of this.byId.values()) {
        if (rec.tier !== tier || rec.stale) continue
        const sim = containment(content, rec.content)
        if (sim > bestSim) {
          bestSim = sim
          best = rec
        }
      }
      if (best && bestSim >= this.config.merge.similarityThreshold) {
        const next = this.#norm({
          ...best,
          content,
          tags: [...new Set([...best.tags, ...tags])],
          updatedAt: now,
          lastAccessedAt: now,
          accessCount: best.accessCount + 1,
          source: input.source ?? best.source,
        })
        await this.#write(next)
        return {
          action: 'merged',
          record: { ...next },
          similarity: Math.round(bestSim * 100) / 100,
          evicted: [],
        }
      }
    }

    const id = `mem_${now}_${Math.random().toString(36).slice(2, 6)}`
    const record = this.#norm({
      id,
      tier,
      content,
      tags,
      source: input.source ?? null,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: now,
      accessCount: 0,
      expiresAt: null,
      stale: false,
    })
    await this.#write(record)
    this.meta = { ...this.meta, savedCount: this.meta.savedCount + 1 }
    await this.domain.global.set(this.meta)
    const evicted = await this.#enforceCapacity(now, record.id)
    return { action: 'created', record: { ...record }, evicted }
  }

  /**
   * Fixed-capacity eviction. Once the store holds more than capacity.max
   * records, evict the least-used non-permanent memory; ties prefer older
   * short-term records first, then long-term, then frequent. The record that
   * was just saved is never the victim; when nothing evictable remains
   * (only permanent memories), the cap softens instead.
   */
  async #enforceCapacity(now, protectId) {
    const max = this.config.capacity.max
    const evicted = []
    if (max > 0) {
      while (this.byId.size > max) {
        const candidate = this.#evictionCandidate(now, protectId)
        if (!candidate) break
        await this.#delete(candidate)
        evicted.push({
          id: candidate.id,
          tier: candidate.tier,
          content: candidate.content.slice(0, 60),
        })
      }
    }
    if (evicted.length) {
      this.meta = { ...this.meta, evictedCount: (this.meta.evictedCount ?? 0) + evicted.length }
      await this.domain.global.set(this.meta)
    }
    return evicted
  }

  #evictionCandidate(now, protectId) {
    const newbornMs = this.config.capacity.newbornHours * 3600000
    const halfLifeDays = this.config.aging.halfLifeDays
    const pool = [...this.byId.values()].filter(
      (r) => r.tier !== 'permanent' && r.id !== protectId,
    )
    if (!pool.length) return null
    const protectedIds = new Set(
      newbornMs > 0 ? pool.filter((r) => now - r.createdAt < newbornMs).map((r) => r.id) : [],
    )
    let candidates = pool.filter((r) => !protectedIds.has(r.id))
    if (!candidates.length) candidates = pool // hard cap wins over newborn protection
    const effective = (r) =>
      halfLifeDays > 0
        ? r.accessCount * Math.pow(0.5, (now - r.lastAccessedAt) / (halfLifeDays * DAY))
        : r.accessCount
    candidates.sort((a, b) => {
      const ca = effective(a)
      const cb = effective(b)
      if (ca !== cb) return ca - cb
      const ra = TIER_EVICTION_RANK[a.tier] ?? 1
      const rb = TIER_EVICTION_RANK[b.tier] ?? 1
      if (ra !== rb) return ra - rb
      return a.createdAt - b.createdAt
    })
    return candidates[0]
  }

  async search(query, opts = {}, now = Date.now()) {
    const limit = Math.min(50, Math.max(1, Math.floor(opts?.limit ?? 10)))
    const scored = this.#select(query, opts, now)
    const total = scored.length
    const top = scored.slice(0, limit)
    for (const { rec } of top) await this.#touch(rec, now)
    return {
      records: top.map((s) => ({ ...s.rec, score: Math.round(s.score * 1000) / 1000 })),
      total,
      truncated: total > top.length,
    }
  }

  async read(opts = {}, now = Date.now()) {
    if (opts?.id) {
      const rec = this.byId.get(String(opts.id))
      if (!rec) return { records: [], total: 0, truncated: false, error: `not found: ${opts.id}` }
      await this.#touch(rec, now)
      return { records: [{ ...rec }], total: 1, truncated: false }
    }
    const limit = Math.min(200, Math.max(1, Math.floor(opts?.limit ?? 30)))
    const tier = opts?.tier && TIERS.includes(opts.tier) ? opts.tier : null
    const includeStale = !!opts?.includeStale
    let pool = [...this.byId.values()].filter(
      (r) => (!tier || r.tier === tier) && (includeStale || !r.stale),
    )
    pool.sort((a, b) => this.#baseScore(b, now) - this.#baseScore(a, now) || b.updatedAt - a.updatedAt)
    const total = pool.length
    const top = pool.slice(0, limit)
    for (const rec of top) await this.#touch(rec, now)
    return { records: top.map((r) => ({ ...r })), total, truncated: total > top.length }
  }

  async forget(opts = {}, now = Date.now()) {
    const id = opts?.id ? String(opts.id) : null
    const query = opts?.query ? String(opts.query).trim() : ''
    if (id) {
      const rec = this.byId.get(id)
      if (!rec) return { deleted: [], preview: null, error: `not found: ${id}` }
      await this.#delete(rec)
      return { deleted: [{ id: rec.id, tier: rec.tier, content: rec.content }], preview: null }
    }
    if (!query) return { deleted: [], preview: null, error: 'id or query is required' }
    const scored = this.#select(query, { includeStale: true }, now)
    if (opts?.confirm !== true) {
      return {
        deleted: [],
        preview: {
          query,
          total: scored.length,
          sample: scored.slice(0, 10).map((s) => ({ id: s.rec.id, tier: s.rec.tier, content: s.rec.content })),
        },
      }
    }
    const deleted = []
    for (const { rec } of scored) {
      await this.#delete(rec)
      deleted.push({ id: rec.id, tier: rec.tier, content: rec.content })
    }
    return { deleted, preview: null }
  }

  async promote(id, targetTier, now = Date.now()) {
    if (!TIERS.includes(targetTier)) throw new Error(`unknown tier: ${targetTier}`)
    const rec = this.byId.get(String(id))
    if (!rec) throw new Error(`not found: ${id}`)
    if (rec.tier === targetTier) return { ...rec }
    const next = this.#norm({
      ...rec,
      tier: targetTier,
      updatedAt: now,
      expiresAt: null,
    })
    await this.#write(next)
    return { ...next }
  }

  async update(id, patch = {}, now = Date.now()) {
    const rec = this.byId.get(String(id))
    if (!rec) throw new Error(`not found: ${id}`)
    const tier = patch.tier && TIERS.includes(patch.tier) ? patch.tier : rec.tier
    const content =
      typeof patch.content === 'string' && patch.content.trim() ? patch.content.trim() : rec.content
    const tags = Array.isArray(patch.tags)
      ? patch.tags.map((t) => String(t).trim()).filter(Boolean)
      : rec.tags
    const next = this.#norm({
      ...rec,
      tier,
      content,
      tags,
      updatedAt: now,
      lastAccessedAt: now,
      // correcting a memory counts as a use
      accessCount: rec.accessCount + 1,
      expiresAt: null,
    })
    await this.#write(next)
    return { ...next }
  }

  async runMaintenance(now = Date.now()) {
    if (!this.domain) return null
    const decayed = []
    let staled = 0
    for (const rec of [...this.byId.values()]) {
      if (
        rec.tier === 'frequent' &&
        now - rec.lastAccessedAt > this.config.promotion.decayDays * DAY
      ) {
        await this.#write({ ...rec, tier: 'longterm', updatedAt: now })
        decayed.push(rec.id)
        continue
      }
      if (
        this.config.maintenance.staleDays > 0 &&
        rec.tier === 'longterm' &&
        !rec.stale &&
        now - rec.lastAccessedAt > this.config.maintenance.staleDays * DAY
      ) {
        await this.#write({ ...rec, stale: true, updatedAt: now })
        staled++
      }
    }
    this.meta = { ...this.meta, lastCleanupAt: now }
    await this.domain.global.set(this.meta)
    return { expired: [], decayed, staled }
  }

  overview(now = Date.now()) {
    const counts = { permanent: 0, longterm: 0, frequent: 0, shortterm: 0 }
    let stale = 0
    for (const r of this.byId.values()) {
      if (counts[r.tier] != null) counts[r.tier]++
      if (r.stale) stale++
    }
    const recent = [...this.byId.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 5)
      .map((r) => ({ ...r }))
    return {
      counts,
      stale,
      capacity: { max: this.config.capacity.max, used: this.byId.size },
      meta: { ...this.meta },
      recent,
    }
  }

  /** System-prompt context text: budgeted digest of the four tiers. Cached ~60s. */
  digest(now = Date.now()) {
    if (this._digest && now - this._digestAt < 60000) return this._digest
    const inj = this.config.injection
    let used = 0
    const lines = []
    const add = (label, recs) => {
      for (const r of recs) {
        const tag = r.tags.length ? '  #' + r.tags.join(' #') : ''
        const line = `- [${label}] ${r.content}${tag}`
        const t = estimateTokens(line)
        if (used + t > inj.maxTokens) return false
        used += t
        lines.push(line)
      }
      return true
    }
    const notExpired = (r) => !(r.tier === 'shortterm' && r.expiresAt != null && r.expiresAt < now)
    const alive = [...this.byId.values()].filter((r) => !r.stale && notExpired(r))
    const perm = alive
      .filter((r) => r.tier === 'permanent')
      .sort((a, b) => b.lastAccessedAt - a.lastAccessedAt)
      .slice(0, inj.permanentMax)
    const freq = alive
      .filter((r) => r.tier === 'frequent')
      .sort((a, b) => this.#baseScore(b, now) - this.#baseScore(a, now))
      .slice(0, inj.frequentTopK)
    const lt = alive
      .filter((r) => r.tier === 'longterm')
      .sort((a, b) => this.#baseScore(b, now) - this.#baseScore(a, now))
      .slice(0, inj.longtermMax)
    const stt = alive
      .filter((r) => r.tier === 'shortterm')
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, inj.shorttermMax)
    add('permanent', perm) && add('frequent', freq) && add('long-term', lt) && add('short-term', stt)
    const text = lines.length
      ? '## Cross-session memory (injected by the memory plugin; call memory_search to retrieve more)\n' +
        lines.join('\n')
      : ''
    this._digest = text
    this._digestAt = now
    return text
  }

  exportAll() {
    return { records: [...this.byId.values()].map((r) => ({ ...r })), meta: { ...this.meta } }
  }

  async wipeAll(now = Date.now()) {
    for (const tier of TIERS) {
      const keys = [...this.domain.table(tier).keys()]
      if (keys.length) await this.domain.table(tier).deleteMany(keys)
    }
    this.byId.clear()
    this.index.clear()
    this._digest = null
    this.meta = {
      lastCleanupAt: now,
      savedCount: 0,
      deletedCount: this.meta.deletedCount,
      evictedCount: this.meta.evictedCount ?? 0,
    }
    await this.domain.global.set(this.meta)
  }
}
