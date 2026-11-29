'use strict';
/**
 * 客服知识库 IPC：话术增删改查、试匹配、监听参数。
 *
 * 这里只碰本地 JSON，不碰平台、不发消息。
 * 发送通道的开关被 kb-store.getConfig() 强制钉死为 autoSend:false。
 */
module.exports = function registerKb(ctx) {
  const { ipcMain, path, DATA_DIR, writeJsonAtomic, trace } = ctx;
  const store = require('../lib/kb-store');
  const dir = path.join(DATA_DIR, 'kb');

  const fail = (where, e) => {
    trace('kb ' + where + ' fail: ' + (e && e.stack || e));
    return { ok: false, error: String(e && e.message || e) };
  };

  ipcMain.handle('kb:list', () => {
    try {
      return { ok: true, items: store.loadEntries(dir), config: store.getConfig(dir) };
    } catch (e) { return fail('list', e); }
  });

  ipcMain.handle('kb:save', (_e, entry) => {
    try {
      const r = store.saveEntry(dir, entry, writeJsonAtomic);
      trace('kb save ' + (r && r.entry ? r.entry.id : '?') + ' ok=' + !!(r && r.ok));
      return r;
    } catch (e) { return fail('save', e); }
  });

  ipcMain.handle('kb:delete', (_e, id) => {
    try { return store.deleteEntry(dir, id, writeJsonAtomic); } catch (e) { return fail('delete', e); }
  });

  ipcMain.handle('kb:test', (_e, payload) => {
    try {
      const text = String((payload && payload.text) || '');
      const r = store.match(dir, text);
      return { ok: true, text, hit: r.hit, score: r.score, hitKeywords: r.hitKeywords, candidates: r.candidates };
    } catch (e) { return fail('test', e); }
  });

  ipcMain.handle('chat:config', () => {
    try { return { ok: true, config: store.getConfig(dir) }; } catch (e) { return fail('config', e); }
  });

  ipcMain.handle('chat:configSet', (_e, patch) => {
    try { return store.setConfig(dir, patch, writeJsonAtomic); } catch (e) { return fail('configSet', e); }
  });
};
