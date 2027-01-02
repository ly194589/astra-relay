// astra-relay — 极简 OpenAI 兼容多源中转 + 管理后台（单文件 Node 服务，无第三方依赖）
//
// 用户前台（浏览器打开 /）：在线对话、模型列表、接入文档，调用 /v1 接口
// 公开接口（需客户端密钥）：
//   GET  /health
//   GET  /v1/models
//   POST /v1/chat/completions  /v1/responses  /v1/embeddings  /v1/completions
//     —— 按「模型 → 源列表」顺序请求；某个源失败（网络错误 / 超时 / 非 2xx / 上游返回 error）时
//        自动切到下一个源；失败的源进入冷却期，冷却期内优先用其它源；全部源都在冷却时仍按顺序兜底尝试。
//
// 管理后台（浏览器打开 /admin）：
//   POST /admin/api/login           { password }
//   GET  /admin/api/state
//   POST /admin/api/model/add       { id }
//   POST /admin/api/model/merge     { fromId, toId }（源合并到 toId 并保留 fromId 为兼容别名）
//   POST /admin/api/model/update    { id, enabled }
//   POST /admin/api/model/delete    { id }
//   POST /admin/api/source/add      { modelId, name, baseUrl, apiKey, model }
//   POST /admin/api/source/update   { modelId, sourceId, name?, baseUrl?, apiKey?, model?, enabled? }
//   POST /admin/api/source/delete   { modelId, sourceId }
//   POST /admin/api/source/move     { modelId, sourceId, dir: 'up'|'down' }
//   POST /admin/api/source/test     { modelId, sourceId }
//   GET  /admin/api/accounts        用户账号与个人 API 密钥列表
//   POST /admin/api/account/status  { userId, status: 'active'|'disabled' }
//   POST /admin/api/account/delete  { userId }
//   POST /admin/api/account/key/revoke { userId, keyId }
//   POST /admin/api/account/settings { allowRegistration }
//
// 用户账号接口（浏览器同源 cookie 会话）：
//   POST /account/api/register      { username, password, email, inviteCode?, deviceId }（需邮箱验证，提交待审核申请）
//   POST /account/api/login         { username, password }
//   POST /account/api/logout
//   GET  /account/api/me            当前账号、密钥掩码与用量
//   POST /account/api/keys/create   { name }
//   POST /account/api/keys/revoke   { id }
//   —— 账号密钥与 API_KEYS 环境变量里的旧密钥一样，通过 Authorization: Bearer <key> 调用 /v1/*
//   —— 账号与密钥保存在 <DATA_DIR>/users.json（密码 scrypt 哈希，密钥只存 SHA-256 指纹和掩码）
//
// 环境变量：
//   PORT              监听端口，默认 8080
//   API_KEYS          允许访问 /v1 的客户端密钥（逗号分隔）
//   ADMIN_PASSWORD    管理后台密码
//   DATA_DIR          数据目录（默认 /data，可用则用，否则 ./data），配置存 <DATA_DIR>/config.json
//   UPSTREAM_BASE_URL / UPSTREAM_API_KEY / MODELS   仅首次启动（还没有 config.json 时）用来生成初始模型和默认源
//   FAILOVER_COOLDOWN_SEC（默认 60） / FAILOVER_MAX_COOLDOWN_SEC（默认 600）
//   UPSTREAM_TIMEOUT_MS（默认 300000） / STREAM_TIMEOUT_MS（默认 120000，等响应头的超时）
//   PUBLIC_BASE_URL / MPAY_BASE_URL / MPAY_MERCHANT_KEY / MPAY_MERCHANT_SECRET（mPay 充值）
//   SMTP_HOST / SMTP_PORT / SMTP_SECURE / SMTP_USER / SMTP_PASS / SMTP_FROM（邮箱验证码）
//   TRUST_PROXY（默认 true；仅当反向代理会重写客户端 IP 头时启用）

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { GrowthStore } from './growth.js';
import { createMpayClient, createMpayNotifyUrl, MpayNonceGuard, mpayConfigFromEnv, verifyMpayCallback } from './mpay.js';
import { sendSmtpMail } from './smtp.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const ENV_ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || '').trim();
const envApiKeys = splitList(process.env.API_KEYS);

const NONSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 300000);
const STREAM_TIMEOUT_MS = Number(process.env.STREAM_TIMEOUT_MS || 120000);
const COOLDOWN_BASE_MS = Math.max(1000, Number(process.env.FAILOVER_COOLDOWN_SEC || 60) * 1000);
const COOLDOWN_MAX_MS = Math.max(COOLDOWN_BASE_MS, Number(process.env.FAILOVER_MAX_COOLDOWN_SEC || 600) * 1000);
// 单个源出现瞬时故障（503/502/429/「insufficient balance」等）时，先对同一个源快速重试几次，
// 再判定该源失败并切换下一个源。多账号池型上游（如 arcabox）单次容易随机 503/403，重试能显著提高成功率。
const SOURCE_RETRY_ATTEMPTS = Math.max(1, Number(process.env.SOURCE_RETRY_ATTEMPTS || 3));
const SOURCE_RETRY_DELAY_MS = Math.max(0, Number(process.env.SOURCE_RETRY_DELAY_MS || 350));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isRetryableUpstream(status, text) {
  if ([429, 500, 502, 503, 504].includes(status)) return true;
  return /insufficient balance|insufficient_balance|temporarily unavailable|service unavailable|rate limit|too many requests|overloaded|余额不足/i.test(String(text || ''));
}

const PROXY_PATHS = new Set(['/v1/chat/completions', '/v1/responses', '/v1/embeddings', '/v1/completions']);

// 自动档：客户端把 model 填成 "auto" 时，不需要真的配置一个叫 auto 的模型，
// 代理会按模型列表顺序（最强在前）逐个模型、逐个源尝试，一个全失败自动换下一个。
const AUTO_MODEL_ID = 'auto';

function enabledModels() {
  return config.models.filter((m) => m.enabled !== false && m.id !== AUTO_MODEL_ID);
}

function listedModelIds() {
  const ids = enabledModels().map((m) => m.id);
  return ids.length ? [AUTO_MODEL_ID, ...ids] : [];
}

function headerSafe(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return 'unknown';
  if (/^[\x20-\x7e]+$/.test(s)) return s;
  return encodeURIComponent(s);
}

function autoCandidates() {
  const now = Date.now();
  const ready = [];
  const cooling = [];
  for (const m of enabledModels()) {
    const sources = (m.sources || []).filter((s) => s.enabled !== false && s.baseUrl);
    for (const s of pickAttemptOrder(sources)) {
      const st = srcState.get(s.id);
      const c = { model: m, source: s };
      if (st && st.cooldownUntil > now) cooling.push(c);
      else ready.push(c);
    }
  }
  return [...ready, ...cooling];
}

// 星驰等站只放行「最新官方 Codex CLI」的 /v1/responses 请求（旧版本 UA 回 403 client_not_allowed，
// 非流式回 400 upstream_error）。桥接/重试时统一用一套最新的 Codex CLI 身份头，并强制 stream:true。
const CODEX_CLIENT_VERSION = '0.180.0';
const CODEX_CLIENT_UA = `codex_cli_rs/${CODEX_CLIENT_VERSION} (Windows 11; x86_64)`;

function codexClientHeaders() {
  return {
    'user-agent': CODEX_CLIENT_UA,
    originator: 'codex_cli_rs',
    'openai-beta': 'responses=experimental',
    version: CODEX_CLIENT_VERSION,
    session_id: crypto.randomUUID(),
  };
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, x-api-key, openai-beta',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-expose-headers': 'x-astra-model, x-astra-source',
};

function splitList(v) {
  return String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function resolveDataDir() {
  const candidates = [];
  if (process.env.DATA_DIR) candidates.push(process.env.DATA_DIR);
  candidates.push('/data', path.join(HERE, 'data'));
  for (const d of candidates) {
    try {
      fs.mkdirSync(d, { recursive: true });
      fs.accessSync(d, fs.constants.W_OK);
      return d;
    } catch {}
  }
  return candidates[candidates.length - 1];
}

const DATA_DIR = resolveDataDir();
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

// ---------------------------------------------------------------- Altare KV 云备份（节点丢失/换节点后恢复数据）
// 把 /data 下的状态文件（配置、账号、账单、成长奖励、统计、调用记录、风控）备份到 Altare KV；
// 启动时若本地文件缺失或比 KV 旧，则先从 KV 恢复，保证节点挂掉后重建仍能看到数据。
const KV_URL = (process.env.KV_URL || 'https://kv.altare.global').trim().replace(/\/+$/, '');
const KV_NAMESPACE = (process.env.KV_NAMESPACE || '').trim();
const KV_TOKEN = (process.env.KV_TOKEN || '').trim();
const KV_PREFIX = (process.env.KV_PREFIX || 'state').trim().replace(/^\/+|\/+$/g, '') || 'state';
const KV_ENABLED = !!(KV_NAMESPACE && KV_TOKEN);
if (KV_ENABLED) {
  let kvUrl;
  try { kvUrl = new URL(KV_URL); }
  catch { throw new Error('[astra-relay] KV_URL 必须是有效的 HTTPS 地址'); }
  const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
  if (kvUrl.protocol !== 'https:' && !(kvUrl.protocol === 'http:' && loopbackHosts.has(kvUrl.hostname))) {
    throw new Error('[astra-relay] KV_URL 必须使用 HTTPS（仅允许 loopback 测试使用 HTTP）');
  }
}
const KV_STATE_FILES = ['config.json', 'users.json', 'ledger.json', 'growth.json', 'stats.json', 'calls.json', 'abuse.json'];
const KV_SYNC_DEBOUNCE_MS = Math.max(1000, Number(process.env.KV_SYNC_DEBOUNCE_MS || 3000) || 3000);
const KV_SYNC_MIN_INTERVAL_MS = Math.max(0, Number(process.env.KV_SYNC_MIN_INTERVAL_MS || 15000) || 15000);
const kvState = {
  enabled: KV_ENABLED,
  lastSyncAt: 0,
  lastSyncOkAt: 0,
  lastRestoreAt: 0,
  lastError: '',
  restored: [],
  syncing: false,
  syncedKeys: [],
  pending: [],
};
const kvDirty = new Set();
const kvDirtyVersions = new Map();
let kvSyncTimer = null;
let kvSyncRunning = null;
let kvResyncQueued = false;
let kvLastUploadAt = 0;
let kvFailCount = 0;
let kvRestoreReady = !KV_ENABLED;

function kvUrlFor(suffix) {
  return `${KV_URL}/v1/ns/${encodeURIComponent(KV_NAMESPACE)}${suffix}`;
}
function kvHeaders(extra) {
  return { authorization: `Bearer ${KV_TOKEN}`, ...(extra || {}) };
}
function kvKeyOf(file) { return `${KV_PREFIX}/${file}`; }
function storageStatus() {
  return {
    enabled: KV_ENABLED,
    url: KV_URL,
    namespace: KV_NAMESPACE,
    prefix: KV_PREFIX,
    files: KV_STATE_FILES,
    restoreReady: kvRestoreReady,
    lastSyncAt: kvState.lastSyncAt,
    lastSyncOkAt: kvState.lastSyncOkAt,
    lastRestoreAt: kvState.lastRestoreAt,
    lastError: kvState.lastError,
    restored: kvState.restored,
    syncing: kvState.syncing,
    pending: [...kvDirty],
    syncedKeys: kvState.syncedKeys,
  };
}

async function kvRestoreOnStartup() {
  if (!KV_ENABLED) { kvRestoreReady = true; return true; }
  kvRestoreReady = false;
  let complete = true;
  const metaByName = new Map();
  try {
    const r = await fetch(kvUrlFor(`/keys?prefix=${encodeURIComponent(KV_PREFIX + '/')}&limit=100`), {
      headers: kvHeaders(),
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) throw new Error(`KV 列出键失败 HTTP ${r.status}`);
    const j = await r.json();
    for (const k of (j.keys || [])) if (k && typeof k.name === 'string') metaByName.set(k.name, k);
  } catch (e) {
    kvState.lastError = String((e && e.message) || e);
    console.error('[astra-relay] KV 启动恢复失败:', kvState.lastError);
    return false;
  }
  for (const file of KV_STATE_FILES) {
    const key = kvKeyOf(file);
    const localFile = path.join(DATA_DIR, file);
    let localMtime = 0;
    try { localMtime = fs.statSync(localFile).mtimeMs; } catch {}
    const meta = metaByName.get(key);
    if (!meta) {
      // KV 里还没有这个文件：把本地已有的数据补传上去
      if (localMtime) queueKvDirty(file);
      continue;
    }
    const remoteSavedAt = Number(meta.metadata && meta.metadata.savedAt) || 0;
    if (localMtime && (!remoteSavedAt || localMtime > remoteSavedAt)) {
      // 本地比云端新（例如上次退出前还没同步完）：保留本地并补传
      queueKvDirty(file);
      continue;
    }
    try {
      const vr = await fetch(kvUrlFor(`/values/${encodeURIComponent(key)}`), {
        headers: kvHeaders(),
        signal: AbortSignal.timeout(10000),
      });
      if (vr.status === 404) { if (localMtime) kvDirty.add(file); continue; }
      if (!vr.ok) throw new Error(`HTTP ${vr.status}`);
      const text = await vr.text();
      JSON.parse(text); // 只恢复合法的 JSON，避免坏数据覆盖本地
      const tmp = localFile + '.kv.tmp';
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, localFile);
      kvState.restored.push(file);
    } catch (e) {
      complete = false;
      kvState.lastError = `恢复 ${file} 失败: ${String((e && e.message) || e)}`;
      console.error('[astra-relay]', kvState.lastError);
    }
  }
  kvState.lastRestoreAt = Date.now();
  kvRestoreReady = complete;
  if (complete) kvState.lastError = '';
  if (kvState.restored.length) {
    console.log(`[astra-relay] KV 已恢复状态文件: ${kvState.restored.join(', ')}`);
  }
  return complete;
}

function queueKvDirty(file) {
  if (!KV_ENABLED || !KV_STATE_FILES.includes(file)) return;
  kvDirty.add(file);
  kvDirtyVersions.set(file, (kvDirtyVersions.get(file) || 0) + 1);
}

function markKvDirty(file) {
  queueKvDirty(file);
  if (!KV_ENABLED || !KV_STATE_FILES.includes(file)) return;
  scheduleKvSync();
}

function scheduleKvSync(delayMs) {
  if (!KV_ENABLED) return;
  const delay = Number.isFinite(delayMs) ? delayMs : KV_SYNC_DEBOUNCE_MS;
  if (kvSyncTimer) clearTimeout(kvSyncTimer);
  kvSyncTimer = setTimeout(() => {
    kvSyncTimer = null;
    syncStateToKv().catch(() => {});
  }, Math.max(0, delay));
  if (kvSyncTimer && typeof kvSyncTimer.unref === 'function') kvSyncTimer.unref();
}

async function syncStateToKv(force) {
  if (!KV_ENABLED) return { ok: false, error: 'KV 未配置（缺少 KV_NAMESPACE / KV_TOKEN）', storage: storageStatus() };
  if (!kvRestoreReady) return { ok: false, error: 'KV 启动恢复尚未完成，已阻止写入以保护云端备份。请恢复 KV 连接后重启服务', storage: storageStatus() };
  if (kvSyncRunning) {
    kvResyncQueued = true;
    return kvSyncRunning;
  }
  const files = force ? KV_STATE_FILES.slice() : [...kvDirty];
  const fileVersions = new Map(files.map((file) => [file, kvDirtyVersions.get(file) || 0]));
  if (!files.length) return { ok: true, skipped: true, storage: storageStatus() };
  const wait = force ? 0 : (kvLastUploadAt + KV_SYNC_MIN_INTERVAL_MS - Date.now());
  if (wait > 0) {
    scheduleKvSync(wait);
    return { ok: true, deferred: true, waitMs: wait, storage: storageStatus() };
  }
  kvSyncRunning = (async () => {
    kvState.syncing = true;
    try {
      const items = [];
      for (const file of files) {
        const p = path.join(DATA_DIR, file);
        let st;
        try { st = fs.statSync(p); } catch { continue; }
        const content = fs.readFileSync(p, 'utf8');
        JSON.parse(content); // 只上传合法 JSON
        items.push({ key: kvKeyOf(file), value: content, metadata: { savedAt: Math.round(st.mtimeMs) } });
      }
      if (!items.length) {
        for (const f of files) {
          if ((kvDirtyVersions.get(f) || 0) === fileVersions.get(f)) {
            kvDirty.delete(f);
            kvDirtyVersions.delete(f);
          }
        }
        return { ok: true, empty: true, storage: storageStatus() };
      }
      const r = await fetch(kvUrlFor('/bulk'), {
        method: 'PUT',
        headers: kvHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify(items),
        signal: AbortSignal.timeout(20000),
      });
      const raw = await r.text();
      if (!r.ok) throw new Error(`KV 写入失败 HTTP ${r.status}: ${raw.slice(0, 200)}`);
      let j = {};
      try { j = JSON.parse(raw); } catch {}
      if (Array.isArray(j.unsuccessful_keys) && j.unsuccessful_keys.length) {
        throw new Error('KV 部分键写入失败: ' + j.unsuccessful_keys.join(', '));
      }
      const uploaded = new Set(items.map((it) => it.key));
      for (const f of files) {
        if (uploaded.has(kvKeyOf(f)) && (kvDirtyVersions.get(f) || 0) === fileVersions.get(f)) {
          kvDirty.delete(f);
          kvDirtyVersions.delete(f);
        }
      }
      kvLastUploadAt = Date.now();
      kvState.lastSyncAt = kvLastUploadAt;
      kvState.lastSyncOkAt = kvLastUploadAt;
      kvState.lastError = '';
      kvState.syncedKeys = items.map((it) => it.key);
      kvFailCount = 0;
      return { ok: true, uploaded: kvState.syncedKeys, storage: storageStatus() };
    } catch (e) {
      kvState.lastSyncAt = Date.now();
      kvState.lastError = String((e && e.message) || e);
      kvFailCount++;
      // 失败保留 dirty，指数退避重试（最长 60 秒）
      const backoff = Math.min(60000, 3000 * Math.pow(2, Math.min(5, kvFailCount - 1)));
      scheduleKvSync(backoff);
      console.error('[astra-relay] KV 同步失败，稍后重试:', kvState.lastError);
      return { ok: false, error: kvState.lastError, storage: storageStatus() };
    } finally {
      kvState.syncing = false;
      if (kvResyncQueued) {
        kvResyncQueued = false;
        scheduleKvSync(500);
      }
    }
  })();
  try {
    return await kvSyncRunning;
  } finally {
    kvSyncRunning = null;
  }
}

const kvRestored = await kvRestoreOnStartup();
if (KV_ENABLED && !kvRestored) {
  throw new Error('[astra-relay] KV 启动恢复未完成，服务已停止以免将空白或过期数据覆盖云端备份');
}
if (KV_ENABLED) {
  console.log(`[astra-relay] KV 云备份已启用: ${KV_URL} ns=${KV_NAMESPACE} prefix=${KV_PREFIX}`);
  scheduleKvSync(4000);
}
const mpayEnv = mpayConfigFromEnv();
const mpayCallbackNonceGuard = new MpayNonceGuard();
const activeMpayOrderSlots = new Map();

const newId = () => crypto.randomBytes(6).toString('hex');

function hostLabel(baseUrl) {
  try { return new URL(baseUrl).host || '默认源'; } catch { return '默认源'; }
}

function maskKey(k) {
  const s = String(k || '');
  if (!s) return '';
  if (s.length <= 8) return s.slice(0, 2) + '••••';
  return s.slice(0, 6) + '…' + s.slice(-4);
}

// ---------------------------------------------------------------- 配置

function seedConfig() {
  const base = (process.env.UPSTREAM_BASE_URL || '').trim().replace(/\/+$/, '');
  const key = (process.env.UPSTREAM_API_KEY || '').trim();
  const names = splitList(process.env.MODELS);
  const list = names.length ? names : (base ? ['gpt-6.3-astra'] : []);
  return {
    version: 2,
    adminPassword: ENV_ADMIN_PASSWORD || ('astra-' + crypto.randomBytes(9).toString('hex')),
    pricing: normalizePricing(null),
    clientKeys: [],
    models: list.map((id) => ({
      id,
      enabled: true,
      sources: base ? [{ id: newId(), name: hostLabel(base), baseUrl: base, apiKey: key, model: '', enabled: true }] : [],
    })),
  };
}

function loadConfig() {
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_FILE, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`[astra-relay] 无法读取配置文件 ${CONFIG_FILE}: ${error.message}`);
    const c = seedConfig();
    try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2), { flag: 'wx' }); markKvDirty('config.json'); }
    catch (writeError) { if (writeError.code !== 'EEXIST') throw writeError; }
    return c;
  }
  let j;
  try { j = JSON.parse(raw); }
  catch (error) { throw new Error(`[astra-relay] 配置文件 ${CONFIG_FILE} 不是有效 JSON，已停止启动以避免覆盖数据: ${error.message}`); }
  if (!j || typeof j !== 'object' || !Array.isArray(j.models)) {
    throw new Error(`[astra-relay] 配置文件 ${CONFIG_FILE} 结构无效，已停止启动以避免覆盖数据`);
  }
  j.clientKeys = Array.isArray(j.clientKeys) ? j.clientKeys : [];
  j.modelAliases = (j.modelAliases && typeof j.modelAliases === 'object' && !Array.isArray(j.modelAliases)) ? j.modelAliases : {};
  j.pricing = normalizePricing(j.pricing);
  for (const m of j.models) {
    m.id = String(m.id || '');
    m.enabled = m.enabled !== false;
    m.sources = Array.isArray(m.sources) ? m.sources : [];
    for (const s of m.sources) {
      s.id = s.id || newId();
      s.enabled = s.enabled !== false;
      s.model = s.model || '';
      s.name = s.name || hostLabel(s.baseUrl);
    }
  }
  return j;
}

let config = loadConfig();

function saveConfig() {
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
  fs.renameSync(tmp, CONFIG_FILE);
  markKvDirty('config.json');
}

// ---------------------------------------------------------------- 模型费率与计费账单

const BILLABLE_PATHS = new Set(['/v1/chat/completions', '/v1/responses', '/v1/completions', '/v1/embeddings']);
const LEDGER_FILE = path.join(DATA_DIR, 'ledger.json');
const LEDGER_MAX = Math.min(100000, Math.max(1000, Number(process.env.LEDGER_MAX || 20000) || 20000));

function round6(n) { return Math.round((Number(n) || 0) * 1e6) / 1e6; }
function round8(n) { return Math.round((Number(n) || 0) * 1e8) / 1e8; }
function nonNegRate(v, def) {
  if (v === '' || v === null || v === undefined) return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return NaN;
  return Math.min(1000000, Math.round(n * 1e6) / 1e6);
}
function currencySymbol(c) { return String(c || '').toUpperCase() === 'USD' ? '$' : '¥'; }
function normalizePricing(raw) {
  const out = { currency: 'CNY', defaultInput: 2, defaultOutput: 8, defaultPerCall: 0, models: {} };
  if (!raw || typeof raw !== 'object') return out;
  const cur = String(raw.currency || 'CNY').toUpperCase();
  out.currency = cur === 'USD' || cur === '$' ? 'USD' : 'CNY';
  for (const [k, def] of [['defaultInput', 2], ['defaultOutput', 8], ['defaultPerCall', 0]]) {
    const v = nonNegRate(raw[k], def);
    if (!Number.isNaN(v)) out[k] = v;
  }
  if (raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models)) {
    for (const [id, r] of Object.entries(raw.models)) {
      if (!r || typeof r !== 'object' || !id || id.length > 200) continue;
      const input = nonNegRate(r.input, out.defaultInput);
      const output = nonNegRate(r.output, out.defaultOutput);
      const perCall = nonNegRate(r.perCall, out.defaultPerCall);
      if ([input, output, perCall].some(Number.isNaN)) continue;
      out.models[id] = { input, output, perCall };
    }
  }
  return out;
}
function dayKey(ts) {
  // 按北京时间（UTC+8）归属自然日
  return new Date((Number(ts) || Date.now()) + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function modelRateFor(modelId, fallbackModelId) {
  const p = config.pricing || (config.pricing = normalizePricing(null));
  let r = p.models[modelId];
  if (!r && fallbackModelId) r = p.models[fallbackModelId];
  if (!r) {
    const m = modelId ? findModel(modelId) : null;
    if (m) r = p.models[m.id];
  }
  if (!r) return { input: p.defaultInput, output: p.defaultOutput, perCall: p.defaultPerCall, custom: false };
  return { input: r.input, output: r.output, perCall: r.perCall, custom: true };
}
function computeCost(tokens, rates) {
  const tin = tokens ? (Number(tokens.input != null ? tokens.input : tokens.prompt) || 0) : 0;
  const tout = tokens ? (Number(tokens.output != null ? tokens.output : tokens.completion) || 0) : 0;
  const perCall = Number(rates.perCall) || 0;
  const raw = (tin / 1e6) * rates.input + (tout / 1e6) * rates.output + perCall;
  return round8(raw);
}
function publicPricing() {
  const p = config.pricing || (config.pricing = normalizePricing(null));
  const models = {};
  for (const m of config.models) {
    const r = modelRateFor(m.id);
    models[m.id] = { input: r.input, output: r.output, perCall: r.perCall, custom: r.custom };
  }
  const overrides = {};
  for (const [k, v] of Object.entries(p.models || {})) overrides[k] = { input: v.input, output: v.output, perCall: v.perCall };
  return {
    currency: p.currency,
    currencySymbol: currencySymbol(p.currency),
    defaultInput: p.defaultInput,
    defaultOutput: p.defaultOutput,
    defaultPerCall: p.defaultPerCall,
    overrides,
    models,
  };
}

const ledger = [];
let ledgerSaveTimer = null;
function saveLedgerNow() {
  try {
    const tmp = LEDGER_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), records: ledger }));
    fs.renameSync(tmp, LEDGER_FILE);
    markKvDirty('ledger.json');
  } catch (e) { console.error('[astra-relay] 写账单流水失败:', e.message); }
}
function saveLedgerSoon() {
  if (ledgerSaveTimer) return;
  ledgerSaveTimer = setTimeout(() => { ledgerSaveTimer = null; saveLedgerNow(); }, 800);
  if (ledgerSaveTimer && typeof ledgerSaveTimer.unref === 'function') ledgerSaveTimer.unref();
}
(function loadLedger() {
  const j = safeReadJson(LEDGER_FILE);
  const arr = j && Array.isArray(j.records) ? j.records : (Array.isArray(j) ? j : []);
  for (const r of arr) if (r && typeof r === 'object' && r.userId) ledger.push(r);
  if (ledger.length > LEDGER_MAX) ledger.splice(0, ledger.length - LEDGER_MAX);
})();

function emptyUsageBucket() {
  return { requests: 0, ok: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cost: 0, walletOffset: 0 };
}
function normalizeUserUsage(raw) {
  const u = emptyUsageBucket();
  u.days = {};
  u.byModel = {};
  if (raw && typeof raw === 'object') {
    for (const k of ['requests', 'ok', 'promptTokens', 'completionTokens', 'totalTokens']) u[k] = Math.max(0, Number(raw[k]) || 0);
    u.cost = Math.max(0, Number(raw.cost) || 0);
    u.walletOffset = Math.max(0, Number(raw.walletOffset) || 0);
    if (raw.days && typeof raw.days === 'object') {
      for (const [dk, dv] of Object.entries(raw.days)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dk) || !dv || typeof dv !== 'object') continue;
        u.days[dk] = {
          requests: Math.max(0, Number(dv.requests) || 0), ok: Math.max(0, Number(dv.ok) || 0),
          promptTokens: Math.max(0, Number(dv.promptTokens) || 0), completionTokens: Math.max(0, Number(dv.completionTokens) || 0),
          totalTokens: Math.max(0, Number(dv.totalTokens) || 0), cost: Math.max(0, Number(dv.cost) || 0),
          walletOffset: Math.max(0, Number(dv.walletOffset) || 0),
        };
      }
    }
    if (raw.byModel && typeof raw.byModel === 'object') {
      for (const [mk, mv] of Object.entries(raw.byModel)) {
        if (!mv || typeof mv !== 'object') continue;
        u.byModel[mk] = {
          requests: Math.max(0, Number(mv.requests) || 0), ok: Math.max(0, Number(mv.ok) || 0),
          promptTokens: Math.max(0, Number(mv.promptTokens) || 0), completionTokens: Math.max(0, Number(mv.completionTokens) || 0),
          totalTokens: Math.max(0, Number(mv.totalTokens) || 0), cost: Math.max(0, Number(mv.cost) || 0),
          walletOffset: Math.max(0, Number(mv.walletOffset) || 0),
        };
      }
    }
  }
  return u;
}
function pruneUserUsageDays(u) {
  const keys = Object.keys(u.days || {}).sort();
  while (keys.length > 120) delete u.days[keys.shift()];
}
function recordUserBilling(user, entry) {
  const u = user.usage || (user.usage = normalizeUserUsage(null));
  const ok = entry.status >= 200 && entry.status < 300 ? 1 : 0;
  const tin = (entry.tokens && entry.tokens.input) || 0;
  const tout = (entry.tokens && entry.tokens.output) || 0;
  const ttot = (entry.tokens && (entry.tokens.total || tin + tout)) || 0;
  const cost = ok ? (Number(entry.cost) || 0) : 0;
  const walletOffset = ok ? Math.min(cost, Math.max(0, Number(entry.walletOffset) || 0)) : 0;
  const bump = (b) => {
    b.requests++; b.ok += ok;
    b.promptTokens += tin; b.completionTokens += tout; b.totalTokens += ttot;
    b.cost = round8(b.cost + cost);
    b.walletOffset = round8((Number(b.walletOffset) || 0) + walletOffset);
  };
  bump(u);
  const dk = dayKey(entry.ts);
  bump(u.days[dk] || (u.days[dk] = emptyUsageBucket()));
  const mk = entry.model || entry.requestedModel || 'unknown';
  bump(u.byModel[mk] || (u.byModel[mk] = emptyUsageBucket()));
  pruneUserUsageDays(u);
  ledger.push(entry);
  if (ledger.length > LEDGER_MAX) ledger.splice(0, ledger.length - LEDGER_MAX);
  saveLedgerSoon();
  saveAccountsSoon();
}

function filterLedger(opts) {
  opts = opts || {};
  const now = Date.now();
  const days = Number(opts.days) || 0;
  const since = days > 0 ? now - days * 24 * 3600 * 1000 : 0;
  const model = String(opts.model || '').trim();
  const userId = String(opts.userId || '').trim();
  const out = [];
  for (let i = ledger.length - 1; i >= 0; i--) {
    const r = ledger[i];
    if (userId && r.userId !== userId) continue;
    if (r.ts < since) continue;
    if (model && r.model !== model && r.requestedModel !== model) continue;
    out.push(r);
  }
  return out;
}
function summarizeLedgerRows(rows) {
  const s = { count: rows.length, ok: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cost: 0, walletOffset: 0, netCost: 0 };
  const dayMap = new Map();
  for (const r of rows) {
    if (r.status >= 200 && r.status < 300) s.ok++;
    const tin = (r.tokens && r.tokens.input) || 0;
    const tout = (r.tokens && r.tokens.output) || 0;
    const ttot = (r.tokens && (r.tokens.total || tin + tout)) || 0;
    s.promptTokens += tin; s.completionTokens += tout; s.totalTokens += ttot;
    s.cost = round8(s.cost + (Number(r.cost) || 0));
    s.walletOffset = round8(s.walletOffset + Math.min(Number(r.cost) || 0, Number(r.walletOffset) || 0));
    const dk = dayKey(r.ts);
    let d = dayMap.get(dk);
    if (!d) { d = { date: dk, requests: 0, ok: 0, totalTokens: 0, cost: 0 }; dayMap.set(dk, d); }
    d.requests++; d.ok += (r.status >= 200 && r.status < 300) ? 1 : 0;
    d.totalTokens += ttot; d.cost = round8(d.cost + (Number(r.cost) || 0));
  }
  s.netCost = round8(Math.max(0, s.cost - s.walletOffset));
  s.days = Array.from(dayMap.values()).sort((a, b) => a.date.localeCompare(b.date));
  return s;
}

function adminBillingSummary() {
  const cur = (config.pricing && config.pricing.currency) || 'CNY';
  const sym = currencySymbol(cur);
  const now = Date.now();
  const todayK = dayKey(now);
  let totalCost = 0, totalRequests = 0, okRequests = 0, totalTokens = 0, todayCost = 0, last24hCost = 0;
  for (const u of accounts.users) {
    const us = u.usage;
    if (!us) continue;
    totalCost += Number(us.cost) || 0;
    totalRequests += Number(us.requests) || 0;
    okRequests += Number(us.ok) || 0;
    totalTokens += Number(us.totalTokens) || 0;
    if (us.days && us.days[todayK]) todayCost += Number(us.days[todayK].cost) || 0;
  }
  const since = now - 24 * 3600 * 1000;
  const modelMap = new Map();
  for (const r of ledger) {
    if (r.ts >= since) last24hCost += Number(r.cost) || 0;
    const mk = r.model || r.requestedModel || 'unknown';
    let m = modelMap.get(mk);
    if (!m) { m = { model: mk, requests: 0, totalTokens: 0, cost: 0 }; modelMap.set(mk, m); }
    m.requests++;
    m.totalTokens += (r.tokens && (r.tokens.total || ((r.tokens.input || 0) + (r.tokens.output || 0)))) || 0;
    m.cost = round8(m.cost + (Number(r.cost) || 0));
  }
  return {
    currency: cur, currencySymbol: sym,
    totalCost: round8(totalCost), totalRequests, okRequests, totalTokens,
    todayCost: round8(todayCost), last24hCost: round8(last24hCost),
    byModel: Array.from(modelMap.values()).sort((a, b) => b.cost - a.cost),
  };
}

