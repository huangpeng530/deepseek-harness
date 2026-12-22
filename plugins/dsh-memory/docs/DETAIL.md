# Cross-session memory (dsh-memory)

A global memory plugin for DeepSeek Harness. All sessions in this profile share one
memory store, so facts learned in one conversation are available in every later one —
including brand-new sessions and after a restart.

## Memory tiers

| Tier | Purpose | Lifecycle |
|---|---|---|
| permanent | Identity, core preferences, "remember this forever" facts | Never expires and never auto-evicted; removed only by explicit forget |
| longterm | Project knowledge, decisions, lessons | Kept until capacity eviction makes them the least-use victims |
| frequent | Hot memories used often | Automatically promoted by usage; demoted back after ~14 idle days |
| shortterm | Context that only matters right now | No expiry; first evicted when the fixed memory capacity is full |

## Capacity and eviction

Memory has a fixed capacity (default 500 records, `capacity.max`). Nothing expires
by age. When a save would exceed the capacity, the store evicts the least-used
non-permanent memory: lowest effective access count first (idle time halves the
count every `aging.halfLifeDays`, default 30 — set 0 to disable aging), ties prefer
older short-term records, then long-term, then frequent. Records younger than
`capacity.newbornHours` (default 24h) are protected unless every non-permanent
record is still newborn. Correcting or restating a memory counts as a use and
raises its access count. Every eviction is reported back in the save result and
accumulated in the store metadata.

## What the model gets

- **Automatic injection** — before each model step, a budgeted digest (default 1200
  tokens) of permanent, frequent, recent long-term, and recent short-term memories is
  added as per-step context. The rest is retrieved on demand through tools, keeping
  the context footprint small.
- **Memory tools** — `memory_save`, `memory_search`, `memory_read`, `memory_forget`,
  `memory_list`, `memory_promote`. Saving highly similar content updates the existing
  memory instead of duplicating it (conflict merging).

## /memory command

- `/memory` — overview of all tiers
- `/memory permanent` (or longterm / frequent / shortterm) — list a tier
- `/memory search <keywords>` — search
- `/memory forget <id>` — delete one memory

## Management page

The Web GUI sidebar footer gains a **记忆 / Memory** button that opens a global
management panel: filter by tier, search, edit content/tags/tier, delete, wipe
(after a double confirm), and export everything as JSON. Data is served over
same-origin authenticated routes (`/api/memory-ui/*`); anonymous callers are
rejected by the normal authentication gate.

## Configuration (cordis.patch.yml)

```yaml
- id: memory
  name: '@local/dsh-memory'
  config:
    injection:
      enabled: true        # per-step digest injection
      maxTokens: 1200      # digest token budget
    promotion:
      accessThreshold: 5   # accesses before promotion to frequent
      decayDays: 14        # idle days before frequent demotion
    capacity:
      max: 500             # fixed record capacity; 0 = unlimited
      newbornHours: 24     # eviction protection window for fresh records
    aging:
      halfLifeDays: 30     # idle days that halve the effective access count; 0 = off
    maintenance:
      staleDays: 0         # optional idle-day archiving of long-term memories
    capture:
      enabled: false       # auto-capture each turn's request as short-term memory
    merge:
      similarityThreshold: 0.6  # token-containment threshold for update-in-place on save
```

## Storage and privacy

Memories are schema-validated records in a `dsh-memory` storage domain persisted by
the profile's JSON storage backend, on this machine only. Nothing is uploaded. The
plugin adds no network access.

## Limitations

- Retrieval is keyword/tag based with a CJK-aware inverted index; it is not a vector
  semantic search.
- Memory is a convenience cache, not a substitute for the session log; authoritative
  history always lives in sessions.
- Disabling the plugin keeps stored memories on disk; reinstalling picks them up again.
