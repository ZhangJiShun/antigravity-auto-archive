#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_DAYS = '7';
const DEFAULT_ACTIVITY_MODE = 'last-opened';
const MAX_PAGES = 500;
const PAGE_SIZE = 100;
const RPC_TIMEOUT_MS = 10_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const PAUSE_KEYWORDS = new Set(['never', 'off', 'disabled', 'false']);
const LAST_OPENED_ALIASES = new Set(['last-opened', 'opened', 'view', 'last-viewed']);
const LAST_UPDATED_ALIASES = new Set(['last-updated', 'updated', 'message', 'last-message', 'sidebar']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export class CliError extends Error {
  constructor(message, { code = 'CLI_ERROR', exitCode = 1 } = {}) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

function formatCompactNumber(num) {
  if (Number.isInteger(num)) return String(num);
  return Number(num.toFixed(4)).toString();
}

export function parseDurationInput(raw) {
  if (raw === null || raw === undefined) {
    throw new CliError('Timeframe value is required.', {
      code: 'INVALID_DURATION',
      exitCode: 2,
    });
  }
  const text = String(raw).trim().toLowerCase();
  if (!text) {
    throw new CliError('Timeframe value cannot be empty.', {
      code: 'INVALID_DURATION',
      exitCode: 2,
    });
  }
  if (PAUSE_KEYWORDS.has(text)) {
    return { paused: true, days: 0, ms: 0, normalized: 'never' };
  }
  const match = /^(\d+(?:\.\d+)?)\s*(h|d|w)?$/.exec(text);
  if (!match) {
    throw new CliError(
      `Invalid timeframe "${raw}". Use days like 7, 14, 30, shorthand like 12h, 3d, 2w, or "never" to pause.`,
      { code: 'INVALID_DURATION', exitCode: 2 }
    );
  }
  const value = Number(match[1]);
  const unit = match[2] || 'd';
  if (!Number.isFinite(value) || value < 0) {
    throw new CliError(`Invalid timeframe number "${raw}".`, {
      code: 'INVALID_DURATION',
      exitCode: 2,
    });
  }
  if (value === 0) {
    return { paused: true, days: 0, ms: 0, normalized: 'never' };
  }
  let ms;
  let days;
  if (unit === 'h') {
    ms = value * MS_PER_HOUR;
    days = value / 24;
  } else if (unit === 'w') {
    ms = value * 7 * MS_PER_DAY;
    days = value * 7;
  } else {
    ms = value * MS_PER_DAY;
    days = value;
  }
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new CliError(`Invalid timeframe "${raw}".`, {
      code: 'INVALID_DURATION',
      exitCode: 2,
    });
  }
  return {
    paused: false,
    days: Number(days.toFixed(4)),
    ms,
    normalized: `${formatCompactNumber(value)}${unit}`,
  };
}

export function parseActivityMode(raw) {
  if (raw === null || raw === undefined) {
    throw new CliError('Activity mode value is required.', {
      code: 'INVALID_MODE',
      exitCode: 2,
    });
  }
  const text = String(raw).trim().toLowerCase().replace(/_/g, '-');
  if (LAST_OPENED_ALIASES.has(text)) return 'last-opened';
  if (LAST_UPDATED_ALIASES.has(text)) return 'last-updated';
  throw new CliError(
    `Invalid mode "${raw}". Use "last-opened" (default) or "last-updated".`,
    { code: 'INVALID_MODE', exitCode: 2 }
  );
}

function parseBooleanFlag(raw, name) {
  const text = String(raw).trim().toLowerCase();
  if (text === 'true' || text === '1' || text === 'yes' || text === 'on') return true;
  if (text === 'false' || text === '0' || text === 'no' || text === 'off') return false;
  throw new CliError(`Invalid boolean for ${name}: "${raw}". Expected true or false.`, {
    code: 'INVALID_FLAG',
    exitCode: 2,
  });
}

function parsePositiveInt(raw, name, { allowZero = false } = {}) {
  const n = Number(raw);
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(n) || n < min) {
    throw new CliError(`Invalid integer for ${name}: "${raw}".`, {
      code: 'INVALID_FLAG',
      exitCode: 2,
    });
  }
  return n;
}