function userUsageSummary(user) {
  const u = user.usage || normalizeUserUsage(null);
  const now = Date.now();
  const since = now - 24 * 3600 * 1000;
  let last24hRequests = 0, last24hCost = 0, last24hWalletOffset = 0, last24hTokens = 0;
  for (const r of ledger) {
    if (r.userId !== user.id || r.ts < since) continue;
    last24hRequests++;
    last24hCost += Number(r.cost) || 0;
    last24hWalletOffset += Math.min(Number(r.cost) || 0, Number(r.walletOffset) || 0);
    last24hTokens += (r.tokens && (r.tokens.total || ((r.tokens.input || 0) + (r.tokens.output || 0)))) || 0;
  }
  const today = (u.days && u.days[dayKey(now)]) || emptyUsageBucket();
  const walletOffset = Math.max(0, Number(u.walletOffset) || 0);
  const todayWalletOffset = Math.max(0, Number(today.walletOffset) || 0);
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const k = dayKey(now - i * 24 * 3600 * 1000);
    const d = (u.days && u.days[k]) || emptyUsageBucket();
    days.push({ date: k, requests: d.requests || 0, ok: d.ok || 0, totalTokens: d.totalTokens || 0, cost: round8(d.cost || 0) });
  }
  const byModel = Object.entries(u.byModel || {}).map(([model, d]) => ({
    model, requests: d.requests || 0, ok: d.ok || 0,
    promptTokens: d.promptTokens || 0, completionTokens: d.completionTokens || 0, totalTokens: d.totalTokens || 0,
    cost: round8(d.cost || 0),
  })).sort((a, b) => (b.cost - a.cost) || (b.totalTokens - a.totalTokens)).slice(0, 50);
  const cur = (config.pricing && config.pricing.currency) || 'CNY';
  return {
    requests: u.requests || 0, ok: u.ok || 0,
    promptTokens: u.promptTokens || 0, completionTokens: u.completionTokens || 0, totalTokens: u.totalTokens || 0,
    cost: round8(u.cost || 0), walletOffset: round8(walletOffset), netCost: round8(Math.max(0, (Number(u.cost) || 0) - walletOffset)),
    last24hRequests, last24hCost: round8(last24hCost), last24hWalletOffset: round8(last24hWalletOffset), last24hNetCost: round8(Math.max(0, last24hCost - last24hWalletOffset)), last24hTokens,
    todayRequests: today.requests || 0, todayCost: round8(today.cost || 0), todayWalletOffset: round8(todayWalletOffset), todayNetCost: round8(Math.max(0, (Number(today.cost) || 0) - todayWalletOffset)),
    days, byModel,
    currency: cur, currencySymbol: currencySymbol(cur),
  };
}

// ---------------------------------------------------------------- 用户账号与 API 密钥（持久化到 DATA_DIR/users.json）

const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSION_COOKIE = 'astra_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ACCOUNT_KEYS = 10;
const USERNAME_RE = /^[A-Za-z0-9_\-.·\u4e00-\u9fa5]{2,24}$/;
const EMAIL_RE = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;
const emailChallenges = new Map();
const emailBindChallenges = new Map();
const emailSendLimits = new Map();
const emailRegistrationTokens = new Map();
const EMAIL_CHALLENGE_TTL_MS = 10 * 60 * 1000;
const EMAIL_REGISTRATION_TTL_MS = 30 * 60 * 1000;
const EMAIL_REGISTRATION_COOKIE = 'astra_email_verify';
const INVITE_REF_COOKIE = 'astra_ref';

// 统一账号 AICLAW ID（sso.aiclaw007.cn）：与 quying / mpay 等 aiclaw007.cn 子站共用父域 Cookie `aiclaw_sso`。
// 配置 SSO_SECRET 后：没带 astra_session 但带有效统一账号 Cookie 的请求，在 /account/api/me 自动建号/登录并下发会话；
// 退出登录时同时清掉父域 Cookie（等同于全站退出）。
const SSO_SECRET = String(process.env.SSO_SECRET || '').trim();
const SSO_COOKIE = 'aiclaw_sso';
const SSO_COOKIE_DOMAIN = 'aiclaw007.cn';
const SSO_ENABLED = Boolean(SSO_SECRET);

const newAccountId = (prefix) => prefix + '_' + crypto.randomBytes(8).toString('hex');
const sha256Full = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const maskAccountKey = (token) => {
  const s = String(token || '');
  if (s.length <= 14) return s.slice(0, 4) + '…' + s.slice(-2);
  return s.slice(0, 9) + '…' + s.slice(-4);
};

function normalizeUsername(v) {
  return String(v == null ? '' : v).normalize('NFKC').trim();
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64);
  return 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const salt = Buffer.from(parts[1], 'hex');
    const expect = Buffer.from(parts[2], 'hex');
    if (!salt.length || !expect.length) return false;
    const actual = crypto.scryptSync(String(password), salt, expect.length);
    return actual.length === expect.length && crypto.timingSafeEqual(actual, expect);
  } catch { return false; }
}

let dummyPasswordHash = '';
function burnPasswordCheck(password) {
  if (!dummyPasswordHash) dummyPasswordHash = hashPassword(crypto.randomBytes(12).toString('hex'));
  verifyPassword(password, dummyPasswordHash);
}

let accountsSaveTimer = null;
function saveAccountsNow() {
  const tmp = USERS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(accounts, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, USERS_FILE);
  markKvDirty('users.json');
}
function saveAccountsSoon() {
  if (accountsSaveTimer) return;
  accountsSaveTimer = setTimeout(() => {
    accountsSaveTimer = null;
    try { saveAccountsNow(); } catch (e) { console.error('[astra-relay] 写账号数据失败:', e.message); }
  }, 2000);
  if (accountsSaveTimer && typeof accountsSaveTimer.unref === 'function') accountsSaveTimer.unref();
}

function loadAccounts() {
  let raw;
  try { raw = fs.readFileSync(USERS_FILE, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`[astra-relay] 无法读取账号文件 ${USERS_FILE}: ${error.message}`);
    const fresh = { version: 1, allowRegistration: true, secret: crypto.randomBytes(32).toString('hex'), users: [] };
    fs.writeFileSync(USERS_FILE, JSON.stringify(fresh, null, 2), { mode: 0o600, flag: 'wx' });
    markKvDirty('users.json');
    return fresh;
  }
  let j;
  try { j = JSON.parse(raw); }
  catch (error) { throw new Error(`[astra-relay] 账号文件 ${USERS_FILE} 不是有效 JSON，已停止启动以避免覆盖数据: ${error.message}`); }
  if (!j || typeof j !== 'object' || Array.isArray(j) || !Array.isArray(j.users)) {
    throw new Error(`[astra-relay] 账号文件 ${USERS_FILE} 结构无效，已停止启动以避免覆盖数据`);
  }
  if (!j.secret || typeof j.secret !== 'string' || j.secret.length < 32) j.secret = crypto.randomBytes(32).toString('hex');
  j.allowRegistration = j.allowRegistration !== false;
  j.version = 1;
  for (const u of j.users) {
    if (!u || typeof u !== 'object') continue;
    u.id = u.id || newAccountId('u');
    u.username = normalizeUsername(u.username);
    u.usernameLower = String(u.usernameLower || u.username).toLowerCase();
    u.status = (u.status === 'disabled' || u.status === 'pending') ? u.status : 'active';
    u.createdAt = Number(u.createdAt) || Date.now();
    u.lastLoginAt = Number(u.lastLoginAt) || 0;
    u.keys = Array.isArray(u.keys) ? u.keys : [];
    u.usage = normalizeUserUsage(u.usage);
    u.recentCalls = Array.isArray(u.recentCalls) ? u.recentCalls.slice(-300) : [];
    for (const k of u.keys) {
      if (!k || typeof k !== 'object') continue;
      k.id = k.id || newAccountId('k');
      k.name = String(k.name || '未命名密钥').slice(0, 32);
      k.hash = String(k.hash || '');
      if (!k.mask) k.mask = k.hash ? 'sk-astra-…' + k.hash.slice(-4) : 'sk-astra-…';
      k.createdAt = Number(k.createdAt) || Date.now();
      k.lastUsedAt = Number(k.lastUsedAt) || 0;
      k.revokedAt = Number(k.revokedAt) || 0;
    }
  }
  const temp = USERS_FILE + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(j, null, 2), { mode: 0o600 });
  fs.renameSync(temp, USERS_FILE);
  markKvDirty('users.json');
  return j;
}

let accounts = loadAccounts();
const growthStore = new GrowthStore(path.join(DATA_DIR, 'growth.json'), {
  dailyInviteLimit: Math.max(1, Math.min(100, Number(process.env.INVITE_DAILY_LIMIT || 10) || 10)),
  identitySecret: accounts.secret,
  onSave: () => markKvDirty('growth.json'),
});

function inviteRefClearCookieHeader(req) {
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const secure = proto === 'https' ? '; Secure' : '';
  return `${INVITE_REF_COOKIE}=; Path=/; SameSite=Lax; Max-Age=0${secure}`;
}

function clientDeviceId(req) {
  const deviceId = String(req?.headers?.['x-device-id'] || '').trim();
  return /^[A-Za-z0-9_-]{16,128}$/.test(deviceId) ? deviceId : '';
}

function requestGrowthIdentities(req) {
  const deviceId = clientDeviceId(req);
  return {
    ipHash: growthStore.hashIdentity(getClientIp(req)),
    deviceHash: deviceId ? growthStore.hashIdentity(deviceId) : '',
  };
}

// 支付回调丢失/延迟时，主动向 mPay 查询订单并补记余额。查询失败只写服务端日志，不向用户暴露上游信息。
const mpayReconcileAt = new Map();
const mpayReconcileInFlight = new Map();

async function reconcileMpayOrder(order) {
  if (!order || !order.orderNo || order.state === 'paid') return;
  if (!mpayEnv.merchantKey || !mpayEnv.merchantSecret) return;
  const key = String(order.outTradeNo || '');
  if (!key) return;
  const now = Date.now();
  if (now - Number(mpayReconcileAt.get(key) || 0) < 3000) return;
  if (mpayReconcileInFlight.has(key)) return mpayReconcileInFlight.get(key);
  if (mpayReconcileAt.size > 2000) {
    const cutoff = now - 10 * 60 * 1000;
    for (const [entryKey, ts] of mpayReconcileAt) if (Number(ts) < cutoff) mpayReconcileAt.delete(entryKey);
  }
  mpayReconcileAt.set(key, now);
  const task = (async () => {
    try {
      const client = createMpayClient({ ...mpayEnv, timeoutMs: 4000 });
      const provider = await client.getOrder(order.orderNo);
      if (!provider
        || String(provider.orderNo || '') !== String(order.orderNo || '')
        || String(provider.outTradeNo || '') !== String(order.outTradeNo || '')
        || String(provider.amount || '') !== String(order.amount || '')
        || Number(provider.channel) !== Number(order.channel)) return;
      if (provider.state === 'paid' && Number(provider.paidAt) > 0) {
        const result = growthStore.confirmPaid({
          outTradeNo: order.outTradeNo, orderNo: provider.orderNo, channel: provider.channel,
          amount: provider.amount, paidAt: provider.paidAt,
        });
        if (!result.ok) console.warn('[astra-relay] mPay 对账入账被拒绝:', result.code || 'unknown');
      }
    } catch (error) {
      console.warn('[astra-relay] mPay 对账查询失败:', String((error && (error.code || error.message)) || error).slice(0, 120));
    } finally {
      mpayReconcileInFlight.delete(key);
    }
  })();
  mpayReconcileInFlight.set(key, task);
  return task;
}

async function reconcileUserMpayOrders(userId) {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const orders = growthStore.data.orders
    .filter((o) => String(o.userId) === String(userId) && (o.state === 'pending' || o.state === 'expired') && o.orderNo && Number(o.createdAt || 0) >= cutoff)
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .slice(0, 3);
  if (!orders.length) return;
  await Promise.allSettled(orders.map((order) => reconcileMpayOrder(order)));
}
// 管理员账号（ADMIN_PASSWORD）同时作为前台账号 `admin`，保证后台/前台都可登录。
ensureAdminFrontendAccount({ syncPassword: true });

function registrationOpen() { return accounts.allowRegistration !== false; }
function findAccountById(id) { return accounts.users.find((u) => u.id === id) || null; }
function findAccountByUsername(username) {
  const lower = normalizeUsername(username).toLowerCase();
  return accounts.users.find((u) => u.usernameLower === lower) || null;
}

// 管理员后台密码（ADMIN_PASSWORD）对应的前台账号统一为 `admin`：
// 启动时确保该账号存在且启用；后台登录后同时下发前台会话，前台也可用同一密码登录。
function ensureAdminFrontendAccount(opts = {}) {
  const pw = getAdminPassword();
  if (!pw) return null;
  let user = findAccountByUsername('admin');
  let changed = false;
  if (!user) {
    user = {
      id: newAccountId('u'),
      username: 'admin',
      usernameLower: 'admin',
      passwordHash: hashPassword(pw),
      status: 'active',
      email: '',
      emailVerifiedAt: 0,
      createdAt: Date.now(),
      lastLoginAt: 0,
      keys: [],
      usage: normalizeUserUsage(null),
      recentCalls: [],
    };
    accounts.users.push(user);
    changed = true;
  } else {
    if (user.status !== 'active') { user.status = 'active'; changed = true; }
    if (opts.syncPassword && !verifyPassword(pw, user.passwordHash)) {
      user.passwordHash = hashPassword(pw);
      changed = true;
    }
  }
  if (changed) {
    try { saveAccountsNow(); } catch (e) { console.error('[astra-relay] 写管理员前台账号失败:', e.message); }
  }
  return user;
}

function normalizeEmail(value) {
  return String(value || '').normalize('NFKC').trim().toLowerCase();
}

function emailDomain(email) { return normalizeEmail(email).split('@').pop() || ''; }

const DEFAULT_DISPOSABLE_EMAIL_DOMAINS = new Set([
  '10minutemail.com', 'guerrillamail.com', 'mailinator.com', 'tempmail.com', 'temp-mail.org',
  'yopmail.com', 'trashmail.com', 'getnada.com', 'dispostable.com', 'fakeinbox.com',
]);

function emailIsBlacklisted(email) {
  const domain = emailDomain(email);
  const blocked = new Set([...DEFAULT_DISPOSABLE_EMAIL_DOMAINS, ...splitList(process.env.EMAIL_DOMAIN_BLACKLIST).map((x) => x.toLowerCase())]);
  return blocked.has(domain) || splitList(process.env.EMAIL_BLACKLIST).some((x) => x.toLowerCase() === normalizeEmail(email)) || growthStore.isBlacklisted({ email });
}

function emailAlreadyRegistered(email) {
  const target = normalizeEmail(email);
  return accounts.users.some((user) => normalizeEmail(user.email) === target);
}

function smtpConfigured() {
  return !!(String(process.env.SMTP_HOST || '').trim() && String(process.env.SMTP_FROM || '').trim());
}

function emailCodeHash(email, code) {
  return crypto.createHmac('sha256', accounts.secret).update(`${normalizeEmail(email)}\n${String(code)}`).digest('hex');
}

function emailRegistrationCookie(req, value, maxAgeSec) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const trustProxy = ['1', 'true', 'yes'].includes(String(process.env.TRUST_PROXY || 'true').toLowerCase());
  const secure = (req.socket && req.socket.encrypted) || (trustProxy && forwardedProto === 'https') ? '; Secure' : '';
  return `${EMAIL_REGISTRATION_COOKIE}=${encodeURIComponent(value)}; Path=/account/api; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure}`;
}

function verifiedRegistrationEmail(req, email) {
  const token = getCookieValue(req, EMAIL_REGISTRATION_COOKIE);
  if (!token) return false;
  const key = sha256Full(token);
  const credential = emailRegistrationTokens.get(key);
  if (!credential || credential.email !== email || credential.expiresAt <= Date.now() || credential.ipHash !== growthStore.hashIdentity(getClientIp(req))) {
    if (credential && credential.expiresAt <= Date.now()) emailRegistrationTokens.delete(key);
    return false;
  }
  return key;
}

async function sendEmailVerification(req, res, body) {
  if (!registrationOpen()) return sendJson(res, 403, { error: { message: '当前暂未开放注册，请联系管理员' } });
  const email = normalizeEmail(body.email);
  if (!EMAIL_RE.test(email) || email.length > 254) return sendJson(res, 400, { error: { message: '请输入有效邮箱地址' } });
  if (emailIsBlacklisted(email)) return sendJson(res, 400, { error: { message: '该邮箱域名暂不支持注册' } });
  const now = Date.now();
  const ip = getClientIp(req);
  if (growthStore.isBlacklisted({ email, username: body.username || '', ip })) return sendJson(res, 403, { error: { message: '注册信息命中平台黑名单，暂无法注册' } });
  const emailKey = `e:${email}`;
  const ipKey = `i:${growthStore.hashIdentity(ip)}`;
  if (now - (emailSendLimits.get(emailKey) || 0) < 60_000 || now - (emailSendLimits.get(ipKey) || 0) < 30_000) {
    return sendJson(res, 429, { error: { message: '验证码发送过于频繁，请稍后再试' } }, { 'retry-after': '60' });
  }
  if (!smtpConfigured()) return sendJson(res, 503, { error: { message: '邮箱验证服务尚未配置。请联系管理员配置 SMTP_HOST、SMTP_FROM，以及服务商要求的 SMTP_USER / SMTP_PASS' } });
  emailSendLimits.set(emailKey, now); emailSendLimits.set(ipKey, now);
  for (const [key, ts] of emailSendLimits) if (now - ts > 5 * 60_000) emailSendLimits.delete(key);
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  try {
    const secure = !['0', 'false', 'no'].includes(String(process.env.SMTP_SECURE || 'true').toLowerCase());
    await sendSmtpMail({
      host: String(process.env.SMTP_HOST).trim(),
      port: Number(process.env.SMTP_PORT || (secure ? 465 : 587)),
      secure,
      user: process.env.SMTP_USER || '', pass: process.env.SMTP_PASS || '', from: process.env.SMTP_FROM,
      to: email, subject: 'ASTRA Relay 邮箱验证码',
      text: `你的验证码是 ${code}，10 分钟内有效。若非本人操作，请忽略此邮件。`,
    });
  } catch (error) {
    console.error('[astra-relay] SMTP verification email failed:', String(error.message || error).slice(0, 240));
    return sendJson(res, 502, { error: { message: '验证码邮件发送失败，请稍后重试' } });
  }
  if (!emailChallenges.has(email) && emailChallenges.size >= 10000) emailChallenges.delete(emailChallenges.keys().next().value);
  emailChallenges.set(email, { hash: emailCodeHash(email, code), expiresAt: now + EMAIL_CHALLENGE_TTL_MS, attempts: 0, verifiedAt: 0, ipHash: growthStore.hashIdentity(ip) });
  for (const [key, credential] of emailRegistrationTokens) if (credential.expiresAt <= now) emailRegistrationTokens.delete(key);
  for (const [key, challenge] of emailChallenges) if (challenge.expiresAt <= now) emailChallenges.delete(key);
  for (const [key, ts] of emailSendLimits) if (now - ts > 5 * 60_000) emailSendLimits.delete(key);
  return sendJson(res, 200, { ok: true, message: '验证码已发送，请检查收件箱和垃圾邮件' });
}

function confirmEmailVerification(req, emailValue, codeValue) {
  const email = normalizeEmail(emailValue);
  const challenge = emailChallenges.get(email);
  if (!challenge || challenge.expiresAt < Date.now()) { emailChallenges.delete(email); return { ok: false, message: '验证码不存在或已过期，请重新发送' }; }
  if (challenge.ipHash !== growthStore.hashIdentity(getClientIp(req))) return { ok: false, message: '请在发送验证码的网络环境中完成验证' };
  if (challenge.attempts >= 5) { emailChallenges.delete(email); return { ok: false, message: '验证码尝试次数过多，请重新发送' }; }
  challenge.attempts++;
  const supplied = emailCodeHash(email, String(codeValue || '').trim());
  if (!safeEq(supplied, challenge.hash)) return { ok: false, message: '验证码不正确' };
  const token = crypto.randomBytes(32).toString('base64url');
  const key = sha256Full(token);
  if (!emailRegistrationTokens.has(key) && emailRegistrationTokens.size >= 10000) emailRegistrationTokens.delete(emailRegistrationTokens.keys().next().value);
  emailRegistrationTokens.set(key, { email, ipHash: challenge.ipHash, expiresAt: Date.now() + EMAIL_REGISTRATION_TTL_MS });
  emailChallenges.delete(email);
  return { ok: true, email, token };
}

// 登录后的邮箱绑定 / 换绑：验证码只发往新邮箱，校验通过后才写入账号并标记已验证。
async function sendAccountEmailVerification(req, res, body) {
  const user = currentAccount(req);
  if (!user) return sendJson(res, 401, { error: { message: '请先登录' } });
  const email = normalizeEmail(body.email);
  if (!EMAIL_RE.test(email) || email.length > 254) return sendJson(res, 400, { error: { message: '请输入有效邮箱地址' } });
  if (emailIsBlacklisted(email)) return sendJson(res, 400, { error: { message: '该邮箱域名暂不支持绑定' } });
  if (normalizeEmail(user.email) === email && user.emailVerifiedAt) return sendJson(res, 400, { error: { message: '该邮箱已是当前账号绑定的邮箱' } });
  if (accounts.users.some((entry) => entry.id !== user.id && normalizeEmail(entry.email) === email)) {
    return sendJson(res, 409, { error: { message: '该邮箱已关联其他账号' } });
  }
  const now = Date.now();
  const ip = getClientIp(req);
  const ipHash = growthStore.hashIdentity(ip);
  const emailKey = `be:${email}`;
  const ipKey = `i:${ipHash}`;
  if (now - (emailSendLimits.get(emailKey) || 0) < 60_000 || now - (emailSendLimits.get(ipKey) || 0) < 30_000) {
    return sendJson(res, 429, { error: { message: '验证码发送过于频繁，请稍后再试' } }, { 'retry-after': '60' });
  }
  if (!smtpConfigured()) return sendJson(res, 503, { error: { message: '邮箱验证服务尚未配置，请联系管理员配置 SMTP 服务' } });
  emailSendLimits.set(emailKey, now); emailSendLimits.set(ipKey, now);
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  try {
    const secure = !['0', 'false', 'no'].includes(String(process.env.SMTP_SECURE || 'true').toLowerCase());
    await sendSmtpMail({
      host: String(process.env.SMTP_HOST).trim(),
      port: Number(process.env.SMTP_PORT || (secure ? 465 : 587)),
      secure,
      user: process.env.SMTP_USER || '', pass: process.env.SMTP_PASS || '', from: process.env.SMTP_FROM,
      to: email, subject: 'ASTRA Relay 邮箱绑定验证码',
      text: `你正在为 ASTRA Relay 账号「${user.username}」绑定邮箱 ${email}，验证码是 ${code}，10 分钟内有效。若非本人操作，请忽略此邮件。`,
    });
  } catch (error) {
    console.error('[astra-relay] SMTP bind email failed:', String(error.message || error).slice(0, 240));
    return sendJson(res, 502, { error: { message: '验证码邮件发送失败，请稍后重试' } });
  }
  if (!emailBindChallenges.has(user.id) && emailBindChallenges.size >= 10000) emailBindChallenges.delete(emailBindChallenges.keys().next().value);
  emailBindChallenges.set(user.id, {
    email, hash: emailCodeHash(`${user.id}:${email}`, code),
    expiresAt: now + EMAIL_CHALLENGE_TTL_MS, attempts: 0, ipHash,
  });
  for (const [key, challenge] of emailBindChallenges) if (challenge.expiresAt <= now) emailBindChallenges.delete(key);
  for (const [key, ts] of emailSendLimits) if (now - ts > 5 * 60_000) emailSendLimits.delete(key);
  return sendJson(res, 200, { ok: true, message: '验证码已发送，请检查收件箱和垃圾邮件' });
}

function confirmAccountEmailVerification(req, user, emailValue, codeValue) {
  const email = normalizeEmail(emailValue);
  if (!EMAIL_RE.test(email) || email.length > 254) return { ok: false, message: '请输入有效邮箱地址' };
  const challenge = emailBindChallenges.get(user.id);
  if (!challenge || challenge.expiresAt < Date.now()) {
    if (challenge) emailBindChallenges.delete(user.id);
    return { ok: false, message: '验证码不存在或已过期，请重新发送' };
  }
  if (challenge.email !== email) return { ok: false, message: '请为当前填写的邮箱重新发送验证码' };
  if (challenge.ipHash !== growthStore.hashIdentity(getClientIp(req))) return { ok: false, message: '请在发送验证码的网络环境中完成验证' };
  if (challenge.attempts >= 5) { emailBindChallenges.delete(user.id); return { ok: false, message: '验证码尝试次数过多，请重新发送' }; }
  challenge.attempts++;
  if (!safeEq(emailCodeHash(`${user.id}:${email}`, String(codeValue || '').trim()), challenge.hash)) {
    return { ok: false, message: '验证码不正确' };
  }
  if (accounts.users.some((entry) => entry.id !== user.id && normalizeEmail(entry.email) === email)) {
    emailBindChallenges.delete(user.id);
    return { ok: false, message: '该邮箱已关联其他账号' };
  }
  const previousEmail = normalizeEmail(user.email);
  user.email = email;
  user.emailVerifiedAt = Date.now();
  emailBindChallenges.delete(user.id);
  saveAccountsNow();
  return { ok: true, email, previousEmail };
}

function activeAccountKeys(user) {
  return (user && Array.isArray(user.keys) ? user.keys : []).filter((k) => !k.revokedAt);
}

function publicAccountKey(k) {
  return { id: k.id, name: k.name, mask: k.mask, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt || 0 };
}

function isAdminAccount(user) {
  return !!user && String(user.usernameLower || user.username || '').toLowerCase() === 'admin';
}

function publicAccount(user) {
  return {
    id: user.id,
    username: user.username,
    email: user.email || '',
    emailVerified: !!user.emailVerifiedAt,
    isAdmin: isAdminAccount(user),
    status: user.status,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt || 0,
    keys: activeAccountKeys(user).map(publicAccountKey),
  };
}

function findAccountKey(rawKey) {
  const h = sha256Full(rawKey);
  for (const user of accounts.users) {
    for (const key of (user.keys || [])) {
      if (key.revokedAt || !key.hash) continue;
      if (safeEq(key.hash, h)) return { user, key };
    }
  }
  return null;
}

function issueAccountKey(user, name) {
  const token = 'sk-astra-' + crypto.randomBytes(24).toString('hex');
  const key = {
    id: newAccountId('k'),
    name: String(name || '').trim().slice(0, 32) || '未命名密钥',
    mask: maskAccountKey(token),
    hash: sha256Full(token),
    createdAt: Date.now(),
    lastUsedAt: 0,
    lastUsedIp: '',
    revokedAt: 0,
  };
  user.keys.push(key);
  return { token, key };
}

function createdKeyOut(issued) {
  return { id: issued.key.id, name: issued.key.name, mask: issued.key.mask, token: issued.token };
}

function accountsSummary() {
  let activeUsers = 0;
  let pendingUsers = 0;
  let keys = 0;
  for (const u of accounts.users) {
    if (u.status === 'active') activeUsers++;
    if (u.status === 'pending') pendingUsers++;
    keys += activeAccountKeys(u).length;
  }
  return { users: accounts.users.length, activeUsers, pendingUsers, keys };
}

function adminAccountsPayload() {
  return {
    ok: true,
    allowRegistration: registrationOpen(),
    summary: accountsSummary(),
    users: accounts.users.map((u) => ({
      id: u.id,
      username: u.username,
      email: u.email || '',
      emailVerified: !!u.emailVerifiedAt,
      status: u.status,
      createdAt: u.createdAt,
      lastLoginAt: u.lastLoginAt || 0,
      keys: (u.keys || []).map((k) => ({
        id: k.id, name: k.name, mask: k.mask, createdAt: k.createdAt,
        lastUsedAt: k.lastUsedAt || 0, lastUsedIp: k.lastUsedIp || '', revokedAt: k.revokedAt || 0,
      })),
      usage: userUsageSummary(u),
      wallet: growthStore.summary(u.id).wallet,
    })),
    pricing: publicPricing(),
    billingTotalCost: adminBillingSummary().totalCost,
  };
}

function accountUsage(user) {
  return userUsageSummary(user);
}

function getCookieValue(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; }
  }
  return '';
}

function sessionCookieHeader(req, value, maxAgeSec) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const secure = proto === 'https' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
}

