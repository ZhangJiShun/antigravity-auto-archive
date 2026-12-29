<p align="center">
  <img src="assets/banner.svg" alt="Antigravity Auto-Archive Banner" width="100%" />
</p>

<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/ZhangJiShun/antigravity-auto-archive/actions/workflows/ci.yml"><img src="https://github.com/ZhangJiShun/antigravity-auto-archive/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Antigravity-Plugin-3B82F6" alt="Antigravity Plugin" />
  <img src="https://img.shields.io/badge/Dependencies-0-10B981" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/LLM%20Tokens-0-6366F1" alt="Zero LLM Tokens" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-475569" alt="Cross-Platform" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-F59E0B" alt="MIT License" /></a>
</p>

**Auto-archive inactive conversations in the Google Antigravity App after a customizable timeframe (default 7 days)** — keeping your sidebar clean without deleting a single transcript or burning a single LLM token.

- **Switchable activity mode**: Default `last-opened` reads local `last_user_view_time` so old threads you recently viewed stay right in your sidebar — or switch to `last-updated` to match the exact age shown in the sidebar.
- **Protects what matters**: Automatically skips pinned, starred, unread, running, and active conversations (plus subagents).
- **Non-destructive & reversible**: Archives instead of deleting, logs every batch locally, and lets you undo in one prompt.
- **Customizable timeframe & pause**: Use `7`, `14d`, `30d`, `2w`, `12h`, or `never` to pause gracefully without errors.
- **Zero dependencies & zero LLM cost**: Pure Node.js standard library (`node:http`) running hourly via Antigravity's native scheduled sidecar.

---

## Quick Comparison

| Option | Behavior | Timeframe | Respects Last Opened | Reversible | LLM Cost |
| --- | --- | --- | --- | --- | --- |
| Antigravity built-in | Manual click / `Cmd+Option+A` | None | N/A | Yes | 0 |
| `agy conversations clean` | **Permanently deletes** files | CLI flag | No | **No** | 0 |
| Codex `autoArchiveAfterDays` | Non-destructive archive | Presets / Never | Activity-based | Yes | 0 |
| Claude Code `cleanupPeriodDays` | **Permanently deletes** logs | Default `30d` (no `0`) | File mtime | **No** | 0 |
| **antigravity-auto-archive** | **Auto-archive via local API** | **Custom (`7d`, `14d`, `2w`, `12h`, `never`)** | **Yes** | **Yes (batch undo)** | **0** |

---

## How It Works

```mermaid
flowchart LR
    A["Hourly Sidecar<br/>(Zero LLM Tokens)"] --> B["Load Effective Config<br/>config.json > arg > 7d"]
    B --> C{"Paused (never)?"}
    C -- Yes --> D["Log & exit cleanly"]
    C -- No --> E["Paginate Unarchived<br/>ConversationService"]
    E --> F["Read annotations/*.pbtxt<br/>last_user_view_time"]
    F --> G{"Protected?<br/>Pinned / Starred / Unread / Running"}
    G -- Yes --> H["Keep in sidebar"]
    G -- No --> I{"max(view, unarchive, update, create)<br/>older than threshold?"}
    I -- No --> H
    I -- Yes --> J["Archive conversation<br/>archived = true"]
    J --> K["Log batch to<br/>archive_history.jsonl"]
```

### Active-Time Calculation & Modes

For each top-level unarchived conversation, choose how inactivity is measured (`--mode`):

- **`last-opened` (default)**: Uses `max(last_user_view_time, archival_status_timestamp, updateTime, createTime)` — opening an old chat resets its clock even if you don't send a new message.
- **`last-updated`**: Uses `max(archival_status_timestamp, updateTime, createTime)` — matches the age shown in the Antigravity sidebar (ignoring view-only opens while still protecting chats you just manually unarchived).

Timestamps considered:
1. `last_user_view_time` (`annotations/<id>.pbtxt`) — the last time you actually opened the chat (`last-opened` mode only).
2. `archival_status_timestamp` (`annotations/<id>.pbtxt`) — prevents a chat you just manually unarchived from being re-archived on the next hourly tick.
3. `state.updateTime` — protects threads that received a new reply you haven't read yet.
4. `metadata.createTime` — fallback for brand-new or metadata-minimal threads.