export function resolveAppDataDir({ cliAppDataDir, env = process.env } = {}) {
  if (cliAppDataDir) return path.resolve(cliAppDataDir);
  if (env.AUTO_ARCHIVE_APP_DATA_DIR?.trim()) {
    return path.resolve(env.AUTO_ARCHIVE_APP_DATA_DIR.trim());
  }
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

function isAutoArchiveOwnedPath(dirPath) {
  return /[\\/]auto-archive(?:[\\/]|$)/i.test(dirPath);
}

export function resolveDataDir({ cliDataDir, env = process.env } = {}) {
  if (cliDataDir) return path.resolve(cliDataDir);
  if (env.AUTO_ARCHIVE_DATA_DIR?.trim()) {
    return path.resolve(env.AUTO_ARCHIVE_DATA_DIR.trim());
  }
  const sidecarDataDir = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR?.trim();
  if (sidecarDataDir && isAutoArchiveOwnedPath(sidecarDataDir)) {
    return path.resolve(sidecarDataDir);
  }
  const pluginDataDir = env.PLUGIN_DATA?.trim();
  if (pluginDataDir && isAutoArchiveOwnedPath(pluginDataDir)) {
    return path.resolve(pluginDataDir);
  }
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'sidecar_data',
    'auto-archive',
    'scheduler',
    'data'
  );
}

function configPathFor(dataDir) {
  return path.join(dataDir, 'config.json');
}

function historyPathFor(dataDir) {
  return path.join(dataDir, 'archive_history.jsonl');
}

export function readConfigFile(dataDir) {
  const filePath = configPathFor(dataDir);
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, 'utf8');
  if (!raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CliError(`Failed to parse config file ${filePath}: ${err.message}`, {
      code: 'INVALID_CONFIG',
      exitCode: 2,
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError(`Config file ${filePath} must contain a JSON object.`, {
      code: 'INVALID_CONFIG',
      exitCode: 2,
    });
  }
  return parsed;
}

export function writeConfigFile(dataDir, config) {
  mkdirSync(dataDir, { recursive: true });
  const target = configPathFor(dataDir);
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  renameSync(tmp, target);
  return target;
}

export function resolveEffectiveConfig({ cliDays, cliMode, env = process.env, dataDir } = {}) {
  const saved = readConfigFile(dataDir);
  let rawDays = DEFAULT_DAYS;
  let source = 'default';

  const envDefaultRaw = (env.AUTO_ARCHIVE_DEFAULT_DAYS || '').trim();
  const hasValidEnvDefault =
    Boolean(envDefaultRaw) && !envDefaultRaw.startsWith('${');

  if (cliDays !== undefined && cliDays !== null && String(cliDays).trim() !== '') {
    rawDays = String(cliDays).trim();
    source = 'cli';
  } else if (
    saved.autoArchiveAfterDays !== undefined &&
    saved.autoArchiveAfterDays !== null &&
    String(saved.autoArchiveAfterDays).trim() !== ''
  ) {
    rawDays = String(saved.autoArchiveAfterDays).trim();
    source = 'config';
  } else if (hasValidEnvDefault) {
    rawDays = envDefaultRaw;
    source = 'env';
  }

  let rawMode = DEFAULT_ACTIVITY_MODE;
  let modeSource = 'default';
  const envDefaultModeRaw = (env.AUTO_ARCHIVE_DEFAULT_MODE || '').trim();
  const hasValidEnvMode =
    Boolean(envDefaultModeRaw) && !envDefaultModeRaw.startsWith('${');

  if (cliMode !== undefined && cliMode !== null && String(cliMode).trim() !== '') {
    rawMode = String(cliMode).trim();
    modeSource = 'cli';
  } else if (
    saved.activityMode !== undefined &&
    saved.activityMode !== null &&
    String(saved.activityMode).trim() !== ''
  ) {
    rawMode = String(saved.activityMode).trim();
    modeSource = 'config';
  } else if (hasValidEnvMode) {
    rawMode = envDefaultModeRaw;
    modeSource = 'env';
  }

  const threshold = parseDurationInput(rawDays);
  const activityMode = parseActivityMode(rawMode);
  return {
    autoArchiveAfterDays: threshold.normalized,
    threshold,
    source,
    activityMode,
    modeSource,
    protectPinned:
      typeof saved.protectPinned === 'boolean' ? saved.protectPinned : true,
    protectStarred:
      typeof saved.protectStarred === 'boolean' ? saved.protectStarred : true,
    protectUnread:
      typeof saved.protectUnread === 'boolean' ? saved.protectUnread : true,
    configFile: configPathFor(dataDir),
    historyFile: historyPathFor(dataDir),
  };
}

export function resolveConversationServiceConfig(env = process.env) {
  const rawAddress = String(env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!rawAddress || !csrfToken) {
    throw new CliError(
      'Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN. Run this command inside Antigravity App or its sidecar.',
      { code: 'MISSING_LS_ENV', exitCode: 1 }
    );
  }
  if (/[\s\x00-\x1f\x7f\\]/.test(rawAddress) || /[\x00-\x1f\x7f]/.test(csrfToken)) {
    throw new CliError('Invalid characters in Antigravity loopback environment variables.', {
      code: 'INVALID_LS_ENV',
      exitCode: 1,
    });
  }

  let authority = rawAddress;
  if (/^http:\/\//i.test(rawAddress)) {
    authority = rawAddress.slice('http://'.length).replace(/\/$/, '');
  } else if (rawAddress.includes('://')) {
    throw new CliError(`Unsupported ANTIGRAVITY_LS_ADDRESS scheme: "${rawAddress}".`, {
      code: 'INVALID_LS_ENV',
      exitCode: 1,
    });
  }

  let parsed;
  try {
    parsed = new URL(`http://${authority}`);
  } catch {
    throw new CliError(`Invalid ANTIGRAVITY_LS_ADDRESS: "${rawAddress}".`, {
      code: 'INVALID_LS_ENV',
      exitCode: 1,
    });
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new CliError(
      `Refusing non-loopback ANTIGRAVITY_LS_ADDRESS host: "${hostname}".`,
      { code: 'NON_LOOPBACK_HOST', exitCode: 1 }
    );
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new CliError(`Invalid ANTIGRAVITY_LS_ADDRESS port in "${rawAddress}".`, {
      code: 'INVALID_LS_ENV',
      exitCode: 1,
    });
  }

  return {
    hostname: hostname.replace(/^\[|\]$/g, ''),
    port,
    csrfToken,
  };
}

export function callConversationService({
  hostname,
  port,
  csrfToken,
  method,
  body = {},
  timeoutMs = RPC_TIMEOUT_MS,
}) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request(
      {
        hostname,
        port,
        path: `/product.v1.ConversationService/${method}`,
        method: 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            reject(
              new CliError(
                `ConversationService.${method} failed with HTTP ${status}: ${text.slice(0, 200)}`
              )
            );
            return;
          }
          if (!text.trim()) {
            resolve({});
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch (err) {
            reject(
              new CliError(
                `ConversationService.${method} returned invalid JSON: ${err.message}`
              )
            );
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(
        new CliError(`ConversationService.${method} timed out after ${timeoutMs}ms`)
      );
    });
    req.on('error', (err) => {
      reject(
        err instanceof CliError
          ? err
          : new CliError(`ConversationService.${method} connection error: ${err.message}`)
      );
    });
    req.write(payload);
    req.end();
  });
}