function signSession(userId, exp) {
  const payload = `${userId}.${exp}`;
  const sig = crypto.createHmac('sha256', accounts.secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function currentAccount(req) {
  const token = getCookieValue(req, SESSION_COOKIE);
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [userId, expRaw, sig] = parts;
  const exp = Number(expRaw);
  if (!userId || !Number.isFinite(exp) || exp <= Date.now()) return null;
  const expected = crypto.createHmac('sha256', accounts.secret).update(`${userId}.${expRaw}`).digest('hex');
  if (!safeEq(sig, expected)) return null;
  const user = findAccountById(userId);
  if (!user || user.status !== 'active') return null;
  return user;
}

// ---- 统一账号 AICLAW ID ----
// Cookie 值：base64url(payload) + "." + base64url(HMAC-SHA256(payload, SSO_SECRET))，payload = { uid, u, iat, exp }。
function ssoClearCookie() {
  return `${SSO_COOKIE}=; Domain=${SSO_COOKIE_DOMAIN}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function verifySsoCookie(req) {
  if (!SSO_ENABLED) return null;
  const raw = String(getCookieValue(req, SSO_COOKIE) || '');
  const idx = raw.lastIndexOf('.');
  if (idx <= 0) return null;
  const payload = raw.slice(0, idx);
  const sig = raw.slice(idx + 1);
  let expected = '';
  try { expected = crypto.createHmac('sha256', SSO_SECRET).update(payload).digest('base64url'); } catch { return null; }
  if (!safeEq(sig, expected)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
  if (!data || !data.uid || !data.u || !data.exp) return null;
  if (Number(data.exp) * 1000 <= Date.now()) return null;
  return data;
}

function findAccountBySsoUid(uid) {
  const target = String(uid);
  return accounts.users.find((u) => String(u.ssoUid || '') === target) || null;
}

// 统一账号首次登录本站时自动建号（绑定 ssoUid）；用户名优先用统一账号用户名，重名则加 _sso 后缀。
// 老的本站同名账号不会被接管。
function ssoProvisionAccount(sso, req) {
  let user = findAccountBySsoUid(sso.uid);
  if (user) return user;
  const cleaned = normalizeUsername(String(sso.u || '')).toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 16);
  const base = cleaned.length >= 2 ? cleaned : 'sso_user';
  let username = base;
  let suffix = 0;
  while (findAccountByUsername(username)) {
    suffix += 1;
    username = `${base.slice(0, 12)}_sso${suffix}`;
  }
  const identities = requestGrowthIdentities(req);
  user = {
    id: newAccountId('u'), username, usernameLower: username.toLowerCase(),
    passwordHash: hashPassword(crypto.randomBytes(24).toString('hex')), status: 'pending',
    ssoUid: String(sso.uid), growthIdentityHashes: identities,
    createdAt: Date.now(), lastLoginAt: 0, keys: [],
  };
  accounts.users.push(user);
  try {
    const inviteCode = String(getCookieValue(req, INVITE_REF_COOKIE) || '').trim();
    if (/^[a-f0-9]{10}$/i.test(inviteCode)) growthStore.linkInvitee(user.id, inviteCode);
  } catch (error) {
    console.warn('[astra-relay] sso invite link failed:', String((error && error.message) || error).slice(0, 120));
  }
  saveAccountsSoon();
  return user;
}

// 校验 /v1 客户端密钥：支持环境变量/配置里的旧密钥，以及账号下签发的密钥
function authenticateClientKey(rawKey, req) {
  const key = String(rawKey || '').trim();
  if (!key) return null;
  for (const legacy of clientKeys()) {
    if (safeEq(legacy, key)) return { type: 'legacy', keyHash: keyId(key), keyMask: maskKey(key) };
  }
  const hit = findAccountKey(key);
  if (!hit) return null;
  if (hit.user.status !== 'active') {
    return { error: 'account_disabled', keyHash: keyId(key), keyMask: hit.key.mask || maskKey(key) };
  }
  hit.key.lastUsedAt = Date.now();
  try { hit.key.lastUsedIp = getClientIp(req || {}); } catch {}
  saveAccountsSoon();
  return { type: 'account', user: hit.user, key: hit.key, keyHash: keyId(key), keyMask: hit.key.mask || maskKey(key) };
}

// 登录/注册的基础防爆破限流（内存）
const loginFailMap = new Map();
const registerHitMap = new Map();
function loginThrottleRemaining(ip) {
  const e = loginFailMap.get(ip);
  if (!e) return 0;
  if (Date.now() > e.resetAt) { loginFailMap.delete(ip); return 0; }
  return e.count >= 30 ? Math.max(1, Math.ceil((e.resetAt - Date.now()) / 1000)) : 0;
}
function noteLoginFailure(ip) {
  const now = Date.now();
  const e = loginFailMap.get(ip);
  if (!e && loginFailMap.size >= 10000) loginFailMap.delete(loginFailMap.keys().next().value);
  if (!e || now > e.resetAt) loginFailMap.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
  else e.count++;
}
function clearLoginFailures(ip) { loginFailMap.delete(ip); }
function registerRateLimited(ip) {
  const now = Date.now();
  const arr = (registerHitMap.get(ip) || []).filter((t) => t > now - 60 * 60 * 1000);
  if (!registerHitMap.has(ip) && registerHitMap.size >= 10000) registerHitMap.delete(registerHitMap.keys().next().value);
  if (arr.length >= 20) { registerHitMap.set(ip, arr); return true; }
  arr.push(now); registerHitMap.set(ip, arr); return false;
}
const authMapCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of loginFailMap) if (entry.resetAt <= now) loginFailMap.delete(ip);
  for (const [ip, hits] of registerHitMap) {
    const active = hits.filter((ts) => ts > now - 60 * 60 * 1000);
    if (active.length) registerHitMap.set(ip, active);
    else registerHitMap.delete(ip);
  }
}, 10 * 60 * 1000);
if (typeof authMapCleanupTimer.unref === 'function') authMapCleanupTimer.unref();

// ---------------------------------------------------------------- 流量/连通率统计（持久化到 DATA_DIR/stats.json）

const STATS_FILE = path.join(DATA_DIR, 'stats.json');
const RECENT_WINDOW_MS = 5 * 60 * 1000;
const srcStats = new Map();
let statsSaveTimer = null;

function emptyStats() {
  return { attempts: 0, ok: 0, fail: 0, tokensIn: 0, tokensOut: 0, tokensTotal: 0, totalMs: 0, lastUsedAt: 0, lastOkAt: 0, lastFailAt: 0, inflight: 0, recent: [] };
}

function statGet(id) {
  let s = srcStats.get(id);
  if (!s) { s = emptyStats(); srcStats.set(id, s); }
  return s;
}

function loadStats() {
  try {
    const j = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
    const validIds = new Set(config.models.flatMap((m) => (m.sources || []).map((s) => s.id)));
    const sources = j && j.sources && typeof j.sources === 'object' ? j.sources : {};
    for (const [id, raw] of Object.entries(sources)) {
      if (!validIds.has(id) || !raw || typeof raw !== 'object') continue;
      const s = emptyStats();
      for (const k of ['attempts', 'ok', 'fail', 'tokensIn', 'tokensOut', 'tokensTotal', 'totalMs', 'lastUsedAt', 'lastOkAt', 'lastFailAt']) {
        s[k] = Math.max(0, Number(raw[k]) || 0);
      }
      // 启动时不可能有正在进行的请求
      s.inflight = 0;
      s.recent = Array.isArray(raw.recent) ? raw.recent.filter((e) => Array.isArray(e) && e.length >= 2).slice(-200).map((e) => [Number(e[0]) || 0, e[1] ? 1 : 0]) : [];
      srcStats.set(id, s);
    }
  } catch {}
}

function saveStatsSoon() {
  if (statsSaveTimer) return;
  statsSaveTimer = setTimeout(() => {
    statsSaveTimer = null;
    try {
      const sources = {};
      for (const [id, s] of srcStats) {
        sources[id] = { ...s, inflight: 0 };
      }
      const tmp = STATS_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), sources }));
      fs.renameSync(tmp, STATS_FILE);
      markKvDirty('stats.json');
    } catch {}
  }, 800);
  if (statsSaveTimer && typeof statsSaveTimer.unref === 'function') statsSaveTimer.unref();
}

loadStats();

function statIncInflight(id, delta) {
  const s = statGet(id);
  s.inflight = Math.max(0, (s.inflight || 0) + delta);
}

function statRecord(id, ok, ms, usage) {
  const s = statGet(id);
  const now = Date.now();
  s.attempts = (s.attempts || 0) + 1;
  if (ok) s.ok = (s.ok || 0) + 1;
  else s.fail = (s.fail || 0) + 1;
  if (typeof ms === 'number' && ms >= 0) s.totalMs = (s.totalMs || 0) + ms;
  s.lastUsedAt = now;
  if (ok) s.lastOkAt = now; else s.lastFailAt = now;
  if (usage && typeof usage === 'object') {
    const tin = Math.max(0, Number(usage.prompt) || 0);
    const tout = Math.max(0, Number(usage.completion) || 0);
    const ttot = Math.max(0, Number(usage.total) || (tin + tout));
    s.tokensIn = (s.tokensIn || 0) + tin;
    s.tokensOut = (s.tokensOut || 0) + tout;
    s.tokensTotal = (s.tokensTotal || 0) + ttot;
  }
  if (!Array.isArray(s.recent)) s.recent = [];
  s.recent.push([now, ok ? 1 : 0]);
  if (s.recent.length > 200) s.recent.splice(0, s.recent.length - 200);
  saveStatsSoon();
}

function usageFromObj(u) {
  if (!u || typeof u !== 'object') return null;
  const input = Number(u.prompt_tokens != null ? u.prompt_tokens : (u.input_tokens != null ? u.input_tokens : 0)) || 0;
  const output = Number(u.completion_tokens != null ? u.completion_tokens : (u.output_tokens != null ? u.output_tokens : 0)) || 0;
  const total = Number(u.total_tokens != null ? u.total_tokens : (input + output)) || 0;
  if (!input && !output && !total) return null;
  return { prompt: input, completion: output, total: total || input + output };
}

function usageFromText(text) {
  if (!text) return null;
  if (typeof text === 'object') return usageFromObj(text);
  const raw = String(text);
  try {
    const j = JSON.parse(raw);
    const u = usageFromObj(j && (j.usage || (j.response && j.response.usage)));
    if (u) return u;
  } catch {}
  let found = null;
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const d = t.slice(5).trim();
    if (!d || d === '[DONE]') continue;
    try {
      const j = JSON.parse(d);
      if (j && j.usage) { const u = usageFromObj(j.usage); if (u) found = u; }
      if (j && j.response && j.response.usage) { const u = usageFromObj(j.response.usage); if (u) found = u; }
    } catch {}
  }
  return found;
}

function statsOutForSource(id) {
  const st = srcStats.get(id);
  const now = Date.now();
  if (!st) {
    return { attempts: 0, ok: 0, fail: 0, rate: null, recentAttempts: 0, recentRate: null, tokens: { input: 0, output: 0, total: 0 }, avgMs: 0, inflight: 0, lastUsedAt: 0, lastOkAt: 0, lastFailAt: 0 };
  }
  let rTot = 0, rOk = 0;
  for (const ev of st.recent || []) if (ev[0] >= now - RECENT_WINDOW_MS) { rTot++; if (ev[1]) rOk++; }
  return {
    attempts: st.attempts || 0,
    ok: st.ok || 0,
    fail: st.fail || 0,
    rate: st.attempts ? (st.ok || 0) / st.attempts : null,
    recentAttempts: rTot,
    recentRate: rTot ? rOk / rTot : null,
    tokens: { input: st.tokensIn || 0, output: st.tokensOut || 0, total: st.tokensTotal || 0 },
    avgMs: st.attempts ? Math.round((st.totalMs || 0) / st.attempts) : 0,
    inflight: st.inflight || 0,
    lastUsedAt: st.lastUsedAt || 0,
    lastOkAt: st.lastOkAt || 0,
    lastFailAt: st.lastFailAt || 0,
  };
}

function statsOutForModel(m) {
  const now = Date.now();
  let attempts = 0, ok = 0, fail = 0, tin = 0, tout = 0, ttot = 0, tms = 0, inflight = 0;
  let lastUsedAt = 0, lastOkAt = 0, lastFailAt = 0, rTot = 0, rOk = 0;
  for (const s of m.sources || []) {
    const st = srcStats.get(s.id);
    if (!st) continue;
    attempts += st.attempts || 0;
    ok += st.ok || 0;
    fail += st.fail || 0;
    tin += st.tokensIn || 0;
    tout += st.tokensOut || 0;
    ttot += st.tokensTotal || 0;
    tms += st.totalMs || 0;
    inflight += st.inflight || 0;
    lastUsedAt = Math.max(lastUsedAt, st.lastUsedAt || 0);
    lastOkAt = Math.max(lastOkAt, st.lastOkAt || 0);
    lastFailAt = Math.max(lastFailAt, st.lastFailAt || 0);
    for (const ev of st.recent || []) if (ev[0] >= now - RECENT_WINDOW_MS) { rTot++; if (ev[1]) rOk++; }
  }
  return {
    attempts, ok, fail,
    rate: attempts ? ok / attempts : null,
    recentAttempts: rTot,
    recentRate: rTot ? rOk / rTot : null,
    tokens: { input: tin, output: tout, total: ttot },
    avgMs: attempts ? Math.round(tms / attempts) : 0,
    inflight, lastUsedAt, lastOkAt, lastFailAt,
  };
}

// ---------------------------------------------------------------- 调用记录与防恶意调用

const CALLS_FILE = path.join(DATA_DIR, 'calls.json');
const ABUSE_FILE = path.join(DATA_DIR, 'abuse.json');
const CALL_LOG_MAX = Math.min(10000, Math.max(100, Number(process.env.CALL_LOG_MAX || 2000) || 2000));
const RATE_WINDOW_MS = 60 * 1000;
const DEFAULT_ABUSE_SETTINGS = { enabled: true, perKeyRpm: 300, perIpRpm: 600, maxConcurrentPerKey: 16, maxConcurrentPerIp: 32 };

const callLog = [];
let callSeq = 0;
let callsSaveTimer = null;

function clampInt(v, def, min, max) {
  if (v === undefined || v === null || v === '') return def;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function safeReadJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function loadCallLog() {
  const j = safeReadJson(CALLS_FILE);
  const arr = Array.isArray(j) ? j : (j && Array.isArray(j.calls) ? j.calls : []);
  for (const r of arr) {
    if (!r || typeof r !== 'object') continue;
    callLog.push(r);
  }
  if (callLog.length > CALL_LOG_MAX) callLog.splice(0, callLog.length - CALL_LOG_MAX);
}
loadCallLog();

function saveCallLogSoon() {
  if (callsSaveTimer) return;
  callsSaveTimer = setTimeout(() => {
    callsSaveTimer = null;
    try {
      const tmp = CALLS_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), calls: callLog }));
      fs.renameSync(tmp, CALLS_FILE);
      markKvDirty('calls.json');
    } catch (e) { console.error('[astra-relay] 写调用记录失败:', e.message); }
  }, 800);
  if (callsSaveTimer && typeof callsSaveTimer.unref === 'function') callsSaveTimer.unref();
}

function addCallRecord(rec) {
  const status = Number(rec.status) || 0;
  const tokens = rec.tokens && typeof rec.tokens === 'object' ? {
    input: Math.max(0, Number(rec.tokens.input != null ? rec.tokens.input : rec.tokens.prompt) || 0),
    output: Math.max(0, Number(rec.tokens.output != null ? rec.tokens.output : rec.tokens.completion) || 0),
    total: Math.max(0, Number(rec.tokens.total) || 0),
  } : null;
  if (tokens && !tokens.total) tokens.total = tokens.input + tokens.output;
  const item = {
    id: 'c_' + Date.now().toString(36) + '_' + (++callSeq).toString(36),
    ts: Number(rec.ts) || Date.now(),
    method: String(rec.method || ''),
    path: String(rec.path || '').slice(0, 160),
    status,
    ok: status >= 200 && status < 300,
    ms: Math.max(0, Number(rec.ms) || 0),
    auth: !!rec.auth,
    ip: String(rec.ip || '').slice(0, 64),
    ua: String(rec.ua || '').slice(0, 180),
    keyMask: String(rec.keyMask || ''),
    keyHash: String(rec.keyHash || ''),
    userId: String(rec.userId || '').slice(0, 40),
    username: String(rec.username || '').slice(0, 64),
    keyId: String(rec.keyId || '').slice(0, 40),
    model: String(rec.model || '').slice(0, 200),
    resolvedModel: String(rec.resolvedModel || '').slice(0, 200),
    source: String(rec.source || '').slice(0, 200),
    stream: !!rec.stream,
    tokens,
    attempts: Math.max(0, Number(rec.attempts) || 0),
    error: String(rec.error || '').slice(0, 300),
    blocked: !!rec.blocked,
    rateLimited: !!rec.rateLimited,
  };
  const billable = BILLABLE_PATHS.has(item.path);
  const billedModel = item.resolvedModel || item.model;
  const rates = modelRateFor(billedModel, item.model);
  const okStatus = item.status >= 200 && item.status < 300;
  item.cost = billable && okStatus ? computeCost(tokens, rates) : 0;
  item.walletOffset = 0;
  item.currency = (config.pricing && config.pricing.currency) || 'CNY';
  item.rates = { input: rates.input, output: rates.output, perCall: rates.perCall };
  if (item.userId && billable) {
    const owner = findAccountById(item.userId);
    if (owner) {
      if (okStatus && owner.emailVerifiedAt) growthStore.markFirstSuccessfulCall(owner.id, owner.growthIdentityHashes || {});
      else if (okStatus) growthStore.markFirstSuccessfulCallPending(owner.id);
      if (okStatus && item.currency === 'CNY') item.walletOffset = growthStore.consume(owner.id, item.cost);
      recordUserBilling(owner, {
        id: item.id, ts: item.ts, userId: owner.id, username: owner.username,
        keyId: item.keyId, keyMask: item.keyMask,
        model: billedModel || item.model, requestedModel: item.model,
        tokens: tokens || { input: 0, output: 0, total: 0 },
        cost: item.cost, currency: item.currency, walletOffset: item.walletOffset,
        rates: item.rates, status: item.status, ms: item.ms, source: item.source,
      });
    }
  }
  callLog.push(item);
  if (callLog.length > CALL_LOG_MAX) callLog.splice(0, callLog.length - CALL_LOG_MAX);
  saveCallLogSoon();
  if (item.userId) {
    const owner = findAccountById(item.userId);
    if (owner) {
      if (!Array.isArray(owner.recentCalls)) owner.recentCalls = [];
      owner.recentCalls.push(recentCallEntry(item));
      if (owner.recentCalls.length > USER_RECENT_CALLS_MAX) owner.recentCalls.splice(0, owner.recentCalls.length - USER_RECENT_CALLS_MAX);
      saveAccountsSoon();
    }
  }
}

const abuse = { settings: { ...DEFAULT_ABUSE_SETTINGS }, blockedIps: [], blockedKeys: [], dismissed: [] };

function loadAbuse() {
  const j = safeReadJson(ABUSE_FILE);
  if (!j || typeof j !== 'object') return;
  const s = j.settings || {};
  abuse.settings = {
    enabled: s.enabled !== false,
    perKeyRpm: clampInt(s.perKeyRpm, DEFAULT_ABUSE_SETTINGS.perKeyRpm, 0, 100000),
    perIpRpm: clampInt(s.perIpRpm, DEFAULT_ABUSE_SETTINGS.perIpRpm, 0, 100000),
    maxConcurrentPerKey: clampInt(s.maxConcurrentPerKey, DEFAULT_ABUSE_SETTINGS.maxConcurrentPerKey, 0, 10000),
    maxConcurrentPerIp: clampInt(s.maxConcurrentPerIp, DEFAULT_ABUSE_SETTINGS.maxConcurrentPerIp, 0, 10000),
  };
  if (Array.isArray(j.blockedIps)) {
    abuse.blockedIps = j.blockedIps
      .filter((x) => x && typeof x.ip === 'string' && x.ip.trim())
      .slice(-1000)
      .map((x) => ({ ip: x.ip.trim().slice(0, 64), note: String(x.note || '').slice(0, 120), createdAt: Number(x.createdAt) || 0 }));
  }
  if (Array.isArray(j.blockedKeys)) {
    abuse.blockedKeys = j.blockedKeys
      .filter((x) => x && /^[0-9a-f]{8,64}$/.test(String(x.hash || '')))
      .slice(-1000)
      .map((x) => ({ id: String(x.id || newId()), hash: String(x.hash), mask: String(x.mask || '').slice(0, 80), note: String(x.note || '').slice(0, 120), createdAt: Number(x.createdAt) || 0 }));
  }
  if (Array.isArray(j.dismissed)) {
    abuse.dismissed = j.dismissed.filter((d) => d && typeof d.fp === 'string' && d.fp).slice(-500).map((d) => ({ fp: d.fp, lastTs: Number(d.lastTs) || 0, ts: Number(d.ts) || Date.now() }));
  }
}
loadAbuse();

function saveAbuse() {
  try {
    const tmp = ABUSE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), ...abuse }, null, 2));
    fs.renameSync(tmp, ABUSE_FILE);
    markKvDirty('abuse.json');
  } catch (e) { console.error('[astra-relay] 写防滥用配置失败:', e.message); }
}

const ipRate = new Map();
const keyRate = new Map();
const ipInflight = new Map();
const keyInflight = new Map();

function getClientIp(req) {
  const clean = (s) => String(s || '').trim().replace(/^::ffff:/, '').slice(0, 64);
  // Forwarded headers are attacker-controlled unless a trusted reverse proxy strips and rewrites them.
  if (['1', 'true', 'yes'].includes(String(process.env.TRUST_PROXY || 'true').toLowerCase())) {
    // Cloudflare 会用真实客户端地址覆盖该头；优先使用可避免拿到 Cloudflare 边缘节点 IP。
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf.trim()) return clean(cf);
    const real = req.headers['x-real-ip'];
    if (typeof real === 'string' && real.trim()) return clean(real);
    const h = req.headers['x-forwarded-for'];
    if (typeof h === 'string' && h.trim()) {
      const parts = h.split(',').map((x) => x.trim()).filter(Boolean);
      if (parts.length) return clean(parts[parts.length - 1]);
    }
  }
  return clean((req.socket && req.socket.remoteAddress) || '');
}

function clientKeyFromReq(req) {
  const auth = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (m) return m[1].trim();
  const xkey = req.headers['x-api-key'];
  return typeof xkey === 'string' ? xkey.trim() : '';
}

function keyId(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16);
}

function isIpBlocked(ip) {
  return !!ip && abuse.blockedIps.some((x) => x.ip === ip);
}

function isKeyBlocked(hash) {
  return !!hash && abuse.blockedKeys.some((x) => x.hash === hash);
}

function pruneHits(map, id, now) {
  const arr = map.get(id);
  if (!arr) return [];
  while (arr.length && arr[0] <= now - RATE_WINDOW_MS) arr.shift();
  if (!arr.length) { map.delete(id); return []; }
  return arr;
}

function checkRateLimit(ip, keyHash) {
  if (!abuse.settings.enabled) return { ok: true };
  const now = Date.now();
  const checks = [];
  if (abuse.settings.perIpRpm > 0 && ip) checks.push(['ip', ip, abuse.settings.perIpRpm, ipRate]);
  if (abuse.settings.perKeyRpm > 0 && keyHash) checks.push(['key', keyHash, abuse.settings.perKeyRpm, keyRate]);
  for (const [scope, id, limit, map] of checks) {
    const arr = pruneHits(map, id, now);
    if (arr.length >= limit) {
      const retryAfter = Math.max(1, Math.ceil((arr[0] + RATE_WINDOW_MS - now) / 1000));
      return { ok: false, scope, limit, retryAfter };
    }
  }
  for (const [scope, id, limit, map] of checks) {
    const arr = pruneHits(map, id, now);
    arr.push(now);
    map.set(id, arr);
  }
  return { ok: true };
}

function acquireConcurrency(ip, keyHash) {
  if (!abuse.settings.enabled) return { ok: true, release() {} };
  const kl = abuse.settings.maxConcurrentPerKey;
  const il = abuse.settings.maxConcurrentPerIp;
  const kc = keyHash ? (keyInflight.get(keyHash) || 0) : 0;
  const ic = ip ? (ipInflight.get(ip) || 0) : 0;
  if (kl > 0 && keyHash && kc >= kl) return { ok: false, scope: 'key', limit: kl };
  if (il > 0 && ip && ic >= il) return { ok: false, scope: 'ip', limit: il };
  if (keyHash) keyInflight.set(keyHash, kc + 1);
  if (ip) ipInflight.set(ip, ic + 1);
  let released = false;
  return {
    ok: true,
    release() {
      if (released) return;
      released = true;
      if (keyHash) {
        const n = (keyInflight.get(keyHash) || 1) - 1;
        if (n > 0) keyInflight.set(keyHash, n); else keyInflight.delete(keyHash);
      }
      if (ip) {
        const n = (ipInflight.get(ip) || 1) - 1;
        if (n > 0) ipInflight.set(ip, n); else ipInflight.delete(ip);
      }
    },
  };
}

const rateCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const map of [ipRate, keyRate]) {
    for (const [id] of map) pruneHits(map, id, now);
  }
}, 5 * 60 * 1000);
if (rateCleanupTimer && typeof rateCleanupTimer.unref === 'function') rateCleanupTimer.unref();

function callSummary() {
  const now = Date.now();
  const dayAgo = now - 24 * 60 * 60 * 1000;
  let total24 = 0, ok24 = 0, fail24 = 0, authFail24 = 0, rateLimited24 = 0, blocked24 = 0;
  let costTotal = 0, cost24 = 0;
  const ips = new Set();
  const keys = new Set();
  for (const r of callLog) {
    costTotal += Number(r.cost) || 0;
    if ((Number(r.ts) || 0) < dayAgo) continue;
    cost24 += Number(r.cost) || 0;
    total24++;
    const st = Number(r.status) || 0;
    if (st >= 200 && st < 300) ok24++; else fail24++;
    if (st === 401) authFail24++;
    if (st === 429 || r.rateLimited) rateLimited24++;
    if (st === 403 || r.blocked) blocked24++;
    if (r.ip) ips.add(r.ip);
    if (r.keyHash) keys.add(r.keyHash);
  }
  return {
    recorded: callLog.length,
    max: CALL_LOG_MAX,
    last24h: total24,
    ok24h: ok24,
    fail24h: fail24,
    successRate24h: total24 ? ok24 / total24 : null,
    authFail24h: authFail24,
    rateLimited24h: rateLimited24,
    blocked24h: blocked24,
    costTotal: round8(costTotal),
    cost24h: round8(cost24),
    currency: (config.pricing && config.pricing.currency) || 'CNY',
    currencySymbol: currencySymbol((config.pricing && config.pricing.currency) || 'CNY'),
    uniqueIps24h: ips.size,
    uniqueKeys24h: keys.size,
    settings: { ...abuse.settings },
  };
}

function publicAbuse() {
  return {
    settings: { ...abuse.settings },
    blockedIps: abuse.blockedIps.map((x) => ({ ip: x.ip, note: x.note || '', createdAt: x.createdAt || 0 })),
    blockedKeys: abuse.blockedKeys.map((x) => ({ id: x.id, mask: x.mask || '', note: x.note || '', createdAt: x.createdAt || 0 })),
  };
}

function callsPayload(limit) {
  const lim = clampInt(limit == null ? 200 : limit, 200, 1, 1000);
  return {
    ok: true,
    total: callLog.length,
    limit: lim,
    calls: callLog.slice(-lim).reverse().map((r) => ({ ...r, ipBlocked: isIpBlocked(r.ip), keyBlocked: isKeyBlocked(r.keyHash), uaLabel: clientLabelFromUa(r.ua) })),
    summary: callSummary(),
    anomalies: computeAnomalies(),
    abuse: publicAbuse(),
  };
}

function getAdminPassword() {
  return ENV_ADMIN_PASSWORD || config.adminPassword || '';
}

// ---------------------------------------------------------------- 源的健康状态（内存）

const srcState = new Map(); // sourceId -> { failures, cooldownUntil, lastError, lastFailAt, lastOkAt }

function stGet(id) {
  return srcState.get(id) || { failures: 0, cooldownUntil: 0, lastError: '', lastFailAt: 0, lastOkAt: 0 };
}

function markFailure(id, msg) {
  const st = stGet(id);
  st.failures = (st.failures || 0) + 1;
  const cd = Math.min(COOLDOWN_MAX_MS, COOLDOWN_BASE_MS * 2 ** (st.failures - 1));
  st.cooldownUntil = Date.now() + cd;
  st.lastError = String(msg || '').slice(0, 500);
  st.lastFailAt = Date.now();
  srcState.set(id, st);
}

function markSuccess(id) {
  const st = stGet(id);
  st.failures = 0;
  st.cooldownUntil = 0;
  st.lastError = '';
  st.lastOkAt = Date.now();
  srcState.set(id, st);
}

// ---------------------------------------------------------------- HTTP 小工具

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...CORS,
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      if (tooLarge) return;
      size += c.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        reject(new Error('request body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!tooLarge) resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req, 4 * 1024 * 1024);
  if (!raw.length) return {};
  try { return JSON.parse(raw.toString('utf8')); } catch { return null; }
}

function safeEq(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function clientKeys() {
  return [...envApiKeys, ...(config.clientKeys || [])];
}

const ADMIN_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const adminSessions = new Map();
function createAdminSession() {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  for (const [hash, expiresAt] of adminSessions) if (expiresAt <= now) adminSessions.delete(hash);
  while (adminSessions.size >= 1000) adminSessions.delete(adminSessions.keys().next().value);
  adminSessions.set(sha256Full(token), now + ADMIN_SESSION_TTL_MS);
  return token;
}
function adminSessionHashFromRequest(req) {
  const ck = String(req.headers.cookie || '');
  const m = /(?:^|;\s*)astra_admin=([^;]+)/.exec(ck);
  if (!m) return '';
  try { return sha256Full(decodeURIComponent(m[1])); } catch { return ''; }
}
function adminSessionCookie(req, token, maxAgeSec) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const secure = (req.socket && req.socket.encrypted) || forwardedProto === 'https' ? '; Secure' : '';
  return `astra_admin=${encodeURIComponent(token)}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure}`;
}
function legacyAdminCookieClear(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const secure = (req.socket && req.socket.encrypted) || forwardedProto === 'https' ? '; Secure' : '';
  return `astra_admin=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`;
}

function authorizedAdmin(req) {
  const pw = getAdminPassword();
  if (!pw) return false;
  const h = req.headers['x-admin-key'];
  if (typeof h === 'string' && safeEq(h, pw)) return true;
  const hash = adminSessionHashFromRequest(req);
  if (!hash) return false;
  const expiresAt = adminSessions.get(hash) || 0;
  if (expiresAt <= Date.now()) { adminSessions.delete(hash); return false; }
  return true;
}

function joinUpstreamUrl(baseUrl, pathname, search) {
  const b = String(baseUrl || '').trim().replace(/\/+$/, '');
  let p = pathname;
  if (b.endsWith('/v1') && p.startsWith('/v1/')) p = p.slice(3);
  return b + p + (search || '');
}

// 每个源可选的附加请求头（例如 GrexLabs 等 Cloudflare 站点要求 Origin/Referer）。
const FORBIDDEN_SOURCE_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'cookie', 'authorization']);
function cleanSourceHeaders(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [rawKey, rawVal] of Object.entries(obj)) {
    if (typeof rawVal !== 'string') continue;
    const key = rawKey.trim().toLowerCase();
    const val = rawVal.trim();
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(key)) continue;
    if (FORBIDDEN_SOURCE_HEADERS.has(key) || !val || /[\r\n]/.test(val)) continue;
    out[key] = val;
  }
  return out;
}
function sourceHeaders(src) {
  return cleanSourceHeaders(src && src.headers);
}

// ---------------------------------------------------------------- 管理后台 API

function adminState() {
  const now = Date.now();
  return {
    ok: true,
    dataDir: DATA_DIR,
    clientKeys: clientKeys(),
    accounts: accountsSummary(),
    pricing: publicPricing(),
    billing: adminBillingSummary(),
    models: config.models.map((m) => ({
      id: m.id,
      enabled: m.enabled !== false,
      price: modelRateFor(m.id),
      stats: statsOutForModel(m),
      sources: m.sources.map((s) => {
        const st = stGet(s.id);
        return {
          id: s.id,
          name: s.name || '',
          baseUrl: s.baseUrl || '',
          model: s.model || '',
          enabled: s.enabled !== false,
          headers: sourceHeaders(s),
          apiKeyMask: maskKey(s.apiKey),
          hasApiKey: !!s.apiKey,
          state: {
            failures: st.failures || 0,
            cooldownRemainMs: Math.max(0, (st.cooldownUntil || 0) - now),
            lastError: st.lastError || '',
            lastFailAt: st.lastFailAt || 0,
            lastOkAt: st.lastOkAt || 0,
          },
          stats: statsOutForSource(s.id),
        };
      }),
    })),
  };
}

function findModel(id) {
  let key = String(id || '');
  const seen = new Set();
  for (let i = 0; i < 20; i++) {
    const m = config.models.find((x) => x.id === key);
    if (m) return m;
    if (!key || seen.has(key)) return null;
    seen.add(key);
    const next = config.modelAliases && config.modelAliases[key];
    if (!next) return null;
    key = String(next);
  }
  return null;
}

function findSource(modelId, sourceId) {
  const m = findModel(String(modelId || ''));
  if (!m) return null;
  const idx = m.sources.findIndex((s) => s.id === sourceId);
  if (idx < 0) return null;
  return { model: m, source: m.sources[idx], index: idx };
}

const DEEP_TEST_TIMEOUT_MS = Math.max(3000, Math.min(120000, Number(process.env.DEEP_TEST_TIMEOUT_MS || 20000) || 20000));
const DEEP_TEST_CONCURRENCY = Math.max(1, Math.min(24, Number(process.env.DEEP_TEST_CONCURRENCY || 10) || 10));

function deepTestBrief(text, maxLen = 180) {
  let msg = String(text || '').replace(/\s+/g, ' ').trim();
  try {
    const j = JSON.parse(text);
    const e = j && (j.error || j);
    if (e && typeof e === 'object') msg = String(e.message || e.code || e.detail || e.type || msg);
    else if (typeof e === 'string') msg = e;
  } catch {}
  return msg.slice(0, maxLen);
}

function classifyDeepTestError(status, text) {
  const lower = String(text || '').toLowerCase();
  if (/tls_fingerprint|官方交互式|官方客户端|客户端使用|official.*client|client_not_allowed|client_restricted/.test(lower)) return 'client_restricted';
  if (/region|地区/.test(lower)) return 'region_restricted';
  if (status === 401 || status === 403) return 'auth';
  if (status === 402 || /insufficient (credits|balance|quota)|quota|credit|余额|额度/.test(lower)) return 'quota';
  if (status === 429) return 'rate_limit';
  if (status === 404 || /model_not_found|model.*not (found|supported|exist|available)|does not exist|no available channel|no such model|not available to this key/.test(lower)) return 'model_unavailable';
  if (status === 405) return 'endpoint_unsupported';
  if (status >= 500) return 'upstream_error';
  if (status === 400) return 'bad_request';
  if (status >= 300) return 'http_' + status;
  return 'unknown';
}

async function deepFetchText(url, opts, timeoutMs) {
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { ac.abort(new Error('timeout')); } catch {} }, timeoutMs);
  try {
    const r = await fetch(url, { ...opts, signal: ac.signal });
    const text = await r.text();
    return { ok: true, response: r, text };
  } catch (e) {
    if (timedOut || (e && e.name === 'AbortError')) {
      return { ok: false, timedOut: true, error: `超时（${Math.round(timeoutMs / 1000)} 秒无响应）` };
    }
    const cause = e && e.cause;
    return { ok: false, timedOut: false, error: `连接失败: ${String((cause && (cause.code || cause.message)) || (e && e.message) || e).slice(0, 180)}` };
  } finally {
    clearTimeout(timer);
  }
}

function parseDeepChatResponse(contentType, text) {
  const ct = String(contentType || '').toLowerCase();
  if (!ct.includes('text/event-stream')) {
    let j;
    try { j = JSON.parse(text); } catch { return { ok: false, detail: '返回内容不是 JSON：' + deepTestBrief(text, 140) }; }
    if (j && j.error && !Array.isArray(j.choices)) return { ok: false, detail: deepTestBrief(JSON.stringify(j.error)) || '上游返回错误' };
    if (j && Array.isArray(j.choices) && j.choices.length) {
      const ch = j.choices[0] || {};
      const msg = ch.message || {};
      const reply = String(msg.content || msg.reasoning_content || ch.text || '').slice(0, 80);
      return { ok: true, reply };
    }
    return { ok: false, detail: '返回中没有 choices：' + deepTestBrief(text, 140) };
  }
  let saw = false, err = '', reply = '';
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const d = t.slice(5).trim();
    if (!d) continue;
    if (d === '[DONE]') { saw = true; continue; }
    try {
      const j = JSON.parse(d);
      if (j.error && !j.choices) { err = deepTestBrief(JSON.stringify(j.error)); continue; }
      const ch = j.choices && j.choices[0];
      if (ch) {
        saw = true;
        const delta = ch.delta || ch.message || {};
        if (reply.length < 80 && (delta.content || delta.reasoning_content)) reply += String(delta.content || delta.reasoning_content);
      }
    } catch {}
  }
  if (saw) return { ok: true, reply: reply.slice(0, 80) };
  return { ok: false, detail: err || '流式返回为空' };
}

function parseDeepResponsesResponse(contentType, text) {
  const ct = String(contentType || '').toLowerCase();
  if (!ct.includes('text/event-stream')) {
    let j;
    try { j = JSON.parse(text); } catch { return { ok: false, detail: '返回内容不是 JSON：' + deepTestBrief(text, 140) }; }
    if (j && j.error) return { ok: false, detail: deepTestBrief(JSON.stringify(j.error)) || '上游返回错误' };
    if (j && (j.output || j.output_text || j.id || j.status === 'completed')) {
      let reply = String(j.output_text || '');
      if (!reply && Array.isArray(j.output)) {
        for (const item of j.output) for (const part of (item && item.content) || []) {
          if (part && typeof part.text === 'string') reply += part.text;
        }
      }
      return { ok: true, reply: reply.slice(0, 80) };
    }
    return { ok: false, detail: '返回中没有 Responses 输出：' + deepTestBrief(text, 140) };
  }
  let saw = false, failed = '', reply = '';
  for (const block of String(text || '').split(/\r?\n\r?\n/)) {
    let evName = '';
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) evName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    const d = dataLines.join('\n');
    if (!d || d === '[DONE]') continue;
    let j;
    try { j = JSON.parse(d); } catch { continue; }
    const type = String(j.type || evName || '');
    if (type === 'response.output_text.delta' && typeof j.delta === 'string' && reply.length < 80) reply += j.delta;
    if (type === 'response.completed' || type === 'response.incomplete') saw = true;
    if (type === 'response.failed' || type === 'error') {
      failed = deepTestBrief((j.error && (j.error.message || j.error.code)) || (j.response && j.response.error && j.response.error.message) || j.message || JSON.stringify(j));
    }
  }
  if (failed) return { ok: false, detail: failed };
  if (saw || reply) return { ok: true, reply: reply.slice(0, 80) };
  return { ok: false, detail: 'Responses 流未返回完成事件' };
}

async function testSourceDeep(model, src) {
  const t0 = Date.now();
  const target = src.model || model.id;
  const srcHeaders = sourceHeaders(src);
  const chatUrl = joinUpstreamUrl(src.baseUrl, '/v1/chat/completions', '');
  const baseHeaders = { 'content-type': 'application/json', accept: 'application/json', ...srcHeaders };
  if (src.apiKey) baseHeaders.authorization = `Bearer ${src.apiKey}`;
  const chatPayload = { model: target, messages: [{ role: 'user', content: '只回复 OK' }], stream: false };

  let res = await deepFetchText(chatUrl, { method: 'POST', headers: baseHeaders, body: JSON.stringify(chatPayload) }, DEEP_TEST_TIMEOUT_MS);
  if (!res.ok) {
    return { ok: false, status: 0, ms: Date.now() - t0, protocol: 'chat', category: res.timedOut ? 'timeout' : 'network', detail: res.error };
  }
  let r = res.response;
  let text = res.text;

  // 部分模型要求 max_completion_tokens；部分计费限额/余额报错在显式限制 max_tokens 后可用。
  if (r.status === 400 && /max_tokens/i.test(text) && /max_completion_tokens/i.test(text)) {
    const p2 = { ...chatPayload, max_completion_tokens: 64 };
    res = await deepFetchText(chatUrl, { method: 'POST', headers: baseHeaders, body: JSON.stringify(p2) }, DEEP_TEST_TIMEOUT_MS);
    if (!res.ok) return { ok: false, status: 0, ms: Date.now() - t0, protocol: 'chat', category: res.timedOut ? 'timeout' : 'network', detail: res.error };
    r = res.response; text = res.text;
  }
  if ([400, 402, 429].includes(r.status) && /max_tokens|credit|quota|额度|余额/i.test(text) && !/provider capacity is exhausted/i.test(text)) {
    const p2 = { ...chatPayload, max_tokens: 64 };
    res = await deepFetchText(chatUrl, { method: 'POST', headers: baseHeaders, body: JSON.stringify(p2) }, DEEP_TEST_TIMEOUT_MS);
    if (!res.ok) return { ok: false, status: 0, ms: Date.now() - t0, protocol: 'chat', category: res.timedOut ? 'timeout' : 'network', detail: res.error };
    r = res.response; text = res.text;
  }

  if (r.status >= 200 && r.status < 300) {
    const parsed = parseDeepChatResponse(r.headers.get('content-type'), text);
    if (parsed.ok) {
      return {
        ok: true, status: r.status, ms: Date.now() - t0, protocol: 'chat', category: 'ok',
        detail: 'chat/completions 正常' + (parsed.reply ? '：' + parsed.reply : ''),
      };
    }
    return { ok: false, status: r.status, ms: Date.now() - t0, protocol: 'chat', category: 'invalid_response', detail: parsed.detail || '返回异常' };
  }

  const firstCategory = classifyDeepTestError(r.status, text);
  const firstDetail = deepTestBrief(text) || `HTTP ${r.status}`;
  const canTryResponses = [400, 404, 405, 501].includes(r.status)
    || /chat_completions_disabled|endpoint_disabled|not supported|unsupported|only.*responses|responses api/i.test(text);
  if (!canTryResponses) {
    return { ok: false, status: r.status, ms: Date.now() - t0, protocol: 'chat', category: firstCategory, detail: `HTTP ${r.status}: ${firstDetail}` };
  }

  // 该源停用了 chat/completions 或只支持 Responses API：按真实桥接方式用 Codex 身份头 + 流式再试一次。
  const respUrl = joinUpstreamUrl(src.baseUrl, '/v1/responses', '');
  const respHeaders = { 'content-type': 'application/json', accept: 'text/event-stream', ...codexClientHeaders(), ...srcHeaders };
  if (src.apiKey) respHeaders.authorization = `Bearer ${src.apiKey}`;
  const respBody = { model: target, store: false, input: [{ type: 'message', role: 'user', content: '只回复 OK' }], stream: true };
  const rr = await deepFetchText(respUrl, { method: 'POST', headers: respHeaders, body: JSON.stringify(respBody) }, DEEP_TEST_TIMEOUT_MS);
  if (!rr.ok) {
    return { ok: false, status: 0, ms: Date.now() - t0, protocol: 'responses', category: rr.timedOut ? 'timeout' : 'network', detail: rr.error };
  }
  if (rr.response.status >= 200 && rr.response.status < 300) {
    const parsed = parseDeepResponsesResponse(rr.response.headers.get('content-type'), rr.text);
    if (parsed.ok) {
      return {
        ok: true, status: rr.response.status, ms: Date.now() - t0, protocol: 'responses', category: 'ok',
        detail: 'responses 桥接正常' + (parsed.reply ? '：' + parsed.reply : ''),
      };
    }
    return { ok: false, status: rr.response.status, ms: Date.now() - t0, protocol: 'responses', category: 'invalid_response', detail: parsed.detail || '返回异常' };
  }
  const rtext = rr.text;
  const rcat = classifyDeepTestError(rr.response.status, rtext);
  const rdetail = deepTestBrief(rtext) || `HTTP ${rr.response.status}`;
  const category = (firstCategory === 'model_unavailable' && rcat === 'model_unavailable') ? 'model_unavailable' : rcat;
  return { ok: false, status: rr.response.status, ms: Date.now() - t0, protocol: 'responses', category, detail: `HTTP ${rr.response.status}: ${rdetail}` };
}

async function testSource(src) {
  const t0 = Date.now();
  const url = joinUpstreamUrl(src.baseUrl, '/v1/models', '');
  try {
    const headers = sourceHeaders(src);
    if (src.apiKey) headers.authorization = `Bearer ${src.apiKey}`;
    const r = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(15000),
    });
    const raw = await r.text();
    let count = null;
    try {
      const j = JSON.parse(raw);
      if (j && Array.isArray(j.data)) count = j.data.length;
      else if (j && Array.isArray(j.models)) count = j.models.length;
    } catch {}
    if (r.ok) {
      markSuccess(src.id);
      return { ok: true, status: r.status, ms: Date.now() - t0, detail: count != null ? `可用，/models 返回 ${count} 个模型` : '可用' };
    }
    return { ok: false, status: r.status, ms: Date.now() - t0, detail: `HTTP ${r.status}: ${raw.replace(/\s+/g, ' ').slice(0, 180)}` };
  } catch (e) {
    return { ok: false, status: 0, ms: Date.now() - t0, detail: `连接失败: ${String((e && e.message) || e).slice(0, 200)}` };
  }
}

async function handleAdminApi(req, res, u) {
  if (req.method === 'POST' && u.pathname === '/admin/api/login') {
    const body = await readJsonBody(req);
    if (!body || typeof body.password !== 'string') return sendJson(res, 400, { error: { message: '缺少 password' } });
    if (!safeEq(body.password.trim(), getAdminPassword())) return sendJson(res, 401, { error: { message: '密码不正确' } });
    const token = createAdminSession();
    const adminUser = ensureAdminFrontendAccount({ syncPassword: true });
    const setCookies = [adminSessionCookie(req, token, Math.floor(ADMIN_SESSION_TTL_MS / 1000)), legacyAdminCookieClear(req)];
    if (adminUser) {
      adminUser.lastLoginAt = Date.now();
      saveAccountsSoon();
      const exp = Date.now() + SESSION_TTL_MS;
      setCookies.push(sessionCookieHeader(req, signSession(adminUser.id, exp), Math.floor(SESSION_TTL_MS / 1000)));
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'set-cookie': setCookies,
      ...CORS,
    });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (req.method === 'POST' && u.pathname === '/admin/api/logout') {
    const hash = adminSessionHashFromRequest(req);
    if (hash) adminSessions.delete(hash);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'set-cookie': [adminSessionCookie(req, '', 0), legacyAdminCookieClear(req), sessionCookieHeader(req, '', 0)],
      ...CORS,
    });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (!authorizedAdmin(req)) return sendJson(res, 401, { error: { message: '未登录或密码错误' } });

  if (req.method === 'GET' && u.pathname === '/admin/api/state') {
    return sendJson(res, 200, adminState());
  }

  if (req.method === 'GET' && u.pathname === '/admin/api/calls') {
    const uid = u.searchParams.get('userId') || '';
    const uname = u.searchParams.get('username') || '';
    if (uid || uname) {
      const uAcc = uid ? findAccountById(uid) : findAccountByUsername(uname);
      if (!uAcc) return sendJson(res, 404, { error: { message: '账号不存在' } });
      return sendJson(res, 200, adminUserCallsPayload(uAcc, u.searchParams));
    }
    const ipQ = (u.searchParams.get('ip') || '').trim();
    const qQ = (u.searchParams.get('q') || '').trim();
    const stQ = (u.searchParams.get('status') || 'all').trim();
    if (ipQ || qQ || stQ !== 'all') {
      const rows = filterRecentCalls(callLog, { status: stQ, q: qQ, ip: ipQ }).sort((a, b) => b.ts - a.ts);
      const lim = clampInt(u.searchParams.get('limit'), 300, 1, 1000);
      const off = clampInt(u.searchParams.get('offset'), 0, 0, 10000000);
      return sendJson(res, 200, {
        ok: true, total: rows.length, offset: off, limit: lim,
        calls: rows.slice(off, off + lim).map((r) => ({ ...r, ipBlocked: isIpBlocked(r.ip), keyBlocked: isKeyBlocked(r.keyHash), uaLabel: clientLabelFromUa(r.ua) })),
        summary: callSummary(), anomalies: computeAnomalies(), abuse: publicAbuse(),
      });
    }
    return sendJson(res, 200, callsPayload(u.searchParams.get('limit')));
  }

  if (req.method === 'GET' && u.pathname === '/admin/api/anomalies') {
    return sendJson(res, 200, { ok: true, anomalies: computeAnomalies(), abuse: publicAbuse() });
  }

  if (req.method === 'GET' && u.pathname === '/admin/api/accounts') {
    return sendJson(res, 200, adminAccountsPayload());
  }

  if (req.method === 'GET' && u.pathname === '/admin/api/growth') {
    growthStore.expireOrders();
    const recentOrders = growthStore.data.orders.slice(-200).reverse().map((o) => ({ userId: o.userId, outTradeNo: o.outTradeNo, orderNo: o.orderNo || '', amount: o.amount, channel: o.channel, state: o.state, createdAt: o.createdAt, paidAt: o.paidAt || 0 }));
    const accountsWithWallet = accounts.users.map((user) => ({ userId: user.id, username: user.username, wallet: growthStore.summary(user.id).wallet }));
    return sendJson(res, 200, { ok: true, dailyInviteLimit: growthStore.dailyInviteLimit, orders: recentOrders, accounts: accountsWithWallet, blacklist: growthStore.data.blacklist });
  }

  if (req.method === 'GET' && u.pathname === '/admin/api/storage') {
    return sendJson(res, 200, { ok: true, ...storageStatus() });
  }

  if (req.method === 'GET' && u.pathname === '/admin/api/billing') {
    const limit = clampInt(u.searchParams.get('limit'), 100, 1, 1000);
    const rows = filterLedger({ userId: u.searchParams.get('userId') || '', days: Number(u.searchParams.get('days')) || 0 });
    return sendJson(res, 200, {
      ok: true,
      summary: adminBillingSummary(),
      filtered: summarizeLedgerRows(rows),
      total: rows.length,
      records: rows.slice(0, limit),
      pricing: publicPricing(),
    });
  }

  if (req.method !== 'POST') return sendJson(res, 404, { error: { message: 'Not found' } });

  const action = u.pathname.slice('/admin/api/'.length);
  const body = await readJsonBody(req);
  if (body === null) return sendJson(res, 400, { error: { message: '请求体必须是 JSON' } });

  try {
    if (action === 'storage/sync') {
      const r = await syncStateToKv(true);
      return sendJson(res, r.ok ? 200 : 502, { ok: !!r.ok, error: r.error || '', uploaded: r.uploaded || [], storage: r.storage || storageStatus() });
    }

    if (action === 'model/add') {
      const id = String(body.id || '').trim();
      if (!id) return sendJson(res, 400, { error: { message: '模型名不能为空' } });
      if (id.length > 200) return sendJson(res, 400, { error: { message: '模型名太长' } });
      if (findModel(id)) return sendJson(res, 409, { error: { message: `模型 "${id}" 已存在` } });
      config.models.push({ id, enabled: true, sources: [] });
      saveConfig();
      return sendJson(res, 200, adminState());
    }

    if (action === 'model/update') {
      const m = findModel(String(body.id || ''));
      if (!m) return sendJson(res, 404, { error: { message: '模型不存在' } });
      if (typeof body.enabled === 'boolean') m.enabled = body.enabled;
      saveConfig();
      return sendJson(res, 200, adminState());
    }

    if (action === 'model/merge') {
      const fromId = String(body.fromId || '');
      const toId = String(body.toId || '');
      if (!fromId || !toId || fromId === toId) return sendJson(res, 400, { error: { message: '需要 fromId 和 toId，且二者不能相同' } });
      const fi = config.models.findIndex((m) => m.id === fromId);
      const ti = config.models.findIndex((m) => m.id === toId);
      if (fi < 0) return sendJson(res, 404, { error: { message: `模型 "${fromId}" 不存在` } });
      if (ti < 0) return sendJson(res, 404, { error: { message: `模型 "${toId}" 不存在` } });
      const from = config.models[fi];
      const to = config.models[ti];
      const keyOf = (s) => JSON.stringify([String(s.baseUrl || ''), String(s.model || ''), String(s.apiKey || ''), sourceHeaders(s)]);
      const seen = new Set(to.sources.map(keyOf));
      for (const s of from.sources) {
        const k = keyOf(s);
        if (seen.has(k)) { srcState.delete(s.id); srcStats.delete(s.id); }
        else { seen.add(k); to.sources.push(s); }
      }
      config.models.splice(fi, 1);
      if (!config.modelAliases || typeof config.modelAliases !== 'object' || Array.isArray(config.modelAliases)) config.modelAliases = {};
      config.modelAliases[fromId] = toId;
      for (const k of Object.keys(config.modelAliases)) {
        if (config.modelAliases[k] === fromId) config.modelAliases[k] = toId;
      }
      saveConfig();
      saveStatsSoon();
      return sendJson(res, 200, adminState());
    }

    if (action === 'model/delete') {
      const id = String(body.id || '');
      const i = config.models.findIndex((m) => m.id === id);
      if (i < 0) return sendJson(res, 404, { error: { message: '模型不存在' } });
      for (const s of config.models[i].sources) { srcState.delete(s.id); srcStats.delete(s.id); }
      config.models.splice(i, 1);
      saveConfig();
      saveStatsSoon();
      return sendJson(res, 200, adminState());
    }

    if (action === 'source/add') {
      const m = findModel(String(body.modelId || ''));
      if (!m) return sendJson(res, 404, { error: { message: '模型不存在' } });
      const baseUrl = String(body.baseUrl || '').trim().replace(/\/+$/, '');
      if (!/^https?:\/\//i.test(baseUrl)) return sendJson(res, 400, { error: { message: 'Base URL 必须以 http:// 或 https:// 开头' } });
      if (body.headers !== undefined && body.headers !== null && (typeof body.headers !== 'object' || Array.isArray(body.headers))) {
        return sendJson(res, 400, { error: { message: 'headers 必须是对象' } });
      }
      const src = {
        id: newId(),
        name: String(body.name || '').trim() || hostLabel(baseUrl),
        baseUrl,
        apiKey: String(body.apiKey || '').trim(),
        model: String(body.model || '').trim(),
        enabled: true,
      };
      const hdrs = cleanSourceHeaders(body.headers);
      if (Object.keys(hdrs).length) src.headers = hdrs;
      m.sources.push(src);
      saveConfig();
      return sendJson(res, 200, adminState());
    }

    if (action === 'source/update') {
      const hit = findSource(body.modelId, body.sourceId);
      if (!hit) return sendJson(res, 404, { error: { message: '源不存在' } });
      const s = hit.source;
      let changed = false;
      if (typeof body.name === 'string') { s.name = body.name.trim() || hostLabel(s.baseUrl); changed = true; }
      if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) {
        const b = body.baseUrl.trim().replace(/\/+$/, '');
        if (!/^https?:\/\//i.test(b)) return sendJson(res, 400, { error: { message: 'Base URL 必须以 http:// 或 https:// 开头' } });
        s.baseUrl = b; changed = true;
      }
      if (typeof body.apiKey === 'string' && body.apiKey.trim() !== '') { s.apiKey = body.apiKey.trim(); changed = true; }
      if (typeof body.model === 'string') { s.model = body.model.trim(); changed = true; }
      if (body.headers !== undefined) {
        if (body.headers !== null && (typeof body.headers !== 'object' || Array.isArray(body.headers))) {
          return sendJson(res, 400, { error: { message: 'headers 必须是对象' } });
        }
        const hdrs = cleanSourceHeaders(body.headers);
        if (Object.keys(hdrs).length) s.headers = hdrs; else delete s.headers;
        changed = true;
      }
      if (typeof body.enabled === 'boolean') s.enabled = body.enabled;
      if (changed) srcState.delete(s.id);
      saveConfig();
      return sendJson(res, 200, adminState());
    }

    if (action === 'source/delete') {
      const hit = findSource(body.modelId, body.sourceId);
      if (!hit) return sendJson(res, 404, { error: { message: '源不存在' } });
      hit.model.sources.splice(hit.index, 1);
      srcState.delete(body.sourceId);
      srcStats.delete(body.sourceId);
      saveConfig();
      saveStatsSoon();
      return sendJson(res, 200, adminState());
    }

    if (action === 'source/move') {
      const hit = findSource(body.modelId, body.sourceId);
      if (!hit) return sendJson(res, 404, { error: { message: '源不存在' } });
      const dir = body.dir === 'up' ? -1 : body.dir === 'down' ? 1 : 0;
      const j = hit.index + dir;
      if (dir && j >= 0 && j < hit.model.sources.length) {
        const arr = hit.model.sources;
        [arr[hit.index], arr[j]] = [arr[j], arr[hit.index]];
        saveConfig();
      }
      return sendJson(res, 200, adminState());
    }

    if (action === 'source/test') {
      const hit = findSource(body.modelId, body.sourceId);
      if (!hit) return sendJson(res, 404, { error: { message: '源不存在' } });
      const r = await testSource(hit.source);
      return sendJson(res, 200, { ok: r.ok, status: r.status, ms: r.ms, detail: r.detail, state: adminState() });
    }

    if (action === 'source/test-all') {
      const targets = [];
      for (const m of config.models || []) {
        for (const s of m.sources || []) {
          if (s.enabled !== false) targets.push({ modelId: m.id, source: s });
        }
      }
      const results = new Array(targets.length);
      let cursor = 0;
      let passed = 0;
      let failed = 0;
      const workers = Array.from({ length: Math.min(8, targets.length) }, async () => {
        while (cursor < targets.length) {
          const i = cursor++;
          const t = targets[i];
          const r = await testSource(t.source);
          if (r.ok) passed++; else failed++;
          results[i] = {
            modelId: t.modelId,
            sourceId: t.source.id,
            sourceName: t.source.name || t.source.id,
            ok: !!r.ok,
            status: r.status,
            ms: r.ms,
            detail: r.detail,
          };
        }
      });
      await Promise.all(workers);
      return sendJson(res, 200, { ok: true, total: targets.length, passed, failed, results, state: adminState() });
    }

    if (action === 'source/test-all-deep') {
      const targets = [];
      for (const m of config.models || []) {
        for (const s of m.sources || []) {
          if (s.enabled !== false) targets.push({ model: m, source: s });
        }
      }
      const started = Date.now();
      const results = new Array(targets.length);
      let cursor = 0;
      let passed = 0;
      let failed = 0;
      const workers = Array.from({ length: Math.min(DEEP_TEST_CONCURRENCY, targets.length) }, async () => {
        while (cursor < targets.length) {
          const i = cursor++;
          const t = targets[i];
          const r = await testSourceDeep(t.model, t.source);
          if (r.ok) passed++; else failed++;
          results[i] = {
            modelId: t.model.id,
            sourceId: t.source.id,
            sourceName: t.source.name || t.source.id,
            targetModel: t.source.model || t.model.id,
            ok: !!r.ok,
            status: r.status || 0,
            ms: r.ms || 0,
            protocol: r.protocol || 'chat',
            category: r.category || (r.ok ? 'ok' : 'unknown'),
            detail: r.detail || '',
          };
        }
      });
      await Promise.all(workers);
      const modelIds = new Set(targets.map((t) => t.model.id));
      const usableModelIds = new Set(results.filter((x) => x && x.ok).map((x) => x.modelId));
      return sendJson(res, 200, {
        ok: true,
        deep: true,
        total: targets.length,
        passed,
        failed,
        totalModels: modelIds.size,
        usableModels: usableModelIds.size,
        elapsedMs: Date.now() - started,
        results,
      });
    }

    if (action === 'growth/blacklist/add' || action === 'growth/blacklist/remove') {
      try {
        growthStore.updateBlacklist(String(body.kind || ''), String(body.value || ''), action.endsWith('/remove'));
      } catch (error) { return sendJson(res, 400, { error: { message: String(error.message || '黑名单参数无效') } }); }
      return sendJson(res, 200, { ok: true, blacklist: growthStore.data.blacklist });
    }

    if (action === 'account/create') {
      const username = normalizeUsername(body.username);
      const password = typeof body.password === 'string' ? body.password : '';
      if (!USERNAME_RE.test(username)) return sendJson(res, 400, { error: { message: '用户名需为 2-24 位，支持字母、数字、中文、下划线、短横线和点' } });
      if (password.trim().length < 6 || password.length > 128) return sendJson(res, 400, { error: { message: '密码长度需为 6-128 位' } });
      if (findAccountByUsername(username)) return sendJson(res, 409, { error: { message: '该用户名已被使用' } });
      const user = {
        id: newAccountId('u'), username, usernameLower: username.toLowerCase(),
        passwordHash: hashPassword(password), status: 'active',
        createdAt: Date.now(), lastLoginAt: 0, keys: [],
      };
      accounts.users.push(user);
      saveAccountsNow();
      return sendJson(res, 200, adminAccountsPayload());
    }

    if (action === 'account/settings') {
      if (typeof body.allowRegistration !== 'boolean') return sendJson(res, 400, { error: { message: 'allowRegistration 必须是布尔值' } });
      accounts.allowRegistration = body.allowRegistration;
      saveAccountsNow();
      return sendJson(res, 200, adminAccountsPayload());
    }

    if (action === 'account/status') {
      const user = findAccountById(String(body.userId || '').trim());
      if (!user) return sendJson(res, 404, { error: { message: '账号不存在' } });
      if (!['active', 'disabled', 'pending'].includes(body.status)) return sendJson(res, 400, { error: { message: 'status 必须是 active、disabled 或 pending' } });
      user.status = body.status;
      saveAccountsNow();
      return sendJson(res, 200, adminAccountsPayload());
    }

    if (action === 'account/delete') {
      const userId = String(body.userId || '').trim();
      const idx = accounts.users.findIndex((u) => u.id === userId);
      if (idx < 0) return sendJson(res, 404, { error: { message: '账号不存在' } });
      const removedUser = accounts.users[idx];
      if (isAdminAccount(removedUser)) return sendJson(res, 400, { error: { message: '管理员账户不可删除' } });
      const priorLedger = [...ledger];
      accounts.users.splice(idx, 1);
      for (let i = ledger.length - 1; i >= 0; i--) if (ledger[i].userId === userId) ledger.splice(i, 1);
      try {
        saveAccountsNow();
        saveLedgerNow();
        growthStore.purgeAccount(userId);
      } catch (error) {
        accounts.users.splice(Math.min(idx, accounts.users.length), 0, removedUser);
        ledger.length = 0;
        for (const entry of priorLedger) ledger.push(entry);
        try { saveAccountsNow(); saveLedgerNow(); }
        catch (rollbackError) { console.error('[astra-relay] account deletion rollback failed:', rollbackError); }
        throw error;
      }
      return sendJson(res, 200, adminAccountsPayload());
    }

    if (action === 'account/key/revoke') {
      const user = findAccountById(String(body.userId || '').trim());
      if (!user) return sendJson(res, 404, { error: { message: '账号不存在' } });
      const keyIdVal = String(body.keyId || '').trim();
      const target = activeAccountKeys(user).find((k) => k.id === keyIdVal);
      if (!target) return sendJson(res, 404, { error: { message: '密钥不存在或已撤销' } });
      target.revokedAt = Date.now();
      saveAccountsNow();
      return sendJson(res, 200, adminAccountsPayload());
    }

    if (action === 'calls/clear') {
      callLog.length = 0;
      callSeq = 0;
      saveCallLogSoon();
      return sendJson(res, 200, callsPayload(300));
    }

    if (action === 'pricing/save') {
      const p = config.pricing || (config.pricing = normalizePricing(null));
      if (body.currency !== undefined) {
        const c = String(body.currency).toUpperCase();
        if (c !== 'CNY' && c !== 'USD' && c !== '¥' && c !== '$') return sendJson(res, 400, { error: { message: 'currency 只支持 CNY（¥）或 USD（$）' } });
        const nextCurrency = (c === 'USD' || c === '$') ? 'USD' : 'CNY';
        if (nextCurrency !== 'CNY') {
          const now = Date.now();
          const hasOutstandingCny = growthStore.data.entries.some((entry) => Number(entry.remaining) > 0 && (!Number(entry.expiresAt) || Number(entry.expiresAt) > now));
          if (hasOutstandingCny) return sendJson(res, 409, { error: { message: '当前存在未使用或待到账的 CNY 奖励金，无法切换为 USD。请先用完或等待奖励过期后再切换' } });
        }
        p.currency = nextCurrency;
      }
      for (const k of ['defaultInput', 'defaultOutput', 'defaultPerCall']) {
        if (body[k] === undefined) continue;
        const v = nonNegRate(body[k], -1);
        if (Number.isNaN(v)) return sendJson(res, 400, { error: { message: `${k} 必须是大于等于 0 的数字` } });
        p[k] = v;
      }
      if (body.rates !== undefined) {
        if (!body.rates || typeof body.rates !== 'object' || Array.isArray(body.rates)) {
          return sendJson(res, 400, { error: { message: 'rates 必须是对象' } });
        }
        const nextModels = {};
        for (const [id, r] of Object.entries(body.rates)) {
          if (!id || id.length > 200 || r === null) continue;
          if (typeof r !== 'object') return sendJson(res, 400, { error: { message: `模型 ${id} 的费率格式不正确` } });
          const input = nonNegRate(r.input, NaN), output = nonNegRate(r.output, NaN), perCall = nonNegRate(r.perCall, 0);
          if ([input, output, perCall].some(Number.isNaN)) return sendJson(res, 400, { error: { message: `模型 ${id} 的费率必须是大于等于 0 的数字` } });
          nextModels[id] = { input, output, perCall };
        }
        p.models = nextModels;
      }
      saveConfig();
      return sendJson(res, 200, adminState());
    }

    if (action === 'account/usage/reset') {
      const user = findAccountById(String(body.userId || ''));
      if (!user) return sendJson(res, 404, { error: { message: '账号不存在' } });
      user.usage = normalizeUserUsage(null);
      for (let i = ledger.length - 1; i >= 0; i--) if (ledger[i].userId === user.id) ledger.splice(i, 1);
      saveAccountsNow();
      saveLedgerNow();
      return sendJson(res, 200, adminAccountsPayload());
    }

    if (action === 'abuse/settings') {
      const s = abuse.settings;
      if (typeof body.enabled === 'boolean') s.enabled = body.enabled;
      const fields = ['perKeyRpm', 'perIpRpm', 'maxConcurrentPerKey', 'maxConcurrentPerIp'];
      for (const k of fields) {
        if (body[k] === undefined || body[k] === null || body[k] === '') continue;
        const n = Number(body[k]);
        if (!Number.isFinite(n) || n < 0) return sendJson(res, 400, { error: { message: `${k} 必须是大于等于 0 的数字` } });
        s[k] = Math.min(k.startsWith('max') ? 10000 : 100000, Math.round(n));
      }
      saveAbuse();
      return sendJson(res, 200, callsPayload(300));
    }

    if (action === 'abuse/block-ip') {
      const ip = String(body.ip || '').trim().replace(/^::ffff:/, '').slice(0, 64);
      if (!ip || /\s/.test(ip)) return sendJson(res, 400, { error: { message: 'IP 格式不正确' } });
      const exist = abuse.blockedIps.find((x) => x.ip === ip);
      if (exist) {
        if (typeof body.note === 'string') exist.note = body.note.slice(0, 120);
      } else {
        abuse.blockedIps.push({ ip, note: String(body.note || '').slice(0, 120), createdAt: Date.now() });
        if (abuse.blockedIps.length > 1000) abuse.blockedIps.splice(0, abuse.blockedIps.length - 1000);
      }
      saveAbuse();
      return sendJson(res, 200, callsPayload(300));
    }

    if (action === 'abuse/unblock-ip') {
      const ip = String(body.ip || '').trim().replace(/^::ffff:/, '');
      abuse.blockedIps = abuse.blockedIps.filter((x) => x.ip !== ip);
      saveAbuse();
      return sendJson(res, 200, callsPayload(300));
    }

    if (action === 'abuse/block-key') {
      const rawKey = typeof body.key === 'string' ? body.key.trim() : '';
      let hash = '';
      let mask = '';
      if (rawKey) {
        hash = keyId(rawKey);
        mask = maskKey(rawKey);
      } else {
        hash = String(body.keyHash || '').trim().toLowerCase();
        mask = String(body.keyMask || body.mask || '').trim().slice(0, 80);
      }
      if (!/^[0-9a-f]{8,64}$/.test(hash)) return sendJson(res, 400, { error: { message: '缺少有效的 Key 指纹' } });
      if (!abuse.blockedKeys.some((x) => x.hash === hash)) {
        abuse.blockedKeys.push({
          id: newId(),
          hash,
          mask: mask || ('hash:' + hash.slice(0, 8)),
          note: String(body.note || '').slice(0, 120),
          createdAt: Date.now(),
        });
        if (abuse.blockedKeys.length > 1000) abuse.blockedKeys.splice(0, abuse.blockedKeys.length - 1000);
      }
      saveAbuse();
      return sendJson(res, 200, callsPayload(300));
    }

    if (action === 'abuse/unblock-key') {
      const id = String(body.id || '').trim();
      const kh = String(body.keyHash || body.hash || '').trim().toLowerCase();
      abuse.blockedKeys = abuse.blockedKeys.filter((x) => !(id && x.id === id) && !(kh && x.hash === kh));
      saveAbuse();
      return sendJson(res, 200, callsPayload(300));
    }

    if (action === 'anomalies/dismiss') {
      const fp = String(body.fp || '').trim().slice(0, 160);
      if (!fp) return sendJson(res, 400, { error: { message: '缺少 fp' } });
      abuse.dismissed = (abuse.dismissed || []).filter((d) => d.fp !== fp);
      abuse.dismissed.push({ fp, lastTs: Number(body.lastTs) || Date.now(), ts: Date.now() });
      if (abuse.dismissed.length > 500) abuse.dismissed.splice(0, abuse.dismissed.length - 500);
      saveAbuse();
      return sendJson(res, 200, { ok: true, anomalies: computeAnomalies() });
    }

    if (action === 'anomalies/restore') {
      abuse.dismissed = [];
      saveAbuse();
      return sendJson(res, 200, { ok: true, anomalies: computeAnomalies() });
    }

    return sendJson(res, 404, { error: { message: 'Not found' } });
  } catch (e) {
    console.error('[astra-relay] admin api error:', e);
    return sendJson(res, 500, { error: { message: String((e && e.message) || e) } });
  }
}

// ---------------------------------------------------------------- 用户账号 API（注册 / 登录 / 我的密钥）

async function handleAccountApi(req, res, u) {
  const p = u.pathname;

  if (req.method === 'GET' && p === '/account/api/pricing') {
    return sendJson(res, 200, { ok: true, pricing: publicPricing() });
  }

  if (req.method === 'GET' && p === '/account/api/me') {
    let user = currentAccount(req);
    let ssoCookie = '';
    let ssoBlocked = '';
    // 统一账号 AICLAW ID 自动登录：本站没有 astra_session 但带着有效的父域 aiclaw_sso Cookie 时，
    // 按 SSO uid 找到/创建本站账号并下发 astra_session，实现「统一账号登录一次，各站自动识别」。
    if (!user && SSO_ENABLED) {
      const sso = verifySsoCookie(req);
      if (sso) {
        try {
          const linked = ssoProvisionAccount(sso, req);
          if (linked.status === 'active') {
            linked.lastLoginAt = Date.now();
            saveAccountsSoon();
            const exp = Date.now() + SESSION_TTL_MS;
            ssoCookie = sessionCookieHeader(req, signSession(linked.id, exp), Math.floor(SESSION_TTL_MS / 1000));
            user = linked;
          } else {
            ssoBlocked = linked.status === 'pending' ? '账号正在等待管理员审核，请审核通过后再登录' : '账号已被停用，请联系管理员';
          }
        } catch (error) {
          console.warn('[astra-relay] sso login failed:', String((error && error.message) || error));
        }
      }
    }
    if (!user) return sendJson(res, 401, { error: { message: ssoBlocked || '未登录' }, allowRegistration: registrationOpen() });
    const ssoCookies = [];
    if (ssoCookie) {
      ssoCookies.push(ssoCookie);
      if (getCookieValue(req, INVITE_REF_COOKIE)) ssoCookies.push(inviteRefClearCookieHeader(req));
    }
    return sendJson(res, 200, { ok: true, user: publicAccount(user), usage: accountUsage(user), pricing: publicPricing(), allowRegistration: registrationOpen() }, ssoCookies.length ? { 'set-cookie': ssoCookies.length === 1 ? ssoCookies[0] : ssoCookies } : undefined);
  }

  if (req.method === 'GET' && p === '/account/api/growth') {
    const user = currentAccount(req);
    if (!user) return sendJson(res, 401, { error: { message: '请先登录' } });
    await reconcileUserMpayOrders(user.id);
    const base = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
    const summary = growthStore.summary(user.id);
    const origin = base || `https://${String(req.headers.host || '').replace(/[^A-Za-z0-9.:[\]-]/g, '')}`;
    summary.invite.link = `${origin}/?ref=${encodeURIComponent(summary.invite.code)}`;
    let rechargeDisabledReason = '';
    if ((config.pricing && config.pricing.currency) !== 'CNY') rechargeDisabledReason = '当前 API 费率币种为 USD，CNY 钱包充值暂不可用。请联系管理员切换为 CNY。';
    else if (!mpayEnv.merchantKey || !mpayEnv.merchantSecret || !String(process.env.PUBLIC_BASE_URL || '').trim()) rechargeDisabledReason = '充值服务尚未配置，请联系管理员。';
    else {
      try { createMpayNotifyUrl(String(process.env.PUBLIC_BASE_URL || '').trim()); }
      catch { rechargeDisabledReason = '充值服务配置无效，请联系管理员。'; }
    }
    return sendJson(res, 200, {
      ok: true, ...summary, rechargeEnabled: !rechargeDisabledReason, rechargeDisabledReason,
      policy: {
        notice: '奖励金不可提现，仅可抵扣 API 调用费用。注册奖励分三期到账，每期到账后 14 天过期。被邀请人充值后，邀请人获得首充 15%、后续充值 8% 返利，确认支付 7 天后到账并于 14 天后过期。',
        message: `同 IP 或设备仅限一次奖励。邀请奖励在受邀用户完成首次成功调用后发放，每日最多 ${growthStore.dailyInviteLimit} 位。异常注册、一次性邮箱和黑名单会被拦截。`,
      },
    });
  }

  if (req.method === 'GET' && p === '/account/api/recharge/status') {
    const user = currentAccount(req);
    if (!user) return sendJson(res, 401, { error: { message: '请先登录' } });
    growthStore.expireOrders();
    const outTradeNo = String(u.searchParams.get('outTradeNo') || '').trim();
    const order = growthStore.data.orders.find((x) => x.outTradeNo === outTradeNo && x.userId === user.id);
    if (!order) return sendJson(res, 404, { error: { message: '充值订单不存在' } });
    if (order.state === 'pending' || order.state === 'expired') await reconcileMpayOrder(order);
    return sendJson(res, 200, { ok: true, order: { outTradeNo: order.outTradeNo, orderNo: order.orderNo || '', amount: order.amount, channel: order.channel, state: order.state, createdAt: order.createdAt, paidAt: order.paidAt || 0 } });
  }

  if (req.method === 'GET' && p === '/account/api/billing') {
    const user = currentAccount(req);
    if (!user) return sendJson(res, 401, { error: { message: '请先登录' } });
    const daysRaw = u.searchParams.get('days');
    const days = daysRaw === null || daysRaw === '' ? 30 : Math.max(0, Math.min(3650, Number(daysRaw) || 0));
    const model = (u.searchParams.get('model') || '').slice(0, 200);
    const rows = filterLedger({ userId: user.id, days, model });
    if (u.searchParams.get('format') === 'csv') {
      const head = ['时间', '计费模型', '请求模型', '密钥掩码', '输入Token', '输出Token', '总Token', '输入单价(每百万Token)', '输出单价(每百万Token)', '按次费用', '模型费用', '钱包抵扣', '抵扣后费用', '币种', 'HTTP状态', '耗时(ms)'];
      const escCsv = (v) => { const s = String(v == null ? '' : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
      const lines = [head.map(escCsv).join(',')];
      const curSym = currencySymbol((config.pricing && config.pricing.currency) || 'CNY');
      for (const r of rows.slice(0, 10000)) {
        const t = r.tokens || {};
        lines.push([
          new Date(r.ts + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' '),
          r.model, r.requestedModel, r.keyMask || '', t.input || 0, t.output || 0, t.total || (t.input || 0) + (t.output || 0),
          (r.rates && r.rates.input) || 0, (r.rates && r.rates.output) || 0, (r.rates && r.rates.perCall) || 0,
          Number(r.cost || 0).toFixed(8).replace(/\.?0+$/, '') || '0', Number(r.walletOffset || 0).toFixed(8).replace(/\.?0+$/, '') || '0', Math.max(0, Number(r.cost || 0) - Number(r.walletOffset || 0)).toFixed(8).replace(/\.?0+$/, '') || '0', curSym, r.status, r.ms || 0,
        ].map(escCsv).join(','));
      }
      const csv = '\uFEFF' + lines.join('\r\n');
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="astra-billing.csv"', ...CORS });
      return res.end(csv);
    }
    const limit = clampInt(u.searchParams.get('limit'), 20, 1, 200);
    const offset = clampInt(u.searchParams.get('offset'), 0, 0, 10000000);
    return sendJson(res, 200, {
      ok: true,
      currency: (config.pricing && config.pricing.currency) || 'CNY',
      currencySymbol: currencySymbol((config.pricing && config.pricing.currency) || 'CNY'),
      summary: summarizeLedgerRows(rows),
      records: rows.slice(offset, offset + limit).map((r) => ({
        ts: r.ts, model: r.model, requestedModel: r.requestedModel, keyMask: r.keyMask || '',
        tokens: r.tokens || { input: 0, output: 0, total: 0 }, rates: r.rates || {},
        status: r.status, ms: r.ms || 0, cost: Number(r.cost) || 0, walletOffset: Number(r.walletOffset) || 0,
        currency: r.currency || 'CNY',
      })),
      total: rows.length, offset, limit,
      pricing: publicPricing(),
    });
  }

  if (req.method === 'GET' && p === '/account/api/calls') {
    const user = currentAccount(req);
    if (!user) return sendJson(res, 401, { error: { message: '请先登录' } });
    if (u.searchParams.get('format') === 'csv') {
      const all = Array.isArray(user.recentCalls) ? user.recentCalls : [];
      const daysRaw = u.searchParams.get('days');
      const days = daysRaw === null || daysRaw === '' ? 30 : Math.max(0, Math.min(3650, Number(daysRaw) || 0));
      const rows = filterRecentCalls(all, { days, status: u.searchParams.get('status') || 'all', model: u.searchParams.get('model') || '', ip: u.searchParams.get('ip') || '' }).sort((a, b) => b.ts - a.ts);
      const head = ['时间', '客户端', 'IP地址', '模型', '路径', '输入Token', '输出Token', '总Token', 'HTTP状态', '耗时(ms)', '费用', '密钥掩码', '备注'];
      const escCsv = (v) => { const t = String(v == null ? '' : v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
      const lines = [head.map(escCsv).join(',')];
      for (const r of rows.slice(0, 1000)) {
        const t = r.tokens || {};
        lines.push([
          new Date(r.ts + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' '),
          clientLabelFromUa(r.ua), r.ip || '', r.resolvedModel || r.model || '', r.path || '',
          t.input || 0, t.output || 0, t.total || 0, r.status, r.ms || 0,
          (Number(r.cost) || 0).toFixed(8).replace(/\.?0+$/, '') || '0', r.keyMask || '', publicCallErrorText(r) || (r.blocked ? '已拦截' : ''),
        ].map(escCsv).join(','));
      }
      const csv = '\uFEFF' + lines.join('\r\n');
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="astra-calls.csv"', ...CORS });
      return res.end(csv);
    }
    return sendJson(res, 200, userCallsPayload(user, u.searchParams, req));
  }

  if (req.method !== 'POST') return sendJson(res, 404, { error: { message: 'Not found' } });
  const ct = String(req.headers['content-type'] || '');
  if (!/^application\/json\b/i.test(ct)) return sendJson(res, 415, { error: { message: 'Content-Type 必须为 application/json' } });
  const body = await readJsonBody(req);
  if (body === null) return sendJson(res, 400, { error: { message: '请求体必须是 JSON' } });

  const action = p.slice('/account/api/'.length);
  const ip = getClientIp(req);

  if (action === 'verification/email/send') return sendEmailVerification(req, res, body);
  if (action === 'verification/email/confirm') {
    const result = confirmEmailVerification(req, body.email, body.code);
    if (!result.ok) return sendJson(res, 400, { error: { message: result.message } });
    return sendJson(res, 200, { ok: true, message: '邮箱验证成功，可继续提交注册申请' }, { 'set-cookie': emailRegistrationCookie(req, result.token, Math.floor(EMAIL_REGISTRATION_TTL_MS / 1000)) });
  }
  if (action === 'email/send') return sendAccountEmailVerification(req, res, body);
  if (action === 'email/confirm') {
    const user = currentAccount(req);
    if (!user) return sendJson(res, 401, { error: { message: '请先登录' } });
    const result = confirmAccountEmailVerification(req, user, body.email, body.code);
    if (!result.ok) return sendJson(res, 400, { error: { message: result.message } });
    try {
      const identities = user.growthIdentityHashes || requestGrowthIdentities(req);
      let accountChanged = false;
      // 通过 AICLAW ID 首次自动建号的账号，在完成邮箱验证后补发与普通注册一致的新用户奖励。
      if (user.ssoUid && !user.growthSignupRewarded) {
        growthStore.grantSignup(user.id, identities);
        user.growthSignupRewarded = true;
        accountChanged = true;
      }
      if (growthStore.data.accounts[user.id]?.firstCallPending) growthStore.markFirstSuccessfulCall(user.id, identities);
      if (accountChanged) saveAccountsNow();
    } catch (error) {
      console.error('[astra-relay] 邮箱验证后结算新用户奖励失败:', String((error && error.message) || error).slice(0, 160));
    }
    const message = result.previousEmail && result.previousEmail !== result.email
      ? '邮箱已更换并验证成功'
      : (result.previousEmail === result.email ? '邮箱验证成功' : '邮箱已绑定并验证成功');
    return sendJson(res, 200, { ok: true, message, user: publicAccount(user), usage: accountUsage(user), pricing: publicPricing() });
  }

  if (action === 'register') {
    if (!registrationOpen()) return sendJson(res, 403, { error: { message: '当前暂未开放注册，请联系管理员' } });
    if (registerRateLimited(ip)) return sendJson(res, 429, { error: { message: '注册过于频繁，请稍后再试' } });
    const username = normalizeUsername(body.username);
    const password = typeof body.password === 'string' ? body.password : '';
    const email = normalizeEmail(body.email);
    const verifiedRegistrationKey = verifiedRegistrationEmail(req, email);
    if (!EMAIL_RE.test(email) || email.length > 254) return sendJson(res, 400, { error: { message: '请输入有效邮箱地址' } });
    if (emailIsBlacklisted(email)) return sendJson(res, 400, { error: { message: '该邮箱域名暂不支持注册' } });
    if (!verifiedRegistrationKey) return sendJson(res, 403, { error: { message: '请先完成邮箱验证码验证' } });
    if (!USERNAME_RE.test(username)) return sendJson(res, 400, { error: { message: '用户名需为 2-24 位，支持字母、数字、中文、下划线、短横线和点' } });
    if (growthStore.isBlacklisted({ email, username, ip })) return sendJson(res, 403, { error: { message: '注册信息命中平台黑名单，暂无法注册' } });
    if (password.trim().length < 6 || password.length > 128) return sendJson(res, 400, { error: { message: '密码长度需为 6-128 位' } });
    if (findAccountByUsername(username)) return sendJson(res, 409, { error: { message: '该用户名已被使用' } });
    if (emailAlreadyRegistered(email)) return sendJson(res, 409, { error: { message: '该邮箱已关联其他账号' } });
    const deviceId = String(body.deviceId || req.headers['x-device-id'] || '').trim();
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(deviceId)) return sendJson(res, 400, { error: { message: '设备标识无效，请刷新页面后重试' } });
    const identities = { ipHash: growthStore.hashIdentity(ip), deviceHash: growthStore.hashIdentity(deviceId) };
    const user = {
      id: newAccountId('u'), username, usernameLower: username.toLowerCase(),
      passwordHash: hashPassword(password), status: 'pending',
      email, emailVerifiedAt: Date.now(), growthIdentityHashes: identities,
      createdAt: Date.now(), lastLoginAt: 0, keys: [],
    };
    const inviteCode = String(body.inviteCode || getCookieValue(req, INVITE_REF_COOKIE) || new URL(req.url, 'http://local').searchParams.get('ref') || '').trim();
    accounts.users.push(user);
    try {
      if (inviteCode) growthStore.linkInvitee(user.id, inviteCode);
      growthStore.grantSignup(user.id, identities);
      saveAccountsNow();
    } catch (error) {
      const index = accounts.users.indexOf(user);
      if (index >= 0) accounts.users.splice(index, 1);
      try { growthStore.rollbackNewAccount(user.id); }
      catch (rollbackError) { console.error('[astra-relay] 回滚注册奖励数据失败:', String((rollbackError && rollbackError.message) || rollbackError).slice(0, 160)); }
      throw error;
    }
    emailRegistrationTokens.delete(verifiedRegistrationKey);
    return sendJson(res, 200, {
      ok: true,
      pending: true,
      user: { username: user.username, status: 'pending' },
      allowRegistration: registrationOpen(),
      message: '注册申请已提交，请等待管理员审核通过后登录',
    }, { 'set-cookie': [emailRegistrationCookie(req, '', 0), inviteRefClearCookieHeader(req)] });
  }

  if (action === 'recharge') {
    const user = currentAccount(req);
    if (!user) return sendJson(res, 401, { error: { message: '请先登录' } });
    if (!user.emailVerifiedAt) return sendJson(res, 403, { error: { message: '请先验证邮箱后再充值' } });
    if ((config.pricing && config.pricing.currency) !== 'CNY') return sendJson(res, 400, { error: { message: '当前 API 费率币种为 USD，CNY 钱包充值暂不可用。请将费率币种切换为 CNY' } });
    const amountText = String(body.amount ?? '').trim();
    const amountNumber = Number(amountText);
    if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(amountText) || !Number.isFinite(amountNumber) || amountNumber < 0.01 || amountNumber > 1000000) return sendJson(res, 400, { error: { message: '充值金额需为 ¥0.01 至 ¥1,000,000.00，最多两位小数' } });
    const channel = Number(body.channel);
    if (![1, 2].includes(channel)) return sendJson(res, 400, { error: { message: '请选择微信或支付宝' } });
    growthStore.expireOrders();
    const amount = amountNumber.toFixed(2);
    const slotKey = `${channel}:${amount}`;
    const existingSlot = growthStore.data.orders.find((o) => o.state === 'pending' && Number(o.channel) === channel && String(o.amount) === amount);
    if (existingSlot) {
      if (existingSlot.userId !== user.id) return sendJson(res, 409, { error: { message: '该支付渠道和金额已有待支付订单。请使用其他金额，或等待该订单完成/过期。' } });
      return sendJson(res, 200, { ok: true, paymentUrl: existingSlot.paymentUrl, orderNo: existingSlot.orderNo || '', outTradeNo: existingSlot.outTradeNo, amount, channel, expiresAt: existingSlot.expiresAt || 0, reused: true });
    }
    if (activeMpayOrderSlots.has(slotKey)) return sendJson(res, 409, { error: { message: '相同渠道和金额的充值订单正在创建，请稍后重试或更改金额' } });
    const todayStart = Date.now() - 24 * 60 * 60 * 1000;
    const pending = growthStore.data.orders.filter((o) => o.userId === user.id && o.state === 'pending' && o.createdAt > todayStart);
    if (pending.length >= 3) return sendJson(res, 429, { error: { message: '待支付订单较多，请先完成或等待订单过期' } });
    const publicBaseUrl = String(process.env.PUBLIC_BASE_URL || '').trim();
    let notifyUrl, client;
    try {
      notifyUrl = createMpayNotifyUrl(publicBaseUrl);
      client = createMpayClient(mpayEnv);
    } catch (error) { return sendJson(res, 503, { error: { message: String(error.message || error) } }); }
    activeMpayOrderSlots.set(slotKey, user.id);
    try {
    const outTradeNo = `as_${user.id.slice(-16)}_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
    const returnUrl = new URL(`/?pay=${encodeURIComponent(outTradeNo)}`, publicBaseUrl).href;
    let providerOrder;
    try {
      providerOrder = await client.createOrder({ outTradeNo, amount, channel, notifyUrl, attach: user.id, returnUrl, expiresIn: 600 });
    } catch (error) {
      console.error('[astra-relay] mPay create order failed:', String(error.message || error).slice(0, 200));
      return sendJson(res, 502, { error: { message: `创建支付订单失败：${String(error.message || '支付服务暂不可用').slice(0, 160)}` } });
    }
    let payUrl = '';
    try {
      const providerBase = new URL(mpayEnv.baseUrl);
      const candidate = new URL(String(providerOrder.payPath || ''), providerBase);
      const providerOrderNo = String(providerOrder.orderNo || '');
      const expiresAt = Number(providerOrder.expiresAt || 0);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(providerOrderNo) || providerOrder.outTradeNo !== outTradeNo || providerOrder.state !== 'pending' || providerOrder.amount !== amount || Number(providerOrder.channel) !== channel || !Number.isFinite(expiresAt) || expiresAt * 1000 <= Date.now() || candidate.origin !== providerBase.origin || candidate.pathname !== `/pay/${providerOrderNo}` || candidate.search || candidate.hash) throw new Error('mPay 返回的订单信息无效');
      payUrl = candidate.href;
    } catch (error) {
      console.error('[astra-relay] mPay returned invalid order data:', String(error.message || error).slice(0, 160));
      return sendJson(res, 502, { error: { message: '支付服务返回的订单信息无效，请稍后重试' } });
    }
    growthStore.createOrder({ userId: user.id, outTradeNo, orderNo: String(providerOrder.orderNo || ''), amount, channel, paymentUrl: payUrl, expiresAt: Number(providerOrder.expiresAt || 0) * 1000 });
    return sendJson(res, 200, { ok: true, paymentUrl: payUrl, orderNo: providerOrder.orderNo || '', outTradeNo, amount, channel, expiresAt: Number(providerOrder.expiresAt || 0) * 1000 });
    } finally {
      if (activeMpayOrderSlots.get(slotKey) === user.id) activeMpayOrderSlots.delete(slotKey);
    }
  }

  if (action === 'login') {
    const wait = loginThrottleRemaining(ip);
    if (wait) {
      res.writeHead(429, { 'content-type': 'application/json; charset=utf-8', 'retry-after': String(wait), ...CORS });
      return res.end(JSON.stringify({ error: { message: `登录失败次数过多，请 ${wait} 秒后再试` } }));
    }
    const username = normalizeUsername(body.username);
    const password = typeof body.password === 'string' ? body.password : '';
    let user = username ? findAccountByUsername(username) : null;
    let ok = false;
    if (user) ok = verifyPassword(password, user.passwordHash);
    else burnPasswordCheck(password);
    // 管理员账号统一入口：用户名 admin + 管理后台密码（ADMIN_PASSWORD）可直接登录前台。
    const adminPw = getAdminPassword();
    if (!ok && adminPw && username.toLowerCase() === 'admin' && safeEq(password.trim(), adminPw)) {
      const adminUser = ensureAdminFrontendAccount({ syncPassword: true });
      if (adminUser) { user = adminUser; ok = true; }
    }
    if (!user || !ok) {
      noteLoginFailure(ip);
      return sendJson(res, 401, { error: { message: '用户名或密码不正确' } });
    }
    if (user.status === 'pending') return sendJson(res, 403, { error: { message: '账号正在等待管理员审核，请审核通过后再登录' } });
    if (user.status !== 'active') return sendJson(res, 403, { error: { message: '账号已被停用，请联系管理员' } });
    clearLoginFailures(ip);
    user.lastLoginAt = Date.now();
    saveAccountsSoon();
    const exp = Date.now() + SESSION_TTL_MS;
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'set-cookie': sessionCookieHeader(req, signSession(user.id, exp), Math.floor(SESSION_TTL_MS / 1000)),
      ...CORS,
    });
    return res.end(JSON.stringify({ ok: true, user: publicAccount(user), usage: accountUsage(user), pricing: publicPricing(), allowRegistration: registrationOpen() }));
  }

  if (action === 'logout') {
    const logoutUser = currentAccount(req);
    // 统一账号开启了 SSO 时，退出即全站退出：同时清掉父域 aiclaw_sso Cookie。
    const clearCookies = [sessionCookieHeader(req, '', 0)];
    if (SSO_ENABLED) clearCookies.push(ssoClearCookie());
    if (logoutUser && isAdminAccount(logoutUser)) {
      const adminHash = adminSessionHashFromRequest(req);
      if (adminHash) adminSessions.delete(adminHash);
      clearCookies.push(adminSessionCookie(req, '', 0));
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'set-cookie': clearCookies,
      ...CORS,
    });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (action === 'keys/create') {
    const user = currentAccount(req);
    if (!user) return sendJson(res, 401, { error: { message: '请先登录' } });
    if (activeAccountKeys(user).length >= MAX_ACCOUNT_KEYS) {
      return sendJson(res, 400, { error: { message: `单个账号最多保留 ${MAX_ACCOUNT_KEYS} 个有效密钥，请先撤销不用的密钥` } });
    }
    const issued = issueAccountKey(user, String(body.name || '').trim().slice(0, 32));
    saveAccountsNow();
    return sendJson(res, 200, { ok: true, user: publicAccount(user), usage: accountUsage(user), createdKey: createdKeyOut(issued) });
  }

  if (action === 'admin/enter') {
    const user = currentAccount(req);
    if (!user) return sendJson(res, 401, { error: { message: '请先登录' } });
    if (user.status !== 'active') return sendJson(res, 403, { error: { message: '账号已被停用，无法进入管理后台' } });
    if (!isAdminAccount(user)) return sendJson(res, 403, { error: { message: '仅管理员账户可进入管理后台' } });
    const token = createAdminSession();
    return sendJson(res, 200, { ok: true, redirect: '/admin' }, { 'set-cookie': adminSessionCookie(req, token, Math.floor(ADMIN_SESSION_TTL_MS / 1000)) });
  }

  if (action === 'password') {
    const user = currentAccount(req);
    if (!user) return sendJson(res, 401, { error: { message: '请先登录' } });
    const curPw = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    const newPw = typeof body.newPassword === 'string' ? body.newPassword : '';
    if (!verifyPassword(curPw, user.passwordHash)) return sendJson(res, 403, { error: { message: '当前密码不正确' } });
    if (newPw.trim().length < 6 || newPw.length > 128) return sendJson(res, 400, { error: { message: '新密码长度需为 6-128 位' } });
    user.passwordHash = hashPassword(newPw);
    saveAccountsNow();
    return sendJson(res, 200, { ok: true, message: '密码已更新' });
  }

  if (action === 'keys/revoke') {
    const user = currentAccount(req);
    if (!user) return sendJson(res, 401, { error: { message: '请先登录' } });
    const keyIdVal = String(body.id || '').trim();
    const target = activeAccountKeys(user).find((k) => k.id === keyIdVal);
    if (!target) return sendJson(res, 404, { error: { message: '密钥不存在或已撤销' } });
    target.revokedAt = Date.now();
    saveAccountsNow();
    return sendJson(res, 200, { ok: true, user: publicAccount(user), usage: accountUsage(user) });
  }

  return sendJson(res, 404, { error: { message: 'Not found' } });
}

// ---------------------------------------------------------------- 代理 + 故障切换

function pickAttemptOrder(sources) {
  const now = Date.now();
  const ready = [];
  const cooling = [];
  for (const s of sources) {
    const st = srcState.get(s.id);
    if (st && st.cooldownUntil > now) cooling.push({ s, until: st.cooldownUntil });
    else ready.push(s);
  }
  cooling.sort((a, b) => a.until - b.until);
  return [...ready, ...cooling.map((x) => x.s)];
}

// ---------------------------------------------------------------- Responses API 桥接
// 有些站（如星驰）停用了 /v1/chat/completions，只允许 /v1/responses。
// 当 chat/completions 请求被上游以 chat_completions_disabled 拒绝时，自动把同一个请求翻译成
// Responses API 再发一次，并把结果（普通 JSON 或 SSE 流）翻译回 chat.completion / chat.completion.chunk 格式。

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const p of content) {
      if (typeof p === 'string') { parts.push(p); continue; }
      if (!p || typeof p !== 'object') continue;
      if (typeof p.text === 'string') parts.push(p.text);
    }
    return parts.join('');
  }
  if (content == null) return '';
  return String(content);
}

function chatMessagesToResponsesInput(messages) {
  const input = [];
  for (const m of messages || []) {
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || 'user');
    if (role === 'tool' || role === 'function') {
      input.push({ type: 'function_call_output', call_id: String(m.tool_call_id || m.name || ''), output: contentToText(m.content) });
      continue;
    }
    if (role === 'assistant') {
      const text = contentToText(m.content);
      if (text) input.push({ type: 'message', role: 'assistant', content: text });
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          const fn = (tc && tc.function) || {};
          input.push({
            type: 'function_call',
            call_id: String((tc && tc.id) || ''),
            name: String(fn.name || ''),
            arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {}),
          });
        }
      }
      continue;
    }
    const text = contentToText(m.content);
    if (text) input.push({ type: 'message', role: role === 'developer' ? 'developer' : (role === 'system' ? 'system' : 'user'), content: text });
  }
  return input;
}

function chatToResponsesPayload(payload) {
  const out = { model: payload.model, store: false };
  out.input = chatMessagesToResponsesInput(payload.messages);
  if (typeof payload.instructions === 'string' && payload.instructions) out.instructions = payload.instructions;
  const maxOut = payload.max_completion_tokens != null ? payload.max_completion_tokens : payload.max_tokens;
  if (maxOut != null) out.max_output_tokens = maxOut;
  if (payload.temperature != null) out.temperature = payload.temperature;
  if (payload.top_p != null) out.top_p = payload.top_p;
  if (payload.stream != null) out.stream = !!payload.stream;
  if (Array.isArray(payload.tools) && payload.tools.length) {
    const tools = [];
    for (const t of payload.tools) {
      if (t && t.type === 'function' && t.function) {
        const fn = t.function;
        const tool = { type: 'function', name: String(fn.name || ''), parameters: fn.parameters || { type: 'object', properties: {} } };
        if (fn.description) tool.description = String(fn.description);
        tools.push(tool);
      } else if (t && typeof t === 'object' && t.type) {
        tools.push(t);
      }
    }
    if (tools.length) out.tools = tools;
  }
  if (payload.tool_choice != null) {
    if (typeof payload.tool_choice === 'string') out.tool_choice = payload.tool_choice;
    else if (payload.tool_choice && payload.tool_choice.type === 'function' && payload.tool_choice.function) out.tool_choice = { type: 'function', name: payload.tool_choice.function.name };
    else out.tool_choice = payload.tool_choice;
  }
  if (payload.parallel_tool_calls != null) out.parallel_tool_calls = payload.parallel_tool_calls;
  if (typeof payload.user === 'string' && payload.user) out.user = payload.user;
  return out;
}

function mapResponsesUsage(u) {
  if (!u || typeof u !== 'object') return undefined;
  const out = {
    prompt_tokens: Number(u.input_tokens || 0),
    completion_tokens: Number(u.output_tokens || 0),
    total_tokens: Number(u.total_tokens != null ? u.total_tokens : (Number(u.input_tokens || 0) + Number(u.output_tokens || 0))),
  };
  if (u.input_tokens_details && u.input_tokens_details.cached_tokens != null) out.prompt_tokens_details = { cached_tokens: u.input_tokens_details.cached_tokens };
  if (u.output_tokens_details && u.output_tokens_details.reasoning_tokens != null) out.completion_tokens_details = { reasoning_tokens: u.output_tokens_details.reasoning_tokens };
  return out;
}

function responsesJsonToChat(resp, fallbackModel) {
  let text = '';
  let reasoning = '';
  const toolCalls = [];
  const output = Array.isArray(resp.output) ? resp.output : [];
  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const p of item.content) {
        if (p && (p.type === 'output_text' || p.type === 'text') && typeof p.text === 'string') text += p.text;
        else if (p && p.type === 'refusal' && typeof p.refusal === 'string') text += p.refusal;
      }
    } else if (item.type === 'function_call') {
      toolCalls.push({
        id: item.call_id || item.id || ('call_' + toolCalls.length),
        type: 'function',
        function: { name: item.name || '', arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}) },
      });
    } else if (item.type === 'reasoning') {
      const sum = item.summary || item.content;
      if (Array.isArray(sum)) for (const s of sum) { if (s && typeof s.text === 'string') reasoning += s.text; }
    }
  }
  if (!text && typeof resp.output_text === 'string') text = resp.output_text;
  const status = resp.status || '';
  let finish = toolCalls.length ? 'tool_calls' : 'stop';
  if (status === 'incomplete') {
    const reason = resp.incomplete_details && resp.incomplete_details.reason;
    if (reason === 'max_output_tokens' && !toolCalls.length) finish = 'length';
    else if (reason === 'content_filter') finish = 'content_filter';
  }
  const message = { role: 'assistant', content: text || (toolCalls.length ? null : '') };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls;
  const out = {
    id: resp.id || ('chatcmpl-' + Date.now()),
    object: 'chat.completion',
    created: Number(resp.created_at || Math.floor(Date.now() / 1000)),
    model: resp.model || fallbackModel || '',
    choices: [{ index: 0, message, finish_reason: finish }],
  };
  const usage = mapResponsesUsage(resp.usage);
  if (usage) out.usage = usage;
  return out;
}

async function pipeResponsesStreamAsChatSSE(upstreamBody, res, fallbackModel) {
  const decoder = new TextDecoder();
  let buf = '';
  let headersSent = false;
  let id = 'chatcmpl-' + Date.now();
  let model = fallbackModel || '';
  let created = Math.floor(Date.now() / 1000);
  const toolIndexByItem = new Map();
  let toolCount = 0;
  let finishReason = 'stop';
  let usage;
  let streamError = '';

  const ensureHead = () => {
    if (headersSent) return;
    headersSent = true;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no', ...CORS });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    writeChunk({ role: 'assistant', content: '' }, null);
  };
  const writeChunk = (delta, finish, withUsage) => {
    if (res.writableEnded) return;
    const chunk = { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] };
    if (withUsage) chunk.usage = withUsage;
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };
  const handle = (evName, dataStr) => {
    if (!dataStr || dataStr === '[DONE]') return;
    let j;
    try { j = JSON.parse(dataStr); } catch { return; }
    const type = String(j.type || evName || '');
    if (type === 'response.created' || type === 'response.in_progress') {
      const r = j.response || {};
      if (r.id) id = r.id;
      if (r.model) model = r.model;
      if (r.created_at) created = r.created_at;
      ensureHead();
      return;
    }
    if (type === 'error' || type === 'response.failed') {
      const msg = (j.error && (j.error.message || j.error.code)) || (j.response && j.response.error && j.response.error.message) || (j.message) || 'responses stream error';
      if (!headersSent) streamError = String(msg).slice(0, 200);
      return;
    }
    if (!headersSent) ensureHead();
    if (type === 'response.output_text.delta') {
      if (typeof j.delta === 'string' && j.delta) writeChunk({ content: j.delta }, null);
    } else if (type === 'response.reasoning_text.delta' || type === 'response.reasoning_summary_text.delta') {
      if (typeof j.delta === 'string' && j.delta) writeChunk({ reasoning_content: j.delta }, null);
    } else if (type === 'response.output_item.added') {
      const item = j.item || {};
      if (item.type === 'function_call') {
        const idx = toolCount++;
        toolIndexByItem.set(item.id || item.call_id || ('i' + idx), idx);
        writeChunk({ tool_calls: [{ index: idx, id: item.call_id || item.id || ('call_' + idx), type: 'function', function: { name: item.name || '', arguments: '' } }] }, null);
      }
    } else if (type === 'response.function_call_arguments.delta') {
      const idx = toolIndexByItem.has(j.item_id) ? toolIndexByItem.get(j.item_id) : Math.max(0, toolCount - 1);
      if (typeof j.delta === 'string' && j.delta) writeChunk({ tool_calls: [{ index: idx, function: { arguments: j.delta } }] }, null);
    } else if (type === 'response.completed' || type === 'response.incomplete') {
      const r = j.response || {};
      if (r.id) id = r.id;
      if (r.model) model = r.model;
      usage = mapResponsesUsage(r.usage);
      if (toolCount > 0) finishReason = 'tool_calls';
      else if (type === 'response.incomplete' && r.incomplete_details && r.incomplete_details.reason === 'max_output_tokens') finishReason = 'length';
      else finishReason = 'stop';
    }
  };

  try {
    if (upstreamBody) {
      for await (const chunk of upstreamBody) {
        buf += decoder.decode(chunk, { stream: true });
        let sep;
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          let evName = '';
          const dataLines = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('event:')) evName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length) handle(evName, dataLines.join('\n'));
        }
      }
      // 处理没有以空行结尾的残余
      if (buf.trim()) {
        let evName = '';
        const dataLines = [];
        for (const line of buf.split(/\r?\n/)) {
          if (line.startsWith('event:')) evName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length) handle(evName, dataLines.join('\n'));
      }
    }
  } catch (e) {
    if (!headersSent) return { error: String((e && e.message) || e).slice(0, 200) };
  }
  if (!headersSent) {
    if (streamError) return { error: streamError };
    ensureHead();
  }
  writeChunk({}, finishReason, usage);
  res.write('data: [DONE]\n\n');
  res.end();
  return { error: '', usage: usageFromObj(usage) };
}

// 只消费不上报：把 Responses 的 SSE 流聚合出最终的 response 对象（用于客户端要非流式 JSON 的场景）
async function collectResponsesStream(upstreamBody) {
  const decoder = new TextDecoder();
  let buf = '';
  let finalResp = null;
  let streamErr = '';
  const handleBlock = (block) => {
    let evName = '';
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) evName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    const dataStr = dataLines.join('\n');
    if (!dataStr || dataStr === '[DONE]') return;
    let j;
    try { j = JSON.parse(dataStr); } catch { return; }
    const type = String(j.type || evName || '');
    if (type === 'response.completed' || type === 'response.incomplete') {
      if (j.response) finalResp = j.response;
    } else if (type === 'response.failed' || type === 'error') {
      const msg = (j.error && (j.error.message || j.error.code)) || (j.response && j.response.error && j.response.error.message) || j.message || 'responses stream error';
      streamErr = String(msg).slice(0, 200);
    }
  };
  try {
    if (upstreamBody) {
      for await (const chunk of upstreamBody) {
        buf += decoder.decode(chunk, { stream: true });
        let sep;
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          handleBlock(block);
        }
      }
      if (buf.trim()) handleBlock(buf);
    }
  } catch (e) {
    return { error: String((e && e.message) || e).slice(0, 200) };
  }
  if (finalResp) return { response: finalResp };
  if (streamErr) return { error: streamErr };
  return { error: 'Responses 流未返回完成事件' };
}

// 客户端直连 /v1/responses 被上游以「不是受支持的客户端」或「非流式 upstream_error」拒绝时，
// 改用标准 Codex CLI 身份头并强制 stream:true 重试一次（必要时把流聚合回非流式 JSON）。
async function tryResponsesWithCodexIdentity(source, ctx) {
  const { payload, req, res, ac } = ctx;
  const started = Date.now();
  const isStream = !!(payload && payload.stream === true);
  const body = { ...payload, stream: true };
  if (source.model && body.model !== source.model) body.model = source.model;
  const url = joinUpstreamUrl(source.baseUrl, '/v1/responses', '');
  const headers = { 'content-type': 'application/json', accept: 'text/event-stream', ...codexClientHeaders(), ...sourceHeaders(source) };
  if (source.apiKey) headers.authorization = `Bearer ${source.apiKey}`;
  const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ac.signal });
  if (!(r.status >= 200 && r.status < 300)) {
    const text = await r.text().catch(() => '');
    return { fail: true, status: r.status, error: `HTTP ${r.status}: ${String(text).replace(/\s+/g, ' ').slice(0, 200)}`, retryable: isRetryableUpstream(r.status, text) };
  }
  const ct = (r.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/event-stream')) {
    if (!isStream) {
      const col = await collectResponsesStream(r.body);
      if (col.error) return { fail: true, status: 502, error: `Responses 重试失败: ${col.error}` };
      const out = JSON.stringify(col.response);
      if (!res.headersSent) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(out), ...CORS });
        res.end(out);
      }
      return { done: true, ms: Date.now() - started, note: 'responses codex-header retry (buffered stream)', usage: usageFromObj(col.response && col.response.usage) };
    }
    if (!res.headersSent) {
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type'), 'cache-control': 'no-cache', 'x-accel-buffering': 'no', ...CORS });
      res.flushHeaders();
    }
    let sseTail = '';
    const sseDecoder = new TextDecoder('utf-8');
    const sseSanitizer = createSseSanitizer('/v1/responses');
    try {
      if (r.body) {
        for await (const chunk of r.body) {
          if (res.writableEnded) break;
          sseTail = (sseTail + sseDecoder.decode(chunk, { stream: true })).slice(-65536);
          const outChunk = sseSanitizer.push(chunk);
          if (outChunk) res.write(outChunk);
        }
      }
      sseTail = (sseTail + sseDecoder.decode()).slice(-65536);
      const sseOutTail = sseSanitizer.flush();
      if (sseOutTail) res.write(sseOutTail);
    } catch {}
    try { res.end(); } catch {}
    return { done: true, streamed: true, ms: Date.now() - started, note: 'responses codex-header retry stream', usage: usageFromText(sseTail) };
  }
  const text = await r.text();
  let respObj = null;
  try { respObj = JSON.parse(text); } catch {}
  if (respObj && respObj.error) {
    return { fail: true, status: r.status || 502, error: `Responses 重试错误: ${JSON.stringify(respObj.error).replace(/\s+/g, ' ').slice(0, 200)}`, retryable: false };
  }
  if (!res.headersSent) {
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), ...CORS });
    res.end(text);
  }
  return { done: true, ms: Date.now() - started, note: 'responses codex-header retry', usage: usageFromText(text) };
}

async function trySourceViaResponses(source, ctx) {
  const { payload, req, res, ac } = ctx;
  const started = Date.now();
  const isStream = !!(payload && payload.stream === true);
  const rp = chatToResponsesPayload(payload);
  // 星驰等站对非流式 /v1/responses 回 400 upstream_error，统一用流式请求，再按客户端要求转换
  rp.stream = true;
  if (source.model) rp.model = source.model;
  const url = joinUpstreamUrl(source.baseUrl, '/v1/responses', '');
  const headers = { 'content-type': 'application/json', accept: 'text/event-stream', ...codexClientHeaders(), ...sourceHeaders(source) };
  if (source.apiKey) headers.authorization = `Bearer ${source.apiKey}`;

  const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(rp), signal: ac.signal });
  if (!(r.status >= 200 && r.status < 300)) {
    const text = await r.text().catch(() => '');
    return { fail: true, status: r.status, error: `Responses 桥接 HTTP ${r.status}: ${String(text).replace(/\s+/g, ' ').slice(0, 200)}`, retryable: isRetryableUpstream(r.status, text) };
  }
  const ct = (r.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/event-stream')) {
    if (isStream) {
      const out = await pipeResponsesStreamAsChatSSE(r.body, res, payload.model);
      if (out.error) {
        if (!res.headersSent) return { fail: true, status: 502, error: `Responses 桥接失败: ${out.error}` };
        return { done: true, streamed: true, ms: Date.now() - started, note: `responses bridge stream ended with error: ${out.error}`, usage: out.usage };
      }
      return { done: true, streamed: true, ms: Date.now() - started, note: 'responses bridge stream', usage: out.usage };
    }
    // 客户端要的是非流式 chat.completion：聚合流里的 response.completed 再转回 JSON
    const col = await collectResponsesStream(r.body);
    if (col.error) return { fail: true, status: 502, error: `Responses 桥接失败: ${col.error}` };
    const chat = responsesJsonToChat(col.response, payload.model);
    if (!res.headersSent) {
      const body = JSON.stringify(chat);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...CORS });
      res.end(body);
    }
    return { done: true, ms: Date.now() - started, note: 'responses bridge (buffered stream)', usage: usageFromObj(chat.usage) };
  }

  const text = await r.text();
  let resp;
  try { resp = JSON.parse(text); } catch { return { fail: true, status: 502, error: `Responses 桥接返回非 JSON: ${text.replace(/\s+/g, ' ').slice(0, 160)}` }; }
  if (resp && resp.error) return { fail: true, status: r.status || 502, error: `Responses 桥接错误: ${JSON.stringify(resp.error).replace(/\s+/g, ' ').slice(0, 200)}` };
  if (resp && Array.isArray(resp.choices)) {
    // 上游其实直接回了 chat 格式，原样透传
    if (!res.headersSent) {
      const body = JSON.stringify(resp);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...CORS });
      res.end(body);
    }
    return { done: true, ms: Date.now() - started, note: 'responses bridge (chat passthrough)', usage: usageFromObj(resp.usage) };
  }
  const chat = responsesJsonToChat(resp, payload.model);
  if (!res.headersSent) {
    if (isStream) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no', ...CORS });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      const base = { id: chat.id, object: 'chat.completion.chunk', created: chat.created, model: chat.model };
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
      const msg = chat.choices[0].message;
      const delta = {};
      if (msg.reasoning_content) delta.reasoning_content = msg.reasoning_content;
      if (msg.content) delta.content = msg.content;
      if (msg.tool_calls) delta.tool_calls = msg.tool_calls.map((tc, i) => ({ index: i, id: tc.id, type: 'function', function: tc.function }));
      if (Object.keys(delta).length) res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
      const finalChunk = { ...base, choices: [{ index: 0, delta: {}, finish_reason: chat.choices[0].finish_reason }] };
      if (chat.usage) finalChunk.usage = chat.usage;
      res.write(`data: ${JSON.stringify(finalChunk)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    } else {
      const body = JSON.stringify(chat);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...CORS });
      res.end(body);
    }
  }
  return { done: true, ms: Date.now() - started, note: 'responses bridge json', usage: usageFromObj(chat.usage) };
}

// 对外错误脱敏：客户端只看到通用错误，不暴露上游源、地址、账号、原始报错文本
function publicProxyErrorInfo(status) {
  const s = Number(status) || 0;
  if (s === 400) return { status: 400, message: '请求无效或当前模型不支持该请求，请检查请求参数后重试。', type: 'invalid_request_error', code: 'invalid_request' };
  if (s === 413) return { status: 413, message: '请求内容过大，请缩减后重试。', type: 'invalid_request_error', code: 'request_too_large' };
  if (s === 415) return { status: 415, message: '不支持的请求格式，请使用 JSON 请求体。', type: 'invalid_request_error', code: 'unsupported_media_type' };
  if (s === 422) return { status: 422, message: '请求参数无法处理，请检查后重试。', type: 'invalid_request_error', code: 'unprocessable_request' };
  if (s === 429) return { status: 429, message: '请求过于频繁，请稍后重试。', type: 'rate_limit_error', code: 'rate_limited' };
  if (s === 503) return { status: 503, message: '模型服务暂时不可用，请稍后重试。', type: 'api_error', code: 'service_unavailable' };
  return { status: 502, message: '模型服务暂时不可用，请稍后重试。', type: 'api_error', code: 'service_unavailable' };
}

function sendPublicProxyError(res, status, overrideMessage, overrideType, overrideCode) {
  const info = publicProxyErrorInfo(status);
  if (res.headersSent) return info;
  try { res.removeHeader('x-astra-source'); res.removeHeader('x-astra-model'); } catch {}
  sendJson(res, info.status, {
    error: {
      message: overrideMessage || info.message,
      type: overrideType || info.type,
      code: overrideCode || info.code,
    },
  });
  return info;
}

function publicCallErrorText(r) {
  if (!r || r.ok) return '';
  const s = Number(r.status) || 0;
  if (r.rateLimited || s === 429) return '请求过于频繁，请稍后重试。';
  if (r.blocked) return '请求因风控策略被拒绝。';
  if (s === 400 || s === 422) return '请求无效，请检查请求参数后重试。';
  if (s === 401) return '鉴权失败，请检查 API 密钥。';
  if (s === 403) return '请求被拒绝。';
  if (s === 404) return '请求的模型或接口不存在。';
  if (s === 413) return '请求内容过大，请缩减后重试。';
  if (s === 415) return '不支持的请求格式，请使用 JSON 请求体。';
  if (s >= 500 || s === 0) return '模型服务暂时不可用，请稍后重试。';
  return '请求失败，请稍后重试。';
}

// 流式响应里若上游把错误写进 SSE 事件，替换成通用错误，不把原始事件转给客户端
function createSseSanitizer(pathname) {
  const decoder = new TextDecoder('utf-8');
  const isResponses = String(pathname || '').endsWith('/responses');
  let buf = '';
  let failed = false;
  const genericErrorBlock = () => {
    const err = { message: '模型服务暂时不可用，请稍后重试。', type: 'api_error', code: 'service_unavailable' };
    if (isResponses) return `event: error\ndata: ${JSON.stringify({ type: 'error', error: err })}\n\n`;
    return `data: ${JSON.stringify({ error: err })}\n\n`;
  };
  const looksLikeError = (evName, dataLines) => {
    if (evName === 'error') return true;
    for (const d of dataLines) {
      if (!d || d === '[DONE]') continue;
      try {
        const j = JSON.parse(d);
        const type = String((j && j.type) || evName || '');
        if (type === 'error' || type === 'response.failed') return true;
        if (j && j.error && !j.choices && !j.output && !j.data && j.object !== 'list') return true;
      } catch {}
    }
    return false;
  };
  const processBlock = (block) => {
    if (failed) {
      if (/^data:\s*\[DONE\]\s*$/.test(block.trim())) return block + '\n\n';
      return '';
    }
    let evName = '';
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      const t = line.trimStart();
      if (t.startsWith('event:')) evName = t.slice(6).trim();
      else if (t.startsWith('data:')) dataLines.push(t.slice(5).trim());
    }
    if (looksLikeError(evName, dataLines)) {
      failed = true;
      return genericErrorBlock();
    }
    return block + '\n\n';
  };
  return {
    push(chunk) {
      buf += decoder.decode(chunk, { stream: true });
      let out = '';
      let m;
      while ((m = buf.match(/\r?\n\r?\n/))) {
        const block = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        out += processBlock(block);
      }
      return out;
    },
    flush() {
      buf += decoder.decode();
      if (!buf.trim()) { buf = ''; return ''; }
      const out = processBlock(buf);
      buf = '';
      return out;
    },
  };
}

