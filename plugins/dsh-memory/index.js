import { normalizeConfig } from './lib/config.js'
import { MemoryStore } from './lib/store.js'
import { buildTools } from './lib/tools.js'
import { buildCommand } from './lib/command.js'

export const inject = ['storageDomain', 'tools', 'systemPrompt', 'commands', 'webServer']

function throttle(fn, ms) {
  let last = 0
  let timer = null
  const run = () => {
    last = Date.now()
    timer = null
    try {
      fn()
    } catch {
      // maintenance failures never surface into the event feed
    }
  }
  const wrapped = () => {
    const now = Date.now()
    const remaining = ms - (now - last)
    if (remaining <= 0) {
      if (!timer) run()
    } else if (!timer) {
      timer = setTimeout(run, remaining)
    }
  }
  wrapped.cancel = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }
  return wrapped
}

function extractUserText(data) {
  const blocks = data?.content
  if (!Array.isArray(blocks)) return ''
  let text = ''
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      text += (text ? '\n' : '') + block.text
    }
  }
  return text.trim()
}

export async function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const store = new MemoryStore(config)
  const disposers = []

  await store.open(ctx)

  // Tools: Host-scope registrations reach every agent's root registry.
  if (ctx.tools) {
    for (const tool of buildTools(store, config)) {
      disposers.push(ctx.tools.register(tool))
    }
  }

  // Per-step context: a user-role snapshot refreshed before each model step,
  // so memories saved mid-session are visible on the next step without
  // touching the committed system head. interpolate:false keeps literal
  // braces in memory content from breaking assembly.
  if (ctx.systemPrompt && config.injection.enabled) {
    disposers.push(
      ctx.systemPrompt.context({
        name: 'memory',
        order: 8000,
        interpolate: false,
        text: () => {
          try {
            return store.digest()
          } catch {
            return ''
          }
        },
      }),
    )
  }

  // Human-facing /memory command.
  if (ctx.commands) {
    disposers.push(ctx.commands.register(buildCommand(store, config)))
  }

  // Browser management API: same-origin routes, authenticated peers only
  // (the default 'required' policy; an anonymous caller never reaches them).
  if (ctx.webServer) {
    const sendJson = (res, code, value, headers = {}) => {
      if (res.headersSent) return
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...headers,
      })
      res.end(JSON.stringify(value))
    }
    const readJson = (req) =>
      new Promise((resolve, reject) => {
        const chunks = []
        let size = 0
        req.on('data', (chunk) => {
          size += chunk.length
          if (size > 1048576) {
            reject(new Error('body too large'))
            req.destroy()
            return
          }
          chunks.push(chunk)
        })
        req.on('end', () => {
          try {
            resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
          } catch {
            reject(new Error('invalid JSON body'))
          }
        })
        req.on('error', reject)
      })

    const routes = [
      {
        kind: 'exact',
        path: '/api/memory-ui/list',
        async handler(req, res) {
          const now = Date.now()
          const overview = store.overview(now)
          const records = store
            .exportAll()
            .records.filter((r) => !(r.tier === 'shortterm' && r.expiresAt != null && r.expiresAt < now))
            .sort((a, b) => b.updatedAt - a.updatedAt)
          sendJson(res, 200, {
            ok: true,
            counts: overview.counts,
            stale: overview.stale,
            capacity: overview.capacity,
            meta: overview.meta,
            total: records.length,
            truncated: records.length > 500,
            records: records.slice(0, 500),
          })
        },
      },
      {
        kind: 'exact',
        path: '/api/memory-ui/update',
        async handler(req, res) {
          const body = await readJson(req)
          const record = await store.update(body.id, {
            content: body.content,
            tags: body.tags,
            tier: body.tier,
            ttlDays: body.ttlDays,
          })
          sendJson(res, 200, { ok: true, record })
        },
      },
      {
        kind: 'exact',
        path: '/api/memory-ui/delete',
        async handler(req, res) {
          const body = await readJson(req)
          const result = await store.forget({ id: body.id })
          if (result.error) return sendJson(res, 404, { ok: false, error: result.error })
          sendJson(res, 200, { ok: true, deleted: result.deleted })
        },
      },
      {
        kind: 'exact',
        path: '/api/memory-ui/wipe',
        async handler(req, res) {
          const body = await readJson(req)
          if (body.confirm !== true) {
            return sendJson(res, 400, { ok: false, error: 'confirm=true required' })
          }
          await store.wipeAll()
          sendJson(res, 200, { ok: true })
        },
      },
      {
        kind: 'exact',
        path: '/api/memory-ui/export',
        async handler(req, res) {
          const value = JSON.stringify(store.exportAll(), null, 2)
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': 'attachment; filename="dsh-memory-export.json"',
            'Cache-Control': 'no-store',
          })
          res.end(value)
        },
      },
    ]
    for (const route of routes) {
      try {
        disposers.push(ctx.webServer.register(route))
      } catch {
        // a route collision must not take the whole plugin down
      }
    }
  }

  // Maintenance (expiry / promotion / decay / stale) and optional auto-capture,
  // driven by durable session events. No polling.
  const captureState = new Map() // sessionId -> { text, at }
  const maintenance = throttle(
    () => {
      store.runMaintenance(Date.now()).catch(() => {})
    },
    config.maintenance.minIntervalMs,
  )
  disposers.push(
    ctx.on('session/event', (session, event) => {
      try {
        if (event?.type === 'turn/end') {
          if (config.maintenance.enabled) maintenance()
          const captured = captureState.get(session.id)
          if (config.capture.enabled && captured) {
            captureState.delete(session.id)
            store
              .save({
                content: captured.text,
                tier: 'shortterm',
                tags: ['auto'],
                source: String(session.id),
              })
              .catch(() => {})
          }
        } else if (event?.type === 'user/message') {
          if (config.capture.enabled) {
            const text = extractUserText(event.data)
            if (text && !text.startsWith('/')) {
              if (captureState.size > 300) {
                captureState.delete(captureState.keys().next().value)
              }
              captureState.set(session.id, {
                text:
                  text.length > config.capture.maxChars
                    ? text.slice(0, config.capture.maxChars - 1) + '…'
                    : text,
                at: Date.now(),
              })
            }
          }
        } else if (event?.type === 'session/disposed') {
          captureState.delete(session.id)
        }
      } catch {
        // a listener failure must never break the event feed
      }
    }),
  )

  // Initial cleanup shortly after activation, off the activation critical path.
  let warmup = null
  if (config.maintenance.enabled) {
    warmup = setTimeout(() => {
      store.runMaintenance(Date.now()).catch(() => {})
    }, 5000)
    warmup.unref?.()
  }

  return async () => {
    maintenance.cancel()
    if (warmup) clearTimeout(warmup)
    for (const dispose of disposers.reverse()) {
      try {
        await dispose?.()
      } catch {
        // best-effort teardown
      }
    }
    await store.close().catch(() => {})
  }
}
