window.__ModuleLoader__.load({
  id: '@local/dsh-memory',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ZH = (navigator.language || '').toLowerCase().startsWith('zh')
    const T = ZH
      ? {
          title: '跨会话记忆',
          sideLabel: '记忆',
          refresh: '刷新',
          export: '导出 JSON',
          wipe: '清空全部',
          wipeConfirm: '再点一次确认清空',
          searchPlaceholder: '搜索记忆…',
          loading: '加载中…',
          empty: '暂无记忆。在任意会话里说「记住…」即可保存。',
          loadFailed: '加载失败：',
          all: '全部',
          permanent: '永久',
          longterm: '长期',
          frequent: '常用',
          shortterm: '短期',
          staleLabel: '已归档',
          staleTag: 'stale',
          capacity: '容量',
          access: '次访问',
          edit: '编辑',
          delete: '删除',
          save: '保存',
          cancel: '取消',
          editTags: '标签（逗号分隔）',
          deleted: '已删除',
          saved: '已保存',
          truncatedNote: '仅显示最近 500 条',
          countsLine: (c, stale) =>
            `永久 ${c.permanent ?? 0} · 长期 ${c.longterm ?? 0} · 常用 ${c.frequent ?? 0} · 短期 ${c.shortterm ?? 0}` +
            (stale ? ` · 归档 ${stale}` : ''),
        }
      : {
          title: 'Cross-session memory',
          sideLabel: 'Memory',
          refresh: 'Refresh',
          export: 'Export JSON',
          wipe: 'Wipe all',
          wipeConfirm: 'Click again to confirm',
          searchPlaceholder: 'Search memories…',
          loading: 'Loading…',
          empty: 'No memories yet. Say "remember…" in any session to save one.',
          loadFailed: 'Load failed: ',
          all: 'All',
          permanent: 'Permanent',
          longterm: 'Long-term',
          frequent: 'Frequent',
          shortterm: 'Short-term',
          staleLabel: 'Archived',
          staleTag: 'stale',
          capacity: 'Capacity',
          access: 'accesses',
          edit: 'Edit',
          delete: 'Delete',
          save: 'Save',
          cancel: 'Cancel',
          editTags: 'Tags (comma separated)',
          deleted: 'Deleted',
          saved: 'Saved',
          truncatedNote: 'showing the latest 500',
          countsLine: (c, stale) =>
            `Permanent ${c.permanent ?? 0} · Long-term ${c.longterm ?? 0} · Frequent ${c.frequent ?? 0} · Short-term ${c.shortterm ?? 0}` +
            (stale ? ` · Archived ${stale}` : ''),
        }

    const TIER_ORDER = ['permanent', 'longterm', 'frequent', 'shortterm']

    const CSS = `
/* Page skeleton follows the shipped Plugin Manager page: the root fills the
   main panel (height:100%) and one inner body (min-height:0) owns the scroll —
   the main panel container itself never scrolls. */
.dshm-page { display: flex; flex-direction: column; align-items: center; box-sizing: border-box; height: 100%; padding: 0 24px; color: var(--dsw-alias-label-primary); font-size: 14px; overflow: hidden; }
.dshm-page > * { flex: none; width: 100%; max-width: 980px; }
.dshm-scroll { flex: 1 1 auto; min-height: 0; overflow-x: hidden; overflow-y: auto; display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 16px 0 48px; }
.dshm-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding-top: 28px; }
.dshm-title { font-size: 20px; font-weight: 600; margin: 0; }
.dshm-sub { color: var(--dsw-alias-label-secondary); font-size: 12.5px; margin-top: 4px; }
.dshm-actions { display: flex; gap: 8px; flex-shrink: 0; }
.dshm-btn { border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border-radius: 8px; padding: 6px 12px; font-size: 13px; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; font-family: inherit; }
.dshm-btn:hover { background: var(--dsw-alias-bg-layer-2); }
.dshm-btn:disabled { opacity: 0.55; cursor: default; }
.dshm-btn-primary { background: var(--dsw-alias-brand-primary); border-color: transparent; color: #fff; }
.dshm-btn-danger { color: var(--dsw-alias-state-error-primary); }
.dshm-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
.dshm-chip { border: 1px solid var(--dsw-alias-border-l1); background: transparent; color: var(--dsw-alias-label-secondary); border-radius: 999px; padding: 4px 12px; font-size: 12.5px; cursor: pointer; font-family: inherit; }
.dshm-chip-on { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); }
.dshm-search { flex: 1; min-width: 160px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border-radius: 8px; padding: 6px 10px; font-size: 13px; outline: none; font-family: inherit; }
.dshm-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.dshm-row { border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); border-radius: 10px; padding: 10px 12px; }
.dshm-row-stale { opacity: 0.6; }
.dshm-rowhead { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.dshm-badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); }
.dshm-badge-permanent { color: var(--dsw-alias-brand-primary); }
.dshm-badge-frequent { color: var(--dsw-alias-state-warn-primary); }
.dshm-badge-shortterm { color: var(--dsw-alias-state-idle-primary); }
.dshm-staletag { font-size: 11px; color: var(--dsw-alias-state-warn-primary); }
.dshm-meta { margin-left: auto; font-size: 11.5px; color: var(--dsw-alias-label-secondary); }
.dshm-content { white-space: pre-wrap; word-break: break-word; line-height: 1.55; }
.dshm-rowfoot { display: flex; align-items: center; gap: 10px; margin-top: 8px; }
.dshm-tags { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dshm-grow { flex: 1; }
.dshm-linkbtn { border: none; background: transparent; color: var(--dsw-alias-brand-primary); font-size: 12.5px; cursor: pointer; padding: 2px 4px; font-family: inherit; }
.dshm-linkbtn-danger { color: var(--dsw-alias-state-error-primary); }
.dshm-edit { display: flex; flex-direction: column; gap: 8px; }
.dshm-textarea { width: 100%; min-height: 72px; resize: vertical; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); border-radius: 8px; padding: 8px 10px; font-size: 13.5px; font-family: inherit; line-height: 1.5; box-sizing: border-box; }
.dshm-input { border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); border-radius: 8px; padding: 6px 10px; font-size: 13px; font-family: inherit; }
.dshm-editrow { display: flex; gap: 8px; }
.dshm-empty { color: var(--dsw-alias-label-secondary); padding: 32px 0; text-align: center; }
.dshm-error { border: 1px solid var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); border-radius: 8px; padding: 8px 12px; margin-bottom: 10px; font-size: 13px; }
.dshm-toast { position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; padding: 8px 16px; font-size: 13px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18); z-index: 50; }
.dshm-sidebtn { display: flex; align-items: center; gap: 6px; border: none; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; padding: 6px 10px; border-radius: 8px; cursor: pointer; }
.dshm-sidebtn:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
`

    function fmtTime(ms) {
      try {
        return new Date(ms).toLocaleString(ZH ? 'zh-CN' : 'en-US', {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        })
      } catch {
        return ''
      }
    }

    function MemoryPage() {
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [filter, setFilter] = React.useState('all')
      const [query, setQuery] = React.useState('')
      const [editing, setEditing] = React.useState(null)
      const [busyId, setBusyId] = React.useState(null)
      const [toast, setToast] = React.useState(null)
      const [wipeArmed, setWipeArmed] = React.useState(false)
      const toastTimer = React.useRef(null)

      const showToast = (text) => {
        setToast(text)
        if (toastTimer.current) clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(() => setToast(null), 2500)
      }

      const load = React.useCallback(async () => {
        setLoading(true)
        try {
          const res = await fetch('/api/memory-ui/list', { headers: { Accept: 'application/json' } })
          if (!res.ok) throw new Error('HTTP ' + res.status)
          setData(await res.json())
          setError(null)
        } catch (e) {
          setError(String(e?.message ?? e))
        } finally {
          setLoading(false)
        }
      }, [])

      React.useEffect(() => {
        load()
        return () => {
          if (toastTimer.current) clearTimeout(toastTimer.current)
        }
      }, [load])

      const post = async (path, body) => {
        const res = await fetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        })
        const value = await res.json().catch(() => ({}))
        if (!res.ok || value.ok === false) throw new Error(value.error || 'HTTP ' + res.status)
        return value
      }

      const onDelete = async (id) => {
        setBusyId(id)
        try {
          await post('/api/memory-ui/delete', { id })
          showToast(T.deleted)
          await load()
        } catch (e) {
          setError(String(e?.message ?? e))
        } finally {
          setBusyId(null)
        }
      }

      const onSave = async () => {
        if (!editing) return
        setBusyId(editing.id)
        try {
          await post('/api/memory-ui/update', {
            id: editing.id,
            content: editing.content,
            tags: editing.tags.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
            tier: editing.tier,
          })
          setEditing(null)
          showToast(T.saved)
          await load()
        } catch (e) {
          setError(String(e?.message ?? e))
        } finally {
          setBusyId(null)
        }
      }

      const onWipe = async () => {
        if (!wipeArmed) {
          setWipeArmed(true)
          setTimeout(() => setWipeArmed(false), 4000)
          return
        }
        setWipeArmed(false)
        try {
          await post('/api/memory-ui/wipe', { confirm: true })
          await load()
        } catch (e) {
          setError(String(e?.message ?? e))
        }
      }

      const q = query.trim().toLowerCase()
      const matches = (r) =>
        !q ||
        r.content.toLowerCase().includes(q) ||
        (r.tags ?? []).some((t) => t.toLowerCase().includes(q))
      const visible = (data?.records ?? []).filter((r) => {
        if (filter === 'stale') return r.stale && matches(r)
        if (r.stale) return false
        if (filter !== 'all' && r.tier !== filter) return false
        return matches(r)
      })

      const chips = [
        { key: 'all', label: T.all },
        { key: 'permanent', label: T.permanent },
        { key: 'longterm', label: T.longterm },
        { key: 'frequent', label: T.frequent },
        { key: 'shortterm', label: T.shortterm },
        { key: 'stale', label: T.staleLabel },
      ]

      return h(
        'div',
        { className: 'dshm-page' },
        h('style', null, CSS),
        h(
          'header',
          { className: 'dshm-header' },
          h(
            'div',
            null,
            h('h1', { className: 'dshm-title' }, T.title),
            data &&
              h(
                'div',
                { className: 'dshm-sub' },
                T.countsLine(data.counts ?? {}, data.stale ?? 0) +
                  (data.capacity?.max > 0
                    ? ' · ' + T.capacity + ' ' + data.capacity.used + '/' + data.capacity.max
                    : '') +
                  (data.truncated ? ' · ' + T.truncatedNote : ''),
              ),
          ),
          h(
            'div',
            { className: 'dshm-actions' },
            h('button', { className: 'dshm-btn', onClick: load }, T.refresh),
            h('a', { className: 'dshm-btn', href: '/api/memory-ui/export' }, T.export),
            h(
              'button',
              { className: 'dshm-btn dshm-btn-danger', onClick: onWipe },
              wipeArmed ? T.wipeConfirm : T.wipe,
            ),
          ),
        ),
        h(
          'div',
          { className: 'dshm-toolbar' },
          chips.map((f) =>
            h(
              'button',
              {
                key: f.key,
                className: 'dshm-chip' + (filter === f.key ? ' dshm-chip-on' : ''),
                onClick: () => setFilter(f.key),
              },
              f.label,
            ),
          ),
          h('input', {
            className: 'dshm-search',
            value: query,
            placeholder: T.searchPlaceholder,
            onChange: (e) => setQuery(e.target.value),
          }),
        ),
        h(
          'div',
          { className: 'dshm-scroll' },
        error && h('div', { className: 'dshm-error' }, T.loadFailed + error),
        loading && !data && h('div', { className: 'dshm-empty' }, T.loading),
        data && !loading && visible.length === 0 && h('div', { className: 'dshm-empty' }, T.empty),
        h(
          'ul',
          { className: 'dshm-list' },
          visible.map((r) => {
            const isEditing = editing?.id === r.id
            return h(
              'li',
              { key: r.id, className: 'dshm-row' + (r.stale ? ' dshm-row-stale' : '') },
              h(
                'div',
                { className: 'dshm-rowhead' },
                h('span', { className: 'dshm-badge dshm-badge-' + r.tier }, T[r.tier] ?? r.tier),
                r.stale && h('span', { className: 'dshm-staletag' }, T.staleTag),
                h(
                  'span',
                  { className: 'dshm-meta' },
                  `${fmtTime(r.updatedAt)} · ${r.accessCount ?? 0} ${T.access}`,
                ),
              ),
              isEditing
                ? h(
                    'div',
                    { className: 'dshm-edit' },
                    h('textarea', {
                      className: 'dshm-textarea',
                      value: editing.content,
                      onChange: (e) => setEditing({ ...editing, content: e.target.value }),
                    }),
                    h('input', {
                      className: 'dshm-input',
                      value: editing.tags,
                      placeholder: T.editTags,
                      onChange: (e) => setEditing({ ...editing, tags: e.target.value }),
                    }),
                    h(
                      'select',
                      {
                        className: 'dshm-input',
                        value: editing.tier,
                        onChange: (e) => setEditing({ ...editing, tier: e.target.value }),
                      },
                      TIER_ORDER.map((t) => h('option', { key: t, value: t }, T[t] ?? t)),
                    ),
                    h(
                      'div',
                      { className: 'dshm-editrow' },
                      h(
                        'button',
                        {
                          className: 'dshm-btn dshm-btn-primary',
                          disabled: busyId === r.id,
                          onClick: onSave,
                        },
                        T.save,
                      ),
                      h(
                        'button',
                        { className: 'dshm-btn', onClick: () => setEditing(null) },
                        T.cancel,
                      ),
                    ),
                  )
                : h('div', { className: 'dshm-content' }, r.content),
              !isEditing &&
                h(
                  'div',
                  { className: 'dshm-rowfoot' },
                  (r.tags ?? []).length > 0 &&
                    h('span', { className: 'dshm-tags' }, r.tags.map((t) => '#' + t).join(' ')),
                  h('span', { className: 'dshm-grow' }),
                  h(
                    'button',
                    {
                      className: 'dshm-linkbtn',
                      disabled: busyId === r.id,
                      onClick: () =>
                        setEditing({
                          id: r.id,
                          content: r.content,
                          tags: (r.tags ?? []).join(', '),
                          tier: r.tier,
                        }),
                    },
                    T.edit,
                  ),
                  h(
                    'button',
                    {
                      className: 'dshm-linkbtn dshm-linkbtn-danger',
                      disabled: busyId === r.id,
                      onClick: () => onDelete(r.id),
                    },
                    T.delete,
                  ),
                ),
            )
          }),
        ),
        ),
        toast && h('div', { className: 'dshm-toast' }, toast),
      )
    }

    function SideButton({ onOpen }) {
      return h(
        'button',
        { className: 'dshm-sidebtn', title: T.title, onClick: onOpen },
        h(
          'svg',
          { width: 14, height: 14, viewBox: '0 0 64 64', 'aria-hidden': true },
          h('rect', { x: 8, y: 10, width: 48, height: 10, rx: 5, fill: 'currentColor' }),
          h('rect', { x: 12, y: 26, width: 40, height: 10, rx: 5, fill: 'currentColor', opacity: 0.75 }),
          h('rect', { x: 8, y: 42, width: 44, height: 10, rx: 5, fill: 'currentColor', opacity: 0.5 }),
        ),
        h('span', null, T.sideLabel),
      )
    }

    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        const openPage = () => {
          try {
            ctx.layout?.selectPanel('memory')
          } catch {
            // the panel registers with this same bundle; a missing layout only blocks the shortcut
          }
        }
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: 'memory' }, MemoryPage),
        )
        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register(
            { name: 'sidebar.footer.action', id: 'memory-page', order: 6, label: T.title },
            () => h(SideButton, { onOpen: openPage }),
          ),
        )
      },
    }
  },
})