// 返回：{ done:true } 表示已经给客户端写完响应（成功或脱敏后的客户端错误）
//       { fail:true, error, status } 表示这个源不可用，可以换下一个
async function trySource(source, ctx) {
  const { pathname, search, rawBody, payload, req, res } = ctx;
  const auto = ctx.auto === true;
  const ac = new AbortController();
  let timedOut = false;
  let clientClosed = false;
  const onClose = () => {
    if (!res.writableEnded) { clientClosed = true; try { ac.abort(new Error('client closed')); } catch {} }
  };
  res.on('close', onClose);
  const isStreamReq = !!(payload && payload.stream === true);
  const timer = setTimeout(() => { timedOut = true; try { ac.abort(new Error('timeout')); } catch {} }, isStreamReq ? STREAM_TIMEOUT_MS : NONSTREAM_TIMEOUT_MS);
  const started = Date.now();
  try {
    let bodyToSend = rawBody;
    const needMap = !!(source.model && payload && source.model !== payload.model);
    const needUsageOpt = !!(isStreamReq && pathname.endsWith('/chat/completions') && payload && !(payload.stream_options && payload.stream_options.include_usage === true));
    if (needMap || needUsageOpt) {
      const outP = { ...payload };
      if (needMap) outP.model = source.model;
      if (needUsageOpt) outP.stream_options = { ...(payload.stream_options || {}), include_usage: true };
      bodyToSend = Buffer.from(JSON.stringify(outP));
    }
    const url = joinUpstreamUrl(source.baseUrl, pathname, search);
    const headers = { 'content-type': 'application/json', accept: req.headers.accept || '*/*' };
    // 透传客户端的身份类请求头：星驰等站会校验 User-Agent / originator 是否为官方交互式客户端
    for (const h of ['user-agent', 'originator', 'openai-beta', 'session_id', 'session-id', 'conversation_id', 'chatgpt-account-id']) {
      const v = req.headers[h];
      if (typeof v === 'string' && v) headers[h] = v;
    }
    for (const [k, v] of Object.entries(req.headers)) {
      if ((k.startsWith('x-codex-') || k.startsWith('x-stainless-')) && typeof v === 'string' && v) headers[k] = v;
    }
    Object.assign(headers, sourceHeaders(source));
    if (source.apiKey) headers.authorization = `Bearer ${source.apiKey}`;

    let r = await fetch(url, { method: 'POST', headers, body: bodyToSend, signal: ac.signal });
    if (needUsageOpt && r.status === 400) {
      const peek = await r.clone().text().catch(() => '');
      if (/stream_options|include_usage/i.test(peek)) {
        const outP = { ...payload };
        if (source.model) outP.model = source.model;
        r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(outP), signal: ac.signal });
      }
    }

    // 客户端自身错误：原样透传，不切换、也不记失败
    if ([400, 413, 415, 422].includes(r.status)) {
      const text = await r.text();
      // 例外：上游明确回复「该接口已停用」说明是这个源不支持当前接口，继续切下一个源
      let endpointDisabled = false;
      let errorType = '';
      try {
        const j = JSON.parse(text);
        const code = j && j.error && j.error.code;
        errorType = (j && j.error && j.error.type) || '';
        if (code === 'chat_completions_disabled' || code === 'endpoint_disabled') endpointDisabled = true;
      } catch {}
      if (endpointDisabled) {
        // 该源已停用 /v1/chat/completions：若客户端调用的正是 chat/completions，自动改用 Responses API 桥接再试一次
        if (pathname.endsWith('/chat/completions')) {
          const bridged = await trySourceViaResponses(source, { payload, req, res, ac, auto });
          clearTimeout(timer);
          return bridged;
        }
        // /responses 请求却收到「chat/completions 已停用」属于源侧接口不匹配，判定该源失败、切换下一个源
        clearTimeout(timer);
        return { fail: true, status: r.status, error: `HTTP ${r.status}: ${String(text).replace(/\s+/g, ' ').slice(0, 200)}`, retryable: false };
      }
      if (pathname.endsWith('/responses') && isResponsesEndpointUnsupported(r.status, text)) {
        const bridged = await trySourceChatForResponses(source, { payload, req, res, ac, auto });
        clearTimeout(timer);
        return bridged;
      }
      // 星驰对非流式 /v1/responses 回 400 upstream_error：改用最新 Codex CLI 身份头 + 强制流式重试
      if (pathname.endsWith('/responses') && errorType === 'upstream_error') {
        const retried = await tryResponsesWithCodexIdentity(source, { payload, req, res, ac, auto });
        clearTimeout(timer);
        return retried;
      }
      // 自动档 auto：候选源/模型都是代选的，源侧 4xx 不能当成客户端错误透传，直接记失败并尝试下一个候选
      if (auto) {
        clearTimeout(timer);
        return { fail: true, status: r.status, error: `HTTP ${r.status}: ${String(text).replace(/\s+/g, ' ').slice(0, 200)}`, retryable: false };
      }
      sendPublicProxyError(res, r.status);
      return { done: true, passthrough: true, ms: Date.now() - started };
    }

    if (r.status >= 200 && r.status < 300) {
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/event-stream')) {
        clearTimeout(timer);
        if (!res.headersSent) {
          res.writeHead(r.status, {
            'content-type': r.headers.get('content-type'),
            'cache-control': 'no-cache',
            'x-accel-buffering': 'no',
            ...CORS,
          });
          res.flushHeaders();
        }
        let sseTail = '';
        const sseDecoder = new TextDecoder('utf-8');
        const sseSanitizer = createSseSanitizer(pathname);
        try {
          if (r.body) {
            for await (const chunk of r.body) {
              if (res.writableEnded) break;
              sseTail = (sseTail + sseDecoder.decode(chunk, { stream: true })).slice(-65536);
              const outChunk = sseSanitizer.push(chunk);
              if (outChunk) res.write(outChunk);
            }
          }
          sseTail = (sseTail + sseDecoder.decode()).slice(-65536);
          const sseOutTail = sseSanitizer.flush();
          if (sseOutTail) res.write(sseOutTail);
        } catch (e) {
          // 流已经开始，无法切换；直接收尾
        }
        try { res.end(); } catch {}
        return { done: true, streamed: true, ms: Date.now() - started, usage: usageFromText(sseTail) };
      }

      // 普通 JSON 响应
      const text = await r.text();
      clearTimeout(timer);
      let isErrBody = false;
      try {
        const j = JSON.parse(text);
        if (j && j.error && !j.choices && !j.output && !j.data) isErrBody = true;
      } catch {}
      if (isErrBody) {
        return { fail: true, status: r.status, error: `上游返回错误: ${text.replace(/\s+/g, ' ').slice(0, 200)}`, retryable: isRetryableUpstream(r.status, text) };
      }
      if (!res.headersSent) {
        const ctOut = r.headers.get('content-type') || 'application/json; charset=utf-8';
        res.writeHead(r.status, { 'content-type': ctOut, 'content-length': Buffer.byteLength(text), ...CORS });
        res.end(text);
      }
      return { done: true, ms: Date.now() - started, usage: usageFromText(text) };
    }

    // 其它非 2xx：记失败，换下一个源
    const text = await r.text().catch(() => '');
    if (pathname.endsWith('/responses') && r.status >= 400 && r.status < 500) {
      let code = '';
      let errorType = '';
      try { const j = JSON.parse(text); code = (j && j.error && j.error.code) || ''; errorType = (j && j.error && j.error.type) || ''; } catch {}
      // 星驰等站：旧客户端/中转被回 403 client_not_allowed → 用最新 Codex CLI 身份头重试
      if (isResponsesEndpointUnsupported(r.status, text)) {
        const bridged = await trySourceChatForResponses(source, { payload, req, res, ac });
        clearTimeout(timer);
        return bridged;
      }
      if (code === 'client_not_allowed' || errorType === 'upstream_error') {
        const retried = await tryResponsesWithCodexIdentity(source, { payload, req, res, ac });
        clearTimeout(timer);
        return retried;
      }
    }
    clearTimeout(timer);
    return { fail: true, status: r.status, error: `HTTP ${r.status}: ${String(text).replace(/\s+/g, ' ').slice(0, 200)}`, retryable: isRetryableUpstream(r.status, text) };
  } catch (e) {
    if (clientClosed) return { clientClosed: true };
    const msg = timedOut ? `超时（${isStreamReq ? STREAM_TIMEOUT_MS : NONSTREAM_TIMEOUT_MS}ms 无响应）` : `连接失败: ${String((e && e.message) || e).slice(0, 200)}`;
    return { fail: true, status: 0, error: msg, retryable: !timedOut };
  } finally {
    clearTimeout(timer);
    res.off('close', onClose);
  }
}

