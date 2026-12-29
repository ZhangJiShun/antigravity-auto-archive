<p align="center">
  <img src="assets/banner.svg" alt="Antigravity Auto-Archive 横幅" width="100%" />
</p>

<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

<p align="center">
  <a href="https://github.com/ZhangJiShun/antigravity-auto-archive/actions/workflows/ci.yml"><img src="https://github.com/ZhangJiShun/antigravity-auto-archive/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Antigravity-Plugin-3B82F6" alt="Antigravity Plugin" />
  <img src="https://img.shields.io/badge/零依赖-0%20Deps-10B981" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/模型额度消耗-0%20Token-6366F1" alt="Zero LLM Tokens" />
  <img src="https://img.shields.io/badge/平台-macOS%20%7C%20Windows%20%7C%20Linux-475569" alt="Cross-Platform" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-F59E0B" alt="MIT License" /></a>
</p>

**反重力（Google Antigravity）桌面客户端会话自动归档插件**：按你自定义的时间（默认 **7 天**）自动归档闲置未打开的会话，保持侧边栏清爽——不删除任何聊天记录、不消耗一丁点模型额度。

- **支持双判定模式切换**：默认 `last-opened`（按本地「上次打开时间」判定，近期翻看过的旧会话不会被误归档）；也可一键切换到 `last-updated`（与侧边栏显示的最后发消息时间对齐）。
- **默认多重保护**：自动跳过置顶、星标、未读、运行中、当前对话与子 Agent 会话。
- **只归档不删除，支持一键撤销**：完整记录每批归档日志，随时在对话里一句话恢复整批。
- **归档时间完全可自定义**：支持 `7`、`14d`、`30d`、`2w`、`12h`，以及填 `never` 优雅暂停不报错。
- **纯 Node.js 零依赖、零额度消耗**：基于 Antigravity 原生定时 Sidecar 每小时自动检查一次，跨平台开箱即用。

---

## 方案对比

| 方案 | 处理方式 | 时间设置 | 按最后打开时间判定 | 可撤销恢复 | 模型额度 |
| --- | --- | --- | --- | --- | --- |
| Antigravity 内置功能 | 手动点击 / `Cmd+Option+A` | 无 | 不适用 | 是 | 0 |
| `agy conversations clean` | **永久删除**本地文件 | CLI 参数 | 否 | **否** | 0 |
| Codex `autoArchiveAfterDays` | 非破坏性归档 | 预设档位 / 从不 | 按活跃度 | 是 | 0 |
| Claude Code `cleanupPeriodDays` | **永久删除**日志 | 默认 `30d`（不支持 `0`） | 按文件修改时间 | **否** | 0 |
| **antigravity-auto-archive** | **本地 API 自动归档** | **自定义（`7d` / `14d` / `2w` / `12h` / `never`）** | **是** | **是（按批次撤销）** | **0** |

---

## 工作原理

```mermaid
flowchart LR
    A["定时 Sidecar<br/>每小时整点触发<br/>(零模型额度)"] --> B["读取生效配置<br/>config.json > 启用参数 > 默认7天"]
    B --> C{"是否为 never 暂停?"}
    C -- 是 --> D["记录已暂停并安全退出"]
    C -- 否 --> E["分页拉取未归档会话<br/>ConversationService"]
    E --> F["读取 annotations/*.pbtxt<br/>last_user_view_time"]
    F --> G{"命中保护?<br/>置顶 / 星标 / 未读 / 运行中"}
    G -- 是 --> H["跳过保留"]
    G -- 否 --> I{"max(打开, 恢复, 更新, 创建)<br/>距今 >= 设定时长?"}
    I -- 否 --> H
    I -- 是 --> J["UpdateConversation<br/>archived = true"]
    J --> K["追加批次日志<br/>archive_history.jsonl"]
```

### 活跃时间判定模式

每条顶层未归档会话支持两种判定模式（`--mode`）：

- **`last-opened`（默认）**：取 `max(last_user_view_time, archival_status_timestamp, state.updateTime, metadata.createTime)` —— 只要点开看过旧会话就重新计时。
- **`last-updated`**：取 `max(archival_status_timestamp, state.updateTime, metadata.createTime)` —— 忽略纯浏览记录，跟侧边栏显示的时长保持一致（仍保留手动恢复归档后的宽限期）。

四个时间字段含义：
1. `last_user_view_time`（`annotations/<id>.pbtxt`）：你最近一次点开查看的时间（仅 `last-opened` 模式参与计算）；
2. `archival_status_timestamp`（`annotations/<id>.pbtxt`）：最近一次手动从归档列表恢复的时间，避免刚恢复下个整点又被收回去；
3. `state.updateTime`：保护刚收到后台回复、还没来得及查看的会话；
4. `metadata.createTime`：兜底创建时间。

