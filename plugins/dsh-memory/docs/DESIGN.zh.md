# DSH 全局记忆插件设计方案（dsh-memory）

> 依据当前运行版本 **DeepSeek Harness 0.3.0-rc.4** 的实测 API（`cordis_inspect` 验证）设计，
> 所有扩展点均为运行安装中真实存在的服务与事件，非凭空假设。

---

## 1. 目标

让**所有会话**（任意 preset、任意新会话、重启之后）共享同一个记忆库。记忆分四层：

| 层 | 英文名 | 含义 | 生命周期 |
|---|---|---|---|
| 永久记忆 | `permanent` | 用户身份、核心偏好、"永远记住"的事实 | 永不自动清除，只能显式删除 |
| 长期记忆 | `longterm` | 项目知识、技术决策、经验教训 | 默认长期保留；长期不访问自动降权、可被归档 |
| 常用记忆 | `frequent` | 高频使用的记忆（系统自动晋升 / 手动晋升） | 由访问频率驱动：热度衰减后回落到长期层 |
| 短期记忆 | `shortterm` | 最近会话的上下文摘要、进行中的事项 | 自动过期（默认 7 天），过期自动清理 |

**全局性保证**：插件以 bundle 安装进 profile，存储用 Host 级 `ctx.storage`（进程单例、跨会话、落盘持久），
注入用 Host 级 system prompt 注册表（所有 preset 组装提示词时都会包含）。**无需修改任何 preset。**

---

## 2. 架构总览

```
                    ┌────────────────────────────────────────────┐
                    │              dsh-memory (Host 插件)         │
                    └────────────────────────────────────────────┘
   写入/检索                读取渲染                    存储
┌───────────────┐   ┌────────────────────┐   ┌─────────────────────────┐
│ ctx.tools     │   │ ctx.systemPrompt   │   │ ctx.storage             │
│ .register()   │   │ .context()         │   │  └─ backend: json/sqlite│
│               │   │  每步刷新,注入记忆   │   │      └─ KvUnit "memory" │
│ memory_save   │   │  摘要(预算内)       │   │         ├─ permanent    │
│ memory_search │   └────────────────────┘   │         ├─ longterm     │
│ memory_read   │                            │         ├─ frequent     │
│ memory_delete │   ┌────────────────────┐   │         ├─ shortterm    │
│ memory_list   │   │ 晋升/降级/过期引擎   │   │         └─ global(元数据)│
│ memory_forget │   │ (turn/end 驱动)     │   └─────────────────────────┘
└───────────────┘   └────────────────────┘
```

三条数据通路：

1. **工具通路**（主动）：模型通过 6 个工具读写记忆。
2. **注入通路**（被动）：每个模型步骤前，把预算内的记忆摘要注入 system prompt —— 用户不要求也能"记得"。
3. **维护通路**（后台）：`turn/end` 等持久事件驱动晋升、降级、过期清理，不轮询。

---

## 3. 存储层设计

### 3.1 为什么用 ctx.storage（已验证的 API）

- `@deepseek-ai/dsh-storage` 提供 `ctx.storage.backend`（命名后端注册表）与数据 form；
- `@deepseek-ai/dsh-storage-domain` 提供 schema 校验、事件通知的 KV domain（`domain/changed` 事件）；
- `@deepseek-ai/dsh-storage-json` / `-sqlite` 是现成落盘后端；
- 符合官方实践（practices.md）：*插件自有数据放 storage 服务*，而不是私开文件、不往会话日志里塞新事件类型
  （DSH 禁止新增 session event type —— 未知事件会阻止会话重开）。

### 3.2 KvUnit 布局

```ts
{
  name: 'memory',
  version: 1,
  tables: ['permanent', 'longterm', 'frequent', 'shortterm'],
  hasGlobal: true,   // 元数据：统计计数、上次清理时间、记忆索引
  layout: 'per-record'
}
```

### 3.3 记忆条目模型

```ts
interface MemoryRecord {
  id: string;              // mem_<毫秒>_<4位随机>
  tier: 'permanent' | 'longterm' | 'frequent' | 'shortterm';
  content: string;         // 记忆正文（一句到几句话）
  tags: string[];          // 检索标签，如 ["用户偏好","命名风格"]
  source?: string;         // 来源（session id / 'manual'）
  createdAt: number;
  updatedAt: number;
  lastAccessedAt: number;  // 检索命中即刷新
  accessCount: number;
  expiresAt?: number;      // 仅 shortterm：过期时间戳
}
```

### 3.4 检索打分（v1 关键词，v2 可升级 FTS5）