export async function listAllUnarchivedConversations(service) {
  const conversations = [];
  let pageToken = '';
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const body = {
      pageSize: PAGE_SIZE,
      includeArchived: false,
      parentConversationId: '',
    };
    if (pageToken) body.pageToken = pageToken;
    const res = await callConversationService({
      ...service,
      method: 'ListConversations',
      body,
    });
    const batch = Array.isArray(res.conversations) ? res.conversations : [];
    conversations.push(...batch);
    pageToken = typeof res.nextPageToken === 'string' ? res.nextPageToken.trim() : '';
    if (!pageToken) return conversations;
  }
  throw new CliError(
    `Exceeded maximum pagination limit (${MAX_PAGES} pages) while listing conversations.`
  );
}

function parsePbtxtTimestampMs(text, fieldName) {
  const re = new RegExp(
    `(?:^|\\s)${fieldName}:\\s*\\{\\s*seconds:\\s*(\\d+)(?:\\s+nanos:\\s*(\\d+))?\\s*\\}`
  );
  const match = re.exec(text);
  if (!match) return 0;
  const seconds = Number(match[1]);
  const nanos = match[2] ? Number(match[2]) : 0;
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return seconds * 1000 + Math.floor((Number.isFinite(nanos) ? nanos : 0) / 1e6);
}

export function parsePbtxtAnnotation(text) {
  if (!text) {
    return {
      lastUserViewMs: 0,
      archivalStatusMs: 0,
      archived: false,
      markedAsUnread: false,
    };
  }
  return {
    lastUserViewMs: parsePbtxtTimestampMs(text, 'last_user_view_time'),
    archivalStatusMs: parsePbtxtTimestampMs(text, 'archival_status_timestamp'),
    archived: /(?:^|\s)archived:\s*true\b/.test(text),
    markedAsUnread: /(?:^|\s)marked_as_unread:\s*true\b/.test(text),
  };
}