// 统一处理 /v1/* 的防滥用检查、鉴权和请求记录上下文
// ---------------------------------------------------------------- 账号级调用/IP 留存与异常检测

const USER_RECENT_CALLS_MAX = 300;

function clientLabelFromUa(ua) {
  const s = String(ua || '').toLowerCase();
  if (!s) return '未知客户端';
  if (s.includes('codex')) return 'Codex CLI';
  if (s.includes('claude-cli') || s.includes('claude code')) return 'Claude Code';
  if (s.includes('opencode')) return 'OpenCode';
  if (s.includes('cursor')) return 'Cursor';
  if (s.includes('continue')) return 'Continue';
  if (s.includes('cherry')) return 'Cherry Studio';
  if (s.includes('cline')) return 'Cline';
  if (s.includes('openai/python') || s.includes('python-httpx')) return 'OpenAI Python SDK';
  if (s.includes('openai/js') || s.includes('undici') || s.includes('node-fetch')) return 'OpenAI Node.js';
  if (s.includes('curl')) return 'cURL';
  if (s.includes('mozilla/')) return '网页浏览器';
  return String(ua).slice(0, 32);
}

function peekAccountByRawKey(rawKey) {
  const key = String(rawKey || '').trim();
  if (!key) return null;
  const h = sha256Full(key);
  for (const u of accounts.users) {
    for (const k of (u.keys || [])) {
      if (k && k.hash && safeEq(k.hash, h)) return { user: u, key: k };
    }
  }
  return null;
}