如果可用时间都缺失，插件会防御性跳过，绝不盲目归档。

---

## 30 秒快速安装

> **环境要求**：Google Antigravity 桌面客户端 + Node.js 18+。

使用官方 CLI 一行命令直接从 GitHub 安装：

```bash
agy plugin install https://github.com/ZhangJiShun/antigravity-auto-archive
```

然后在反重力客户端里启用：

1. 打开 **Plugins → Installed**，找到 **Auto Archive Conversations**（也可直接访问 `customization://auto-archive`）。
2. 点击 **Enable**。
3. 在弹出的参数框 `INACTIVE_DAYS` 中保留默认 `7`，或改为你想要的时间（例如 `14`、`30`、`3d`、`2w`；如果想先无损试跑后台任务，可以先填 `never`）。

> **安全说明**：因为定时任务声明了可配参数，插件安装后默认处于 **未启用（Disabled）** 状态，不会在你确认天数前擅自归档现有的旧会话。启用后如需查看运行状态与日志，在 **插件 → 已安装 → Auto Archive Conversations → 自动化操作 → Auto Archive Scheduler** 里查看；插件自带定时任务在客户端界面没有单独的「立即运行」按钮，想随时手动跑一次直接在任意对话里说「立即执行一次自动归档」即可。

---

## 自定义归档时间与暂停

支持的写法：
- 纯数字天数：`7`、`14`、`30`、`0.5`
- 带单位简写：`12h`、`3d`、`7d`、`2w`
- 优雅暂停：`never`、`off`、`disabled`、`0`

优先级（从高到低）：
1. 命令行单次覆盖（`--days 14`）
2. 本地运行时配置（`<dataDir>/config.json`，下个整点热生效，免重启）
3. 插件启用弹窗填写的 `INACTIVE_DAYS`
4. 兜底默认值 `7d`

三种修改方式：
- **启用时填写**：弹窗里直接设置 `INACTIVE_DAYS`。
- **对话里一句话修改（`/auto-archive`）**：例如「预览超过 7 天待归档的会话」「把自动归档改成 14 天」「暂停自动归档」「撤销最近一次归档」。
- **命令行管理**：
  ```bash
  node scripts/auto-archive.mjs preview
  node scripts/auto-archive.mjs preview --mode last-updated
  node scripts/auto-archive.mjs config show
  node scripts/auto-archive.mjs config set --days 14
  node scripts/auto-archive.mjs config set --mode last-updated
  node scripts/auto-archive.mjs config set --days never
  node scripts/auto-archive.mjs config reset
  node scripts/auto-archive.mjs history
  node scripts/auto-archive.mjs undo --last
  ```

---

## 隐私与安全

- **100% 本地运行**：只连接本机 `127.0.0.1` / `localhost` 的官方 `ConversationService` 接口。
- **零外传、零遥测**：不访问任何外部网络，不上传会话标题、内容或 ID。
- **免疫本地代理**：使用 `node:http`（`agent: false`）并设置 `NODE_USE_ENV_PROXY=0`，本机开着 HTTP 代理也不会拦截回环请求。
- **随时可逆**：归档记录仍留在侧边栏的「已归档」筛选中，也支持通过 `undo --last` 或 `undo --batch <id>` 按批恢复。

---

## 常见问题（FAQ）

**反重力客户端自带自动归档会话的设置吗？**
目前没有。客户端只支持手动点归档或按 `Cmd+Option+A` / `Ctrl+Alt+A`，命令行 `agy conversations clean` 则是永久删除而不是归档。本插件就是为了补齐这个能力。

**会删除我的聊天记录吗？**
不会。插件只调用官方接口将 `archived` 设为 `true`，聊天记录完整保留在本地，随时能搜回并恢复。

**如果我只是点开看了一眼旧会话、没发新消息，会被归档吗？**
默认的 `last-opened` 模式下不会，因为插件会读取 `last_user_view_time` 刷新计时。如果你更希望跟侧边栏显示的时长保持一致（超 N 天没发新消息就归档），执行 `config set --mode last-updated`（或在对话里说「改成按最后更新时间归档」）即可切换。

**以后想把 7 天改成 14 天或暂停，需要重装插件吗？**
不需要。直接在对话里说「改成 14 天」或「暂停自动归档」，或者用 `config set --days 14`，下一次整点检查就会直接生效。

---

## 本地开发与验证

```bash
node --test tests/auto-archive.test.mjs
agy plugin validate --strict .
```

## 开源协议

[MIT](LICENSE) © 2026 Jason Zhang
