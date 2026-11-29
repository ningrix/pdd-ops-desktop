'use strict';
/**
 * 客服知识库与聊天日志的本地存储层（纯 Node、零依赖）。
 *
 * 目录：app/userdata/kb/
 *   replies.json     自定义话术（内置话术只在 kb-seed.js，覆盖项也存这里）
 *   config.json      监听 / 自动回复参数（autoReply 默认 false）
 *   chat-log.ndjson  收到的消息与匹配结果，一行一条，追加写
 *
 * 这个文件不 require electron，便于离线断言。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { SEED } = require('./kb-seed');
const { matchReply } = require('./kb-match');

const DEFAULT_CONFIG = {
  enabled: false,
  autoSend: false,          // 旧字段，保留兼容；实际开关用 autoReply
  autoReply: false,         // 自动回复开关，默认关闭
  mallIds: [],
  delayMinMs: 1000,
  delayMaxMs: 3000,
  cooldownSec: 15,
  hourlyCap: 80,
  testMode: true,
  stopWords: ['人工', '转人工', '投诉', '退款', '仅退款', '12315', '差评', '举报', '骗子', '起诉', '曝光'],
};

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }
function repliesFile(dir) { return path.join(dir, 'replies.json'); }
function configFile(dir) { return path.join(dir, 'config.json'); }
function logFile(dir) { return path.join(dir, 'chat-log.ndjson'); }

function readJson(file, fallback) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return v == null ? fallback : v;
  } catch (_) {
    return fallback;
  }
}

function writeJson(file, value, writeJsonAtomic) {
  if (typeof writeJsonAtomic === 'function') return writeJsonAtomic(file, value);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

function asArray(v) {
  if (Array.isArray(v)) return v.map((x) => String(x == null ? '' : x).trim()).filter(Boolean);
  if (typeof v === 'string') {
    return v.split(/[,，、\n]/).map((x) => x.trim()).filter(Boolean);
  }
  return [];
}

function loadCustom(dir) {
  const v = readJson(repliesFile(dir), []);
  return Array.isArray(v) ? v : [];
}

/** 内置 + 自定义合并；同 id 的自定义条目覆盖内置，但 builtin 仍为 true。 */
function loadEntries(dir) {
  const custom = loadCustom(dir);
  const byId = new Map();
  for (const e of custom) {
    if (e && e.id) byId.set(String(e.id), e);
  }
  const out = [];
  for (const s of SEED) {
    const c = byId.get(s.id);
    if (c) {
      out.push(Object.assign({}, s, c, { builtin: true }));
      byId.delete(s.id);
    } else {
      out.push(Object.assign({}, s));
    }
  }
  for (const c of byId.values()) {
    out.push(Object.assign({ builtin: false }, c));
  }
  return out;
}

function saveEntry(dir, input, writeJsonAtomic) {
  const src = input && typeof input === 'object' ? input : {};
  const title = String(src.title || '').trim();
  const body = String(src.body || '').trim();
  if (!title) return { ok: false, error: '标题不能为空' };
  if (!body) return { ok: false, error: '话术内容不能为空' };

  const seed = SEED.find((s) => s.id === src.id);
  const id = seed ? seed.id : (String(src.id || '').trim() || 'kb_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'));
  const entry = {
    id,
    scene: String(src.scene || '通用').trim() || '通用',
    title,
    keywords: asArray(src.keywords),
    exclude: asArray(src.exclude),
    body,
    enabled: src.enabled !== false,
    builtin: !!seed,
    uses: Number(src.uses) || 0,
    createdAt: src.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
  if (!entry.keywords.length) entry.keywords = [entry.title];

  const custom = loadCustom(dir);
  const idx = custom.findIndex((x) => x && x.id === id);
  if (idx >= 0) entry.createdAt = custom[idx].createdAt || entry.createdAt;
  if (idx >= 0) custom[idx] = entry; else custom.push(entry);
  ensureDir(dir);
  writeJson(repliesFile(dir), custom, writeJsonAtomic);
  return { ok: true, entry, builtin: entry.builtin };
}

function deleteEntry(dir, id, writeJsonAtomic) {
  const key = String(id || '');
  if (SEED.some((s) => s.id === key)) {
    return { ok: false, error: '内置话术不能删除，可以停用' };
  }
  const custom = loadCustom(dir);
  const next = custom.filter((x) => !x || x.id !== key);
  if (next.length === custom.length) return { ok: false, error: '话术不存在' };
  ensureDir(dir);
  writeJson(repliesFile(dir), next, writeJsonAtomic);
  return { ok: true };
}