```
score = 0.35 × tierWeight          // permanent 1.0 / frequent 0.9 / longterm 0.6 / shortterm 0.4
      + 0.25 × recency             // 指数衰减：exp(-Δdays / 半衰期)
      + 0.20 × frequency           // log(1+accessCount) 归一化
      + 0.20 × keywordOrTagMatch   // 内容子串 / 标签精确命中
```

排序取 Top-K 返回。v1 用内存扫描 + 子串/标签匹配（记忆量 < 数千条时足够快）；
v2 借鉴 `@deepseek-ai/dsh-session-query-sqlite` 的做法，换 SQLite 后端 + FTS5 全文索引。

---

## 4. 注入层设计（模型"自动记得"）

### 4.1 机制选择（已验证的 API）

`ctx.systemPrompt` 提供两种注册方式：

| API | 刷新时机 | 适用 |
|---|---|---|
| `section()` | 组装后**固定**，provider 不随步骤重跑 | 静态文本（如工具使用说明） |
| `context()` | **每步刷新**（`refreshContext` 对 context provider 重跑） | 随时间变化的内容（dsh-time-context 等官方包即此用法） |

记忆内容会在会话中途变化（新写入的记忆应下一步就生效）→ **选 `context()`**。

```ts
ctx.systemPrompt.context({
  name: 'memory',
  order: ctx.systemPrompt.getContextOrder('…'),   // 实施时查询合法 order 名
  text: () => renderMemoryDigest(),               // 读取 storage 当前值渲染
});
```

注册在插件 Host scope = 全局 scope，所有 preset / 所有 agent 的组装都会包含（scoped 同名可覆盖，不影响默认全局性）。

### 4.2 注入格式（预算内摘要，其余靠工具按需查）

```markdown
## 记忆（跨会话）
- 【永久】用户名叫"老王"；偏好中文交流；代码注释风格：简洁中文。
- 【常用】项目 DSH-mem 的构建命令是 pnpm build；测试是 pnpm test。
- 【长期·近】正在开发 DeepSeekHarness 记忆插件（目录 <workspace>）。
- 【短期】上周决定：先出方案再实施（今天过期倒计时 2 天）。
需要更多历史记忆时，用 memory_search 工具查询，不要凭空猜测。
```

### 4.3 预算控制（Config 可调）

| 配置项 | 默认 | 说明 |
|---|---|---|
| `injection.enabled` | `true` | 总开关 |
| `injection.maxTokens` | `1200` | 注入总预算（超预算按 score 截断） |
| `injection.permanentMax` | `20` 条 | 永久层全量注入的上限 |
| `injection.frequentTopK` | `10` | 常用层取 score 前 K |
| `injection.longtermDays` | `14` | 长期层只注入最近 N 天内更新过的 |
| `injection.shorttermDays` | `7` | 短期层展示窗口 |
| `shortterm.ttlDays` | `7` | 短期记忆默认过期时间 |
| `promotion.accessThreshold` | `5` | 访问次数达到即晋升 frequent |
| `promotion.decayDays` | `14` | frequent 连续 N 天未访问 → 降回 longterm |
| `maintenance.enabled` | `true` | 过期清理与晋升引擎开关 |

摘要渲染本身是纯文本拼装（毫秒级），每步刷新的成本可忽略；且 `context()` 的 refresh 语义由框架管理（practices.md 原则 3：框架驱动、插件计算）。

---

## 5. 工具层设计（模型"主动读写"）

6 个工具注册到 `ctx.tools`（Host scope，所有 agent 可见）。命名与参数遵循 tool-design.md：
描述行为不描述实现、参数规则写在参数上、输出有界。

### memory_save
- `content: string`（必填）— 记忆内容
- `tier: 'permanent'|'longterm'|'frequent'|'shortterm'`（默认 `longterm`）
- `tags?: string[]`
- `ttlDays?: number` — 仅 shortterm 有效
- 语义：用户说"记住这个/永远记住"→ permanent；"这几天/当前任务"→ shortterm。
  同内容（规范化后）已存在则更新而非重复插入。返回新条目 id。

### memory_search
- `query: string`、`tier?: string`、`limit?: number`（默认 10，上限 50）
- 返回按 score 排序的条目（含 id、tier、tags、更新时间），命中即刷新 lastAccessedAt / accessCount（晋升引擎的数据来源）。

### memory_read
- `id?: string`（精确读一条）或 `tier: string`（读整层，分页 `limit`，默认按 score 排序）
- 有界输出，超过 200 条提示用搜索。

### memory_forget
- `id: string` 删除单条；或 `query: string` + `confirm: true` 批量删除命中项（返回删除清单）。
- 永久层删除不需要额外确认（模型已获用户意图），但返回结果中列出被删内容供用户在 UI 复核。