function recentCallEntry(item) {
  return {
    id: item.id, ts: item.ts, method: item.method || 'POST', path: item.path || '', status: item.status, ok: item.ok,
    ms: item.ms || 0, ip: item.ip || '', model: item.model || '', resolvedModel: item.resolvedModel || '',
    source: item.source || '', keyId: item.keyId || '', keyMask: item.keyMask || '', keyHash: item.keyHash || '',
    stream: !!item.stream, tokens: item.tokens || { input: 0, output: 0, total: 0 },
    cost: Number(item.cost) || 0, walletOffset: Number(item.walletOffset) || 0, currency: item.currency || 'CNY',
    error: item.error || '', blocked: !!item.blocked, rateLimited: !!item.rateLimited, auth: !!item.auth,
    ua: String(item.ua || '').slice(0, 120),
  };
}

function backfillRecentCallsFromLog() {
  let changed = false;
  for (const u of accounts.users) {
    if (!u || typeof u !== 'object') continue;
    if (Array.isArray(u.recentCalls) && u.recentCalls.length) continue;
    u.recentCalls = [];
    for (const r of callLog) {
      if (r && r.userId === u.id) u.recentCalls.push(recentCallEntry(r));
    }
    if (u.recentCalls.length) {
      u.recentCalls = u.recentCalls.slice(-USER_RECENT_CALLS_MAX);
      changed = true;
    }
  }
  if (changed) saveAccountsSoon();
}