function clamp(n, lo, hi, dflt) {
  const v = Number(n);
  if (!Number.isFinite(v)) return dflt;
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

function getConfig(dir) {
  const raw = readJson(configFile(dir), {});
  const c = Object.assign({}, DEFAULT_CONFIG, raw && typeof raw === 'object' ? raw : {});
  c.enabled = c.enabled === true;
  c.autoSend = false; // 旧字段硬锁
  c.autoReply = c.autoReply === true;
  c.testMode = c.testMode !== false;
  c.mallIds = Array.isArray(c.mallIds) ? c.mallIds.map(String) : [];
  c.delayMinMs = clamp(c.delayMinMs, 1000, 60000, DEFAULT_CONFIG.delayMinMs);
  c.delayMaxMs = clamp(c.delayMaxMs, c.delayMinMs, 120000, DEFAULT_CONFIG.delayMaxMs);
  c.cooldownSec = clamp(c.cooldownSec, 0, 3600, DEFAULT_CONFIG.cooldownSec);
  c.hourlyCap = clamp(c.hourlyCap, 1, 200, DEFAULT_CONFIG.hourlyCap);
  c.stopWords = asArray(c.stopWords);
  return c;
}

function setConfig(dir, patch, writeJsonAtomic) {
  const cur = getConfig(dir);
  const p = patch && typeof patch === 'object' ? patch : {};
  const next = Object.assign({}, cur, p);
  next.autoSend = false; // 旧字段硬锁
  if (p.autoReply !== undefined) next.autoReply = p.autoReply === true;
  if (p.mallIds !== undefined) next.mallIds = Array.isArray(p.mallIds) ? p.mallIds.map(String) : [];
  if (p.stopWords !== undefined) next.stopWords = asArray(p.stopWords);
  next.delayMinMs = clamp(next.delayMinMs, 1000, 60000, DEFAULT_CONFIG.delayMinMs);
  next.delayMaxMs = clamp(next.delayMaxMs, next.delayMinMs, 120000, DEFAULT_CONFIG.delayMaxMs);
  next.cooldownSec = clamp(next.cooldownSec, 0, 3600, DEFAULT_CONFIG.cooldownSec);
  next.hourlyCap = clamp(next.hourlyCap, 1, 200, DEFAULT_CONFIG.hourlyCap);
  if (next.enabled !== true) next.enabled = false;
  ensureDir(dir);
  writeJson(configFile(dir), next, writeJsonAtomic);
  return { ok: true, config: next };
}

function match(dir, text) {
  return matchReply(text, loadEntries(dir));
}

function appendLog(dir, row) {
  try {
    ensureDir(dir);
    const file = logFile(dir);
    fs.appendFileSync(file, JSON.stringify(row || {}) + '\n', 'utf8');
    // 超过 2MB 只保留最后 2000 行，避免无限增长
    try {
      const st = fs.statSync(file);
      if (st.size > 2 * 1024 * 1024) {
        const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
        fs.writeFileSync(file, lines.slice(-2000).join('\n') + '\n', 'utf8');
      }
    } catch (_) { /* ignore */ }
    return true;
  } catch (_) {
    return false;
  }
}

function readLog(dir, limit) {
  // 上限对齐 appendLog 的 2000 行保留量：启动时要靠最近日志恢复 seen，
  // 只读 500 行会漏掉较早的入站消息，重启后可能重放。
  const n = clamp(limit, 1, 2000, 100);
  try {
    const lines = fs.readFileSync(logFile(dir), 'utf8').split('\n').filter(Boolean);
    return lines.slice(-n).reverse().map((line) => {
      try { return JSON.parse(line); } catch (_) { return null; }
    }).filter(Boolean);
  } catch (_) {
    return [];
  }
}

function clearLog(dir) {
  try { fs.unlinkSync(logFile(dir)); return { ok: true }; } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true };
    return { ok: false, error: String(e && e.message || e) };
  }
}

module.exports = {
  DEFAULT_CONFIG,
  loadEntries,
  saveEntry,
  deleteEntry,
  getConfig,
  setConfig,
  match,
  appendLog,
  readLog,
  clearLog,
};
