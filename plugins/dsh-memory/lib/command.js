import { TIERS } from './store.js'

const strings = {
  zh: {
    cmdDescription: '查看与管理跨会话记忆（dsh-memory）',
    cmdHint: '留空=概览；permanent|longterm|frequent|shortterm=查看该层；search <关键字>=搜索；forget <id>=删除一条',
    unknown: '未知子命令。可用：概览（留空）、permanent / longterm / frequent / shortterm、search <关键字>、forget <id>',
    overviewTitle: '记忆概览（dsh-memory）',
    capacityLine: (used, max) => `容量 ${used}/${max}`,
    staleSuffix: '条（含 stale ',
    totalLine: '累计保存',
    deletedLine: '删除',
    recentTitle: '最近更新：',
    none: '（暂无记忆）',
    forgetDone: '已删除',
    notFound: '未找到该记忆 id',
    searchTitle: '搜索结果',
  },
  en: {
    cmdDescription: 'Inspect and manage cross-session memory (dsh-memory)',
    cmdHint: 'empty=overview; permanent|longterm|frequent|shortterm=view tier; search <keywords>; forget <id>',
    unknown: 'Unknown subcommand. Available: overview (empty), permanent / longterm / frequent / shortterm, search <keywords>, forget <id>',
    overviewTitle: 'Memory overview (dsh-memory)',
    capacityLine: (used, max) => `Capacity ${used}/${max}`,
    staleSuffix: ' (incl. stale ',
    totalLine: 'saved',
    deletedLine: 'deleted',
    recentTitle: 'Recently updated:',
    none: '(no memories yet)',
    forgetDone: 'Deleted',
    notFound: 'Memory id not found',
    searchTitle: 'Search results',
  },
}

function fmtRecord(r, locale) {
  const tag = r.tags?.length ? '  #' + r.tags.join(' #') : ''
  const time = new Date(r.updatedAt).toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN')
  return `- [${r.tier}] ${r.content}${tag}（${r.id}，${time}）`
}

export function buildCommand(store, config) {
  const t = strings[config.locale] ?? strings.zh
  return {
    name: 'memory',
    description: t.cmdDescription,
    input: { hint: t.cmdHint },
    async handler({ rawInput }) {
      try {
        const line = String(rawInput ?? '').trim()
        if (!line) {
          const o = store.overview()
          const lines = [
            `## ${t.overviewTitle}`,
            `- permanent: ${o.counts.permanent}`,
            `- longterm: ${o.counts.longterm}${o.stale ? ` ${t.staleSuffix}${o.stale}）` : ''}`,
            `- frequent: ${o.counts.frequent}`,
            `- shortterm: ${o.counts.shortterm}`,
            ...(o.capacity?.max > 0 ? [`- ${t.capacityLine(o.capacity.used, o.capacity.max)}`] : []),
            `- ${t.totalLine} ${o.meta.savedCount} / ${t.deletedLine} ${o.meta.deletedCount}`,
            '',
            t.recentTitle,
            ...(o.recent.length ? o.recent.map((r) => fmtRecord(r, config.locale)) : [t.none]),
          ]
          return { kind: 'success', text: lines.join('\n') }
        }
        const sp = line.indexOf(' ')
        const head = (sp === -1 ? line : line.slice(0, sp)).toLowerCase()
        const rest = sp === -1 ? '' : line.slice(sp + 1).trim()
        if (TIERS.includes(head)) {
          const r = await store.read({ tier: head, limit: 30 })
          const lines = [
            `## ${head}（${r.total}）`,
            ...(r.records.length ? r.records.map((x) => fmtRecord(x, config.locale)) : [t.none]),
          ]
          if (r.truncated) lines.push('…')
          return { kind: 'success', text: lines.join('\n') }
        }
        if (head === 'search') {
          if (!rest) return { kind: 'error', text: 'search <keywords>' }
          const r = await store.search(rest, { limit: 10 })
          const lines = [
            `## ${t.searchTitle}（${r.records.length}/${r.total}）`,
            ...(r.records.length ? r.records.map((x) => fmtRecord(x, config.locale)) : [t.none]),
          ]
          return { kind: 'success', text: lines.join('\n') }
        }
        if (head === 'forget') {
          if (!rest) return { kind: 'error', text: 'forget <id>' }
          const r = await store.forget({ id: rest })
          if (r.error) return { kind: 'error', text: `${t.notFound}：${rest}` }
          return { kind: 'success', text: `${t.forgetDone} ${r.deleted.length} 条` }
        }
        return { kind: 'error', text: t.unknown }
      } catch (error) {
        return { kind: 'error', text: String(error?.message ?? error) }
      }
    },
  }
}
