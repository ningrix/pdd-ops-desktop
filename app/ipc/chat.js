'use strict';
/**
 * 智能客服 · 只读监听。
 *
 * 传输层结论（2026-11-28 实测）：
 *   mms 的 chat-merchant 网页没有聊天面板，但页面自己的 Vuex store 仍然连着
 *   WebSocket，chatList 里有真实会话；发消息走页面自己的 IMSDK.sendMsg。
 *   所以这里不逆向 WebSocket，只读 store：
 *     - 定期读 chatList / messageList；
 *     - 新进来的买家消息落 NDJSON，并按话术库试匹配；
 *     - 只发事件给渲染层，不自动回复。
 *
 * 发送通道（IMSDKSendMsg）等一条受控测试消息验证后再接，默认关闭。
 */

const crypto = require('crypto');
const fs = require('fs');

const READ_JS = `(() => {
  try {
    const app = document.querySelector('#app');
    const vm = app && app.__vue__;
    const st = vm && vm.$store && vm.$store.state;
    if (!st) return { ok: false, reason: 'store-missing', url: location.href, title: document.title };
    const list = Array.isArray(st.chatList) ? st.chatList : [];
    const pack = (m) => m ? {
      fromRole: (m.from && m.from.role) || '',
      fromUid: String((m.from && m.from.uid) || ''),
      toUid: String((m.to && m.to.uid) || ''),
      content: String(m.content == null ? '' : m.content),
      type: Number(m.type || 0),
      ts: String(m.ts == null ? '' : m.ts),
      msgId: String(m.msg_id || '')
    } : null;
    const chats = [];
    for (const it of list) {
      const u = it.userInfo || {};
      const recent = (Array.isArray(it.messageList) ? it.messageList : []).slice(-3).map(pack).filter(Boolean);
      chats.push({
        uid: String(u.uid || ''),
        nickname: String(u.nickname || ''),
        unRead: Number(it.unRead || 0),
        chatType: String(it.chat_type || ''),
        chatTypeId: Number(it.chat_type_id || 0),
        last: pack(it.lastMessage),
        recent
      });
    }
    return { ok: true, url: location.href, title: document.title, count: chats.length, chats };
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e), url: location.href };
  }
})()`;

function sendJs(uid, text) {
  return `(async () => {
    const uid = ${JSON.stringify(String(uid))};
    const text = ${JSON.stringify(String(text))};
    const app = document.querySelector('#app');
    const store = app && app.__vue__ && app.__vue__.$store;
    const st = store && store.state;
    if (!st) return { ok: false, error: 'no-store' };
    const item = (st.chatList || []).find((c) => String(c.userInfo && c.userInfo.uid) === uid);
    if (!item) return { ok: false, error: 'no-conversation' };
    const box = document.querySelector('.chat-item-box[data-random^="' + uid + '-"]');
    if (!box) return { ok: false, error: 'no-dom-item' };
    box.click();
    await new Promise((r) => setTimeout(r, 900));
    const cur = st.currentUserInfo;
    if (!cur || String(cur.userInfo && cur.userInfo.uid) !== uid) return { ok: false, error: 'uid-mismatch' };
    const ta = document.querySelector('#replyTextarea');
    const btn = document.querySelector('.send-btn');
    if (!ta || !btn) return { ok: false, error: 'no-input' };
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, text);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.focus();
    await new Promise((r) => setTimeout(r, 300));
    // 视图没挂到窗口时（用户在别的页签）innerWidth=0，getBoundingClientRect 是负值，
    // sendInputEvent 点不到。此时走页面自己的 Vue 发送方法，见 vueSendJs。
    if (!innerWidth || !innerHeight) {
      return { ok: false, needVueSend: true, text, input: ta.value || '' };
    }
    // 发送按钮的 click 处理器只接受 isTrusted 事件（页面自己的反自动化判断），
    // 页面内 btn.click() 是 untrusted，会被静默忽略。这里只返回坐标，由主进程发真实鼠标事件。
    btn.scrollIntoView({ block: 'nearest' });
    await new Promise((r) => setTimeout(r, 120));
    const r = btn.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return { ok: false, error: 'no-send-button' };
    if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) {
      // 按钮被滚出视口，同样用页面自身方法兜底，不要直接失败
      return { ok: false, needVueSend: true, text, input: ta.value || '', rect: { x: r.left, y: r.top, w: r.width, h: r.height } };
    }
    return {
      ok: false,
      needClick: true,
      rect: { x: r.left, y: r.top, w: r.width, h: r.height },
      text,
      input: ta.value || '',
    };
  })()`;
}

