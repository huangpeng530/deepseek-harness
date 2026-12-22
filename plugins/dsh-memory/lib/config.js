function num(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

export function normalizeConfig(raw = {}) {
  const inj = raw.injection ?? {}
  const promo = raw.promotion ?? {}
  const mt = raw.maintenance ?? {}
  const cap = raw.capture ?? {}
  const mg = raw.merge ?? {}
  const se = raw.search ?? {}
  const capacity = raw.capacity ?? {}
  const aging = raw.aging ?? {}
  return {
    injection: {
      enabled: bool(inj.enabled, true),
      maxTokens: Math.max(200, num(inj.maxTokens, 1200)),
      permanentMax: Math.max(1, num(inj.permanentMax, 20)),
      frequentTopK: Math.max(1, num(inj.frequentTopK, 10)),
      longtermMax: Math.max(1, num(inj.longtermMax, 15)),
      shorttermMax: Math.max(1, num(inj.shorttermMax, 10)),
    },
    promotion: {
      accessThreshold: Math.max(1, num(promo.accessThreshold, 5)),
      decayDays: num(promo.decayDays, 14),
    },
    capacity: {
      // Fixed total record capacity; 0 disables the cap (no eviction).
      max: Math.max(0, num(capacity.max, 500)),
      // Newborn protection: records younger than this are not eviction
      // candidates unless every non-permanent record is still protected.
      newbornHours: num(capacity.newbornHours, 24),
    },
    aging: {
      // Access-count aging: idle time halves the effective count every
      // halfLifeDays, so once-popular but obsolete memories become evictable.
      // 0 turns aging off (raw accessCount ordering).
      halfLifeDays: num(aging.halfLifeDays, 30),
    },
    maintenance: {
      enabled: bool(mt.enabled, true),
      minIntervalMs: Math.max(5000, num(mt.minIntervalMs, 60000)),
      // Automatic stale archiving of idle long-term memories; 0 = off.
      staleDays: num(mt.staleDays, 0),
    },
    capture: {
      enabled: bool(cap.enabled, false),
      maxChars: Math.max(40, num(cap.maxChars, 200)),
    },
    merge: {
      enabled: bool(mg.enabled, true),
      similarityThreshold: Math.min(1, Math.max(0.3, num(mg.similarityThreshold, 0.6))),
    },
    search: { engine: se.engine === 'scan' ? 'scan' : 'index' },
    locale: raw.locale === 'en' ? 'en' : 'zh',
  }
}