function readPbtxtForConversation(appDataDir, conversationId) {
  const filePath = path.join(appDataDir, 'annotations', `${conversationId}.pbtxt`);
  if (!existsSync(filePath)) return parsePbtxtAnnotation('');
  try {
    return parsePbtxtAnnotation(readFileSync(filePath, 'utf8'));
  } catch {
    return parsePbtxtAnnotation('');
  }
}

function parseIsoMs(raw) {
  if (!raw || typeof raw !== 'string') return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function conversationTitle(conv) {
  const title = typeof conv.annotations?.title === 'string' ? conv.annotations.title.trim() : '';
  if (title) return title;
  const summary = typeof conv.state?.summary === 'string' ? conv.state.summary.trim() : '';
  if (summary) return summary.replace(/\s+/g, ' ').slice(0, 80);
  return '(untitled)';
}

export function evaluateConversation(conv, pbtxt, options) {
  const {
    thresholdMs,
    nowMs = Date.now(),
    currentConversationId = '',
    activityMode = DEFAULT_ACTIVITY_MODE,
    protectPinned = true,
    protectStarred = true,
    protectUnread = true,
  } = options;

  const ann = conv.annotations || {};
  const meta = conv.metadata || {};
  const state = conv.state || {};
  const id = conv.id || '';

  const viewMs = pbtxt?.lastUserViewMs || 0;
  const unarchiveMs = pbtxt?.archivalStatusMs || 0;
  const updateMs = parseIsoMs(state.updateTime);
  const createMs = parseIsoMs(meta.createTime);
  const effectiveLastActiveMs =
    activityMode === 'last-updated'
      ? Math.max(unarchiveMs, updateMs, createMs)
      : Math.max(viewMs, unarchiveMs, updateMs, createMs);
  const msgLastMs = Math.max(updateMs, createMs);
  const inactiveDays =
    effectiveLastActiveMs > 0
      ? Number(((nowMs - effectiveLastActiveMs) / MS_PER_DAY).toFixed(1))
      : null;

  const base = {
    id,
    title: conversationTitle(conv),
    projectId: meta.projectId || '',
    lastActiveUtc:
      effectiveLastActiveMs > 0 ? new Date(effectiveLastActiveMs).toISOString() : '',
    inactiveDays,
    hasViewTimestamp: viewMs > 0,
  };

  if (ann.archived === true || pbtxt?.archived === true) {
    return { ...base, shouldArchive: false, reason: 'already_archived' };
  }
  if (currentConversationId && id === currentConversationId) {
    return { ...base, shouldArchive: false, reason: 'current' };
  }
  if (state.runState && state.runState !== 'RUN_STATE_IDLE') {
    return { ...base, shouldArchive: false, reason: 'running' };
  }
  if (protectPinned && ann.pinned === true) {
    return { ...base, shouldArchive: false, reason: 'pinned' };
  }
  if (protectStarred && ann.starred === true) {
    return { ...base, shouldArchive: false, reason: 'starred' };
  }
  if (protectUnread && pbtxt?.markedAsUnread === true) {
    return { ...base, shouldArchive: false, reason: 'unread' };
  }
  if (effectiveLastActiveMs <= 0) {
    return { ...base, shouldArchive: false, reason: 'missing_timestamp' };
  }

  const inactiveMs = nowMs - effectiveLastActiveMs;
  if (inactiveMs >= thresholdMs) {
    return { ...base, shouldArchive: true, reason: 'inactive' };
  }

  if (msgLastMs > 0 && nowMs - msgLastMs >= thresholdMs) {
    if (
      activityMode === 'last-opened' &&
      viewMs >= unarchiveMs &&
      nowMs - viewMs < thresholdMs
    ) {
      return { ...base, shouldArchive: false, reason: 'protected_by_recent_view' };
    }
    if (unarchiveMs > 0 && nowMs - unarchiveMs < thresholdMs) {
      return { ...base, shouldArchive: false, reason: 'protected_by_recent_unarchive' };
    }
  }
  return { ...base, shouldArchive: false, reason: 'active' };
}

function appendHistoryRecord(dataDir, record) {
  mkdirSync(dataDir, { recursive: true });
  appendFileSync(historyPathFor(dataDir), `${JSON.stringify(record)}\n`, 'utf8');
}

export function readHistoryRecords(dataDir) {
  const filePath = historyPathFor(dataDir);
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, 'utf8');
  const records = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') records.push(obj);
    } catch {
      // Ignore corrupted trailing lines defensively.
    }
  }
  return records;
}