### memory_list
- 无参数概览：各层条数、预算占用、最近 5 条。轻量，适合会话开始自查。

### memory_promote
- `id: string`、`targetTier: string` — 手动晋升/降级（如长期 → 常用、常用 → 永久）。

---

## 6. 维护层设计（晋升 / 降级 / 过期）

不轮询。挂接持久事件（已验证存在）：

- `session/event`（`turn/end` 事件类型）→ 每 turn 结束后跑一次节流维护（`ctx.timer.throttle`，默认 ≥60s 间隔）；
- 插件自身的 `ctx.effect` 中登记 timer disposer，插件卸载即清理（practices.md 稳定性要求）。

维护动作：
1. **过期**：`shortterm.expiresAt < now` → 移除（global 里记 cleanup 统计）。
2. **晋升**：`accessCount ≥ threshold` 且 tier 为 longterm/shortterm → 移入 frequent。
3. **降级**：frequent 且 `now - lastAccessedAt > decayDays` → 移回 longterm。
4. **归档建议**（v2）：长期层超过 N 天未访问且 score 低 → 打 `stale` 标记，注入时跳过，UI 里可一键清理。

**写入路径并发安全**：所有变更通过 domain 的单例写入口（`domain/changed` 事件保证"后端确认落盘后才广播"），
跨会话同时写由 Host 进程内串行化（同一 Host 进程承载所有会话）。

---

## 7. 隐私与安全

- 记忆只存本地（storage backend 的数据目录，随 profile）；
- `memory_export` / `memory_wipe`（P1）：导出 JSON / 一键清空，清空前需用户在 UI 确认；
- 自动捕获（P1）默认关闭，开启后也只本地存储；
- 不新增任何网络请求。

---

## 8. Bundle 结构（安装形态）

```
dsh-memory/
├── package.json          # @local/dsh-memory，"engines": { "dsh": "^0.3.0-rc.4" }
├── cordis.patch.yml      # insert memory 行（config 见下）
├── index.js              # export apply(ctx, config) + export const inject + Config
├── lib/
│   ├── store.js          # KvUnit 打开、CRUD、打分、晋升/过期
│   ├── inject.js         # memory context 渲染器
│   └── tools.js          # 6 个工具定义
├── locale/en.json        # meta.title / meta.description
├── locale/zh.json
├── icon.svg              # 原创图标
└── docs/DETAIL.md        # 插件详情页
```

`cordis.patch.yml`：

```yaml
- insert:
    - id: memory
      name: '@local/dsh-memory'
      config:
        injection: { enabled: true, maxTokens: 1200 }
        promotion: { accessThreshold: 5, decayDays: 14 }
        shortterm: { ttlDays: 7 }
```

**依赖策略**：`inject: ['storage', 'tools', 'systemPrompt']`（可选服务用 `ctx.get` 判空，缺 systemPrompt 时降级为纯工具模式，插件不崩溃 —— practices.md "optional services in inject"）。
存储后端实施前先用 `Config.listConfigs({ name: '@deepseek-ai/dsh-storage-json' })` 检查 profile 是否已挂 JSON 后端与 domain form；
缺失时由同一 bundle 补插对应 row（bundle 自带 `@deepseek-ai/dsh-storage-json`、`@deepseek-ai/dsh-storage-domain` 依赖，install_bundle 负责安装）。

---

## 9. 分期实施

| 阶段 | 内容 | 验收 |
|---|---|---|
| **P0（MVP）** | 四层存储 + 6 工具 + `context()` 注入 + 过期/晋升引擎 + 中英文 locale + 图标 + 详情页 | ① 新会话第一步模型可见记忆摘要；② A 会话写入、B 新会话可搜到；③ 重启 DSH 后记忆仍在；④ 超预算正确截断 |
| **P1** | `turn/end` 自动捕获候选记忆（默认关）、`/memory` slash 命令（commands 注册表）、Web 管理页（slot：查看/编辑/删除/导出） | UI 可完整管理；自动捕获可开关 |
| **P2** | SQLite + FTS5 全文检索、stale 归档、可选向量检索、记忆冲突合并（新旧同主题条目合并提示） | 千条级记忆检索 < 50ms |

P0 是一个纯 Host 插件 + YAML patch 的 Host-only bundle，无构建步骤、无 UI、无外部服务，一次安装即全局生效。

---

## 10. 风险与对策