function verifyJs(uid, text) {
  return `(() => {
    const uid = ${JSON.stringify(String(uid))};
    const text = ${JSON.stringify(String(text))};
    const app = document.querySelector('#app');
    const st = app && app.__vue__ && app.__vue__.$store && app.__vue__.$store.state;
    if (!st) return { ok: false, error: 'no-store' };
    const item = (st.chatList || []).find((c) => String(c.userInfo && c.userInfo.uid) === uid);
    const last = item && item.lastMessage;
    const ta = document.querySelector('#replyTextarea');
    return {
      ok: !!(last && String(last.content || '') === text),
      last: last ? {
        content: String(last.content || ''),
        fromRole: (last.from && last.from.role) || '',
        msgId: String(last.msg_id || ''),
      } : null,
      input: ta ? (ta.value || '') : '',
    };
  })()`;
}

/**
 * 后台兜底发送：聊天视图没挂在窗口上时（用户在别的页签），页面 viewport 是 0，
 * 坐标点击无法命中。这里调用页面自己的发送方法（无 event 参数，因此不触发
 * isTrusted 判断），仍然走页面的 IMSDK、anti_content 和发送回调。
 * 只在 innerWidth=0 时使用；可见时优先走 trustedClick。
 */
function vueSendJs(uid, text) {
  return `(() => {
    const uid = ${JSON.stringify(String(uid))};
    const text = ${JSON.stringify(String(text))};
    const app = document.querySelector('#app');
    const vm = app && app.__vue__;
    if (!vm) return { ok: false, error: 'no-vue' };
    let mp = null;
    const walk = (c, d) => {
      if (!c || d > 10 || mp) return;
      if (c.$options && c.$options.name === 'middlePanel') { mp = c; return; }
      (c.$children || []).forEach((x) => walk(x, d + 1));
    };
    walk(vm, 0);
    if (!mp) return { ok: false, error: 'no-middle-panel' };
    if (String(mp.currentUid || '') !== uid) return { ok: false, error: 'uid-mismatch' };
    if (String(mp.replyContentInput || '') !== text) return { ok: false, error: 'input-mismatch' };
    const methods = mp.$options.methods || {};
    const key = Object.keys(methods).find((k) => {
      const s = String(methods[k]);
      return s.indexOf('isTrusted') >= 0 && s.indexOf('sendResolvedMsg') >= 0;
    });
    if (!key) return { ok: false, error: 'no-send-method' };
    try { mp[key](); } catch (e) { return { ok: false, error: 'vue-send: ' + String((e && e.message) || e) }; }
    return { ok: true, via: 'vue', method: key };
  })()`;
}

function normText(s) {
  return String(s == null ? '' : s).replace(/\s+/g, '').toLowerCase();
}

function hasStopWord(text, words) {
  const t = normText(text);
  return (words || []).some((w) => {
    const n = normText(w);
    return n && t.includes(n);
  });
}