function filterRecentCalls(list, opts) {
  const o = opts || {};
  const now = Date.now();
  const days = Number(o.days) || 0;
  const st = String(o.status || 'all');
  const model = String(o.model || '').trim().toLowerCase();
  const ip = String(o.ip || '').trim().toLowerCase();
  const q = String(o.q || '').trim().toLowerCase();
  return (Array.isArray(list) ? list : []).filter((r) => {
    if (!r) return false;
    if (days > 0 && Number(r.ts || 0) < now - days * 86400000) return false;
    const code = Number(r.status) || 0;
    if (st === 'ok' && !(code >= 200 && code < 300)) return false;
    if (st === 'fail' && code >= 200 && code < 300) return false;
    if (st === 'rate' && !(code === 429 || r.rateLimited)) return false;
    if (st === 'blocked' && !(code === 403 || r.blocked)) return false;
    if (model && !(String(r.model || '') + ' ' + String(r.resolvedModel || '')).toLowerCase().includes(model)) return false;
    if (ip && !String(r.ip || '').toLowerCase().includes(ip)) return false;
    if (q) {
      const hay = [r.id, r.model, r.resolvedModel, r.source, r.path, r.error, r.ip, r.keyMask, r.username, r.ua, r.status].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function summarizeRecentList(list) {
  let ok = 0, rateLimited = 0, blocked = 0, cost = 0, tokens = 0, lastIp = '', lastTs = 0;
  const ips = new Set();
  for (const r of (list || [])) {
    if (!r) continue;
    const code = Number(r.status) || 0;
    if (code >= 200 && code < 300) ok++;
    if (r.rateLimited || code === 429) rateLimited++;
    if (r.blocked || code === 403) blocked++;
    cost += Number(r.cost) || 0;
    if (r.tokens && Number(r.tokens.total) > 0) tokens += Number(r.tokens.total);
    if (r.ip) ips.add(r.ip);
    if (Number(r.ts || 0) > lastTs) { lastTs = Number(r.ts); lastIp = r.ip || ''; }
  }
  return {
    total: (list || []).length, ok, fail: Math.max(0, (list || []).length - ok),
    rateLimited, blocked, uniqueIps: ips.size, lastIp, lastTs,
    cost: round8(cost), tokens,
  };
}

function aggregateIpsFromCalls(list, currentIp) {
  const map = new Map();
  for (const r of (list || [])) {
    if (!r || !r.ip) continue;
    let it = map.get(r.ip);
    if (!it) {
      it = { ip: r.ip, count: 0, okCount: 0, firstSeen: r.ts, lastSeen: r.ts, models: new Set(), keyMasks: new Set(), blocked: isIpBlocked(r.ip), isCurrent: r.ip === currentIp };
      map.set(r.ip, it);
    }
    it.count++;
    if (r.status >= 200 && r.status < 300) it.okCount++;
    if (r.ts < it.firstSeen) it.firstSeen = r.ts;
    if (r.ts > it.lastSeen) it.lastSeen = r.ts;
    if (r.model) it.models.add(r.model);
    if (r.keyMask) it.keyMasks.add(r.keyMask);
    if (r.ip === currentIp) it.isCurrent = true;
  }
  return [...map.values()]
    .map((x) => ({ ip: x.ip, count: x.count, okCount: x.okCount, firstSeen: x.firstSeen, lastSeen: x.lastSeen, models: [...x.models].slice(0, 6), keyMasks: [...x.keyMasks].slice(0, 4), blocked: x.blocked, isCurrent: x.isCurrent }))
    .sort((a, b) => b.count - a.count || b.lastSeen - a.lastSeen);
}

function userCallsPayload(user, sp, req) {
  const all = Array.isArray(user.recentCalls) ? user.recentCalls : [];
  const daysRaw = sp.get('days');
  const days = daysRaw === null || daysRaw === '' ? 7 : Math.max(0, Math.min(3650, Number(daysRaw) || 0));
  const opts = { days, status: sp.get('status') || 'all', model: sp.get('model') || '', ip: sp.get('ip') || '', q: sp.get('q') || '' };
  const filtered = filterRecentCalls(all, opts).sort((a, b) => b.ts - a.ts);
  const limit = clampInt(sp.get('limit'), 30, 1, 200);
  const offset = clampInt(sp.get('offset'), 0, 0, 10000000);
  const myIp = getClientIp(req || {});
  const periodAll = filterRecentCalls(all, { days });
  const summary = summarizeRecentList(periodAll);
  const ips = aggregateIpsFromCalls(periodAll, myIp).slice(0, 40);
  const records = filtered.slice(offset, offset + limit).map((r) => {
    const pub = {};
    for (const k of Object.keys(r)) {
      if (k === 'keyHash' || k === 'source' || k === 'error') continue;
      pub[k] = r[k];
    }
    pub.error = publicCallErrorText(r);
    pub.ipBlocked = isIpBlocked(r.ip);
    pub.uaLabel = clientLabelFromUa(r.ua);
    return pub;
  });
  return {
    ok: true, total: filtered.length, offset, limit, days,
    currentIp: myIp,
    currency: (config.pricing && config.pricing.currency) || 'CNY',
    currencySymbol: currencySymbol((config.pricing && config.pricing.currency) || 'CNY'),
    summary, ips, records,
  };
}

function keyHashForAccountKey(user, keyIdVal) {
  const list = user.recentCalls || [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].keyId === keyIdVal && list[i].keyHash) return list[i].keyHash;
  }
  return '';
}

function adminUserCallsPayload(user, sp) {
  const all = Array.isArray(user.recentCalls) ? user.recentCalls : [];
  const days = Math.max(0, Math.min(3650, Number(sp.get('days')) || 0));
  const opts = { days, status: sp.get('status') || 'all', model: sp.get('model') || '', ip: sp.get('ip') || '', q: sp.get('q') || '' };
  const filtered = filterRecentCalls(all, opts).sort((a, b) => b.ts - a.ts);
  const limit = clampInt(sp.get('limit'), 100, 1, 1000);
  const offset = clampInt(sp.get('offset'), 0, 0, 10000000);
  const periodAll = filterRecentCalls(all, { days });
  const page = filtered.slice(offset, offset + limit).map((r) => ({ ...r, ipBlocked: isIpBlocked(r.ip), keyBlocked: isKeyBlocked(r.keyHash), uaLabel: clientLabelFromUa(r.ua) }));
  const keys = (user.keys || []).filter((k) => !k.revokedAt).map((k) => {
    const kh = keyHashForAccountKey(user, k.id);
    return { id: k.id, name: k.name, mask: k.mask, lastUsedAt: k.lastUsedAt || 0, lastUsedIp: k.lastUsedIp || '', keyHash: kh, keyBlocked: kh ? isKeyBlocked(kh) : false };
  });
  return {
    ok: true,
    total: filtered.length,
    offset, limit,
    calls: page,
    ips: aggregateIpsFromCalls(periodAll).slice(0, 60),
    summary: callSummary(),
    periodSummary: summarizeRecentList(periodAll),
    account: {
      id: user.id, username: user.username, status: user.status,
      createdAt: user.createdAt, lastLoginAt: user.lastLoginAt || 0,
      keys,
      summary: summarizeRecentList(periodAll),
      allSummary: summarizeRecentList(all),
      allIpsCount: aggregateIpsFromCalls(all).length,
    },
    anomalies: computeAnomalies(),
    abuse: publicAbuse(),
  };
}

// ---------------------------------------------------------------- 异常检测（基于近期调用流水与账单规则计算）

function getDismissedMap() {
  const now = Date.now();
  const map = new Map();
  for (const d of (abuse.dismissed || [])) if (d && d.fp && now - (Number(d.ts) || 0) < 7 * 86400000) map.set(d.fp, Number(d.lastTs) || 0);
  return map;
}

function computeAnomalies() {
  const now = Date.now();
  const w10 = now - 10 * 60000, w15 = now - 15 * 60000, w30 = now - 30 * 60000, w1h = now - 3600000, w24h = now - 86400000;
  const dismissed = getDismissedMap();
  const raw = [];
  const push = (o) => raw.push(o);

  const groupBy = (items, keyFn) => {
    const m = new Map();
    for (const r of items) {
      const k = keyFn(r);
      if (!k) continue;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
    }
    return m;
  };
  const last10 = callLog.filter((r) => r && r.ts >= w10);
  const last15 = callLog.filter((r) => r && r.ts >= w15);
  const last30 = callLog.filter((r) => r && r.ts >= w30);

  // 1. 10 分钟内单 IP 401 鉴权失败 >= 12 次：疑似爆破/盗刷密钥扫描
  for (const [ip, arr] of groupBy(last10.filter((r) => Number(r.status) === 401 && !r.blocked), (r) => r.ip || '')) {
    if (arr.length < 12) continue;
    const last = arr[arr.length - 1];
    push({
      rule: 'auth_bruteforce', severity: 'high', title: '疑似密钥爆破 / 恶意扫描',
      detail: 'IP ' + ip + ' 近 10 分钟产生 ' + arr.length + ' 次无效密钥(401)请求',
      entity: { ip, userId: last.userId || '', username: last.username || '' },
      count: arr.length, lastTs: last.ts, windowMin: 10, targetLabel: ip,
      actions: [
        { action: 'block-ip', label: '封禁此 IP', value: ip, style: 'danger' },
      ],
    });
  }

  // 2. 10 分钟内频繁触发 429 限流 >= 8 次
  for (const [gk, arr] of groupBy(last10.filter((r) => r.rateLimited || Number(r.status) === 429), (r) => r.userId || r.keyHash || r.ip || '')) {
    if (arr.length < 8) continue;
    const last = arr[arr.length - 1];
    const who = last.username ? ('账号 @' + last.username) : (last.keyMask || 'IP ' + (last.ip || ''));
    push({
      rule: 'rate_limit_abuse', severity: 'medium', title: '频繁触发限流（疑似超频脚本）',
      detail: who + ' 近 10 分钟触发限流 429 达 ' + arr.length + ' 次',
      entity: { userId: last.userId || '', username: last.username || '', ip: last.ip || '', keyHash: last.keyHash || '', keyMask: last.keyMask || '' },
      count: arr.length, lastTs: last.ts, windowMin: 10, targetLabel: who,
      actions: [
        ...(last.userId ? [{ action: 'view-account', label: '查看账号调用', value: last.userId }] : []),
        ...(last.keyHash && !isKeyBlocked(last.keyHash) ? [{ action: 'block-key', label: '封禁此 Key', value: last.keyHash, mask: last.keyMask || '', style: 'danger' }] : []),
        ...(last.ip && !isIpBlocked(last.ip) ? [{ action: 'block-ip', label: '封禁来源 IP', value: last.ip }] : []),
        ...(last.userId ? [{ action: 'disable-user', label: '停用账号', value: last.userId, style: 'danger' }] : []),
      ],
    });
  }

  // 3. 30 分钟内同一账号从 >= 5 个不同 IP 发起有效请求：密钥疑似被分享/泄露
  for (const [userId, arr] of groupBy(last30.filter((r) => r.userId && r.auth !== false && Number(r.status) !== 401 && Number(r.status) !== 403), (r) => r.userId)) {
    const ipSet = new Set(arr.map((r) => r.ip).filter(Boolean));
    if (ipSet.size < 5) continue;
    const last = arr[arr.length - 1];
    const ipList = [...ipSet].slice(0, 8);
    push({
      rule: 'multi_ip', severity: 'medium', title: '单账号短时多 IP 使用（疑似密钥外泄或共享）',
      detail: '@' + last.username + ' 近 30 分钟从 ' + ipSet.size + ' 个不同 IP 发起请求（如 ' + ipList.slice(0, 4).join('、') + '）',
      entity: { userId, username: last.username || '', ips: ipList },
      count: ipSet.size, lastTs: last.ts, windowMin: 30, targetLabel: '@' + last.username,
      actions: [
        { action: 'view-account', label: '查看并封禁具体 IP', value: userId, style: 'primary' },
        { action: 'disable-user', label: '停用账号', value: userId, style: 'danger' },
      ],
    });
  }

  // 4. 15 分钟内单账号非鉴权类请求错误率 >= 70% 且样本 >= 15：脚本参数错误或疯狂重试
  for (const [userId, arr] of groupBy(last15.filter((r) => r.userId), (r) => r.userId)) {
    const err = arr.filter((r) => { const c = Number(r.status) || 0; return c >= 400 && c !== 401 && c !== 403 && c !== 429; });
    if (arr.length < 15 || err.length / arr.length < 0.7) continue;
    const last = arr[arr.length - 1];
    push({
      rule: 'high_error_rate', severity: 'low', title: '账号调用错误率异常偏高',
      detail: '@' + last.username + ' 近 15 分钟 ' + arr.length + ' 次请求中 ' + err.length + ' 次失败（错误率 ' + Math.round(err.length / arr.length * 100) + '%），疑似异常重试或配置错误',
      entity: { userId, username: last.username || '' },
      count: err.length, lastTs: last.ts, windowMin: 15, targetLabel: '@' + last.username,
      actions: [
        { action: 'view-account', label: '查看失败详情', value: userId, style: 'primary' },
        { action: 'disable-user', label: '临时停用账号', value: userId, style: 'danger' },
      ],
    });
  }

  // 5. 费用突增：近 1 小时消费 >= 20 元，或 >= 5 元且超过前 23 小时均值的 8 倍
  const hourLedger = ledger.filter((r) => r && r.userId && r.ts >= w24h && r.ts <= now && Number(r.status) >= 200 && Number(r.status) < 300);
  for (const [userId, arr] of groupBy(hourLedger, (r) => r.userId)) {
    const c1h = arr.filter((r) => r.ts >= w1h).reduce((s, r) => s + (Number(r.cost) || 0), 0);
    const cPrev = arr.filter((r) => r.ts < w1h).reduce((s, r) => s + (Number(r.cost) || 0), 0);
    const avgPrev = cPrev / 23;
    if (!(c1h >= 20 || (c1h >= 5 && avgPrev > 0 && c1h > avgPrev * 8))) continue;
    const u = findAccountById(userId);
    const curSym = currencySymbol((config.pricing && config.pricing.currency) || 'CNY');
    push({
      rule: 'cost_surge', severity: 'medium', title: '账号费用消耗突然激增',
      detail: '@' + (u ? u.username : userId) + ' 近 1 小时费用 ' + curSym + c1h.toFixed(4) + (avgPrev > 0 ? '（前 23 小时均值 ' + curSym + avgPrev.toFixed(4) + '/小时）' : ''),
      entity: { userId, username: u ? u.username : '' },
      count: Math.round(c1h * 100) / 100, lastTs: arr[arr.length - 1].ts, windowMin: 60, targetLabel: '@' + (u ? u.username : userId),
      actions: [
        { action: 'view-account', label: '查看账号明细', value: userId, style: 'primary' },
        { action: 'disable-user', label: '停用账号止损', value: userId, style: 'danger' },
      ],
    });
  }

  // 6. 已被封禁来源在 10 分钟内仍重试 >= 5 次
  for (const [ip, arr] of groupBy(last10.filter((r) => r.blocked || (Number(r.status) === 403 && /blocked/i.test(String(r.error || '')))), (r) => r.ip || '')) {
    if (arr.length < 5) continue;
    const last = arr[arr.length - 1];
    push({
      rule: 'blocked_retry', severity: 'low', title: '已封禁 IP 仍在持续重试请求',
      detail: 'IP ' + ip + ' 已被封禁，近 10 分钟仍发起 ' + arr.length + ' 次请求（均被拦截）',
      entity: { ip, userId: last.userId || '', username: last.username || '' },
      count: arr.length, lastTs: last.ts, windowMin: 10, targetLabel: ip,
      actions: [
        { action: 'view-ip', label: '筛选该 IP 记录', value: ip },
      ],
    });
  }

  const sevRank = { high: 0, medium: 1, low: 2 };
  const visible = raw
    .filter((a) => {
      a.fp = a.rule + ':' + (a.entity.userId || a.entity.ip || a.entity.keyHash || a.targetLabel);
      const d = dismissed.get(a.fp);
      return !(d != null && d >= a.lastTs);
    })
    .sort((a, b) => (sevRank[a.severity] - sevRank[b.severity]) || (b.lastTs - a.lastTs))
    .slice(0, 60);

  return {
    items: visible,
    summary: {
      total: visible.length,
      high: visible.filter((x) => x.severity === 'high').length,
      medium: visible.filter((x) => x.severity === 'medium').length,
      low: visible.filter((x) => x.severity === 'low').length,
      ignored: (abuse.dismissed || []).length,
    },
    rules: [
      '密钥爆破：同一 IP 10 分钟内 ≥12 次 401（高危）',
      '超频限流：同一账号/Key/IP 10 分钟内 ≥8 次触发 429 限流（中危）',
      '密钥共享：同一账号 30 分钟内来自 ≥5 个不同 IP（中危）',
      '费用激增：近 1 小时消费 ≥20 元，或 ≥5 元且超过去均值的 8 倍（中危）',
      '错误率异常：同一账号 15 分钟内请求 ≥15 次且非鉴权错误率 ≥70%（低危）',
      '封禁后重试：已被封禁 IP 10 分钟内仍重试 ≥5 次（低危）',
    ],
  };
}

// ---------------------------------------------------------------- Responses API <-> Chat Completions 双向桥接
// Codex CLI 默认走 OpenAI Responses API（/v1/responses，SSE 事件流）。
// 部分上游只开放 /v1/chat/completions（或没有 /responses 路由返回 404/405/400），
// 这里把 Codex 发来的 Responses 请求翻译成 Chat 请求，并把 Chat JSON / SSE 翻译成标准 Responses 事件。

function isResponsesEndpointUnsupported(status, text) {
  const code = Number(status) || 0;
  if (code === 404 || code === 405) return true;
  if (![400, 422, 501].includes(code)) return false;
  const s = String(text || '');
  return /\/v1\/responses|responses[\s\S]{0,40}(unsupported|not support|not supported|disabled|not found|not exist|unknown)|endpoint_disabled|responses_disabled|不支持[\s\S]{0,10}responses|responses[\s\S]{0,10}(未开放|不支持|不存在)/i.test(s);
}

function responsesPartToChatPart(p) {
  if (typeof p === 'string') return { type: 'text', text: p };
  if (!p || typeof p !== 'object') return null;
  if (p.type === 'input_text' || p.type === 'output_text' || p.type === 'text') return { type: 'text', text: String(p.text || '') };
  if (p.type === 'input_image' && p.image_url) return { type: 'image_url', image_url: { url: String(p.image_url) } };
  return null;
}

function responsesContentToChatContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  const parts = content.map(responsesPartToChatPart).filter(Boolean);
  if (!parts.length) return '';
  const hasImage = parts.some((p) => p.type === 'image_url');
  if (!hasImage) return parts.map((p) => p.text || '').join('');
  return parts;
}

function responsesInputToChatMessages(payload) {
  const messages = [];
  if (typeof payload.instructions === 'string' && payload.instructions.trim()) {
    messages.push({ role: 'system', content: payload.instructions });
  }
  const input = payload.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
    return messages;
  }
  if (!Array.isArray(input)) {
    if (payload.prompt && typeof payload.prompt === 'object') {
      const pv = payload.prompt.variables && payload.prompt.variables.input;
      if (pv) messages.push({ role: 'user', content: String(pv) });
    }
    return messages;
  }
  let pendingToolCalls = [];
  const flushTools = () => {
    if (!pendingToolCalls.length) return;
    messages.push({ role: 'assistant', content: null, tool_calls: pendingToolCalls });
    pendingToolCalls = [];
  };
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const type = item.type || (item.role ? 'message' : '');
    if (type === 'message') {
      flushTools();
      let role = String(item.role || 'user');
      if (role === 'developer') role = 'system';
      if (!['system', 'user', 'assistant'].includes(role)) role = 'user';
      const content = responsesContentToChatContent(item.content);
      if (content !== '' || role === 'assistant') messages.push({ role, content });
    } else if (type === 'function_call') {
      pendingToolCalls.push({
        id: String(item.call_id || item.id || ('call_' + pendingToolCalls.length)),
        type: 'function',
        function: { name: String(item.name || ''), arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}) },
      });
    } else if (type === 'function_call_output') {
      flushTools();
      const outVal = item.output;
      const text = typeof outVal === 'string' ? outVal : (Array.isArray(outVal) ? (responsesContentToChatContent(outVal) instanceof Array ? outVal.map((x) => x.text || '').join('') : responsesContentToChatContent(outVal)) : JSON.stringify(outVal == null ? '' : outVal));
      messages.push({ role: 'tool', tool_call_id: String(item.call_id || ''), content: text });
    }
    // reasoning / compaction 等内部项不转发给 chat 上游
  }
  flushTools();
  return messages;
}

function responsesToolsToChatTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    if (t.type === 'function' || (!t.type && t.name)) {
      const src = t.function && typeof t.function === 'object' ? t.function : t;
      const fn = {
        name: String(src.name || t.name || ''),
        description: String(src.description || ''),
        parameters: src.parameters && typeof src.parameters === 'object' ? src.parameters : { type: 'object', properties: {} },
      };
      if (!fn.name) continue;
      out.push({ type: 'function', function: fn });
    }
  }
  return out;
}

function responsesToChatPayload(payload, modelName) {
  const isStream = payload.stream === true;
  const out = {
    model: modelName || payload.model,
    messages: responsesInputToChatMessages(payload),
    stream: isStream,
  };
  if (isStream) out.stream_options = { include_usage: true };
  const tools = responsesToolsToChatTools(payload.tools);
  if (tools.length) out.tools = tools;
  if (payload.tool_choice != null) {
    const tc = payload.tool_choice;
    if (typeof tc === 'string' && ['auto', 'none', 'required'].includes(tc)) out.tool_choice = tc;
    else if (tc && tc.type === 'function' && (tc.name || (tc.function && tc.function.name))) out.tool_choice = { type: 'function', function: { name: tc.name || tc.function.name } };
  }
  if (out.tool_choice && tools.length && payload.parallel_tool_calls != null) out.parallel_tool_calls = !!payload.parallel_tool_calls;
  if (payload.max_output_tokens != null) out.max_tokens = Number(payload.max_output_tokens);
  else if (payload.max_tokens != null) out.max_tokens = Number(payload.max_tokens);
  if (payload.temperature != null) out.temperature = payload.temperature;
  if (payload.top_p != null) out.top_p = payload.top_p;
  if (payload.text && payload.text.format && payload.text.format.type === 'json_object') out.response_format = { type: 'json_object' };
  return out;
}

function responsesUsageFromChat(u) {
  if (!u || typeof u !== 'object') return undefined;
  const input = Number(u.prompt_tokens != null ? u.prompt_tokens : (u.input_tokens || 0)) || 0;
  const output = Number(u.completion_tokens != null ? u.completion_tokens : (u.output_tokens || 0)) || 0;
  return {
    input_tokens: input, output_tokens: output, total_tokens: Number(u.total_tokens) || (input + output),
    input_tokens_details: { cached_tokens: (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0 },
    output_tokens_details: { reasoning_tokens: (u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens) || 0 },
  };
}

function chatJsonToResponsesObj(chat, fallbackModel, overrides) {
  const o = overrides || {};
  const choices = Array.isArray(chat && chat.choices) ? chat.choices : [];
  const msg = (choices[0] && choices[0].message) || { role: 'assistant', content: '' };
  const text = typeof msg.content === 'string' ? msg.content : (Array.isArray(msg.content) ? msg.content.map((p) => (p && p.text) || '').join('') : '');
  const output = [];
  if (text || !Array.isArray(msg.tool_calls) || !msg.tool_calls.length) {
    output.push({
      type: 'message', id: 'msg_' + crypto.randomBytes(8).toString('hex'), role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!tc) continue;
      const fn = tc.function || {};
      output.push({
        type: 'function_call', id: tc.id || ('fc_' + crypto.randomBytes(6).toString('hex')),
        call_id: tc.id || ('call_' + crypto.randomBytes(6).toString('hex')),
        name: String(fn.name || ''), arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {}),
        status: 'completed',
      });
    }
  }
  return {
    id: o.id || ('resp_' + crypto.randomBytes(12).toString('hex')),
    object: 'response',
    created_at: Number(chat.created || o.created || Math.floor(Date.now() / 1000)),
    status: o.status || 'completed',
    model: chat.model || o.model || fallbackModel || '',
    output_text: text,
    parallel_tool_calls: true,
    tool_choice: 'auto',
    tools: [],
    store: false,
    output,
    ...(responsesUsageFromChat(chat.usage) ? { usage: responsesUsageFromChat(chat.usage) } : {}),
  };
}

function sseLineEventsFromChunk(state, chunkStr, cb) {
  state.buf += chunkStr;
  const lines = state.buf.split(/\r?\n/);
  state.buf = lines.pop();
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') { if (data === '[DONE]') cb('__done__', null); continue; }
    try { const j = JSON.parse(data); cb(j.type || 'chunk', j); } catch {}
  }
}

async function pipeChatStreamAsResponsesSSE(upstreamBody, res, fallbackModel) {
  const decoder = new TextDecoder('utf-8');
  const st = { buf: '' };
  let headersSent = false;
  let id = 'resp_' + crypto.randomBytes(12).toString('hex');
  let created = Math.floor(Date.now() / 1000);
  let model = fallbackModel || '';
  let seq = 0;
  let textStarted = false;
  let textDone = false;
  let textBuf = '';
  let usage = null;
  let finishReason = 'stop';
  const toolMap = new Map();
  const msgId = 'msg_' + crypto.randomBytes(8).toString('hex');

  const emit = (type, payloadObj) => {
    if (res.writableEnded) return;
    if (!headersSent) {
      headersSent = true;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no', ...CORS });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
    }
    const data = { type, sequence_number: seq++, ...payloadObj };
    res.write('event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n');
  };
  const ensureCreated = () => {
    emit('response.created', { response: { id, object: 'response', created_at: created, status: 'in_progress', model, output: [] } });
  };
  const ensureTextStart = () => {
    ensureCreated();
    if (!textStarted) {
      textStarted = true;
      emit('response.output_item.added', { output_index: 0, item: { type: 'message', id: msgId, role: 'assistant', status: 'in_progress', content: [] } });
      emit('response.content_part.added', { item_id: msgId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
    }
  };
  const finishAll = () => {
    ensureCreated();
    const output = [];
    if (textStarted && !textDone) {
      textDone = true;
      const part = { type: 'output_text', text: textBuf, annotations: [] };
      emit('response.output_text.done', { item_id: msgId, output_index: 0, content_index: 0, text: textBuf });
      emit('response.content_part.done', { item_id: msgId, output_index: 0, content_index: 0, part });
      const item = { type: 'message', id: msgId, role: 'assistant', status: 'completed', content: [part] };
      emit('response.output_item.done', { output_index: 0, item });
    }
    if (textBuf || !toolMap.size) {
      output.push({ type: 'message', id: msgId, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: textBuf, annotations: [] }] });
    }
    let outIdx = output.length;
    for (const tc of [...toolMap.values()].sort((a, b) => a.idx - b.idx)) {
      const item = { type: 'function_call', id: tc.id || ('fc_' + crypto.randomBytes(6).toString('hex')), call_id: tc.id || ('call_' + crypto.randomBytes(6).toString('hex')), name: tc.name || '', arguments: tc.arguments || '{}', status: 'completed' };
      const itemOutIdx = outIdx++;
      emit('response.output_item.added', { output_index: itemOutIdx, item: { ...item, arguments: '' } });
      if (item.arguments) emit('response.function_call_arguments.delta', { item_id: item.id, output_index: itemOutIdx, delta: item.arguments });
      emit('response.function_call_arguments.done', { item_id: item.id, output_index: itemOutIdx, arguments: item.arguments });
      emit('response.output_item.done', { output_index: itemOutIdx, item });
      output.push(item);
    }
    const finalResp = {
      id, object: 'response', created_at: created, status: 'completed', model,
      output_text: textBuf, parallel_tool_calls: true, tool_choice: 'auto', tools: [], store: false, output,
      ...(responsesUsageFromChat(usage) ? { usage: responsesUsageFromChat(usage) } : {}),
    };
    emit('response.completed', { response: finalResp });
  };

  let doneFlag = false;
  let streamFailed = false;
  try {
    if (upstreamBody) {
      for await (const chunk of upstreamBody) {
        if (res.writableEnded) break;
        sseLineEventsFromChunk(st, decoder.decode(chunk, { stream: true }), (type, j) => {
          if (type === '__done__') { doneFlag = true; return; }
          if (!j) return;
          if (j.id && String(j.id).length > 0 && !headersSent) id = 'resp_' + crypto.createHash('sha256').update(String(j.id)).digest('hex').slice(0, 24);
          if (j.created && !headersSent) created = Number(j.created) || created;
          if (j.model && !headersSent) model = String(j.model);
          if (j.error || type === 'error') { streamFailed = true; finishReason = 'stop'; return; }
          if (j.usage) usage = j.usage;
          const ch = Array.isArray(j.choices) ? j.choices[0] : null;
          if (!ch) return;
          if (ch.finish_reason) finishReason = ch.finish_reason;
          const d = ch.delta || {};
          const content = typeof d.content === 'string' ? d.content : '';
          if (content) { ensureTextStart(); textBuf += content; emit('response.output_text.delta', { item_id: msgId, output_index: 0, content_index: 0, delta: content }); }
          if (Array.isArray(d.tool_calls)) {
            for (const tc of d.tool_calls) {
              if (!tc) continue;
              const idx = tc.index != null ? Number(tc.index) : toolMap.size;
              let cur = toolMap.get(idx);
              if (!cur) { cur = { idx, id: '', name: '', arguments: '' }; toolMap.set(idx, cur); }
              if (tc.id) cur.id = String(tc.id);
              if (tc.function && tc.function.name) cur.name += String(tc.function.name);
              if (tc.function && typeof tc.function.arguments === 'string') cur.arguments += tc.function.arguments;
            }
          }
        });
        if (doneFlag) break;
      }
      decoder.decode();
      if (streamFailed) {
        emit('response.failed', { response: { id, object: 'response', created_at: created, status: 'failed', model, output: [], error: { code: 'service_unavailable', message: '模型服务暂时不可用，请稍后重试。' } } });
      } else {
        finishAll();
      }
    } else {
      finishAll();
    }
  } catch (e) {
    if (res.writableEnded) return { usage: usageFromObj(usage), aborted: true };
    if (!headersSent) throw e;
    emit('response.failed', { response: { id, object: 'response', created_at: created, status: 'failed', model, output: [], error: { code: 'service_unavailable', message: '模型服务暂时不可用，请稍后重试。' } } });
  } finally {
    try { res.end(); } catch {}
  }
  const u = usageFromObj(usage);
  return { usage: u, tokens: u, model, streamed: true };
}

async function trySourceChatForResponses(source, ctx) {
  const { payload, req, res, ac } = ctx;
  const started = Date.now();
  const chatPayload = responsesToChatPayload(payload, source.model || payload.model);
  const url = joinUpstreamUrl(source.baseUrl, '/v1/chat/completions', '');
  const headers = {
    'content-type': 'application/json',
    accept: chatPayload.stream ? 'text/event-stream, application/json' : 'application/json',
  };
  const ua = String((req.headers && req.headers['user-agent']) || '');
  if (ua) headers['user-agent'] = ua;
  Object.assign(headers, sourceHeaders(source));
  if (source.apiKey) headers.authorization = 'Bearer ' + source.apiKey;

  const doFetch = (p) => fetch(url, { method: 'POST', headers, body: JSON.stringify(p), signal: ac.signal });
  let r = await doFetch(chatPayload);
  if (r.status === 400) {
    const peek = await r.clone().text().catch(() => '');
    if (chatPayload.stream_options && /stream_options|include_usage/i.test(peek)) {
      const p2 = { ...chatPayload };
      delete p2.stream_options;
      r = await doFetch(p2);
    } else if (chatPayload.max_tokens != null && /max_tokens/i.test(peek) && /max_completion_tokens/i.test(peek)) {
      const p2 = { ...chatPayload, max_completion_tokens: chatPayload.max_tokens };
      delete p2.max_tokens;
      r = await doFetch(p2);
    }
  }

  const ct = (r.headers.get('content-type') || '').toLowerCase();
  const isClientStream = payload.stream === true;
  if (r.status >= 200 && r.status < 300) {
    if (ct.includes('text/event-stream') && isClientStream) {
      const out = await pipeChatStreamAsResponsesSSE(r.body, res, payload.model);
      if (out.aborted) return { done: true, streamed: true, ms: Date.now() - started, note: 'chat->responses client closed' };
      return { done: true, streamed: true, ms: Date.now() - started, note: 'chat->responses bridge stream', usage: out.usage };
    }
    // 非流式客户端：直接拿 JSON（若上游意外回 SSE 则汇总后转 Responses JSON）
    if (ct.includes('text/event-stream')) {
      const txt = await r.text();
      const msg = { role: 'assistant', content: '' };
      const toolMap = new Map();
      let usage = null, model = payload.model, created = Math.floor(Date.now() / 1000);
      for (const line of txt.split(/\r?\n/)) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const d = t.slice(5).trim();
        if (!d || d === '[DONE]') continue;
        try {
          const j = JSON.parse(d);
          if (j.model) model = j.model;
          if (j.created) created = j.created;
          if (j.usage) usage = j.usage;
          const ch = Array.isArray(j.choices) ? j.choices[0] : null;
          if (!ch || !ch.delta) continue;
          if (ch.delta.content) msg.content += ch.delta.content;
          for (const tc of (ch.delta.tool_calls || [])) {
            const i = tc.index != null ? tc.index : 0;
            if (!toolMap.has(i)) toolMap.set(i, { id: '', function: { name: '', arguments: '' } });
            const o = toolMap.get(i);
            if (tc.id) o.id = tc.id;
            if (tc.function && tc.function.name) o.function.name += tc.function.name;
            if (tc.function && tc.function.arguments) o.function.arguments += tc.function.arguments;
          }
        } catch {}
      }
      if (toolMap.size) msg.tool_calls = [...toolMap.values()];
      const obj = chatJsonToResponsesObj({ created, model, choices: [{ message: msg }], usage }, payload.model);
      const body = JSON.stringify(obj);
      if (!res.headersSent) res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...CORS });
      res.end(body);
      return { done: true, ms: Date.now() - started, note: 'chat->responses bridge json(from sse)', usage: usageFromObj(usage) };
    }
    const text = await r.text();
    let chat = null;
    try { chat = JSON.parse(text); } catch {}
    if (!chat || (!chat.choices && !chat.output)) {
      return { fail: true, status: 502, error: 'chat bridge upstream non-chat response: ' + text.slice(0, 160), retryable: true };
    }
    const obj = chatJsonToResponsesObj(chat, payload.model);
    const body = JSON.stringify(obj);
    if (!res.headersSent) res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...CORS });
    res.end(body);
    return { done: true, ms: Date.now() - started, note: 'chat->responses bridge json', usage: usageFromObj(chat.usage) };
  }

  const errText = await r.text().catch(() => '');
  // 429 / 5xx 交给上层故障切换；其余 4xx 把上游真实错误透传给客户端
  if (r.status === 429 || r.status >= 500) {
    return { fail: true, status: r.status, error: 'chat bridge HTTP ' + r.status + ': ' + String(errText).replace(/\s+/g, ' ').slice(0, 180), retryable: isRetryableUpstream(r.status, errText) };
  }
  // 自动档 auto：源侧 4xx 不能当成客户端错误透传，记失败后继续尝试下一个候选
  if (ctx.auto === true) {
    return { fail: true, status: r.status, error: 'chat bridge HTTP ' + r.status + ': ' + String(errText).replace(/\s+/g, ' ').slice(0, 180), retryable: false };
  }
  sendPublicProxyError(res, r.status);
  return { done: true, passthrough: true, ms: Date.now() - started };
}

// ---------------------------------------------------------------- 本地智能体安装与本地调用脚本（模板，浏览器本地替换密钥）

function getCodexInstallPs1() {
  return String.raw`# ASTRA Relay - Codex CLI 一键安装与配置脚本 (Windows PowerShell)
# 使用前请用右键「使用 PowerShell 运行」或在终端执行：powershell -ExecutionPolicy Bypass -File .\install-codex.ps1
param(
  [switch]$SkipInstall,
  [string]$Model = "__ASTRA_MODEL__",
  [string]$ApiKey = "__ASTRA_API_KEY__",
  [string]$BaseUrl = "__ASTRA_BASE_URL__"
)
$ErrorActionPreference = "Stop"
$Host.UI.RawUI.WindowTitle = "ASTRA Relay - Codex 安装配置"

if (($BaseUrl -eq '__ASTRA_BASE_URL__') -or [string]::IsNullOrWhiteSpace($BaseUrl)) { $BaseUrl = "https://momy.us.ci/v1" }
$BaseUrl = $BaseUrl.TrimEnd('/')
if ($ApiKey -eq '__ASTRA_API_KEY__') { $ApiKey = Read-Host "请粘贴你的 ASTRA API 密钥 (sk-astra-...)" }
if ([string]::IsNullOrWhiteSpace($ApiKey)) { Write-Host "错误：API 密钥不能为空" -ForegroundColor Red; exit 1 }

$nodeOk = $false
try { $v = (node -v) -replace '^v',''; if ([int]($v.Split('.')[0]) -ge 18) { $nodeOk = $true } } catch {}
if (-not $nodeOk) {
  Write-Host "未检测到 Node.js 18+，请先安装 Node.js：https://nodejs.org/zh-cn" -ForegroundColor Yellow
  Write-Host "Windows 也可执行：winget install OpenJS.NodeJS.LTS" -ForegroundColor Yellow
  exit 1
}

if (-not $SkipInstall) {
  $hasCodex = $false
  try { $null = Get-Command codex -ErrorAction Stop; $hasCodex = $true } catch {}
  if (-not $hasCodex) {
    Write-Host "正在安装 @openai/codex（优先国内镜像 npmmirror）..." -ForegroundColor Cyan
    try { npm install -g "@openai/codex" --registry=https://registry.npmmirror.com } catch { npm install -g "@openai/codex" }
  } else { Write-Host "已检测到 Codex CLI，跳过安装（如需重装请去掉 -SkipInstall）。" -ForegroundColor Green }
}

$codexDir = Join-Path $HOME ".codex"
New-Item -ItemType Directory -Force -Path $codexDir | Out-Null
$cfgPath = Join-Path $codexDir "config.toml"
if (Test-Path $cfgPath) {
  $bak = Join-Path $codexDir ("config.toml.bak-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
  Copy-Item $cfgPath $bak -Force
  Write-Host "已备份原配置到：$bak" -ForegroundColor DarkCyan
}

$env:CODEX_HOME_DIR = $codexDir
$env:ASTRA_CFG_MODEL = $Model
$env:ASTRA_CFG_BASE = $BaseUrl
$env:ASTRA_CFG_KEY = $ApiKey

@'
const fs = require('fs');
const path = require('path');
const dir = process.env.CODEX_HOME_DIR;
const model = process.env.ASTRA_CFG_MODEL || 'auto';
const base = process.env.ASTRA_CFG_BASE;
const key = process.env.ASTRA_CFG_KEY;
const cfgPath = path.join(dir, 'config.toml');
const src = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : '';
const lines = src.split(/\r?\n/);
const top = [], secs = [];
let cur = null;
for (const line of lines) {
  if (/^\s*\[/.test(line)) { cur = { head: line, body: [line] }; secs.push(cur); continue; }
  if (cur) cur.body.push(line); else top.push(line);
}
const setTop = (arr, k, val) => {
  const re = new RegExp('^\\s*' + k + '\\s*=');
  const clean = [];
  let done = false;
  for (const l of arr) {
    if (re.test(l) && !/^\s*#/.test(l)) {
      if (!done) { clean.push(k + ' = ' + JSON.stringify(val)); done = true; }
    } else clean.push(l);
  }
  if (!done) clean.unshift(k + ' = ' + JSON.stringify(val));
  return clean;
};
let newTop = setTop(top, 'model_provider', 'astra');
newTop = setTop(newTop, 'model', model);
const provHead = '[model_providers.astra]';
const kept = secs.filter((s) => s.head.trim().replace(/\s+/g, '') !== provHead);
const keptText = kept.map((s) => s.body.join('\n').replace(/\s*$/,'')).filter(Boolean).join('\n\n');
const topText = newTop.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '');
const provBody = [
  provHead,
  'name = "ASTRA Relay"',
  'base_url = ' + JSON.stringify(base),
  'env_key = "ASTRA_RELAY_KEY"',
  'wire_api = "responses"',
  ''
].join('\n');
fs.writeFileSync(cfgPath, topText.replace(/\s*$/,'') + '\n\n' + (keptText ? keptText + '\n\n' : '') + provBody, 'utf8');

const authPath = path.join(dir, 'auth.json');
let auth = {};
try { auth = JSON.parse(fs.readFileSync(authPath, 'utf8')); } catch {}
auth.OPENAI_API_KEY = key;
fs.writeFileSync(authPath, JSON.stringify(auth, null, 2), { mode: 0o600 });
'@ | node -

[Environment]::SetEnvironmentVariable("ASTRA_RELAY_KEY", $ApiKey, "User")
$env:ASTRA_RELAY_KEY = $ApiKey

Write-Host ""
Write-Host "======================================================" -ForegroundColor Green
Write-Host " Codex CLI 配置完成！" -ForegroundColor Green
Write-Host " Base URL : $BaseUrl" -ForegroundColor Cyan
Write-Host " 默认模型 : $Model" -ForegroundColor Cyan
Write-Host " 配置文件 : $cfgPath" -ForegroundColor Cyan
Write-Host "======================================================" -ForegroundColor Green
Write-Host "请重新打开一个终端窗口（让新环境变量生效），然后运行：" -ForegroundColor Yellow
Write-Host "  codex --version" -ForegroundColor White
Write-Host "  codex exec --skip-git-repo-check '你好，请确认连接正常'" -ForegroundColor White
`;
}

