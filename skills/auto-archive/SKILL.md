---
name: auto-archive
description: Preview, run, configure, inspect history, or undo automatic archiving of inactive Antigravity conversations. Use when the user asks to preview stale chats, change the auto-archive timeframe (e.g. 7 days, 14 days, 30 days, 2w, or never to pause), switch activity mode between last-opened and last-updated (sidebar age), run an archive pass now, view archive batches, or undo/restore archived conversations.
---

# Auto Archive Conversations

Manage the local, zero-token conversation auto-archive scheduler and its saved configuration.

## Commands

Run the bundled wrapper script `scripts/run.mjs` relative to this skill directory using `node`:

- **Preview (read-only)**:
  ```bash
  node scripts/run.mjs preview --limit 30
  ```
  Override timeframe or mode temporarily without changing saved config:
  ```bash
  node scripts/run.mjs preview --days 14
  node scripts/run.mjs preview --mode last-updated
  ```
- **Show effective configuration**:
  ```bash
  node scripts/run.mjs config show
  ```
- **Change timeframe, mode, or pause (hot-reloaded on next hourly run)**:
  ```bash
  node scripts/run.mjs config set --days 14
  node scripts/run.mjs config set --mode last-updated
  node scripts/run.mjs config set --mode last-opened
  node scripts/run.mjs config set --days never
  node scripts/run.mjs config set --protect-pinned true --protect-starred true --protect-unread true
  ```
- **Reset saved overrides** (falls back to the plugin argument or default `7` days):
  ```bash
  node scripts/run.mjs config reset
  ```
- **Run archiving now**:
  ```bash
  node scripts/run.mjs run
  ```
- **View archive history**:
  ```bash
  node scripts/run.mjs history --limit 10
  ```
- **Undo the latest active batch (or a specific batch ID)**:
  ```bash
  node scripts/run.mjs undo --last
  node scripts/run.mjs undo --batch <batch-id>
  ```

## Safety Rules

1. Before running `node scripts/run.mjs run` interactively, show a read-only `preview` first unless the user explicitly asked to archive immediately.
2. Accepted timeframe formats: positive days (`7`, `14`, `30`, `0.5`), unit shorthand (`12h`, `3d`, `2w`), or pause keywords (`never`, `off`, `disabled`, `0`).
3. Accepted mode values: `last-opened` (default — keeps old chats you recently viewed) or `last-updated` (matches sidebar age based on last message update; still preserves the recent-unarchive grace window).
4. Report results concisely (total unarchived, archived/candidate count, active mode, skipped protections, and the `batchId` when archiving runs so it can be undone anytime).