If none of these timestamps are available, the conversation is safely skipped.

---

## 30-Second Installation

> **Requirements**: Google Antigravity App + Node.js 18+.

Install directly from GitHub with the official Antigravity CLI:

```bash
agy plugin install https://github.com/ZhangJiShun/antigravity-auto-archive
```

Then enable the plugin in the Antigravity App:

1. Open **Plugins → Installed** and select **Auto Archive Conversations** (or open `customization://auto-archive`).
2. Click **Enable**.
3. When prompted for `INACTIVE_DAYS`, keep `7` or enter your preferred timeframe (for example `14`, `30`, `3d`, `2w`, or `never` to test safely without archiving yet).

> **Note**: Because the bundled scheduler declares a setup argument, the plugin always starts **Disabled** on install so it will never bulk-archive existing conversations before you confirm your timeframe. To inspect its status or logs later, open **Plugins → Installed → Auto Archive Conversations → Automations → Auto Archive Scheduler**. Plugin-bundled schedulers do not show a manual "Run Now" button in the UI — to trigger an immediate pass anytime, use `/auto-archive` in any chat (for example, *"Run auto-archive now"*).

---

## Customizing the Timeframe

Accepted values:
- Days: `7`, `14`, `30`, `0.5`
- Unit shorthand: `12h`, `3d`, `7d`, `2w`
- Graceful pause: `never`, `off`, `disabled`, `0`

Configuration precedence (highest wins):
1. One-time CLI flag (`--days 14`)
2. Saved runtime config (`<dataDir>/config.json`, hot-reloaded on the next hourly tick)
3. Plugin setup argument (`INACTIVE_DAYS`)
4. Default (`7d`)

You can update it in **three ways**:
- **During setup**: Enter `INACTIVE_DAYS` when enabling the plugin.
- **In any chat (`/auto-archive`)**: Ask naturally — *"Preview inactive conversations"*, *"Change auto-archive to 14 days"*, *"Pause auto-archive"*, or *"Undo the last archive batch"*.
- **Via CLI**:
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

## Privacy & Safety

- **100% local**: Runs only on your computer and connects exclusively to Antigravity's loopback `ConversationService` (`127.0.0.1` / `localhost`).
- **No external requests & no telemetry**: Never sends conversation titles, metadata, or IDs anywhere.
- **No proxy interference**: Uses `node:http` with `agent: false` and `NODE_USE_ENV_PROXY=0` so local HTTP proxies never break loopback calls.
- **Always reversible**: Archived chats remain searchable in the Antigravity sidebar and can also be restored per batch using `undo --last` or `undo --batch <id>`.

---

## FAQ

**Does Google Antigravity have a built-in auto-archive setting?**
Not currently. Antigravity App only supports manual archiving (hover action or `Cmd+Option+A` / `Ctrl+Alt+A`), while `agy conversations clean` permanently deletes transcripts instead of archiving them. This plugin fills that gap natively.

**My Antigravity sidebar has too many old chats — will this delete any history?**
No. It only sets `archived: true` via the official local `ConversationService.UpdateConversation` API. Every transcript stays intact on disk and remains searchable under the Archived filter in the sidebar.

**What if I open an old conversation without sending a new message?**
In the default `last-opened` mode, it stays unarchived because `last_user_view_time` resets the clock. If you prefer matching the sidebar's displayed age (based on the last message), switch to `last-updated` with `config set --mode last-updated`.

**Can I change the archive window later without reinstalling?**
Yes. Say *"Change auto-archive to 14 days"* in chat or run `config set --days 14`. The updated setting applies immediately on the next hourly check without restarting Antigravity.

**What about Antigravity CLI only?**
Scheduled plugin sidecars run inside the Antigravity App desktop client. You can still run `node scripts/auto-archive.mjs` inside an Antigravity environment where `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are set.

---

## Development

```bash
node --test tests/auto-archive.test.mjs
agy plugin validate --strict .
```

## License

[MIT](LICENSE) © 2026 Jason Zhang
