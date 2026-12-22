const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const CJK_SEQ_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g
const WORD_RE = /[a-z0-9][a-z0-9_'+./-]*/g

export function tokenize(text) {
  const out = new Set()
  if (text == null) return out
  const s = String(text).toLowerCase()
  for (const m of s.matchAll(WORD_RE)) out.add(m[0])
  for (const m of s.matchAll(CJK_SEQ_RE)) {
    const seq = m[0]
    if (seq.length === 1) {
      out.add(seq)
      continue
    }
    for (let i = 0; i < seq.length - 1; i++) out.add(seq.slice(i, i + 2))
  }
  return out
}

function tokenWeight(token) {
  return token.length >= 2 ? 1 : 0.5
}

/**
 * In-memory inverted index over memory records.
 * Rebuilt incrementally on write/delete; reconstructed from domain state at open.
 */
export class SearchIndex {
  constructor() {
    this.byToken = new Map() // token -> Set<id>
    this.docs = new Map() // id -> Set<token>
  }

  add(id, text, tags = []) {
    this.remove(id)
    const set = tokenize(text)
    for (const tag of tags ?? []) {
      const t = String(tag).toLowerCase()
      if (t) set.add(t)
    }
    if (!set.size) return
    this.docs.set(id, set)
    for (const token of set) {
      let bucket = this.byToken.get(token)
      if (!bucket) {
        bucket = new Set()
        this.byToken.set(token, bucket)
      }
      bucket.add(id)
    }
  }

  remove(id) {
    const prev = this.docs.get(id)
    if (!prev) return
    for (const token of prev) {
      const bucket = this.byToken.get(token)
      if (bucket) {
        bucket.delete(id)
        if (!bucket.size) this.byToken.delete(token)
      }
    }
    this.docs.delete(id)
  }

  /** Map<id, matchScore 0..1> for a free-text query. Empty query -> empty map. */
  match(query) {
    const scores = new Map()
    const q = tokenize(query)
    if (!q.size) return scores
    let denom = 0
    for (const token of q) {
      const w = tokenWeight(token)
      denom += w
      const bucket = this.byToken.get(token)
      if (!bucket) continue
      for (const id of bucket) scores.set(id, (scores.get(id) ?? 0) + w)
    }
    if (!denom) return scores
    for (const [id, s] of scores) scores.set(id, Math.min(1, s / denom))
    return scores
  }

  clear() {
    this.byToken.clear()
    this.docs.clear()
  }
}

/** Jaccard similarity of two texts over their token sets (0..1). */
export function similarity(a, b) {
  const A = tokenize(a)
  const B = tokenize(b)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const t of A) if (B.has(t)) inter++
  return inter / (A.size + B.size - inter)
}

/**
 * Containment of two texts over their token sets (0..1):
 * intersection over the smaller set. Robust to rewording and length
 * differences, so a rewrite of one memory reads as the same memory.
 */
export function containment(a, b) {
  const A = tokenize(a)
  const B = tokenize(b)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const t of A) if (B.has(t)) inter++
  return inter / Math.min(A.size, B.size)
}

/** Rough token estimate: CJK chars count ~1 token each, other chars ~4 per token. */
export function estimateTokens(text) {
  const s = String(text ?? '')
  let cjk = 0
  for (const ch of s) if (CJK_RE.test(ch)) cjk++
  return cjk + Math.ceil((s.length - cjk) / 4)
}
