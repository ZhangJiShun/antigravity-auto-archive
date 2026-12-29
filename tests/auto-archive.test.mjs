import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  evaluateConversation,
  parseActivityMode,
  parseDurationInput,
  parsePbtxtAnnotation,
  resolveDataDir,
  resolveEffectiveConfig,
  runCli,
  summarizeHistoryBatches,
} from '../scripts/auto-archive.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const tempDirs = [];
const servers = [];

function makeTempDir(prefix = 'auto-archive-test-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writePbtxt(appDataDir, id, content) {
  const annDir = path.join(appDataDir, 'annotations');
  mkdirSync(annDir, { recursive: true });
  writeFileSync(path.join(annDir, `${id}.pbtxt`), content, 'utf8');
}

function isoAgo(msAgo, nowMs = Date.now()) {
  return new Date(nowMs - msAgo).toISOString();
}

function pbtxtTs(msAgo, nowMs = Date.now()) {
  const totalMs = Math.floor(nowMs - msAgo);
  const seconds = Math.floor(totalMs / 1000);
  const nanos = (totalMs % 1000) * 1_000_000;
  return `{seconds:${seconds}  nanos:${nanos}}`;
}

async function startMockLs({ pages = [[]], failIds = new Set(), token = 'test-csrf' } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const body = bodyText ? JSON.parse(bodyText) : {};
      calls.push({
        url: req.url,
        headers: req.headers,
        body,
      });

      if (req.headers['x-antigravity-csrf-token'] !== token) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid token' }));
        return;
      }
      if (req.headers['connect-protocol-version'] !== '1') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'missing connect header' }));
        return;
      }

      if (req.url === '/product.v1.ConversationService/ListConversations') {
        const idx = body.pageToken ? Number(body.pageToken) : 0;
        const conversations = pages[idx] || [];
        const nextPageToken = idx + 1 < pages.length ? String(idx + 1) : '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations, nextPageToken }));
        return;
      }

      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        if (failIds.has(body.conversationId)) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'mock failure' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: body.conversationId,
            annotations: body.annotations || {},
          })
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address();
  return {
    address: `127.0.0.1:${port}`,
    token,
    calls,
  };
}