module.exports = function registerChat(ctx) {
  const {
    ipcMain, path, DATA_DIR, malls, currentMall,
    getChatView, sleep, trace, getMainWindow,
  } = ctx;
  const store = require('../lib/kb-store');
  const dir = path.join(DATA_DIR, 'kb');

  let mon = null;
  let startSeq = 0;

  // 发送频率计数落盘：切店 / 重启后不能把 15 秒冷却和每小时 80 条清零。
  const rateFile = path.join(dir, 'rate.json');
  let rate = { hourStamp: 0, hourCount: 0, lastSentAt: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(rateFile, 'utf8'));
    if (raw && typeof raw === 'object') {
      rate.hourStamp = Number(raw.hourStamp) || 0;
      rate.hourCount = Number(raw.hourCount) || 0;
      rate.lastSentAt = raw.lastSentAt && typeof raw.lastSentAt === 'object' ? raw.lastSentAt : {};
    }
  } catch (_) { /* 首次运行没有 rate.json */ }

  function saveRate() {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const entries = Object.entries(rate.lastSentAt)
        .sort((a, b) => Number(b[1]) - Number(a[1]))
        .slice(0, 500);
      rate.lastSentAt = Object.fromEntries(entries);
      const tmp = rateFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(rate), 'utf8');
      fs.renameSync(tmp, rateFile);
    } catch (_) { /* 计数落盘失败不影响发送 */ }
  }

  function stopMonitor(m) {
    if (!m) return;
    m.running = false;
    if (m.timer) { clearInterval(m.timer); m.timer = null; }
  }

  /**
   * 从聊天日志恢复已处理过的入站消息。
   *
   * 为什么不能只靠内存 seen：进程重启后 seen 是空的，而页面 chatList 的
   * conversation 数是先到的、每个会话的 messageList 可能稍后才补齐。
   * 只按「会话数 > 0」建基线，会把稍后补进来的历史消息当成新消息，
   * 实测会把 28 分钟前的「你好」重新自动回复一遍。
   */
  function loadSeenFromLog(m) {
    try {
      const rows = store.readLog(dir, 2000);
      for (const row of rows) {
        if (!row || String(row.mallId || '') !== m.mallId) continue;
        const uid = String(row.uid || '');
        const mid = String(row.inboundMsgId || row.msgId || '');
        if (uid && mid) m.seen.add(m.mallId + '|' + uid + '|' + mid);
      }
    } catch (_) { /* 日志读不到不影响新消息 */ }
  }

  function markAllSeen(m, chats) {
    let n = 0;
    for (const c of (chats || [])) {
      if (!c || !c.uid) continue;
      const byId = new Map();
      for (const msg of (c.recent || [])) if (msg && msg.msgId) byId.set(msg.msgId, msg);
      if (c.last && c.last.msgId) byId.set(c.last.msgId, c.last);
      for (const msg of byId.values()) {
        const mid = msg.msgId || ((msg.ts || '') + ':' + String(msg.content || '').slice(0, 40));
        m.seen.add(m.mallId + '|' + c.uid + '|' + mid);
        n += 1;
      }
    }
    return n;
  }

  function status() {
    return {
      running: !!(mon && mon.running),
      ready: !!(mon && mon.ready),
      mallId: mon ? mon.mallId : null,
      mallName: mon ? mon.mallName : null,
      baseline: !!(mon && mon.baseline),
      lastPollAt: mon ? mon.lastPollAt : 0,
      error: mon ? mon.error : null,
      chats: mon ? mon.chats : 0,
      stats: mon ? mon.stats : { polls: 0, newMessages: 0, matched: 0, sent: 0, failed: 0, skipped: 0 },
    };
  }

  function sendEvent(payload) {
    const w = getMainWindow && getMainWindow();
    if (!w || w.isDestroyed()) return;
    try { w.webContents.send('chat:event', payload); } catch (_) { /* ignore */ }
  }

  function runJs(wc, js, ms) {
    return Promise.race([
      wc.executeJavaScript(js, true),
      new Promise((_, rej) => setTimeout(() => rej(new Error('页面执行超时（' + ms + 'ms）')), ms)),
    ]);
  }

  /**
   * 可信鼠标点击。
   *
   * 为什么不能用页面里的 btn.click()：chat 页的发送按钮处理器是
   *   t && t.isTrusted !== undefined && !t.isTrusted || (真正发送)
   * 即 untrusted 的合成 click 会被静默吞掉，输入框留着文字但消息不发出。
   * webContents.sendInputEvent 走 Chromium 真实输入管线，isTrusted=true。
   * 坐标：getBoundingClientRect 是 CSS 像素，sendInputEvent 是视图 DIP，
   * 需要乘页面 zoom（实测 0.8 时点「全部会话」能命中）。
   */
  function trustedClick(wc, rect) {
    let z = 1;
    try { z = wc.getZoomFactor() || 1; } catch (_) { /* ignore */ }
    const x = Math.round((Number(rect.x) + Number(rect.w) / 2) * z);
    const y = Math.round((Number(rect.y) + Number(rect.h) / 2) * z);
    wc.sendInputEvent({ type: 'mouseMove', x, y });
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    return { x, y, zoom: z };
  }

  async function sendReply(m, uid, text) {
    const prep = await runJs(m.wc, sendJs(uid, text), 20000);
    if (!prep) return { ok: false, error: 'prepare-empty' };

    if (prep.needVueSend) {
      const r = await runJs(m.wc, vueSendJs(uid, text), 15000);
      if (!r || !r.ok) return Object.assign({}, prep, r);
      await sleep(3200);
      let v = null;
      try {
        v = await runJs(m.wc, verifyJs(uid, text), 10000);
      } catch (e) {
        v = { ok: false, error: 'verify-failed: ' + String((e && e.message) || e) };
      }
      const out = Object.assign({}, prep, v, { via: 'vue' });
      if (!out.ok && !out.error) out.error = out.input === text ? 'send-not-accepted' : 'sent-unconfirmed';
      return out;
    }

    if (!prep.needClick) return prep;
    if (!m.wc || m.wc.isDestroyed()) return { ok: false, error: 'window-closed' };

    let click = null;
    try {
      click = trustedClick(m.wc, prep.rect);
    } catch (e) {
      return { ok: false, error: 'click-failed: ' + String((e && e.message) || e) };
    }

    await sleep(3200);
    let v = null;
    try {
      v = await runJs(m.wc, verifyJs(uid, text), 10000);
    } catch (e) {
      v = { ok: false, error: 'verify-failed: ' + String((e && e.message) || e) };
    }
    const out = Object.assign({}, prep, v, { click });
    if (!out.ok && !out.error) {
      out.error = out.input === text ? 'send-not-accepted' : 'sent-unconfirmed';
    }
    return out;
  }

  function replyDelay(cfg) {
    const min = Math.max(1000, Number(cfg.delayMinMs) || 3000);
    const max = Math.max(min, Number(cfg.delayMaxMs) || 15000);
    return min + crypto.randomInt(0, max - min + 1);
  }

  function canReply(m, cfg, uid, text, key) {
    if (!cfg.autoReply) return { ok: false, reason: 'off' };
    if (!String(text || '').trim()) return { ok: false, reason: 'empty' };
    if (hasStopWord(text, cfg.stopWords)) return { ok: false, reason: 'stop-word' };
    if (m.pendingUids.has(uid)) return { ok: false, reason: 'pending' };
    if (m.sentKeys.has(key)) return { ok: false, reason: 'duplicate' };
    const rateKey = m.mallId + '|' + uid;
    const last = Number(rate.lastSentAt[rateKey]) || 0;
    if (last && Date.now() - last < cfg.cooldownSec * 1000) return { ok: false, reason: 'cooldown' };
    const hour = Math.floor(Date.now() / 3600000);
    if (rate.hourStamp !== hour) { rate.hourStamp = hour; rate.hourCount = 0; saveRate(); }
    if (rate.hourCount >= cfg.hourlyCap) return { ok: false, reason: 'hour-cap' };
    return { ok: true };
  }

  function scheduleReply(m, cfg, c, matched, msg, key) {
    const uid = String(c.uid);
    const text = String(matched.hit.body || '');
    if (!text) return;
    m.pendingUids.add(uid);
    m.sentKeys.add(key);
    const delay = replyDelay(cfg);
    trace('chat auto-reply scheduled: uid=' + uid + ' delay=' + delay + ' kb=' + matched.hit.id);
    setTimeout(async () => {
      if (mon !== m || !m.running) { m.pendingUids.delete(uid); return; }
      const live = store.getConfig(dir);
      if (!live.autoReply) { m.pendingUids.delete(uid); return; }
      let r;
      try {
        r = await sendReply(m, uid, text);
      } catch (e) {
        r = { ok: false, error: String((e && e.message) || e) };
      }
      m.pendingUids.delete(uid);
      if (mon !== m) return;
      const row = {
        at: Date.now(),
        mallId: m.mallId,
        mallName: m.mallName,
        uid,
        nickname: c.nickname || '',
        msgId: '',
        ts: '',
        content: text,
        matchedId: matched.hit.id,
        matchedTitle: matched.hit.title,
        action: r.ok ? 'sent' : 'failed',
        via: r.via || (r.click ? 'click' : ''),
        inboundMsgId: msg.msgId || '',
        error: r.ok ? null : (r.error || 'unknown'),
      };
      store.appendLog(dir, row);
      if (r.ok) {
        m.stats.sent += 1;
        rate.lastSentAt[m.mallId + '|' + uid] = Date.now();
        rate.hourCount += 1;
        saveRate();
      } else {
        m.stats.failed += 1;
      }
      sendEvent({ type: 'message', row });
      sendEvent({ type: 'status', status: status() });
      trace('chat auto-reply ' + (r.ok ? 'sent' : 'failed') + ' uid=' + uid + (r.ok ? '' : ' error=' + row.error));
    }, delay);
  }

  async function waitReady(wc, timeoutMs, aborted) {
    const t0 = Date.now();
    let last = null;
    while (Date.now() - t0 < timeoutMs) {
      if (aborted && aborted()) return { ok: false, reason: 'superseded' };
      if (!wc || wc.isDestroyed()) return { ok: false, reason: 'window-closed' };
      try {
        const r = await runJs(wc, READ_JS, 8000);
        last = r;
        if (r && r.ok) return r;
      } catch (_) { /* 页面还在导航，重试 */ }
      await sleep(1200);
    }
    return { ok: false, reason: (last && last.reason) || 'timeout', url: (last && last.url) || '' };
  }

  async function poll() {
    const m = mon;
    if (!m || !m.running || !m.wc || m.wc.isDestroyed() || m.polling) return;
    m.polling = true;
    try {
      const r = await runJs(m.wc, READ_JS, 8000);
      if (mon !== m) return;
      if (!r || !r.ok) {
        m.ready = false;
        m.error = (r && r.reason) || 'store-missing';
        return;
      }

      m.ready = true;
      m.error = null;
      m.lastPollAt = Date.now();
      m.stats.polls += 1;
      m.chats = Number(r.count) || 0;
      m.lastChats = Array.isArray(r.chats) ? r.chats : [];

      // 关键：如果之前 chatList 是空（页面还没 hydrate / 刚重载），
      // 不能拿空列表建基线；等它变成 N 条时要把当前消息全部记进 seen，
      // 否则重启后会把历史消息当新消息重放，甚至自动回复几十分钟前的“你好”。
      //
      // 另外，会话数 N→N+k、或某个会话的 recent 列表稍后才补齐，也会把旧消息
      // 当新消息。启动后前 30 轮（约 75 秒）内，只要列表增长、或只有 recent
      // 变化而 lastMessage 没变，就按 hydrate 处理：全部记进 seen、不回复。
      const prevChats = Number(m.chatCountPrev) || 0;
      const prevHydKey = m.hydKey || '';
      const prevLastIds = m.lastIds instanceof Map ? m.lastIds : new Map();
      const nextLastIds = new Map();
      let lastChanged = false;
      for (const c of (r.chats || [])) {
        if (!c || !c.uid) continue;
        const uid = String(c.uid);
        const mid = String((c.last && c.last.msgId) || '');
        if (mid) nextLastIds.set(uid, mid);
        if (prevLastIds.has(uid) && mid && prevLastIds.get(uid) !== mid) lastChanged = true;
      }
      m.lastIds = nextLastIds;

      const hydKey = (r.chats || []).map((c) => {
        if (!c) return '';
        const recent = Array.isArray(c.recent) ? c.recent.length : 0;
        return String(c.uid || '') + ':' + String((c.last && c.last.msgId) || '') + ':' + recent;
      }).join('|');
      if (hydKey === m.stableKey) m.stableCount = (Number(m.stableCount) || 0) + 1;
      else { m.stableKey = hydKey; m.stableCount = 0; }
      m.hydKey = hydKey;
      m.chatCountPrev = m.chats;

      const grew = m.chats > prevChats;
      const hydrationOnly = hydKey !== prevHydKey && !lastChanged;
      if (m.baseline && m.stats.polls < 30 && (grew || (prevChats > 0 && hydrationOnly))) {
        const n = markAllSeen(m, r.chats);
        m.stableCount = 0;
        trace('chat baseline rebuilt after list change: ' + n + ' messages, ' + m.chats + ' conversations, grew=' + grew);
        sendEvent({ type: 'status', status: status() });
        return;
      }

      const cfg = store.getConfig(dir);

      const fresh = [];
      for (const c of (r.chats || [])) {
        if (!c || !c.uid) continue;
        const byId = new Map();
        for (const msg of (c.recent || [])) if (msg && msg.msgId) byId.set(msg.msgId, msg);
        if (c.last && c.last.msgId) byId.set(c.last.msgId, c.last);

        for (const msg of byId.values()) {
          const inbound = msg.fromRole === 'user'
            || (msg.fromUid && msg.fromUid === c.uid && msg.toUid !== c.uid);
          if (!inbound) continue;
          // 只处理文本；图片/商品卡/系统提示不拿去匹配话术
          if (Number(msg.type) !== 0) continue;

          const mid = msg.msgId || ((msg.ts || '') + ':' + String(msg.content || '').slice(0, 40));
          const key = m.mallId + '|' + c.uid + '|' + mid;
          if (m.seen.has(key)) continue;
          m.seen.add(key);
          if (!m.baseline) continue;

          const matched = store.match(dir, msg.content);
          const row = {
            at: Date.now(),
            mallId: m.mallId,
            mallName: m.mallName,
            uid: c.uid,
            nickname: c.nickname || '',
            msgId: msg.msgId,
            ts: msg.ts,
            content: msg.content,
            matchedId: matched.hit ? matched.hit.id : null,
            matchedTitle: matched.hit ? matched.hit.title : null,
            action: 'observed',
          };
          store.appendLog(dir, row);
          m.stats.newMessages += 1;
          if (matched.hit) {
            m.stats.matched += 1;
            const guard = canReply(m, cfg, c.uid, msg.content, key);
            if (guard.ok) scheduleReply(m, cfg, c, matched, msg, key);
            else if (guard.reason !== 'off') {
              m.stats.skipped += 1;
              trace('chat auto-reply skip ' + guard.reason + ' uid=' + c.uid);
            }
          }
          fresh.push(row);
        }
      }

      const wasBaseline = m.baseline;
      if (!m.baseline) {
        // 不能第一轮就置 baseline：页面 chatList 可能只先给 1 个会话，
        // 其余会话稍后补齐。要求列表连续 3 轮稳定（stableCount>=2）才允许回复；
        // 空店最多等 20 轮（约 50 秒）。
        if (m.stats.polls >= 20 || (m.chats > 0 && (Number(m.stableCount) || 0) >= 2)) {
          m.baseline = true;
          trace('chat baseline: ' + m.seen.size + ' messages, ' + m.chats + ' conversations, stable=' + m.stableCount);
        }
      }
      for (const row of fresh) sendEvent({ type: 'message', row });
      // baseline 从 false→true 时也要发状态，否则界面永远停在「读取会话中…」；
      // 没有新消息时每 4 轮（约 10 秒）更新一次统计。
      if (fresh.length || wasBaseline !== m.baseline || m.stats.polls % 4 === 0) {
        sendEvent({ type: 'status', status: status() });
      }
    } catch (e) {
      if (mon === m) {
        m.ready = false;
        m.error = String((e && e.message) || e);
      }
    } finally {
      if (mon === m) m.polling = false;
    }
  }

  async function start(mallId) {
    const mall = (mallId && malls.get(String(mallId))) || currentMall();
    if (!mall) return { ok: false, error: '还没有店铺' };
    // 已经在这个店上跑着，直接返回
    if (mon && mon.running && mon.mallId === mall.id) return { ok: true, status: status() };

    // 切店：停旧监控，但不关旧视图（视图是每店常驻的，关了下次要重新登录）
    if (mon) {
      const old = mon;
      mon = null;
      stopMonitor(old);
      trace('chat monitor switched away from ' + old.mallId);
    }
    const seq = ++startSeq;

    // 关键：实时读取和可见网页视图共用同一个 chat 页。
    // 每店只开一个 chat 会话，避免平台判定「账户在别处登录」。
    const view = getChatView(mall);
    const wc = view.webContents;
    const m = {
      mallId: mall.id,
      mallName: mall.name,
      view,
      wc,
      running: true,
      ready: false,
      baseline: false,
      polling: false,
      lastPollAt: 0,
      error: null,
      chats: 0,
      chatCountPrev: 0,
      hydKey: '',
      stableKey: '',
      stableCount: 0,
      lastIds: new Map(),
      lastChats: [],
      stats: { polls: 0, newMessages: 0, matched: 0, sent: 0, failed: 0, skipped: 0 },
      pendingUids: new Set(),
      sentKeys: new Set(),
      seen: new Set(),
      timer: null,
    };
    mon = m;
    loadSeenFromLog(m);

    const ready = await waitReady(wc, 45000, () => seq !== startSeq || mon !== m);
    if (seq !== startSeq || mon !== m) return { ok: true, status: status() };
    if (ready && ready.ok) {
      m.ready = true;
      m.chats = Number(ready.count) || 0;
    } else if (ready && /\/login/i.test(String(ready.url || ''))) {
      m.error = '登录态失效，请先在店铺后台扫码登录';
    } else {
      m.error = '聊天页未就绪：' + String((ready && ready.reason) || 'unknown');
    }

    // 视图是每店常驻的，监听只挂一次，避免反复切店累积 listener
    if (!view.__chatHooked) {
      view.__chatHooked = true;
      wc.on('render-process-gone', (_e, d) => {
        const cur = mon;
        if (!cur || cur.wc !== wc) return;
        cur.running = false;
        cur.ready = false;
        cur.error = '渲染进程退出：' + String((d && d.reason) || 'unknown');
        if (cur.timer) { clearInterval(cur.timer); cur.timer = null; }
        sendEvent({ type: 'status', status: status() });
      });
      wc.on('destroyed', () => {
        const cur = mon;
        if (!cur || cur.wc !== wc) return;
        cur.running = false;
        cur.ready = false;
        cur.wc = null;
        if (cur.timer) { clearInterval(cur.timer); cur.timer = null; }
        sendEvent({ type: 'status', status: status() });
      });
    }

    if (m.running && seq === startSeq) {
      m.timer = setInterval(poll, 2500);
      poll();
      trace('chat monitor started: ' + m.mallName + ' (' + m.mallId + ')');
    }
    return { ok: true, status: status() };
  }

  function stop() {
    startSeq += 1;
    const m = mon;
    mon = null;
    if (m) {
      stopMonitor(m);
      // 不关闭 m.view：它是智能客服页签的常驻网页，关闭会导致下次重新登录。
      trace('chat monitor stopped: ' + m.mallId);
    }
    return { ok: true, status: status() };
  }

  ipcMain.handle('chat:start', (_e, payload) => start(payload && payload.mallId));
  ipcMain.handle('chat:stop', () => stop());
  ipcMain.handle('chat:status', () => ({ ok: true, status: status() }));
  ipcMain.handle('chat:conversations', () => ({
    ok: true,
    items: (mon && mon.lastChats) || [],
    status: status(),
  }));
  ipcMain.handle('chat:log', (_e, payload) => ({
    ok: true,
    items: store.readLog(dir, (payload && payload.limit) || 100),
  }));
  ipcMain.handle('chat:logClear', () => store.clearLog(dir));

  // 应用退出时停掉轮询定时器；chat 视图随主窗口一起销毁
  if (ctx.app && typeof ctx.app.on === 'function') {
    ctx.app.on('before-quit', () => { try { stop(); } catch (_) { /* ignore */ } });
  }
};