| 风险 | 对策 |
|---|---|
| 注入内容挤占上下文/缓存命中率 | 预算硬上限 + 只注入摘要行，全文靠工具查询；text 变化会打断 prompt cache，因此摘要行尽量稳定（按 score 排序、变化缓慢） |
| profile 未装 storage 系列包 | 实施前检查，缺失则 bundle 补插（第 8 节依赖策略） |
| 记忆越积越多导致注入膨胀 | score 截断 + stale 标记 + UI 清理 + 短期层自动过期 |
| 两个会话同时写同一记忆 | Host 进程内单例写入口，串行化；`domain/changed` 在落盘后才广播 |
| DSH 升级后 API 变化 | `engines.dsh: ^0.3.0-rc.4` 精确声明；升级时用 dsh-upgrade-plugin 流程核查 |

---

## 11. 已验证的实现依据

- 运行版本：`0.3.0-rc.4`（Host `Runtime.getVersion`）；
- `ctx.systemPrompt.context(): PromptContext`（name/order/text 函数/interpolate）—— systemPrompt 服务契约实测；
- `ctx.tools.register(tool): () => void` —— tools 服务契约实测；
- `ctx.storage` hub：`backend.register/get`、`form('domain')`、`KvUnitDescriptor{tables,hasGlobal,layout}` —— storage 服务契约实测；
- `domain/changed` 事件（落盘后广播）、`session/event`（post-commit feed）、`ctx.timer.throttle` —— 事件/服务目录实测；
- 官方实践约束（dsh-doc practices.md）：禁止新增 session event type、插件数据走 storage、可选服务判空降级、timer 归 effect 清理。

---

## 12. 实施记录（2026-12-21 交付）

P0 → P2 已全部实施并安装进 profile（bundle：`<workspace>\dsh-memory`，行 id `include:memory`）。

与设计文档的差异：

| 设计 | 实际实施 | 原因 |
|---|---|---|
| P2 检索用 SQLite + FTS5 | CJK 分词（二元组）倒排索引 + 相关性打分，内存重建 | 存储数据形态是 domain KV，无直接 SQL 缝隙；Electron 的 node:sqlite 可用性不确定；千条级内存倒排即可达毫秒级 |
| Web 管理页"slot 页面" | `main` 全局面板（key `memory`）+ 侧栏 footer 入口按钮 + `/api/memory-ui/*` 同源认证路由 | 对应 DSH 布局模型：全局页面占用 root 级 `main` keyed slot，`ctx.layout.selectPanel` 导航 |
| 存储单元名 `dsh-memory` | `dsh_memory` | 后端 `UNIT_NAME_RE=/^[a-z][a-z0-9_]*$/` 不允许连字符 |

验证结果：本地逻辑测试 25/25；fork 子代理端到端两轮（第一轮 7/8 并发现并修复 `memory_save` lossless-JSON bug，修复后闭环 4/4）；激活 `applied` 无诊断；存储落盘格式正确；跨会话注入实时生效（保存/晋升/删除均在下一步上下文体现）。

待用户在浏览器验证：侧栏「记忆」按钮打开管理页（筛选/编辑/删除/导出/清空）；输入框 `/memory` 命令；Desktop Electron 端（file:// IPC 桥）的页面数据加载未验证（Web GUI 已覆盖主路径）。

### 容量策略改造（2026-12-21 用户反馈后）

按用户要求从"时间衰减"转为"**固定容量 + 调用计数（LFU）淘汰**"：

- 取消长期/短期记忆的过期天数（`shortterm.ttlDays` 移除，维护引擎不再按时间删除）；注入摘要改为纯分数选记忆（`longtermMax`/`shorttermMax` 层级上限取代原时间窗口）。
- `capacity.max`（默认 500，0=不限）：超容量时淘汰有效调用次数最低的非永久记忆；同数按 短期→长期→常用 顺序、同层删更旧。
- 纠错即调用：合并更新、重复保存（重申）、管理页编辑均 `accessCount + 1`。
- 补充机制（均可配置）：永久层永不淘汰；`capacity.newbornHours`（默认 24h）新记忆保护期，防 LFU 新记录秒删；`aging.halfLifeDays`（默认 30，0=关）计数按闲置时间半衰折减，让"曾经热门已过时"自然变得可淘汰；淘汰结果在保存返回中透明报告并计入 `meta.evictedCount`；管理页与 `/memory` 显示容量水位。
- 基础设施修复：bundle 真实路径解析 zod 失败（曾由临时测试 stub 顶替）——已建立工作区 `node_modules/zod` → profile hoisted zod 4.6.6 的 junction，schema 校验恢复真实效力。

验证：容量/淘汰专项本地测试 19/19（LFU 顺序、同数层级优先、永久豁免+软超限、新生保护、老化、纠错计数、无过期、不限容量）；fork 线上回归 5/5（created/duplicate/search/forget/list + 注入实时联动）。
