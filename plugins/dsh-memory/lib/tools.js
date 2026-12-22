import { TIERS } from './store.js'

const TIER_DESC =
  'permanent = facts to remember forever (identity, core preferences); never auto-evicted. ' +
  'longterm = project knowledge, decisions, lessons. ' +
  'frequent = high-value points used often (usually managed automatically by usage). ' +
  'shortterm = context that only matters right now; first evicted when the fixed memory capacity is full.'

const tierParam = {
  type: 'string',
  enum: [...TIERS],
  description: `Memory tier. ${TIER_DESC} Defaults to longterm.`,
}

function cardText(value) {
  return typeof value?.summary === 'string' && value.summary
    ? value.summary
    : JSON.stringify(value ?? {})
}

function output(extraProps = {}) {
  return {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        summary: { type: 'string' },
        ...extraProps,
      },
    },
    render: (args, value) => [{ type: 'text', text: cardText(value) }],
  }
}

function truncate(text, max) {
  const s = String(text ?? '')
  return s.length <= max ? s : s.slice(0, max - 1) + '…'
}

export function buildTools(store, config) {
  return [
    {
      name: 'memory_save',
      description:
        'Save a fact to cross-session memory so every future session can recall it. Use it when the user asks to remember something, states a durable preference, or shares important project knowledge. Highly similar existing memories are updated in place instead of duplicated; correcting or restating a memory counts as a use. When the fixed memory capacity is full, the least-used non-permanent memories are evicted (reported in the result).',
      parameters: {
        type: 'object',
        properties: {
          content: {
            type: 'string',
            description:
              'The memory itself, self-contained in one or a few sentences (no references like "above" or "just now").',
          },
          tier: tierParam,
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Topic tags that help retrieval, e.g. ["user-preference"].',
          },
        },
        required: ['content'],
        additionalProperties: false,
      },
      output: output({
        action: { type: 'string' },
        id: { type: 'string' },
        tier: { type: 'string' },
        evicted: { type: 'array', items: { type: 'object' } },
      }),
      async execute(args) {
        const a = args ?? {}
        const r = await store.save({
          content: a.content,
          tier: a.tier,
          tags: a.tags,
          source: 'model',
        })
        const evicted = r.evicted ?? []
        return {
          ok: true,
          action: r.action,
          id: r.record.id,
          tier: r.record.tier,
          // lossless JSON: omit rather than emit undefined on non-merged paths
          ...(r.similarity !== undefined ? { similarity: r.similarity } : {}),
          evicted,
          summary:
            `Memory ${r.action} [${r.record.tier}] ${truncate(r.record.content, 80)} (id: ${r.record.id})` +
            (r.action === 'merged' ? ` — merged with an existing similar memory (similarity ${r.similarity})` : '') +
            (evicted.length
              ? ` — capacity eviction removed ${evicted.length} low-use memories: ${evicted.map((e) => `${e.id} [${e.tier}]`).join(', ')}`
              : ''),
        }
      },
    },
    {
      name: 'memory_search',
      description:
        'Search cross-session memory by keywords or topic. Use it when the injected memory digest does not already answer the question or the user refers to earlier conversations, preferences, or decisions.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keywords or a phrase to search for.' },
          tier: tierParam,
          limit: { type: 'number', description: 'Maximum results, 1-50. Defaults to 10.' },
          includeStale: {
            type: 'boolean',
            description: 'Include stale archived long-term memories. Defaults to false.',
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: output({ total: { type: 'number' }, truncated: { type: 'boolean' } }),
      async execute(args) {
        const a = args ?? {}
        const r = await store.search(a.query, { tier: a.tier, limit: a.limit, includeStale: a.includeStale })
        return {
          ok: true,
          total: r.total,
          truncated: r.truncated,
          records: r.records,
          summary:
            `${r.records.length} of ${r.total} matching memories` +
            (r.truncated ? ' (list truncated)' : '') +
            (r.records.length
              ? ': ' + r.records.map((x) => `[${x.tier}] ${truncate(x.content, 60)}`).join(' | ')
              : ''),
        }
      },
    },
    {
      name: 'memory_read',
      description:
        'Read one memory by id, or browse a whole tier ranked by relevance. Prefer memory_search for keyword lookups.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Exact memory id (mem_...). Returns that single record.' },
          tier: tierParam,
          limit: { type: 'number', description: 'Maximum records when browsing a tier, up to 200. Defaults to 30.' },
          includeStale: {
            type: 'boolean',
            description: 'Include stale archived long-term memories. Defaults to false.',
          },
        },
        additionalProperties: false,
      },
      output: output({ total: { type: 'number' }, truncated: { type: 'boolean' } }),
      async execute(args) {
        const a = args ?? {}
        const r = await store.read({ id: a.id, tier: a.tier, limit: a.limit, includeStale: a.includeStale })
        if (r.error) return { ok: false, error: r.error, summary: r.error }
        return {
          ok: true,
          total: r.total,
          truncated: r.truncated,
          records: r.records,
          summary:
            `${r.records.length} of ${r.total} memories` +
            (r.truncated ? ' (list truncated — narrow with memory_search)' : ''),
        }
      },
    },
    {
      name: 'memory_forget',
      description:
        'Delete memories. Deleting a permanent memory means the user explicitly asked to forget that fact. With a query, first returns a preview; pass confirm=true to delete everything the query matches.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Delete exactly this memory id.' },
          query: { type: 'string', description: 'Delete every memory matching these keywords.' },
          confirm: {
            type: 'boolean',
            description: 'Required true to actually delete by query; false or omitted returns a preview only.',
          },
        },
        additionalProperties: false,
      },
      output: output({ deletedCount: { type: 'number' } }),
      async execute(args) {
        const a = args ?? {}
        const r = await store.forget({ id: a.id, query: a.query, confirm: a.confirm })
        if (r.error) return { ok: false, error: r.error, summary: r.error }
        if (r.preview) {
          return {
            ok: true,
            preview: r.preview,
            summary:
              `Query matches ${r.preview.total} memories; nothing deleted yet. Sample: ` +
              (r.preview.sample.map((x) => `[${x.tier}] ${truncate(x.content, 50)}`).join(' | ') || 'none') +
              '. Call again with confirm=true to delete them.',
          }
        }
        return {
          ok: true,
          deleted: r.deleted,
          deletedCount: r.deleted.length,
          summary: `Deleted ${r.deleted.length} memories: ` + r.deleted.map((x) => `${x.id} [${x.tier}]`).join(', '),
        }
      },
    },
    {
      name: 'memory_list',
      description:
        'Overview of cross-session memory: record counts per tier, stale count, totals, and the most recently updated memories. Cheap way to check what is remembered.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: output(),
      async execute() {
        const o = store.overview()
        return {
          ok: true,
          counts: o.counts,
          stale: o.stale,
          meta: o.meta,
          recent: o.recent,
          summary:
            `Memories — permanent: ${o.counts.permanent}, longterm: ${o.counts.longterm} (${o.stale} stale), ` +
            `frequent: ${o.counts.frequent}, shortterm: ${o.counts.shortterm}; ` +
            `total saved ${o.meta.savedCount}, deleted ${o.meta.deletedCount}.`,
        }
      },
    },
    {
      name: 'memory_promote',
      description:
        'Move a memory between tiers, e.g. promote a long-term project fact to frequent so it is always injected, or promote a fact to permanent at the user request. Moves keep the memory id and history.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Exact memory id (mem_...).' },
          targetTier: tierParam,
        },
        required: ['id', 'targetTier'],
        additionalProperties: false,
      },
      output: output(),
      async execute(args) {
        const a = args ?? {}
        const rec = await store.promote(a.id, a.targetTier)
        return {
          ok: true,
          record: rec,
          summary: `Memory ${rec.id} moved to [${rec.tier}]: ${truncate(rec.content, 80)}`,
        }
      },
    },
  ]
}