function getCodexInstallSh() {
  return String.raw`#!/usr/bin/env bash
# ASTRA Relay - Codex CLI 一键安装与配置脚本 (macOS / Linux)
set -euo pipefail

BASE_URL="__ASTRA_BASE_URL__"
API_KEY="__ASTRA_API_KEY__"
MODEL="__ASTRA_MODEL__"
SKIP_INSTALL=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-install) SKIP_INSTALL=1; shift ;;
    --model) MODEL="$2"; shift 2 ;;
    --key) API_KEY="$2"; shift 2 ;;
    --base-url) BASE_URL="$2"; shift 2 ;;
    *) shift ;;
  esac
done

if [[ "$BASE_URL" == "__ASTRA_BASE_URL__" || -z "$BASE_URL" ]]; then BASE_URL="https://momy.us.ci/v1"; fi
BASE_URL=$(echo "$BASE_URL" | sed "s:/*$::")
if [[ "$API_KEY" == "__ASTRA_API_KEY__" || -z "$API_KEY" ]]; then
  read -r -s -p "请粘贴你的 ASTRA API 密钥 (sk-astra-...): " API_KEY; echo ""
fi
if [[ -z "$API_KEY" ]]; then echo "错误：API 密钥不能为空" >&2; exit 1; fi

if ! command -v node >/dev/null 2>&1; then
  echo "未检测到 Node.js 18+，请先安装：https://nodejs.org/zh-cn" >&2
  echo "macOS 可执行：brew install node ；Ubuntu/Debian 可用 nodesource 安装 LTS。" >&2
  exit 1
fi
NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [[ "$NODE_MAJOR" -lt 18 ]]; then echo "Node.js 版本过低（需 >= 18）" >&2; exit 1; fi

if [[ "$SKIP_INSTALL" -eq 0 ]] && ! command -v codex >/dev/null 2>&1; then
  echo "正在安装 @openai/codex（优先国内镜像 npmmirror）..."
  npm install -g @openai/codex --registry=https://registry.npmmirror.com || npm install -g @openai/codex
fi

CODEX_DIR="$HOME/.codex"
mkdir -p "$CODEX_DIR"
CFG_PATH="$CODEX_DIR/config.toml"
if [[ -f "$CFG_PATH" ]]; then
  cp "$CFG_PATH" "$CODEX_DIR/config.toml.bak-$(date +%Y%m%d-%H%M%S)"
  echo "已备份原 config.toml"
fi

export CODEX_HOME_DIR="$CODEX_DIR" ASTRA_CFG_MODEL="$MODEL" ASTRA_CFG_BASE="$BASE_URL" ASTRA_CFG_KEY="$API_KEY"
node <<'NODE_EOF'
const fs = require('fs');
const path = require('path');
const dir = process.env.CODEX_HOME_DIR;
const model = process.env.ASTRA_CFG_MODEL || 'auto';
const base = process.env.ASTRA_CFG_BASE;
const key = process.env.ASTRA_CFG_KEY;
const cfgPath = path.join(dir, 'config.toml');
const src = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : '';
const lines = src.split(/\r?\n/);
const top = [], secs = [];
let cur = null;
for (const line of lines) {
  if (/^\s*\[/.test(line)) { cur = { head: line, body: [line] }; secs.push(cur); continue; }
  if (cur) cur.body.push(line); else top.push(line);
}
const setTop = (arr, k, val) => {
  const re = new RegExp('^\\s*' + k + '\\s*=');
  const clean = [];
  let done = false;
  for (const l of arr) {
    if (re.test(l) && !/^\s*#/.test(l)) {
      if (!done) { clean.push(k + ' = ' + JSON.stringify(val)); done = true; }
    } else clean.push(l);
  }
  if (!done) clean.unshift(k + ' = ' + JSON.stringify(val));
  return clean;
};
let newTop = setTop(top, 'model_provider', 'astra');
newTop = setTop(newTop, 'model', model);
const provHead = '[model_providers.astra]';
const kept = secs.filter((s) => s.head.trim().replace(/\s+/g, '') !== provHead);
const keptText = kept.map((s) => s.body.join('\n').replace(/\s*$/,'')).filter(Boolean).join('\n\n');
const topText = newTop.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '');
const provBody = [
  provHead,
  'name = "ASTRA Relay"',
  'base_url = ' + JSON.stringify(base),
  'env_key = "ASTRA_RELAY_KEY"',
  'wire_api = "responses"',
  ''
].join('\n');
fs.writeFileSync(cfgPath, topText.replace(/\s*$/,'') + '\n\n' + (keptText ? keptText + '\n\n' : '') + provBody, 'utf8');

const authPath = path.join(dir, 'auth.json');
let auth = {};
try { auth = JSON.parse(fs.readFileSync(authPath, 'utf8')); } catch {}
auth.OPENAI_API_KEY = key;
fs.writeFileSync(authPath, JSON.stringify(auth, null, 2), { mode: 0o600 });
NODE_EOF

# 持久化 ASTRA_RELAY_KEY 环境变量到 shell rc
for RC in "$HOME/.zshrc" "$HOME/.bashrc"; do
  touch "$RC" 2>/dev/null || continue
  grep -v '^export ASTRA_RELAY_KEY=' "$RC" > "$RC.astra_tmp" 2>/dev/null || true
  printf "export ASTRA_RELAY_KEY='%s'\n" "$API_KEY" >> "$RC.astra_tmp"
  mv "$RC.astra_tmp" "$RC"
done
export ASTRA_RELAY_KEY="$API_KEY"

echo ""
echo "======================================================"
echo " Codex CLI 配置完成！"
echo " Base URL : $BASE_URL"
echo " 默认模型 : $MODEL"
echo " 配置文件 : $CFG_PATH"
echo "======================================================"
echo "请执行 source ~/.zshrc 或重新打开终端，然后运行："
echo "  codex"
echo "  codex exec --skip-git-repo-check '你好，请确认连接正常'"
`;
}

function getLocalBridgeMjs() {
  return String.raw`#!/usr/bin/env node
/**
 * ASTRA Local Bridge — 零依赖本地 OpenAI 兼容中转桥（Node.js >= 18）
 * 用法：node astra-local-bridge.mjs
 * 启动后在本地开启 http://127.0.0.1:__ASTRA_PORT__/v1 ，自动携带你的 ASTRA 密钥转发到远端中转站。
 * 适用于只认本地地址的智能体插件（如部分 IDE 插件、Dify、n8n、本地脚本等）。
 */
const http = require('node:http');
const https = require('node:https');
const { URL } = require('node:url');

const UPSTREAM = (process.env.ASTRA_UPSTREAM || '__ASTRA_BASE_URL__').replace(/\/+$/, '');
const API_KEY = process.env.ASTRA_API_KEY || '__ASTRA_API_KEY__';
const PORT = Number(process.env.ASTRA_LOCAL_PORT || '__ASTRA_PORT__') || 8787;
const HOST = '127.0.0.1';

if (!API_KEY || API_KEY.startsWith('__')) {
  console.error('请先在脚本顶部填写 ASTRA_API_KEY，或设置环境变量 ASTRA_API_KEY 后重试。');
  process.exit(1);
}

const upUrl = new URL(UPSTREAM.endsWith('/v1') ? UPSTREAM : UPSTREAM + '/v1');
const client = upUrl.protocol === 'http:' ? http : https;

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, service: 'astra-local-bridge', upstream: upUrl.origin + '/v1' }));
    return;
  }
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let path = (req.url || '/').split('?')[0];
    const qs = (req.url || '').includes('?') ? '?' + (req.url || '').split('?')[1] : '';
    if (!path.startsWith('/v1/')) path = '/v1' + (path.startsWith('/') ? path : '/' + path);
    const targetPath = (upUrl.pathname.replace(/\/v1$/, '') || '') + path + qs;
    const body = chunks.length ? Buffer.concat(chunks) : null;
    const headers = {
      host: upUrl.host,
      'content-type': req.headers['content-type'] || 'application/json',
      accept: req.headers.accept || '*/*',
      authorization: 'Bearer ' + API_KEY,
      'user-agent': req.headers['user-agent'] || 'astra-local-bridge',
    };
    if (body) headers['content-length'] = body.length;
    const ureq = client.request({ hostname: upUrl.hostname, port: upUrl.port || (upUrl.protocol === 'http:' ? 80 : 443), path: targetPath, method: req.method, headers, timeout: 600000 }, (ures) => {
      const h = {};
      for (const [k, v] of Object.entries(ures.headers)) {
        if (!['connection', 'transfer-encoding', 'content-length'].includes(k.toLowerCase()) && v !== undefined) h[k] = v;
      }
      res.writeHead(ures.statusCode || 502, h);
      if (ures.headers['content-length']) res.setHeader('content-length', ures.headers['content-length']);
      ures.pipe(res);
    });
    ureq.on('timeout', () => ureq.destroy(new Error('upstream timeout')));
    ureq.on('error', (e) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'Local bridge upstream error: ' + e.message, type: 'api_error' } }));
    });
    if (body) ureq.write(body);
    ureq.end();
  });
});

server.listen(PORT, HOST, () => {
  console.log('======================================================');
  console.log(' ASTRA Local Bridge 已启动');
  console.log(' 本地 Base URL : http://' + HOST + ':' + PORT + '/v1');
  console.log(' 本地 API Key  : 任意非空字符串（也可填你的 ASTRA Key）');
  console.log(' 远端上游      : ' + upUrl.origin);
  console.log(' 按 Ctrl+C 停止');
  console.log('======================================================');
});
`;
}

function handleToolDownload(req, res, u) {
  const name = u.pathname.slice('/tools/'.length);
  const files = {
    'install-codex.ps1': { body: getCodexInstallPs1(), type: 'text/plain; charset=utf-8' },
    'install-codex.sh': { body: getCodexInstallSh(), type: 'text/plain; charset=utf-8' },
    'astra-local-bridge.mjs': { body: getLocalBridgeMjs(), type: 'text/javascript; charset=utf-8' },
  };
  const f = files[name];
  if (!f) { sendJson(res, 404, { error: { message: 'Not found' } }); return; }
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const host = /^[a-zA-Z0-9.:[\]-]+$/.test(rawHost) ? rawHost : '';
  let proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (proto !== 'http' && proto !== 'https') proto = (host.startsWith('127.') || host.startsWith('localhost')) ? 'http' : 'https';
  const baseUrl = (host ? `${proto}://${host}` : 'https://momy.us.ci') + '/v1';
  const body = f.body.split('__ASTRA_BASE_URL__').join(baseUrl);
  res.writeHead(200, {
    'content-type': f.type,
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

backfillRecentCallsFromLog();

async function handleV1(req, res, u, access) {
  access.method = req.method;
  access.path = u.pathname;
  access.ip = getClientIp(req);
  access.ua = String(req.headers['user-agent'] || '').slice(0, 180);
  const presentedKey = clientKeyFromReq(req);
  access.keyMask = presentedKey ? maskKey(presentedKey) : '';
  access.keyHash = presentedKey ? keyId(presentedKey) : '';
  access.auth = false;
  const prePeek = presentedKey ? peekAccountByRawKey(presentedKey) : null;
  if (prePeek) { access.userId = prePeek.user.id; access.username = prePeek.user.username; access.keyId = prePeek.key.id; }

  if (isIpBlocked(access.ip)) {
    access.blocked = true;
    access.error = 'IP blocked';
    sendJson(res, 403, { error: { message: 'IP has been blocked by admin', type: 'permission_error', code: 'blocked_ip' } });
    return { status: 403 };
  }
  if (presentedKey && isKeyBlocked(access.keyHash)) {
    access.blocked = true;
    access.error = 'API key blocked';
    sendJson(res, 403, { error: { message: 'API key has been blocked by admin', type: 'permission_error', code: 'blocked_key' } });
    return { status: 403 };
  }

  const rl = checkRateLimit(access.ip, access.keyHash);
  if (!rl.ok) {
    access.rateLimited = true;
    access.error = `rate limit exceeded: ${rl.scope} ${rl.limit}/min`;
    sendJson(res, 429, {
      error: { message: `Rate limit exceeded: ${rl.scope} limit is ${rl.limit} requests/minute`, type: 'rate_limit_error', code: 'rate_limited' },
    }, { 'retry-after': String(rl.retryAfter) });
    return { status: 429 };
  }

  const auth = authenticateClientKey(presentedKey, req);
  if (!auth) {
    access.error = 'Invalid API key';
    sendJson(res, 401, { error: { message: 'Invalid API key', type: 'authentication_error' } });
    return { status: 401 };
  }
  if (auth.error === 'account_disabled') {
    access.blocked = true;
    access.error = 'Account disabled';
    sendJson(res, 403, { error: { message: 'Account has been disabled by admin', type: 'permission_error', code: 'account_disabled' } });
    return { status: 403 };
  }
  access.auth = true;
  if (auth.keyMask) access.keyMask = auth.keyMask;
  if (auth.user) {
    access.userId = auth.user.id;
    access.username = auth.user.username;
    access.keyId = auth.key.id;
  }

  if (req.method === 'GET' && u.pathname === '/v1/models') {
    const ids = listedModelIds();
    sendJson(res, 200, {
      object: 'list',
      data: ids.map((id) => ({ id, object: 'model', created: 1735689600, owned_by: 'astra-relay' })),
    });
    return { status: 200 };
  }

  if (req.method === 'POST' && PROXY_PATHS.has(u.pathname)) {
    const slot = acquireConcurrency(access.ip, access.keyHash);
    if (!slot.ok) {
      access.rateLimited = true;
      access.error = `concurrency limit exceeded: ${slot.scope} ${slot.limit}`;
      sendJson(res, 429, {
        error: { message: `Concurrency limit exceeded: ${slot.scope} limit is ${slot.limit} in-flight requests`, type: 'rate_limit_error', code: 'concurrency_limited' },
      }, { 'retry-after': '1' });
      return { status: 429 };
    }
    try {
      return await handleProxy(req, res, u, access);
    } finally {
      slot.release();
    }
  }

  access.error = 'Not found';
  sendJson(res, 404, { error: { message: 'Not found', type: 'invalid_request_error' } });
  return { status: 404 };
}

async function handleProxy(req, res, u, access) {
  const rawBody = await readBody(req);
  let payload = null;
  try { payload = JSON.parse(rawBody.toString('utf8')); } catch {}
  if (!payload || typeof payload !== 'object' || !payload.model) {
    access.error = 'Request body must be JSON with "model"';
    sendJson(res, 400, { error: { message: 'Request body must be JSON with "model"', type: 'invalid_request_error' } });
    return { status: 400 };
  }
  const modelId = String(payload.model);
  access.model = modelId;
  access.stream = payload.stream === true;
  const isAuto = modelId === AUTO_MODEL_ID;
  let candidates = [];
  if (isAuto) {
    candidates = autoCandidates();
    if (!candidates.length) {
      access.error = '自动档 auto 当前没有任何可用的模型/上游源';
      sendPublicProxyError(res, 503, '当前暂无可用模型，请稍后重试。', 'api_error', 'service_unavailable');
      return { status: 503 };
    }
  } else {
    const model = findModel(modelId);
    if (!model) {
      const ids = listedModelIds();
      access.error = `model "${modelId}" is not available`;
      sendJson(res, 404, {
        error: {
          message: `model "${modelId}" is not available on this relay (available: ${ids.join(', ') || 'none'})`,
          type: 'invalid_request_error',
          code: 'model_not_found',
        },
      });
      return { status: 404 };
    }
    if (model.enabled === false) {
      access.error = `model "${modelId}" is disabled`;
      sendJson(res, 404, { error: { message: `model "${modelId}" is disabled on this relay`, type: 'invalid_request_error', code: 'model_not_found' } });
      return { status: 404 };
    }
    const enabledSources = model.sources.filter((s) => s.enabled !== false);
    if (!enabledSources.length) {
      access.error = `model "${modelId}" has no enabled upstream source`;
      sendPublicProxyError(res, 503, '该模型暂不可用，请稍后重试。', 'api_error', 'service_unavailable');
      return { status: 503 };
    }
    if (!enabledSources.some((s) => s.baseUrl)) {
      access.error = `model "${modelId}" upstream source missing Base URL`;
      sendPublicProxyError(res, 503, '该模型暂不可用，请稍后重试。', 'api_error', 'service_unavailable');
      return { status: 503 };
    }
    candidates = pickAttemptOrder(enabledSources).map((source) => ({ model, source }));
  }

  const errors = [];
  let last = null;
  for (const cand of candidates) {
    const m = cand.model;
    const baseSrc = cand.source;
    const src = isAuto ? { ...baseSrc, model: baseSrc.model || m.id } : baseSrc;
    if (!res.headersSent) {
      res.setHeader('x-astra-model', headerSafe(m.id));
      res.setHeader('x-astra-source', headerSafe(src.name || src.id));
    }
    let r = null;
    statIncInflight(src.id, 1);
    try {
      for (let attempt = 1; attempt <= SOURCE_RETRY_ATTEMPTS; attempt++) {
        r = await trySource(src, { pathname: u.pathname, search: u.search, rawBody, payload, req, res, auto: isAuto });
        if (r.done || r.clientClosed || !r.retryable || attempt >= SOURCE_RETRY_ATTEMPTS || res.headersSent) break;
        console.log(`[astra-relay] retry ${m.id}/${src.name || src.id} ${attempt + 1}/${SOURCE_RETRY_ATTEMPTS} after transient error: ${String(r.error || '').slice(0, 140)}`);
        await sleep(SOURCE_RETRY_DELAY_MS * attempt);
      }
    } finally {
      statIncInflight(src.id, -1);
    }
    if (r.done) {
      markSuccess(src.id);
      statRecord(src.id, true, r.ms, r.usage);
      access.resolvedModel = m.id;
      access.source = src.name || src.id;
      access.tokens = r.usage || null;
      if (r.passthrough) access.error = `upstream HTTP ${res.statusCode} passthrough`;
      else if (res.statusCode >= 400) access.error = r.note || `HTTP ${res.statusCode}`;
      return { status: res.statusCode, note: `model=${isAuto ? 'auto->' + m.id : modelId} source=${src.name || src.id} ms=${r.ms}${r.streamed ? ' stream' : ''}${r.note ? ' ' + r.note : ''}` };
    }
    if (r.clientClosed) {
      access.resolvedModel = m.id;
      access.source = src.name || src.id;
      access.error = 'client closed';
      return { status: 499, note: `model=${isAuto ? 'auto->' + m.id : modelId} source=${src.name || src.id} client closed` };
    }
    last = r;
    markFailure(src.id, r.error);
    statRecord(src.id, false, r.ms, null);
    errors.push(isAuto ? `[${m.id}/${src.name || src.id}] ${r.error}` : `[${src.name || src.id}] ${r.error}`);
    if (res.headersSent) break;
  }
  const lastStatus = last && Number(last.status) ? Number(last.status) : 0;
  const status = lastStatus === 429 ? 429 : (lastStatus === 503 ? 503 : 502);
  if (!res.headersSent) {
    res.removeHeader('x-astra-model');
    res.removeHeader('x-astra-source');
  }
  access.attempts = errors.length;
  access.error = `${isAuto ? 'auto: ' : ''}all upstream sources failed: ${errors.join(' | ').slice(0, 260)}`;
  if (!res.headersSent) sendPublicProxyError(res, status);
  return { status, note: `model=${modelId} all upstream sources failed: ${errors.join(' | ').slice(0, 400)}` };
}

// ---------------------------------------------------------------- 主路由

let ADMIN_HTML = null;
try { ADMIN_HTML = fs.readFileSync(path.join(HERE, 'admin.html'), 'utf8'); } catch { ADMIN_HTML = '<h1>admin.html missing</h1>'; }
let INDEX_HTML = null;
try { INDEX_HTML = fs.readFileSync(path.join(HERE, 'index.html'), 'utf8'); } catch { INDEX_HTML = '<h1>index.html missing</h1>'; }
const SITE_VERIFICATION_FILES = {
  '/google11da02a1e4a05376.html': fs.readFileSync(path.join(HERE, 'google11da02a1e4a05376.html'), 'utf8'),
  '/baidu_verify_codeva-0yRKW9CjQV.html': fs.readFileSync(path.join(HERE, 'baidu_verify_codeva-0yRKW9CjQV.html'), 'utf8'),
};

// SEO：robots / sitemap / IndexNow 密钥与各入口页的标题、描述（同一份 SPA，按路径注入不同 head）
const SEO_ORIGIN = 'https://astra.aiclaw007.cn';
const INDEXNOW_KEY = 'a7f3c9d2e4b6481fa5c0d8e2b9f1a6c3';
const ROBOTS_TXT = [
  '# ASTRA Relay · 智能模型中转站',
  '# 公开页面欢迎所有搜索引擎与 AI 大模型爬虫收录；后台、账户与 API 路径不开放',
  'User-agent: *',
  'Allow: /',
  'Disallow: /admin',
  'Disallow: /admin/api/',
  'Disallow: /account',
  'Disallow: /account/api/',
  'Disallow: /v1/',
  'Disallow: /mpay/',
  'Content-Signal: search=yes, ai-input=yes, ai-train=yes',
  '',
  '# 搜索引擎与 AI 搜索 / 大模型爬虫：明确允许公开页面',
  'User-agent: Baiduspider',
  'User-agent: Googlebot',
  'User-agent: Bingbot',
  'User-agent: Sogou web spider',
  'User-agent: 360Spider',
  'User-agent: YisouSpider',
  'User-agent: Bytespider',
  'User-agent: PetalBot',
  'User-agent: OAI-SearchBot',
  'User-agent: ChatGPT-User',
  'User-agent: GPTBot',
  'User-agent: Claude-SearchBot',
  'User-agent: Claude-User',
  'User-agent: ClaudeBot',
  'User-agent: PerplexityBot',
  'User-agent: Perplexity-User',
  'User-agent: Google-Extended',
  'User-agent: Applebot',
  'User-agent: Applebot-Extended',
  'User-agent: KimiBot',
  'User-agent: Amazonbot',
  'Allow: /',
  'Disallow: /admin',
  'Disallow: /admin/api/',
  'Disallow: /account',
  'Disallow: /account/api/',
  'Disallow: /v1/',
  'Disallow: /mpay/',
  'Content-Signal: search=yes, ai-input=yes, ai-train=yes',
  '',
  `Sitemap: ${SEO_ORIGIN}/sitemap.xml`,
  '',
].join('\n');
const LLMS_TXT = [
  '# ASTRA Relay',
  '',
  '> ASTRA Relay 是面向开发者与 AI 应用的智能模型中转站：一个 API Key 接入多家上游模型通道，提供 OpenAI 兼容接口，支持流式输出、多源自动兜底、用量计费与调用记录，可直接接入 Codex 等 AI 客户端。',
  '',
  '## 站点入口',
  `- [首页](${SEO_ORIGIN}/): 平台概览、在线对话与快速开始`,
  `- [模型广场](${SEO_ORIGIN}/models): 在线模型列表与实时调用费率`,
  `- [接入文档](${SEO_ORIGIN}/docs): OpenAI 兼容接口说明、示例代码与计费规则`,
  `- [健康检查](${SEO_ORIGIN}/health): 服务状态、在线模型与公开价格 JSON`,
  `- [站点地图](${SEO_ORIGIN}/sitemap.xml): 可收录页面列表`,
  '',
  '## 核心接口',
  `- POST ${SEO_ORIGIN}/v1/chat/completions: OpenAI 兼容对话补全，支持流式输出`,
  `- POST ${SEO_ORIGIN}/v1/responses: OpenAI Responses 接口（上游不支持时自动桥接）`,
  `- POST ${SEO_ORIGIN}/v1/embeddings: 文本向量接口`,
  `- GET ${SEO_ORIGIN}/v1/models: 模型列表（需要 API Key）`,
  '',
  '## 说明',
  '- 模型调用需要注册账号并创建 API Key，请求头使用 Authorization: Bearer <API Key>。',
  '- 传 "model": "auto" 可自动路由到可用模型。',
  '- /admin、/account、/v1/ 为私有或接口路径，不对搜索引擎开放。',
  '',
].join('\n');
const SITEMAP_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  `  <url><loc>${SEO_ORIGIN}/</loc><changefreq>daily</changefreq><priority>1.0</priority></url>`,
  `  <url><loc>${SEO_ORIGIN}/models</loc><changefreq>daily</changefreq><priority>0.8</priority></url>`,
  `  <url><loc>${SEO_ORIGIN}/docs</loc><changefreq>weekly</changefreq><priority>0.8</priority></url>`,
  '</urlset>',
  '',
].join('\n');
const LANDING_PAGE_SEO = {
  '/models': {
    title: '模型广场 · ASTRA Relay 智能模型中转站',
    desc: '浏览 ASTRA Relay 当前在线的全部大模型与实时调用费率，涵盖 GPT、DeepSeek、Qwen、Kimi、GLM 等系列模型，支持 OpenAI 兼容接口统一调用。',
  },
  '/docs': {
    title: 'API 接入文档 · ASTRA Relay 智能模型中转站',
    desc: 'ASTRA Relay 接入文档：OpenAI 兼容的 /v1/chat/completions、/v1/responses、/v1/embeddings 与 /v1/models 接口说明、示例代码与计费规则。',
  },
};
function renderIndexHtml(pathname) {
  const p = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const page = LANDING_PAGE_SEO[p];
  if (!page) return INDEX_HTML;
  return INDEX_HTML
    .replace(/<title>[^<]*<\/title>/, `<title>${page.title}</title>`)
    .replace(/<meta name="description" content="[^"]*"/, `<meta name="description" content="${page.desc}"`)
    .replace(/<link rel="canonical" href="[^"]*"/, `<link rel="canonical" href="${SEO_ORIGIN}${p}"`)
    .replace(/<meta property="og:title" content="[^"]*"/, `<meta property="og:title" content="${page.title}"`)
    .replace(/<meta property="og:description" content="[^"]*"/, `<meta property="og:description" content="${page.desc}"`)
    .replace(/<meta property="og:url" content="[^"]*"/, `<meta property="og:url" content="${SEO_ORIGIN}${p}"`)
    .replace(/<meta name="twitter:title" content="[^"]*"/, `<meta name="twitter:title" content="${page.title}"`)
    .replace(/<meta name="twitter:description" content="[^"]*"/, `<meta name="twitter:description" content="${page.desc}"`);
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const u = new URL(req.url, 'http://local');
  let status = 500;
  let note = '';
  let v1Access = null;
  try {
    if (req.method === 'OPTIONS') {
      status = 204;
      res.writeHead(204, CORS);
      return res.end();
    }

    if (req.method === 'GET' && u.pathname === '/robots.txt') {
      status = 200;
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' });
      return res.end(ROBOTS_TXT);
    }

    if (req.method === 'GET' && u.pathname === '/sitemap.xml') {
      status = 200;
      res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' });
      return res.end(SITEMAP_XML);
    }

    if (req.method === 'GET' && u.pathname === '/llms.txt') {
      status = 200;
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' });
      return res.end(LLMS_TXT);
    }

    if (req.method === 'GET' && u.pathname === `/${INDEXNOW_KEY}.txt`) {
      status = 200;
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=86400' });
      return res.end(INDEXNOW_KEY);
    }

    if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(SITE_VERIFICATION_FILES, u.pathname)) {
      status = 200;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600' });
      return res.end(SITE_VERIFICATION_FILES[u.pathname]);
    }

    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/chat' || u.pathname === '/models' || u.pathname === '/docs' || u.pathname === '/account')) {
      status = 200;
      const htmlHeaders = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
      if (u.pathname === '/account') htmlHeaders['x-robots-tag'] = 'noindex, nofollow';
      res.writeHead(200, htmlHeaders);
      return res.end(renderIndexHtml(u.pathname));
    }

    if (req.method === 'GET' && u.pathname === '/health') {
      status = 200;
      const enabled = enabledModels();
      return sendJson(res, 200, {
        status: 'ok',
        service: 'astra-relay',
        models: listedModelIds(),
        sources: enabled.reduce((n, m) => n + m.sources.filter((s) => s.enabled !== false).length, 0),
        registration: registrationOpen(),
        pricing: publicPricing(),
        admin: '/admin',
      });
    }

    if (req.method === 'POST' && u.pathname === '/mpay/notify') {
      let rawBody;
      try { rawBody = await readBody(req, 32 * 1024); }
      catch { status = 413; res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('payload too large'); }
      const checked = verifyMpayCallback({ url: req.url, headers: req.headers, rawBody, secret: mpayEnv.merchantSecret, nonceGuard: mpayCallbackNonceGuard, identity: mpayEnv.merchantKey || 'mpay' });
      if (!checked.ok) {
        status = 401;
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end(checked.code || 'signature invalid');
      }
      const payload = checked.payload || {};
      const callbackEvent = String(req.headers['x-mpay-event'] || '');
      const callbackOrderNo = String(req.headers['x-mpay-order-no'] || '');
      if (payload.event !== 'order.paid' || callbackEvent !== payload.event) {
        status = 400;
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('unsupported event');
      }
      if (!payload.orderNo || !payload.outTradeNo || callbackOrderNo !== String(payload.orderNo)) {
        status = 400;
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('invalid order identifiers');
      }
      const localOrder = growthStore.data.orders.find((order) => order.outTradeNo === String(payload.outTradeNo));
      if (!localOrder || String(localOrder.userId) !== String(payload.attach || '') || String(payload.reallyAmount || '') !== String(payload.amount || '')) {
        status = localOrder ? 409 : 404;
        res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end(localOrder ? 'payment details mismatch' : 'ORDER_NOT_FOUND');
      }
      const paid = growthStore.confirmPaid({
        outTradeNo: payload.outTradeNo, orderNo: payload.orderNo, channel: payload.channel,
        amount: payload.amount, paidAt: payload.paidAt,
      });
      if (!paid.ok) {
        status = paid.code === 'ORDER_NOT_FOUND' ? 404 : 409;
        res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end(paid.code);
      }
      status = 200;
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      return res.end('success');
    }

    if (req.method === 'GET' && u.pathname === '/admin') {
      status = 200;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' });
      return res.end(ADMIN_HTML);
    }

    if (req.method === 'GET' && u.pathname.startsWith('/tools/')) {
      status = 200;
      handleToolDownload(req, res, u);
      status = res.statusCode;
      return;
    }

    if (u.pathname.startsWith('/admin/api/')) {
      await handleAdminApi(req, res, u);
      status = res.statusCode;
      return;
    }

    if (u.pathname.startsWith('/account/api/')) {
      await handleAccountApi(req, res, u);
      status = res.statusCode;
      return;
    }

    if (u.pathname.startsWith('/v1/')) {
      v1Access = { ts: started };
      const r = await handleV1(req, res, u, v1Access);
      status = r.status;
      note = r.note || '';
      return;
    }

    status = 404;
    return sendJson(res, 404, { error: { message: 'Not found', type: 'invalid_request_error' } });
  } catch (e) {
    status = res.headersSent ? 500 : 502;
    note = String((e && e.message) || e);
    if (v1Access) v1Access.error = note;
    if (!res.headersSent) {
      try { sendJson(res, 502, { error: { message: '服务暂时不可用，请稍后重试。', type: 'api_error', code: 'service_unavailable' } }); } catch {}
    } else {
      try { res.end(); } catch {}
    }
  } finally {
    if (v1Access) {
      try {
        addCallRecord({
          ts: v1Access.ts || started,
          method: req.method,
          path: u.pathname,
          status: Number(status) || 0,
          ms: Date.now() - started,
          auth: v1Access.auth,
          ip: v1Access.ip || getClientIp(req),
          ua: v1Access.ua || String(req.headers['user-agent'] || ''),
          keyMask: v1Access.keyMask || '',
          keyHash: v1Access.keyHash || '',
          userId: v1Access.userId || '',
          username: v1Access.username || '',
          keyId: v1Access.keyId || '',
          model: v1Access.model || '',
          resolvedModel: v1Access.resolvedModel || '',
          source: v1Access.source || '',
          stream: !!v1Access.stream,
          tokens: v1Access.tokens || null,
          attempts: v1Access.attempts || 0,
          error: v1Access.error || (status >= 400 ? note : ''),
          blocked: !!v1Access.blocked,
          rateLimited: !!v1Access.rateLimited,
        });
      } catch (e) {
        console.error('[astra-relay] 记录调用失败:', e.message);
      }
    }
    console.log(`[${new Date().toISOString()}] ${req.method} ${u.pathname} -> ${status} ${Date.now() - started}ms ${note}`);
  }
});

// 仅限制客户端请求头和请求体接收时间。保持 server.timeout=0，避免长 SSE 响应被主动中断。
server.requestTimeout = 5 * 60 * 1000;
server.headersTimeout = 60 * 1000;
server.timeout = 0;
server.keepAliveTimeout = 65000;

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[astra-relay] listening on :${PORT}`);
  console.log(`[astra-relay] data dir: ${DATA_DIR} (config: ${CONFIG_FILE})`);
  console.log(`[astra-relay] models: ${config.models.map((m) => `${m.id}(${m.sources.length}源)`).join(', ') || '(空)'}`);
  if (!ENV_ADMIN_PASSWORD) console.log(`[astra-relay] ADMIN_PASSWORD 未设置，后台密码使用配置文件里的值：${config.adminPassword}`);
});