export function summarizeHistoryBatches(dataDir) {
  const records = readHistoryRecords(dataDir);
  const batches = new Map();

  for (const rec of records) {
    if (rec.type === 'archive' && rec.batchId && Array.isArray(rec.items)) {
      batches.set(rec.batchId, {
        batchId: rec.batchId,
        timestamp: rec.timestamp || '',
        threshold: rec.threshold || '',
        count: rec.items.length,
        items: rec.items,
        restoredIds: new Set(),
        undoEvents: [],
      });
    } else if (rec.type === 'undo' && rec.targetBatchId && batches.has(rec.targetBatchId)) {
      const batch = batches.get(rec.targetBatchId);
      const ids = Array.isArray(rec.restoredIds) ? rec.restoredIds : [];
      for (const id of ids) batch.restoredIds.add(id);
      batch.undoEvents.push({
        timestamp: rec.timestamp || '',
        restoredCount: ids.length,
        failedCount: Array.isArray(rec.failed) ? rec.failed.length : 0,
      });
    }
  }

  return Array.from(batches.values())
    .map((b) => {
      const remainingItems = b.items.filter((item) => !b.restoredIds.has(item.id));
      return {
        batchId: b.batchId,
        timestamp: b.timestamp,
        threshold: b.threshold,
        count: b.count,
        restoredCount: b.items.length - remainingItems.length,
        remainingCount: remainingItems.length,
        undone: remainingItems.length === 0,
        items: b.items,
        remainingItems,
      };
    })
    .reverse();
}

function makeBatchId() {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const suffix = randomBytes(3).toString('hex');
  return `${stamp}-${suffix}`;
}

function parseFlags(args) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1) {
      flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      continue;
    }
    const key = token.slice(2);
    if (
      key === 'json' ||
      key === 'dry-run' ||
      key === 'last' ||
      key === 'help'
    ) {
      flags[key] = true;
      continue;
    }
    if (i + 1 >= args.length) {
      throw new CliError(`Flag --${key} requires a value.`, {
        code: 'INVALID_FLAG',
        exitCode: 2,
      });
    }
    flags[key] = args[i + 1];
    i += 1;
  }
  return { positionals, flags };
}

function scanConversations(conversations, appDataDir, cfg, env, nowMs = Date.now()) {
  const skippedByReason = {};
  const candidates = [];
  const protectedRecentViews = [];

  for (const conv of conversations) {
    const pbtxt = readPbtxtForConversation(appDataDir, conv.id);
    const result = evaluateConversation(conv, pbtxt, {
      thresholdMs: cfg.threshold.ms,
      nowMs,
      currentConversationId: (env.ANTIGRAVITY_CONVERSATION_ID || '').trim(),
      activityMode: cfg.activityMode,
      protectPinned: cfg.protectPinned,
      protectStarred: cfg.protectStarred,
      protectUnread: cfg.protectUnread,
    });
    if (result.shouldArchive) {
      candidates.push(result);
    } else {
      skippedByReason[result.reason] = (skippedByReason[result.reason] || 0) + 1;
      if (result.reason === 'protected_by_recent_view') {
        protectedRecentViews.push(result);
      }
    }
  }

  candidates.sort((a, b) => (b.inactiveDays || 0) - (a.inactiveDays || 0));
  return {
    totalUnarchived: conversations.length,
    candidateCount: candidates.length,
    candidates,
    skippedByReason,
    protectedRecentViews,
  };
}

function formatSkipSummary(skippedByReason) {
  const entries = Object.entries(skippedByReason).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return 'none';
  return entries.map(([k, v]) => `${k}=${v}`).join(', ');
}

function printHelp(stdout) {
  stdout(
    [
      'Usage: auto-archive <command> [options]',
      '',
      'Commands:',
      '  preview [--days <val>] [--mode <mode>] [--limit 30] [--json]   Read-only scan of inactive conversations',
      '  run [--days <val>] [--mode <mode>] [--dry-run] [--json]        Archive inactive conversations and log batch',
      '  config show [--json]                                           Show effective config and source',
      '  config set [--days <val>] [--mode <mode>] [--protect-pinned true|false] [--protect-starred true|false] [--protect-unread true|false]',
      '  config reset [--json]                                          Remove saved config.json overrides',
      '  history [--limit 10] [--json]                                  List archived batches and undo state',
      '  undo (--last | --batch <id>) [--json]                          Restore archived conversations in a batch',
      '',
      'Timeframe values: positive days (7, 14, 30, 0.5), shorthand (12h, 3d, 2w), or "never" to pause.',
      'Mode values: last-opened (default, respects last_user_view_time) or last-updated (matches sidebar age).',
      'Common flags: --data-dir <dir>, --app-data-dir <dir>, --json',
    ].join('\n')
  );
}