function makeIo() {
  const out = [];
  const err = [];
  return {
    out,
    err,
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
  };
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('parseDurationInput', () => {
  it('supports numeric days, shorthand units, and fractional days', () => {
    assert.deepEqual(parseDurationInput('7'), {
      paused: false,
      days: 7,
      ms: 7 * DAY_MS,
      normalized: '7d',
    });
    assert.deepEqual(parseDurationInput('14d'), {
      paused: false,
      days: 14,
      ms: 14 * DAY_MS,
      normalized: '14d',
    });
    assert.deepEqual(parseDurationInput('2w'), {
      paused: false,
      days: 14,
      ms: 14 * DAY_MS,
      normalized: '2w',
    });
    assert.deepEqual(parseDurationInput('12h'), {
      paused: false,
      days: 0.5,
      ms: 12 * HOUR_MS,
      normalized: '12h',
    });
    assert.deepEqual(parseDurationInput('0.5'), {
      paused: false,
      days: 0.5,
      ms: 0.5 * DAY_MS,
      normalized: '0.5d',
    });
  });

  it('supports pause keywords and zero gracefully', () => {
    for (const raw of ['never', 'NEVER', 'off', 'disabled', 'false', '0', '0d', '0h']) {
      assert.deepEqual(parseDurationInput(raw), {
        paused: true,
        days: 0,
        ms: 0,
        normalized: 'never',
      });
    }
  });

  it('rejects negative or malformed inputs', () => {
    for (const raw of ['', '   ', '-7', '-1d', 'abc', '7m', '14x', 'NaN', 'Infinity']) {
      assert.throws(() => parseDurationInput(raw), /Invalid|empty/i);
    }
  });
});

describe('parseActivityMode', () => {
  it('supports canonical names, aliases, and rejects invalid values', () => {
    for (const raw of ['last-opened', 'LAST_OPENED', 'opened', 'view', 'last-viewed']) {
      assert.equal(parseActivityMode(raw), 'last-opened');
    }
    for (const raw of ['last-updated', 'LAST_UPDATED', 'updated', 'message', 'last-message', 'sidebar']) {
      assert.equal(parseActivityMode(raw), 'last-updated');
    }
    for (const raw of ['', '   ', 'created', 'invalid']) {
      assert.throws(() => parseActivityMode(raw), /Invalid mode|required/i);
    }
  });
});

describe('resolveEffectiveConfig & config commands', () => {
  it('follows priority: CLI > config.json > AUTO_ARCHIVE_DEFAULT_DAYS > default 7d', async () => {
    const dataDir = makeTempDir();
    const { io } = makeIo();

    // 4. Default
    assert.equal(resolveEffectiveConfig({ dataDir, env: {} }).autoArchiveAfterDays, '7d');
    assert.equal(resolveEffectiveConfig({ dataDir, env: {} }).source, 'default');

    // 3. Env (also ignores unexpanded ${INACTIVE_DAYS})
    assert.equal(
      resolveEffectiveConfig({ dataDir, env: { AUTO_ARCHIVE_DEFAULT_DAYS: '${INACTIVE_DAYS}' } })
        .autoArchiveAfterDays,
      '7d'
    );
    const fromEnv = resolveEffectiveConfig({
      dataDir,
      env: { AUTO_ARCHIVE_DEFAULT_DAYS: '30' },
    });
    assert.equal(fromEnv.autoArchiveAfterDays, '30d');
    assert.equal(fromEnv.source, 'env');

    // 2. config.json via config set
    await runCli(['config', 'set', '--days', '14', '--protect-starred', 'false', '--data-dir', dataDir], {}, io);
    const fromCfg = resolveEffectiveConfig({
      dataDir,
      env: { AUTO_ARCHIVE_DEFAULT_DAYS: '30' },
    });
    assert.equal(fromCfg.autoArchiveAfterDays, '14d');
    assert.equal(fromCfg.source, 'config');
    assert.equal(fromCfg.protectStarred, false);
    assert.equal(fromCfg.protectPinned, true);

    // 1. CLI override
    const fromCli = resolveEffectiveConfig({
      cliDays: '3d',
      dataDir,
      env: { AUTO_ARCHIVE_DEFAULT_DAYS: '30' },
    });
    assert.equal(fromCli.autoArchiveAfterDays, '3d');
    assert.equal(fromCli.source, 'cli');

    // Reset removes overrides
    await runCli(['config', 'reset', '--data-dir', dataDir], {}, io);
    const afterReset = resolveEffectiveConfig({
      dataDir,
      env: { AUTO_ARCHIVE_DEFAULT_DAYS: '30' },
    });
    assert.equal(afterReset.autoArchiveAfterDays, '30d');
    assert.equal(afterReset.source, 'env');
    assert.equal(afterReset.protectStarred, true);
  });

  it('ignores foreign plugin data dir env vars and trusts auto-archive paths', () => {
    const defaultDir = path.join(
      os.homedir(),
      '.gemini',
      'antigravity',
      'sidecar_data',
      'auto-archive',
      'scheduler',
      'data'
    );
    assert.equal(
      resolveDataDir({
        env: {
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/tmp/agy-powertools/inspector/data',
          PLUGIN_DATA: '/tmp/plugin_data/agy-powertools',
        },
      }),
      defaultDir
    );
    assert.equal(
      resolveDataDir({
        env: {
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/tmp/sidecar_data/auto-archive/scheduler/data',
          PLUGIN_DATA: '/tmp/plugin_data/agy-powertools',
        },
      }),
      path.resolve('/tmp/sidecar_data/auto-archive/scheduler/data')
    );
    assert.equal(
      resolveDataDir({
        env: {
          AUTO_ARCHIVE_DATA_DIR: '/tmp/custom-aa-data',
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/tmp/agy-powertools/inspector/data',
        },
      }),
      path.resolve('/tmp/custom-aa-data')
    );
  });

  it('resolves activityMode priority: CLI > config.json > AUTO_ARCHIVE_DEFAULT_MODE > default', async () => {
    const dataDir = makeTempDir();
    const { io } = makeIo();

    const def = resolveEffectiveConfig({ dataDir, env: {} });
    assert.equal(def.activityMode, 'last-opened');
    assert.equal(def.modeSource, 'default');

    const fromEnv = resolveEffectiveConfig({
      dataDir,
      env: { AUTO_ARCHIVE_DEFAULT_MODE: 'last-updated' },
    });
    assert.equal(fromEnv.activityMode, 'last-updated');
    assert.equal(fromEnv.modeSource, 'env');

    await runCli(['config', 'set', '--mode', 'sidebar', '--data-dir', dataDir], {}, io);
    const fromCfg = resolveEffectiveConfig({
      dataDir,
      env: { AUTO_ARCHIVE_DEFAULT_MODE: 'last-opened' },
    });
    assert.equal(fromCfg.activityMode, 'last-updated');
    assert.equal(fromCfg.modeSource, 'config');

    const fromCli = resolveEffectiveConfig({
      cliMode: 'opened',
      dataDir,
      env: { AUTO_ARCHIVE_DEFAULT_MODE: 'last-updated' },
    });
    assert.equal(fromCli.activityMode, 'last-opened');
    assert.equal(fromCli.modeSource, 'cli');

    await runCli(['config', 'reset', '--data-dir', dataDir], {}, io);
    const afterReset = resolveEffectiveConfig({ dataDir, env: {} });
    assert.equal(afterReset.activityMode, 'last-opened');
    assert.equal(afterReset.modeSource, 'default');
  });

  it('pauses run and preview safely when set to never', async () => {
    const dataDir = makeTempDir();
    const appDataDir = makeTempDir();
    const ls = await startMockLs({ pages: [[]] });
    const env = {
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: ls.token,
    };
    const setCap = makeIo();
    await runCli(['config', 'set', '--days', 'never', '--data-dir', dataDir], env, setCap.io);

    const runCap = makeIo();
    const code = await runCli(
      ['run', '--json', '--data-dir', dataDir, '--app-data-dir', appDataDir],
      env,
      runCap.io
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(runCap.out.join('\n'));
    assert.equal(parsed.paused, true);
    assert.equal(parsed.archivedCount, 0);
    assert.equal(ls.calls.length, 0);
  });
});

describe('evaluateConversation & parsePbtxtAnnotation', () => {
  const nowMs = Date.UTC(2026, 11, 29, 9, 0, 0);
  const thresholdMs = 7 * DAY_MS;

  it('parses pbtxt timestamps and flags cleanly', () => {
    const parsed = parsePbtxtAnnotation(
      `title:"Hello"  archived:false  marked_as_unread:true  archival_status_timestamp:${pbtxtTs(2 * DAY_MS, nowMs)}  last_user_view_time:${pbtxtTs(1 * DAY_MS, nowMs)}`
    );
    assert.equal(parsed.archived, false);
    assert.equal(parsed.markedAsUnread, true);
    assert.equal(Math.round((nowMs - parsed.lastUserViewMs) / DAY_MS), 1);
    assert.equal(Math.round((nowMs - parsed.archivalStatusMs) / DAY_MS), 2);
  });

  it('protects old chat viewed recently and recently unarchived chat', () => {
    const oldConv = {
      id: 'c1',
      metadata: { createTime: isoAgo(20 * DAY_MS, nowMs) },
      annotations: { title: 'Old but opened' },
      state: { updateTime: isoAgo(15 * DAY_MS, nowMs), runState: 'RUN_STATE_IDLE' },
    };
    const recentView = evaluateConversation(
      oldConv,
      { lastUserViewMs: nowMs - 2 * DAY_MS, archivalStatusMs: 0, archived: false, markedAsUnread: false },
      { thresholdMs, nowMs }
    );
    assert.equal(recentView.shouldArchive, false);
    assert.equal(recentView.reason, 'protected_by_recent_view');

    const recentUnarchive = evaluateConversation(
      oldConv,
      { lastUserViewMs: nowMs - 15 * DAY_MS, archivalStatusMs: nowMs - 1 * DAY_MS, archived: false, markedAsUnread: false },
      { thresholdMs, nowMs }
    );
    assert.equal(recentUnarchive.shouldArchive, false);
    assert.equal(recentUnarchive.reason, 'protected_by_recent_unarchive');

    const updatedModeArchivesViewed = evaluateConversation(
      oldConv,
      { lastUserViewMs: nowMs - 1 * DAY_MS, archivalStatusMs: 0, archived: false, markedAsUnread: false },
      { thresholdMs, nowMs, activityMode: 'last-updated' }
    );
    assert.equal(updatedModeArchivesViewed.shouldArchive, true);
    assert.equal(updatedModeArchivesViewed.reason, 'inactive');

    const updatedModeProtectsUnarchive = evaluateConversation(
      oldConv,
      { lastUserViewMs: nowMs - 1 * DAY_MS, archivalStatusMs: nowMs - 1 * DAY_MS, archived: false, markedAsUnread: false },
      { thresholdMs, nowMs, activityMode: 'last-updated' }
    );
    assert.equal(updatedModeProtectsUnarchive.shouldArchive, false);
    assert.equal(updatedModeProtectsUnarchive.reason, 'protected_by_recent_unarchive');
  });

  it('protects old view with recent reply, missing timestamps, and all safety guards', () => {
    const recentReply = evaluateConversation(
      {
        id: 'reply',
        metadata: { createTime: isoAgo(20 * DAY_MS, nowMs) },
        state: { updateTime: isoAgo(1 * DAY_MS, nowMs), runState: 'RUN_STATE_IDLE' },
      },
      { lastUserViewMs: nowMs - 10 * DAY_MS },
      { thresholdMs, nowMs }
    );
    assert.equal(recentReply.shouldArchive, false);
    assert.equal(recentReply.reason, 'active');

    const missingTs = evaluateConversation({ id: 'empty' }, {}, { thresholdMs, nowMs });
    assert.equal(missingTs.shouldArchive, false);
    assert.equal(missingTs.reason, 'missing_timestamp');

    const baseOld = {
      id: 'old',
      metadata: { createTime: isoAgo(20 * DAY_MS, nowMs) },
      state: { updateTime: isoAgo(10 * DAY_MS, nowMs), runState: 'RUN_STATE_IDLE' },
    };
    assert.equal(
      evaluateConversation({ ...baseOld, annotations: { archived: true } }, {}, { thresholdMs, nowMs }).reason,
      'already_archived'
    );
    assert.equal(
      evaluateConversation(baseOld, { archived: true }, { thresholdMs, nowMs }).reason,
      'already_archived'
    );
    assert.equal(
      evaluateConversation(baseOld, {}, { thresholdMs, nowMs, currentConversationId: 'old' }).reason,
      'current'
    );
    assert.equal(
      evaluateConversation({ ...baseOld, state: { ...baseOld.state, runState: 'RUN_STATE_RUNNING' } }, {}, { thresholdMs, nowMs }).reason,
      'running'
    );
    assert.equal(
      evaluateConversation({ ...baseOld, annotations: { pinned: true } }, {}, { thresholdMs, nowMs }).reason,
      'pinned'
    );
    assert.equal(
      evaluateConversation({ ...baseOld, annotations: { pinned: true } }, {}, { thresholdMs, nowMs, protectPinned: false }).shouldArchive,
      true
    );
    assert.equal(
      evaluateConversation({ ...baseOld, annotations: { starred: true } }, {}, { thresholdMs, nowMs }).reason,
      'starred'
    );
    assert.equal(
      evaluateConversation(baseOld, { markedAsUnread: true }, { thresholdMs, nowMs }).reason,
      'unread'
    );
  });
});

describe('pagination, preview, run, partial failure, undo, proxy immunity', () => {
  it('handles multi-page listing, preview read-only, run history, partial failure, and undo without repeat', async () => {
    const nowMs = Date.now();
    const appDataDir = makeTempDir();
    const dataDir = makeTempDir();

    const page0 = [
      {
        id: 'stale-1',
        metadata: { createTime: isoAgo(12 * DAY_MS, nowMs), projectId: 'p1' },
        annotations: { title: 'Stale 1' },
        state: { updateTime: isoAgo(10 * DAY_MS, nowMs), runState: 'RUN_STATE_IDLE' },
      },
      {
        id: 'recent-view',
        metadata: { createTime: isoAgo(20 * DAY_MS, nowMs) },
        annotations: { title: 'Old Opened Recently' },
        state: { updateTime: isoAgo(18 * DAY_MS, nowMs), runState: 'RUN_STATE_IDLE' },
      },
      {
        id: 'pinned-old',
        metadata: { createTime: isoAgo(20 * DAY_MS, nowMs) },
        annotations: { title: 'Pinned', pinned: true },
        state: { updateTime: isoAgo(18 * DAY_MS, nowMs), runState: 'RUN_STATE_IDLE' },
      },
    ];
    const page1 = [
      {
        id: 'stale-2',
        metadata: { createTime: isoAgo(15 * DAY_MS, nowMs), projectId: 'p2' },
        annotations: { title: 'Stale 2' },
        state: { updateTime: isoAgo(8 * DAY_MS, nowMs), runState: 'RUN_STATE_IDLE' },
      },
      {
        id: 'stale-fail',
        metadata: { createTime: isoAgo(15 * DAY_MS, nowMs) },
        annotations: { title: 'Will Fail RPC' },
        state: { updateTime: isoAgo(9 * DAY_MS, nowMs), runState: 'RUN_STATE_IDLE' },
      },
    ];

    writePbtxt(appDataDir, 'stale-1', `last_user_view_time:${pbtxtTs(9 * DAY_MS, nowMs)}`);
    writePbtxt(appDataDir, 'recent-view', `last_user_view_time:${pbtxtTs(1 * DAY_MS, nowMs)}`);
    // stale-2 intentionally omits pbtxt to verify updateTime fallback

    const ls = await startMockLs({ pages: [page0, page1], failIds: new Set(['stale-fail']) });
    const env = {
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: ls.token,
      HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
    };

    // Preview must be strictly read-only
    const prevCap = makeIo();
    const prevCode = await runCli(
      ['preview', '--json', '--days', '7', '--data-dir', dataDir, '--app-data-dir', appDataDir],
      env,
      prevCap.io
    );
    assert.equal(prevCode, 0);
    const prev = JSON.parse(prevCap.out.join('\n'));
    assert.equal(prev.totalUnarchived, 5);
    assert.equal(prev.candidateCount, 3);
    assert.equal(prev.protectedByRecentView, 1);
    assert.equal(prev.skippedByReason.pinned, 1);
    assert.equal(ls.calls.filter((c) => c.url.endsWith('/UpdateConversation')).length, 0);
    assert.equal(existsSync(path.join(dataDir, 'archive_history.jsonl')), false);

    // Run archives stale-1 and stale-2, records partial failure for stale-fail
    const runCap = makeIo();
    const runCode = await runCli(
      ['run', '--json', '--days', '7', '--data-dir', dataDir, '--app-data-dir', appDataDir],
      env,
      runCap.io
    );
    assert.equal(runCode, 0);
    const runRes = JSON.parse(runCap.out.join('\n'));
    assert.equal(runRes.archivedCount, 2);
    assert.equal(runRes.failedCount, 1);
    assert.ok(runRes.batchId);
    const archivedIds = ls.calls
      .filter((c) => c.url.endsWith('/UpdateConversation') && c.body.annotations?.archived === true)
      .map((c) => c.body.conversationId)
      .sort();
    assert.deepEqual(archivedIds, ['stale-1', 'stale-2', 'stale-fail']);

    // History lists active batch
    const batchesBefore = summarizeHistoryBatches(dataDir);
    assert.equal(batchesBefore.length, 1);
    assert.equal(batchesBefore[0].undone, false);

    // Undo --last restores stale-1 and stale-2
    const undoCap = makeIo();
    const undoCode = await runCli(
      ['undo', '--last', '--json', '--data-dir', dataDir, '--app-data-dir', appDataDir],
      env,
      undoCap.io
    );
    assert.equal(undoCode, 0);
    const undoRes = JSON.parse(undoCap.out.join('\n'));
    assert.equal(undoRes.batchId, runRes.batchId);
    assert.equal(undoRes.restoredCount, 2);
    const restoredIds = ls.calls
      .filter((c) => c.url.endsWith('/UpdateConversation') && c.body.annotations?.archived === false)
      .map((c) => c.body.conversationId)
      .sort();
    assert.deepEqual(restoredIds, ['stale-1', 'stale-2']);

    // Second undo --last does not repeat already-undone batch
    const undo2Cap = makeIo();
    const undo2Code = await runCli(
      ['undo', '--last', '--json', '--data-dir', dataDir, '--app-data-dir', appDataDir],
      env,
      undo2Cap.io
    );
    assert.equal(undo2Code, 0);
    const undo2Res = JSON.parse(undo2Cap.out.join('\n'));
    assert.equal(undo2Res.restoredCount, 0);

    // Verify history file contains both archive and undo lines
    const histLines = readFileSync(path.join(dataDir, 'archive_history.jsonl'), 'utf8')
      .trim()
      .split('\n');
    assert.equal(histLines.length, 2);
  });

  it('supports undo --batch <id> directly and rejects invalid --days', async () => {
    const dataDir = makeTempDir();
    const appDataDir = makeTempDir();
    const nowMs = Date.now();
    const ls = await startMockLs({
      pages: [[{
        id: 'b1-item',
        metadata: { createTime: isoAgo(15 * DAY_MS, nowMs) },
        annotations: { title: 'Batch 1' },
        state: { updateTime: isoAgo(10 * DAY_MS, nowMs), runState: 'RUN_STATE_IDLE' },
      }]],
    });
    const env = { ANTIGRAVITY_LS_ADDRESS: ls.address, ANTIGRAVITY_CSRF_TOKEN: ls.token };

    await assert.rejects(
      () => runCli(['run', '--days', '-3', '--data-dir', dataDir, '--app-data-dir', appDataDir], env, makeIo().io),
      /Invalid/i
    );

    const runCap = makeIo();
    await runCli(['run', '--json', '--days', '7', '--data-dir', dataDir, '--app-data-dir', appDataDir], env, runCap.io);
    const batchId = JSON.parse(runCap.out.join('\n')).batchId;

    const undoCap = makeIo();
    await runCli(['undo', '--batch', batchId, '--json', '--data-dir', dataDir], env, undoCap.io);
    assert.equal(JSON.parse(undoCap.out.join('\n')).restoredCount, 1);
  });

  it('supports --mode last-updated in preview and run and records mode in history', async () => {
    const dataDir = makeTempDir();
    const appDataDir = makeTempDir();
    const nowMs = Date.now();
    writePbtxt(appDataDir, 'old-viewed', `last_user_view_time:${pbtxtTs(1 * DAY_MS, nowMs)}`);

    const ls = await startMockLs({
      pages: [[{
        id: 'old-viewed',
        metadata: { createTime: isoAgo(20 * DAY_MS, nowMs) },
        annotations: { title: 'Old Viewed Recently' },
        state: { updateTime: isoAgo(12 * DAY_MS, nowMs), runState: 'RUN_STATE_IDLE' },
      }]],
    });
    const env = { ANTIGRAVITY_LS_ADDRESS: ls.address, ANTIGRAVITY_CSRF_TOKEN: ls.token };

    const capOpened = makeIo();
    await runCli(['preview', '--json', '--days', '7', '--mode', 'last-opened', '--data-dir', dataDir, '--app-data-dir', appDataDir], env, capOpened.io);
    assert.equal(JSON.parse(capOpened.out.join('\n')).candidateCount, 0);

    const capUpdated = makeIo();
    await runCli(['preview', '--json', '--days', '7', '--mode', 'last-updated', '--data-dir', dataDir, '--app-data-dir', appDataDir], env, capUpdated.io);
    const updatedPreview = JSON.parse(capUpdated.out.join('\n'));
    assert.equal(updatedPreview.activityMode, 'last-updated');
    assert.equal(updatedPreview.candidateCount, 1);

    const capRun = makeIo();
    await runCli(['run', '--json', '--days', '7', '--mode', 'last-updated', '--data-dir', dataDir, '--app-data-dir', appDataDir], env, capRun.io);
    const runRes = JSON.parse(capRun.out.join('\n'));
    assert.equal(runRes.archivedCount, 1);
    assert.equal(runRes.activityMode, 'last-updated');

    const histLine = JSON.parse(readFileSync(path.join(dataDir, 'archive_history.jsonl'), 'utf8').trim());
    assert.equal(histLine.activityMode, 'last-updated');
  });

  it('runs sidecar and skill wrapper entrypoints cleanly', async () => {
    const dataDir = makeTempDir();
    const appDataDir = makeTempDir();
    const ls = await startMockLs({ pages: [[]] });
    const env = {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: ls.token,
    };

    const sidecarEntry = path.join(REPO_ROOT, 'sidecars', 'scheduler', 'run.mjs');
    const skillEntry = path.join(REPO_ROOT, 'skills', 'auto-archive', 'scripts', 'run.mjs');

    const r1 = await execFileAsync(process.execPath, [
      sidecarEntry, 'preview', '--json', '--data-dir', dataDir, '--app-data-dir', appDataDir,
    ], { env });
    assert.equal(JSON.parse(r1.stdout).mode, 'preview');

    const r2 = await execFileAsync(process.execPath, [
      skillEntry, 'config', 'show', '--json', '--data-dir', dataDir,
    ], { env });
    assert.equal(JSON.parse(r2.stdout).autoArchiveAfterDays, '7d');
  });
});
