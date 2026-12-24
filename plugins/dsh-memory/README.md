# dsh-memory — DeepSeek Harness 跨会话全局记忆插件

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（"Everything is a Plugin"）打造的**全局跨会话记忆插件**。本 profile 内所有会话（任意 preset、全新会话、重启之后）共享同一个记忆库：一次学到的事实，后续每次对话都可用。

## 功能特性

- **四层记忆**：`permanent`（永不淘汰）/ `longterm`（项目知识）/ `frequent`（高频自动升降级）/ `shortterm`（临时，最先淘汰）
- **自动注入**：每步模型前注入预算内（默认 1200 token）的记忆摘要，其余靠工具按需检索，不撑爆上下文
- **6 个模型工具**：`memory_save` / `memory_search` / `memory_read` / `memory_forget` / `memory_list` / `memory_promote`
- **合并去重**：保存高度相似的内容时原地更新（token 包含度阈值 0.6），并计入一次访问
- **容量与淘汰**：固定容量（默认 500 条），满时按"最少使用"淘汰非 permanent 记录，30 天半衰期老化，24 小时新生儿保护
- **CJK 友好检索**：中文分词友好的倒排索引，关键词/标签检索
- **`/memory` 命令**：总览、按层列出、搜索、删除
- **Web 管理面板**：GUI 侧边栏「记忆」入口——筛选、搜索、编辑、删除、清空（双重确认）、导出 JSON
- **纯本机存储**：数据落在 profile 的 JSON storage（`~/.dsh/storages/dsh_memory`），不上传、无网络请求

## 安装

在 DSH profile 目录（如 `~/.dsh/profiles/<name>`）中：

1. `package.json` 加入依赖并注册 bundle：

```json
{
  "dependencies": {
    "@local/dsh-memory": "github:huangpeng530/deepseek-harness#memory-plugin&path:plugins/dsh-memory"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@local/dsh-memory"
      ]
    }
  }
}
```

也可以先把仓库克隆到本地，用路径链接（便于改码调试）：

```json
"@local/dsh-memory": "link:E:/path/to/dsh-memory"
```

2. 在 profile 目录执行 `pnpm install`，重启 DSH 即生效。

## 配置（可选）

插件的 `cordis.patch.yml` 已带默认配置，可在 profile 的补丁层按需覆盖：

```yaml
- id: memory
  name: '@local/dsh-memory'
  config:
    injection:
      enabled: true        # 每步摘要注入
      maxTokens: 1200      # 注入预算
    promotion:
      accessThreshold: 5   # 晋升 frequent 的访问次数
      decayDays: 14        # frequent 闲置降级天数
    capacity:
      max: 500             # 记录容量；0 = 不限
      newbornHours: 24     # 新记录免淘汰窗口
    aging:
      halfLifeDays: 30     # 访问计数半衰期；0 = 关闭
    capture:
      enabled: false       # 自动把每轮请求存为 shortterm
    merge:
      similarityThreshold: 0.6
```

## 文档

- [docs/DETAIL.md](docs/DETAIL.md) — 使用手册：记忆层、淘汰机制、命令、管理面板、配置项
- [docs/DESIGN.zh.md](docs/DESIGN.zh.md) — 设计方案：基于 DSH 0.3.0-rc.4 实测 API 的完整架构设计（存储 / 注入 / 工具 / 维护四层）

## 目录结构

```
plugins/dsh-memory/
├── index.js            # Agent 端入口（bundle 注册、注入、维护）
├── client.js           # Web 端（侧边栏记忆管理面板）
├── cordis.patch.yml    # 默认配置补丁
├── package.json        # 插件清单（engines.dsh ^0.4.0-alpha.1）
├── lib/
│   ├── store.js        # 存储层：四层记录、容量淘汰、老化、合并
│   ├── search.js       # CJK 友好倒排索引检索
│   ├── tools.js        # 6 个模型工具定义
│   ├── command.js      # /memory 命令
│   └── config.js       # 配置解析
├── locale/             # en / zh 语言资源
├── docs/               # 使用手册 + 设计方案
└── icon.svg
```

## 分支说明

本插件托管于 fork 的 **`memory-plugin` 分支**（`plugins/dsh-memory/`），不进入上游 pnpm workspace，不影响上游构建；master 保持与上游同步。若上游愿意收录社区插件，可平移至 `packages/extensions/` 以 PR 形式贡献。

## License

MIT（跟随本仓库许可证；插件代码为原创实现）