export async function runCli(
  argv = process.argv.slice(2),
  env = process.env,
  io = {
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  }
) {
  const { positionals, flags } = parseFlags(argv);
  const cmd = positionals[0] || 'help';
  if (flags.help || cmd === 'help' || cmd === '-h') {
    printHelp(io.stdout);
    return 0;
  }

  const dataDir = resolveDataDir({ cliDataDir: flags['data-dir'], env });
  const appDataDir = resolveAppDataDir({ cliAppDataDir: flags['app-data-dir'], env });
  const asJson = Boolean(flags.json);

  if (cmd === 'config') {
    const sub = positionals[1] || 'show';
    if (sub === 'show') {
      const cfg = resolveEffectiveConfig({
        cliDays: flags.days,
        cliMode: flags.mode,
        env,
        dataDir,
      });
      if (asJson) {
        io.stdout(JSON.stringify(cfg, null, 2));
      } else {
        io.stdout(
          [
            `autoArchiveAfterDays: ${cfg.autoArchiveAfterDays} (source: ${cfg.source}${cfg.threshold.paused ? ', paused' : ''})`,
            `activityMode: ${cfg.activityMode} (source: ${cfg.modeSource})`,
            `protectPinned: ${cfg.protectPinned}`,
            `protectStarred: ${cfg.protectStarred}`,
            `protectUnread: ${cfg.protectUnread}`,
            `configFile: ${cfg.configFile}`,
            `historyFile: ${cfg.historyFile}`,
          ].join('\n')
        );
      }
      return 0;
    }

    if (sub === 'set') {
      const current = readConfigFile(dataDir);
      const next = { ...current };
      let changed = false;
      if (flags.days !== undefined) {
        const parsed = parseDurationInput(flags.days);
        next.autoArchiveAfterDays = parsed.normalized;
        changed = true;
      }
      if (flags.mode !== undefined) {
        next.activityMode = parseActivityMode(flags.mode);
        changed = true;
      }
      if (flags['protect-pinned'] !== undefined) {
        next.protectPinned = parseBooleanFlag(flags['protect-pinned'], '--protect-pinned');
        changed = true;
      }
      if (flags['protect-starred'] !== undefined) {
        next.protectStarred = parseBooleanFlag(flags['protect-starred'], '--protect-starred');
        changed = true;
      }
      if (flags['protect-unread'] !== undefined) {
        next.protectUnread = parseBooleanFlag(flags['protect-unread'], '--protect-unread');
        changed = true;
      }
      if (!changed) {
        throw new CliError(
          'Nothing to update. Pass --days, --mode, and/or --protect-pinned/--protect-starred/--protect-unread.',
          { code: 'INVALID_FLAG', exitCode: 2 }
        );
      }
      writeConfigFile(dataDir, next);
      const cfg = resolveEffectiveConfig({ env, dataDir });
      if (asJson) {
        io.stdout(JSON.stringify({ updated: true, config: cfg }, null, 2));
      } else {
        io.stdout(
          `Updated config: autoArchiveAfterDays=${cfg.autoArchiveAfterDays}${cfg.threshold.paused ? ' (paused)' : ''}, activityMode=${cfg.activityMode}, protectPinned=${cfg.protectPinned}, protectStarred=${cfg.protectStarred}, protectUnread=${cfg.protectUnread}`
        );
      }
      return 0;
    }

    if (sub === 'reset') {
      const filePath = configPathFor(dataDir);
      const existed = existsSync(filePath);
      if (existed) unlinkSync(filePath);
      const cfg = resolveEffectiveConfig({ env, dataDir });
      if (asJson) {
        io.stdout(JSON.stringify({ reset: true, removedFile: existed, config: cfg }, null, 2));
      } else {
        io.stdout(
          `Config reset. Effective autoArchiveAfterDays=${cfg.autoArchiveAfterDays} (source: ${cfg.source}), activityMode=${cfg.activityMode} (source: ${cfg.modeSource}).`
        );
      }
      return 0;
    }

    throw new CliError(`Unknown config subcommand: "${sub}". Use show, set, or reset.`, {
      code: 'UNKNOWN_COMMAND',
      exitCode: 2,
    });
  }

  if (cmd === 'history') {
    const limit = flags.limit !== undefined ? parsePositiveInt(flags.limit, '--limit', { allowZero: true }) : 10;
    const allBatches = summarizeHistoryBatches(dataDir);
    const batches = limit === 0 ? allBatches : allBatches.slice(0, limit);
    if (asJson) {
      io.stdout(
        JSON.stringify(
          {
            totalBatches: allBatches.length,
            batches: batches.map(({ remainingItems, ...rest }) => rest),
          },
          null,
          2
        )
      );
    } else if (batches.length === 0) {
      io.stdout('No auto-archive history found yet.');
    } else {
      io.stdout(`Auto-archive batches (${batches.length}/${allBatches.length}):`);
      for (const b of batches) {
        const status = b.undone
          ? 'undone'
          : b.restoredCount > 0
            ? `partial (${b.restoredCount}/${b.count} restored)`
            : 'active';
        io.stdout(
          `- ${b.batchId} | ${b.timestamp} | threshold=${b.threshold} | archived=${b.count} | ${status}`
        );
      }
    }
    return 0;
  }

  if (cmd === 'undo') {
    const useLast = Boolean(flags.last);
    const batchArg = flags.batch ? String(flags.batch).trim() : '';
    if (!useLast && !batchArg) {
      throw new CliError('Specify --last or --batch <batchId> for undo.', {
        code: 'INVALID_FLAG',
        exitCode: 2,
      });
    }
    const batches = summarizeHistoryBatches(dataDir);
    const target = useLast
      ? batches.find((b) => !b.undone)
      : batches.find((b) => b.batchId === batchArg);

    if (!target) {
      const msg = useLast
        ? 'No active (non-undone) archive batch found to undo.'
        : `Archive batch "${batchArg}" not found.`;
      if (asJson) {
        io.stdout(JSON.stringify({ ok: false, message: msg, restoredCount: 0, failed: [] }, null, 2));
      } else {
        io.stdout(msg);
      }
      return useLast ? 0 : 1;
    }

    if (target.remainingItems.length === 0) {
      const msg = `Batch ${target.batchId} has already been undone.`;
      if (asJson) {
        io.stdout(JSON.stringify({ ok: true, batchId: target.batchId, alreadyUndone: true, restoredCount: 0, failed: [] }, null, 2));
      } else {
        io.stdout(msg);
      }
      return 0;
    }

    const service = resolveConversationServiceConfig(env);
    const restoredIds = [];
    const failed = [];
    for (const item of target.remainingItems) {
      try {
        await callConversationService({
          ...service,
          method: 'UpdateConversation',
          body: {
            conversationId: item.id,
            annotations: { archived: false },
          },
        });
        restoredIds.push(item.id);
      } catch (err) {
        failed.push({ id: item.id, title: item.title, error: err.message });
      }
    }

    if (restoredIds.length > 0) {
      appendHistoryRecord(dataDir, {
        type: 'undo',
        targetBatchId: target.batchId,
        timestamp: new Date().toISOString(),
        restoredIds,
        failed,
      });
    }

    if (asJson) {
      io.stdout(
        JSON.stringify(
          {
            ok: failed.length === 0,
            batchId: target.batchId,
            restoredCount: restoredIds.length,
            failed,
          },
          null,
          2
        )
      );
    } else {
      io.stdout(
        `[auto-archive] undo batch=${target.batchId} restored=${restoredIds.length} failed=${failed.length}`
      );
    }
    return failed.length > 0 && restoredIds.length === 0 ? 1 : 0;
  }

  if (cmd === 'preview' || cmd === 'run') {
    const cfg = resolveEffectiveConfig({
      cliDays: flags.days,
      cliMode: flags.mode,
      env,
      dataDir,
    });
    const dryRun = cmd === 'preview' || Boolean(flags['dry-run']);
    const limit =
      flags.limit !== undefined
        ? parsePositiveInt(flags.limit, '--limit', { allowZero: true })
        : 30;

    if (cfg.threshold.paused) {
      const payload = {
        mode: dryRun ? 'preview' : 'run',
        paused: true,
        threshold: cfg.autoArchiveAfterDays,
        source: cfg.source,
        activityMode: cfg.activityMode,
        modeSource: cfg.modeSource,
        totalUnarchived: 0,
        candidateCount: 0,
        archivedCount: 0,
        failedCount: 0,
        candidates: [],
        skippedByReason: {},
      };
      if (asJson) {
        io.stdout(JSON.stringify(payload, null, 2));
      } else {
        io.stdout(
          `[auto-archive] paused (autoArchiveAfterDays=never, source=${cfg.source}, mode=${cfg.activityMode}); no conversations archived.`
        );
      }
      return 0;
    }

    const service = resolveConversationServiceConfig(env);
    const conversations = await listAllUnarchivedConversations(service);
    const scan = scanConversations(conversations, appDataDir, cfg, env);

    if (dryRun) {
      const shown = limit === 0 ? scan.candidates : scan.candidates.slice(0, limit);
      const payload = {
        mode: 'preview',
        paused: false,
        threshold: cfg.autoArchiveAfterDays,
        source: cfg.source,
        activityMode: cfg.activityMode,
        modeSource: cfg.modeSource,
        totalUnarchived: scan.totalUnarchived,
        candidateCount: scan.candidateCount,
        protectedByRecentView: scan.protectedRecentViews.length,
        skippedByReason: scan.skippedByReason,
        candidates: shown,
      };
      if (asJson) {
        io.stdout(JSON.stringify(payload, null, 2));
      } else {
        const lines = [
          `[auto-archive] preview threshold=${cfg.autoArchiveAfterDays} (source=${cfg.source}) mode=${cfg.activityMode} (source=${cfg.modeSource}) totalUnarchived=${scan.totalUnarchived} toArchive=${scan.candidateCount} skipped=[${formatSkipSummary(scan.skippedByReason)}]`,
        ];
        if (shown.length > 0) {
          lines.push(`Showing ${shown.length}/${scan.candidateCount} candidate(s):`);
          for (const item of shown) {
            lines.push(`  - ${item.inactiveDays}d | ${item.title} (${item.id})`);
          }
        }
        io.stdout(lines.join('\n'));
      }
      return 0;
    }

    const archivedItems = [];
    const failed = [];
    for (const item of scan.candidates) {
      try {
        await callConversationService({
          ...service,
          method: 'UpdateConversation',
          body: {
            conversationId: item.id,
            annotations: { archived: true },
          },
        });
        archivedItems.push({
          id: item.id,
          title: item.title,
          projectId: item.projectId,
          lastActiveUtc: item.lastActiveUtc,
          inactiveDays: item.inactiveDays,
        });
      } catch (err) {
        failed.push({ id: item.id, title: item.title, error: err.message });
      }
    }

    let batchId = null;
    if (archivedItems.length > 0) {
      batchId = makeBatchId();
      appendHistoryRecord(dataDir, {
        type: 'archive',
        batchId,
        timestamp: new Date().toISOString(),
        threshold: cfg.autoArchiveAfterDays,
        days: cfg.threshold.days,
        activityMode: cfg.activityMode,
        count: archivedItems.length,
        items: archivedItems,
      });
    }

    if (asJson) {
      io.stdout(
        JSON.stringify(
          {
            mode: 'run',
            paused: false,
            threshold: cfg.autoArchiveAfterDays,
            source: cfg.source,
            activityMode: cfg.activityMode,
            modeSource: cfg.modeSource,
            batchId,
            totalUnarchived: scan.totalUnarchived,
            candidateCount: scan.candidateCount,
            archivedCount: archivedItems.length,
            failedCount: failed.length,
            skippedByReason: scan.skippedByReason,
            failed,
          },
          null,
          2
        )
      );
    } else {
      const batchNote = batchId ? ` batch=${batchId}` : '';
      io.stdout(
        `[auto-archive] run threshold=${cfg.autoArchiveAfterDays} mode=${cfg.activityMode} totalUnarchived=${scan.totalUnarchived} archived=${archivedItems.length} failed=${failed.length} skipped=[${formatSkipSummary(scan.skippedByReason)}]${batchNote}`
      );
    }
    return failed.length > 0 && archivedItems.length === 0 ? 1 : 0;
  }

  throw new CliError(`Unknown command: "${cmd}". Run with --help for usage.`, {
    code: 'UNKNOWN_COMMAND',
    exitCode: 2,
  });
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const a = realpathSync(process.argv[1]);
    const b = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(`[auto-archive] error: ${err.message}`);
      process.exitCode = err instanceof CliError ? err.exitCode : 1;
    }
  );
}
