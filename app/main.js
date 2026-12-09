'use strict';

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const os = require('os');

const TRACE_FILE = path.join(os.tmpdir(), 'pdd-trace.log');
// 打包态额外落一份到 exe 同级：目标机的 %TEMP% 有时写不进去，启动问题就完全看不到。
// 源码态不写，避免污染 app/ 目录。
const BOOT_FILE = (!process.defaultApp && process.resourcesPath)
  ? path.join(path.dirname(process.execPath), 'boot.log')
  : null;
const DEFAULT_MALL_ZOOM = 0.7; // 小屏默认：内容更紧凑
/**
 * 店铺视图缩放。大屏/高 DPI 下发糊的根因是「系统缩放 × 页面缩放」得到非整数比例：
 * 例如 1.5 × 0.7 = 1.05，Chromium 只能做子像素重采样，文字就糊。
 * 所以高 DPI / 大屏默认用 1.0（整数页面缩放），让 Chromium 按真实设备像素渲染。
 * 用户可以在 设置 → 性能 里手动选 70%–100% 或「自动」。
 */
function effectiveMallZoom() {
  const v = Number(userSettings.mallZoom);
  if (Number.isFinite(v) && v >= 0.5 && v <= 2) return v;
  try {
    const d = screen.getPrimaryDisplay();
    const sf = d.scaleFactor || 1;
    const physicalW = Math.round((d.workAreaSize.width || 0) * sf);
    if (sf >= 1.25 || physicalW >= 2560) return 1;
  } catch (_) { /* ignore */ }
  return DEFAULT_MALL_ZOOM;
}
/**
 * 登录页必须用整数缩放，且只能用 1.0。
 *
 * 0.7 会让 Chromium 对页面里的位图（登录二维码）做双线性重采样，
 * 二维码模块边缘被插值成灰边；登录页二维码本身只有 120×120 CSS，
 * 0.7 缩放下设备像素只剩 ~159，手机上很难扫。
 * 1.0 时约 227 设备像素且不重采样；试过 2.0，二维码更大但登录页
 * 设计宽度 1128 会被压进 608 的视口，出现横向滚动，弃用。
 * 另：登录页额外注入 canvas{image-rendering:crisp-edges} 保边。
 */
const LOGIN_ZOOM = 1;
const loginCssInjected = new WeakSet();
function ensureLoginQrCss(wc) {
  if (!wc || wc.isDestroyed()) return;
  let login = false;
  try { login = isLoginUrl(wc.getURL()); } catch (_) { /* ignore */ }
  if (!login || loginCssInjected.has(wc)) return;
  loginCssInjected.add(wc);
  try {
    const p = wc.insertCSS('canvas{image-rendering:-webkit-optimize-contrast;image-rendering:crisp-edges;}', { cssOrigin: 'user' });
    if (p && p.catch) p.catch(() => { /* ignore */ });
  } catch (_) { /* ignore */ }
}
function isLoginUrl(u) {
  return /\/login(?:[\/?#]|$)/i.test(String(u || ''));
}
function mallZoomFor(url) {
  return isLoginUrl(url) ? LOGIN_ZOOM : effectiveMallZoom();
}
function applyMallZoom(wc) {
  if (!wc || wc.isDestroyed()) return;
  let z = DEFAULT_MALL_ZOOM;
  try { z = mallZoomFor(wc.getURL()); } catch (_) { /* ignore */ }
  try { wc.setZoomFactor(z); } catch (_) { /* ignore */ }
}
function trace(m) {
  const line = new Date().toISOString().slice(11, 23) + ' ' + m + '\n';
  try {
    fs.appendFileSync(TRACE_FILE, line);
  } catch (_) { /* ignore */ }
  if (BOOT_FILE) {
    try { fs.appendFileSync(BOOT_FILE, line); } catch (_) { /* ignore */ }
  }
}
try { fs.writeFileSync(TRACE_FILE, ''); } catch (_) { /* ignore */ }
trace('module start');

const { app, BrowserWindow, WebContentsView, ipcMain, session, shell, Menu, screen, dialog } = require('electron');
trace('electron required');

// 本环境（WorkBuddy 沙箱）必须关闭 Chromium 沙箱，否则 Electron 原生层会访问违例
app.commandLine.appendSwitch('no-sandbox');

// GPU 加速的开关要等 DATA_DIR 确定、读到用户配置后再决定（见下方 DATA_DIR 之后）。
// 注意：disableHardwareAcceleration 必须在 app ready 之前调用，运行中改不了，所以只能走"重启生效"。

/**
 * 打包态默认开 CDP 调试端口。
 *
 * 为什么需要：空白新建的图片上传走 CDP 的 DOM.setFileInputFiles（页面 JS 做不到这件事），
 * 而下面的 debugPort() 只从 argv 读 --remote-debugging-port。源码态由 restart-app.ps1
 * 显式传参；安装版从桌面快捷方式启动没有这个参数，会直接报「应用启动时没开调试端口」，
 * 表现为本地上传按钮点了没反应。
 *
 * 只在 app.isPackaged 时兜底，源码态行为完全不变。端口被占时 Chromium 会静默失败，
 * 不崩主进程。
 */
if (app.isPackaged && !process.argv.some((x) => /^--remote-debugging-port=/.test(x))) {
  app.commandLine.appendSwitch('remote-debugging-port', '9333');
}
trace('switches applied');

// ---------------------------------------------------------------- 数据目录
// 实测 %APPDATA% 下写文件会被系统拒绝（EPERM），导致：
//   · malls.json 写不进去 → 店铺列表每次重启丢失
//   · Partitions 目录建不了 → 登录态不落盘 → 每次都要重新扫码
// 因此把所有数据放到应用自己目录下，绕开这个限制，同时实现"绿色便携"。
/**
 * 强制某个 session 直连。
 * 本机有系统代理（HTTP_PROXY=127.0.0.1:7897），Electron 会继承；
 * 拼多多的图片 / 字体 CDN 走代理会被 ERR_CONNECTION_CLOSED 掐断，
 * 表现就是「发布页只渲染站点框架、主图计数一直 0/10」。
 * 这些请求本来就在国内直连，显式 direct 即可。
 */
function applyDirectProxy(sess) {
  try { sess.setProxy({ mode: 'direct' }); } catch (e) { trace('setProxy fail: ' + ((e && e.message) || e)); }
}

/**
 * 数据目录。
 *
 * 源码态：`app/userdata` —— 保持原行为，登录态、采集箱、资金快照都在这，不要动。
 * 打包态：`__dirname` 落在 `resources/app.asar` 内部，asar 是只读的。
 *   继续用它会静默失败：malls.json 写不进去、Partitions 建不了，
 *   症状就是「添加店铺没反应」「每次重启都要重新扫码」。
 *   因此改为逐个候选做写入探针，第一个成功的就用：
 *     ① %APPDATA%\pdd-ops-desktop  —— 卸载/升级不删数据
 *     ② %LOCALAPPDATA%\pdd-ops-desktop
 *     ③ exe 同级 userdata          —— 便携/兜底
 *
 * 选 %APPDATA% 而不是安装目录，是为了配合 NSIS 的 deleteAppDataOnUninstall=false：
 * 重装应用不会把店铺与采集箱带走。
 */
function pickDataDir() {
  if (!app.isPackaged) return path.join(__dirname, 'userdata');
  const cands = [];
  try { cands.push(path.join(app.getPath('appData'), 'pdd-ops-desktop')); } catch (_) { /* ignore */ }
  if (process.env.LOCALAPPDATA) cands.push(path.join(process.env.LOCALAPPDATA, 'pdd-ops-desktop'));
  cands.push(path.join(path.dirname(process.execPath), 'userdata'));
  trace('pickDataDir cands=' + JSON.stringify(cands));
  for (const d of cands) {
    try {
      trace('try dir ' + d);
      fs.mkdirSync(d, { recursive: true });
      const probe = path.join(d, '.wtest');
      fs.writeFileSync(probe, 'ok');
      trace('probe written ' + probe);
      fs.unlinkSync(probe);
      trace('probe removed, using ' + d);
      return d;
    } catch (e) {
      trace('dir fail ' + d + ' :: ' + ((e && e.message) || e));
    }
  }
  trace('all candidates failed, fallback ' + cands[0]);
  return cands[0];
}
const DATA_DIR = pickDataDir();

/**
 * 用户设置（性能开关等）。必须在创建任何窗口之前读出来 —— GPU 开关一旦错过
 * ready 前这个时机就再也改不了了，只能重启。
 */
const USER_SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
let userSettings = {};
try { userSettings = JSON.parse(fs.readFileSync(USER_SETTINGS_FILE, 'utf8')) || {}; } catch (_) { /* 首次运行 */ }

/**
 * GPU 加速：默认开（打包态和源码态都开）。
 *
 * 为什么改：源码态以前一律 disableHardwareAcceleration，加上启动脚本里的
 * --disable-gpu，Paint 和图层合成全落 CPU —— 动画、滚动、Canvas 必然掉帧，
 * 这就是「界面特别卡」的根因（见 AGENTS §13）。
 *
 * 仍然保留关掉的入口，但要显式给：
 *   · 命令行带 --disable-gpu（app\启动-兼容模式.bat、restart-app.ps1 -Compat）
 *   · 设置里把 disableGpu 置 true（设置 → 性能）
 * 显卡驱动老旧的机器用兼容模式启动即可。
 */
const gpuDisabledByFlag = process.argv.some((x) => x === '--disable-gpu');
if (gpuDisabledByFlag || userSettings.disableGpu === true) {
  app.disableHardwareAcceleration();
  trace('hardware acceleration: OFF' + (gpuDisabledByFlag ? ' (--disable-gpu)' : ' (settings)'));
} else {
  trace('hardware acceleration: ON');
}
trace('user settings: ' + JSON.stringify(userSettings));
const FINANCE_DIR = path.join(DATA_DIR, 'finance');
const FINANCE_SNAPSHOT_DIR = path.join(FINANCE_DIR, 'snapshots');
// 商品检测：每个店铺一个「商品包」文件，另有一份索引记录上次检测时间
const RISK_DIR = path.join(DATA_DIR, 'risk');
const RISK_INDEX_FILE = path.join(RISK_DIR, 'index.json');
// 售后文案库：模板按场景归类，带举证清单与使用结果回写
const APPEAL_DIR = path.join(DATA_DIR, 'appeal');
const APPEAL_TEMPLATES_FILE = path.join(APPEAL_DIR, 'templates.json');
const FINANCE_COSTS_FILE = path.join(FINANCE_DIR, 'costs.json');
const FINANCE_PRODUCT_COSTS_FILE = path.join(FINANCE_DIR, 'product-costs.json');
const FINANCE_ORDERS_FILE = path.join(FINANCE_DIR, 'orders-latest.json');
const FINANCE_FEES_FILE = path.join(FINANCE_DIR, 'fees.json');
const FINANCE_RETURNS_FILE = path.join(FINANCE_DIR, 'returns-manual.json');
// 退货物流轨迹缓存：只有「在途售后」能取到（详情页 SSR），已完成退款取不到
const FINANCE_TRACES_FILE = path.join(FINANCE_DIR, 'return-traces.json');

/**
 * 退货快递公司解析（只输出已核实的名称，查不到就留空让用户填）。
 * 已核实：
 *   44 → 顺丰快递（售后详情页「快递公司:顺丰快递」）
 *   85 → 圆通快递（orderDetail shipping_id=85 / shipping_name=圆通快递）
 *   115 → 中通快递（售后详情页「快递公司:中通快递」，单号 79161244212912）
 * 单号前缀：SF → 顺丰，YT → 圆通，79 开头 12 位 → 中通。
 * 其余一律返回空字符串，不再显示「快递#id」这种半成品。
 */
const CARRIER_BY_ID = { 44: '顺丰快递', 85: '圆通快递', 115: '中通快递' };
const FINANCE_CARRIER_FILE = path.join(FINANCE_DIR, 'carriers-learned.json');

function loadCarrierLearned() {
  try {
    if (!fs.existsSync(FINANCE_CARRIER_FILE)) return {};
    const o = JSON.parse(fs.readFileSync(FINANCE_CARRIER_FILE, 'utf8'));
    return o && typeof o === 'object' ? o : {};
  } catch (_) { return {}; }
}

function saveCarrierLearned(o) {
  try { writeJsonAtomic(FINANCE_CARRIER_FILE, o); } catch (_) { /* ignore */ }
}

function carrierOf(carrierId, returnSn, learned) {
  const id = Number(carrierId);
  if (learned && id > 0 && learned[id]) return learned[id];
  if (id > 0 && CARRIER_BY_ID[id]) return CARRIER_BY_ID[id];
  const sn = String(returnSn || '').toUpperCase();
  if (sn.startsWith('SF')) return '顺丰快递';
  if (sn.startsWith('YT')) return '圆通快递';
  if (/^79\d{12}$/.test(sn)) return '中通快递';
  return '';
}
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) { /* ignore */ }
try { fs.mkdirSync(FINANCE_SNAPSHOT_DIR, { recursive: true }); } catch (_) { /* ignore */ }
app.setPath('userData', DATA_DIR);
try { app.setPath('sessionData', DATA_DIR); } catch (_) { /* ignore */ }
trace('userData -> ' + DATA_DIR);

// ---------------------------------------------------------------- 单实例锁
// 必须只允许一个实例：多开会互相抢 malls.json（写文件报 EPERM）和同一批 session 目录，
// 表现为店铺列表丢失、登录态被覆盖。
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  trace('another instance is running, quitting this one');
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

const MMS_HOME = 'https://mms.pinduoduo.com/home/';
const STORE_FILE = () => path.join(app.getPath('userData'), 'malls.json');

/**
 * 内嵌视图的 UA 处理。
 *
 * ⚠ 不要改成「写死干净 Chrome UA」：实测改 UA 会把已登录店铺踢下线
 * （UA 参与平台会话指纹）。2026-11-22 试过一次，阿泽made 当场掉登录。
 *
 * 现状：只剥 Electron 字样。实测这个正则对主视图并不总生效，
 * UA 里仍可能带 `pdd-ops-desktop/... Electron/...` —— 已知，先不动：
 * 它不影响功能，而改它会掉登录。
 */
function stripElectronUA(wc) {
  try {
    const ua = wc.getUserAgent().replace(/\sElectron\/[\d.]+/i, '');
    wc.setUserAgent(ua);
  } catch (_) { /* ignore */ }
}

let mainWindow = null;
/** @type {Map<string, {id:string,name:string,view:WebContentsView,partition:string}>} */
const malls = new Map();
let activeId = null;
let viewVisible = true;
let attachedId = null;
let viewBounds = { x: 340, y: 88, width: 900, height: 760 };

// ---------------------------------------------------------------- 存储
function loadMalls() {
  try {
    if (!fs.existsSync(STORE_FILE())) return [];
    const arr = JSON.parse(fs.readFileSync(STORE_FILE(), 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

let lastSaveError = null;

/**
 * 把采集箱条目的源店铺与当前店铺列表对齐。
 * 源店已不存在时：清掉 sourceMallId、保留 sourceMallName、置 sourceMallGone。
 * 这样删店 / 改名 / 换新店都不会留下指向空店的死引用，也不需要人工改 JSON。
 */
function reconcilePoolSourceMalls() {
  try {
    const poolMod = require('./lib/pool');
    const live = new Set(malls.keys());
    let changed = 0;
    // 注意：pool.list() 返回的是脱敏形状，不含 sourceMallId，必须读原始文件。
    const rawFile = path.join(DATA_DIR, 'pool.json');
    // 首次启动（新装的机器）还没有采集箱，这不是错误，直接跳过
    if (!fs.existsSync(rawFile)) return 0;
    const rawList = JSON.parse(fs.readFileSync(rawFile, 'utf8'));
    for (const it of (Array.isArray(rawList) ? rawList : [])) {
      const srcId = it.sourceMallId;
      if (srcId && !live.has(srcId) && !it.sourceMallGone) {
        poolMod.update(it.id, { sourceMallId: null, sourceMallGone: true });
        changed += 1;
      }
    }
    if (changed) log('warn', '采集箱里有 ' + changed + ' 条的源店铺已删除，已标记');
    return changed;
  } catch (e) {
    trace('reconcilePoolSourceMalls FAIL: ' + ((e && e.message) || e));
    return 0;
  }
}

function saveMalls() {
  try {
    const p = STORE_FILE();
    writeJsonAtomic(p, [...malls.values()].map((m) => ({ id: m.id, name: m.name })));
    lastSaveError = null;
    trace('saveMalls ok -> ' + p);
  } catch (e) {
    lastSaveError = String((e && e.message) || e);
    trace('saveMalls FAIL: ' + lastSaveError);
  }
}

// ---------------------------------------------------------------- 资金快照
function financeDay(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/**
 * 本地月份 YYYY-MM。
 * 不能用 toISOString().slice(0,7)：那是 UTC 月份，在 Asia/Shanghai 的
 * 每月 1 日 00:00–08:00 会算成上个月（差一整个月的账）。
 */
function financeMonth(ts) {
  const d = new Date(ts == null ? Date.now() : ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

function financeDataDate(stores) {
  const dates = [];
  for (const s of (stores || [])) {
    for (const d of (s.daily || [])) if (d && d.date) dates.push(String(d.date).slice(0, 10));
    for (const d of (s.days || [])) if (d && d.date) dates.push(String(d.date).slice(0, 10));
  }
  return dates.length ? dates.sort().pop() : null;
}

function yuanTextToFen(s) {
  const v = String(s == null ? '' : s).replace(/[^0-9.-]/g, '');
  if (!v) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function orderTimeTextToUnix(s) {
  const m = String(s || '').match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/);
  if (!m) return null;
  const t = new Date(m[1] + 'T' + m[2] + ':00').getTime();
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

function saveFinanceSnapshot(data) {
  try {
    const at = Number(data.at) || Date.now();
    const day = financeDay(at);
    const dataDate = financeDataDate(data.stores || []);
    const payload = {
      version: 1,
      collectedAt: at,
      dataDate,
      month: data.month || financeMonth(at),
      aggregate: data.aggregate || null,
      stores: data.stores || [],
    };
    const snapshotFile = path.join(FINANCE_SNAPSHOT_DIR, 'snapshot-' + day + '.json');
    writeJsonAtomic(snapshotFile, payload);
    const index = {
      version: 1,
      lastCollectedAt: at,
      dataDate,
      dataMonth: data.month || financeMonth(at),
      storeCount: (data.stores || []).length,
      okCount: (data.stores || []).filter((s) => !s.error).length,
      file: path.basename(snapshotFile),
      stores: (data.stores || []).map((s) => ({
        mallId: s.mallId,
        mallName: s.mallName,
        account: s.account || null,
        error: s.error || null,
        balance: s.balance ? {
          cash: s.balance.cash,
          cashAvailable: s.balance.cashAvailable,
          market: s.balance.market,
          deposit: s.balance.deposit,
        } : null,
      })),
    };
    writeJsonAtomic(path.join(FINANCE_DIR, 'index.json'), index);
    return { ok: true, file: snapshotFile, index };
  } catch (e) {
    trace('saveFinanceSnapshot FAIL: ' + ((e && e.message) || e));
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function readFinanceSnapshot() {
  try {
    const indexFile = path.join(FINANCE_DIR, 'index.json');
    if (!fs.existsSync(indexFile)) return { ok: false, error: '还没有资金快照' };
    const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    const file = path.join(FINANCE_SNAPSHOT_DIR, index.file || '');
    if (!index.file || !fs.existsSync(file)) return { ok: false, index, error: '快照文件不存在' };
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ok: true, index, data };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function loadFinanceCosts() {
  try {
    if (!fs.existsSync(FINANCE_COSTS_FILE)) return [];
    const arr = JSON.parse(fs.readFileSync(FINANCE_COSTS_FILE, 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

function saveFinanceCosts(arr) {
  fs.mkdirSync(FINANCE_DIR, { recursive: true });
  writeJsonAtomic(FINANCE_COSTS_FILE, arr);
}

function writeJsonAtomic(file, obj) {
  // 原子写 JSON：先写 .tmp 再 rename，避免进程被杀时留下半截 JSON（Z-1）。
  // 之前只有 costs.json 是这么写的，其余落盘文件崩在半截会让读侧静默回退空数据。
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function loadProductCosts() {
  try {
    if (!fs.existsSync(FINANCE_PRODUCT_COSTS_FILE)) return [];
    const arr = JSON.parse(fs.readFileSync(FINANCE_PRODUCT_COSTS_FILE, 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch (_) { return []; }
}

function saveProductCosts(arr) {
  writeJsonAtomic(FINANCE_PRODUCT_COSTS_FILE, arr);
}

function saveFinanceOrders(data) {
  try {
    writeJsonAtomic(FINANCE_ORDERS_FILE, data);
    return true;
  } catch (e) {
    trace('saveFinanceOrders FAIL: ' + ((e && e.message) || e));
    return false;
  }
}

function readFinanceOrders() {
  try {
    if (!fs.existsSync(FINANCE_ORDERS_FILE)) return { ok: false, error: '还没有商品贡献数据' };
    return { ok: true, data: JSON.parse(fs.readFileSync(FINANCE_ORDERS_FILE, 'utf8')) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function readFinanceFees() {
  try {
    if (!fs.existsSync(FINANCE_FEES_FILE)) {
      return { platformRate: 0.006, promotionPerOrder: 0, shippingPerOrder: 0, packagingPerOrder: 0 };
    }
    const x = JSON.parse(fs.readFileSync(FINANCE_FEES_FILE, 'utf8'));
    return {
      platformRate: Number(x.platformRate) >= 0 ? Number(x.platformRate) : 0.006,
      promotionPerOrder: Number(x.promotionPerOrder) || 0,
      shippingPerOrder: Number(x.shippingPerOrder) || 0,
      packagingPerOrder: Number(x.packagingPerOrder) || 0,
    };
  } catch (_) {
    return { platformRate: 0.006, promotionPerOrder: 0, shippingPerOrder: 0, packagingPerOrder: 0 };
  }
}

function saveFinanceFees(x) {
  const v = {
    platformRate: Number(x && x.platformRate) >= 0 ? Number(x.platformRate) : 0.006,
    promotionPerOrder: Math.round(Number(x && x.promotionPerOrder) || 0),
    shippingPerOrder: Math.round(Number(x && x.shippingPerOrder) || 0),
    packagingPerOrder: Math.round(Number(x && x.packagingPerOrder) || 0),
  };
  writeJsonAtomic(FINANCE_FEES_FILE, v);
  return v;
}

function log(level, msg) {
  // 用本地时间，和渲染层 toTimeString() 保持一致。
  // 之前这里用 toISOString()（UTC），同一条日志框里会跳 8 小时。
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const t = p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
  const line = { t, level, msg: String(msg) };
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('log', line); } catch (_) { /* ignore */ }
  }
  trace('[' + level + '] ' + line.msg);
}

// ---------------------------------------------------------------- 店铺视图
// ---------------------------------------------------------------- 账单下载接管
// 对账中心的「下载账单」是 JS 触发的浏览器下载，没 href 可抓。
// 只能在 session 层接管 will-download，落盘到 app\userdata\bills\。
let lastBillDownload = null;

function attachDownloadHandler(sess) {
  try {
    sess.on('will-download', (event, item) => {
      try {
        const dir = path.join(DATA_DIR, 'bills');
        fs.mkdirSync(dir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const raw = String(item.getFilename() || 'bill.xlsx');
        const safe = raw.replace(/[\\\\/:*?"<>|]/g, '_');
        const full = path.join(dir, stamp + '-' + safe);
        item.setSavePath(full);
        item.once('done', (_e, state) => {
          if (state === 'completed') {
            let size = 0;
            try { size = fs.statSync(full).size; } catch (_) {}
            lastBillDownload = { path: full, name: safe, at: Date.now(), size };
            log('ok', '账单已下载: ' + safe + '（' + Math.round(size / 1024) + ' KB）');
            if (mainWindow && !mainWindow.isDestroyed()) {
              try { mainWindow.webContents.send('bill:downloaded', lastBillDownload); } catch (_) {}
            }
          } else {
            log('err', '账单下载失败: ' + state);
          }
        });
      } catch (e) { trace('download handler error: ' + e.message); }
    });
  } catch (e) { trace('attach download fail: ' + e.message); }
}

function createMall(name, forcedId) {
  const id = forcedId || ('mall_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5));
  const partition = 'persist:' + id;

  const sess = session.fromPartition(partition);
  applyDirectProxy(sess);
  sess.setPermissionRequestHandler((_wc, _perm, cb) => cb(true));
  attachDownloadHandler(sess);
  trace('session ready ' + partition);

  const view = new WebContentsView({
    webPreferences: {
      partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  trace('view created');

  try {
    stripElectronUA(view.webContents);
  } catch (_) { /* ignore */ }
  try { applyMallZoom(view.webContents); } catch (_) { /* ignore */ }

  view.webContents.on('did-finish-load', () => {
    // 不同子域（mms / cashier）会重置 zoom，每次加载完成都重新压回；
    // 登录页例外：整数缩放，二维码才不会被重采样糊掉
    applyMallZoom(view.webContents);
    ensureLoginQrCss(view.webContents);
    log('info', '[' + name + '] 加载完成: ' + view.webContents.getURL().slice(0, 90));
  });
  view.webContents.on('did-navigate', (_e, url) => {
    log('info', '[' + name + '] 导航: ' + String(url).slice(0, 110));
    // 登录成功后会跳到 /home/，这里要把 0.7 重新套回去
    applyMallZoom(view.webContents);
  });
  view.webContents.on('did-navigate-in-page', () => {
    applyMallZoom(view.webContents);
  });
  view.webContents.on('did-fail-load', (_e, code, desc) => {
    if (code === -3) return;
    log('warn', '[' + name + '] 加载失败 ' + code + ' ' + desc);
  });

  view.webContents.loadURL(MMS_HOME);
  trace('loadURL called');

  const mall = { id, name, view, partition };
  malls.set(id, mall);
  saveMalls();
  log('ok', '店铺「' + name + '」已创建（独立 session: ' + partition + '）');
  return { id, name };
}

function currentMall() {
  if (activeId && malls.has(activeId)) return malls.get(activeId);
  return malls.values().next().value || null;
}

/**
 * 把键盘焦点还给主窗口（HTML 那一层）。
 * 为什么必须显式做：WebContentsView 是原生子视图，一旦被点过就会持有原生焦点。
 * 之后即使把它 removeChildView 摘掉，主窗口的 webContents 也不会自动重新获得
 * 键盘焦点 —— 表现是：弹窗里 input 是 document.activeElement，但
 * document.hasFocus() === false，于是鼠标能点、键盘打不进字、也删不掉字。
 */
function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  try { mainWindow.focus(); } catch (_) { /* ignore */ }
  try { mainWindow.webContents.focus(); } catch (_) { /* ignore */ }
  return true;
}

/**
 * 当前真正挂在窗口上的 chat 视图。
 *
 * 不能直接用全局 chatView：attachView() 会先调 activeView()，而 activeView()
 * 里的 getChatView(currentMall()) 会把 chatView 换成新店视图；此时再按
 * attachedId 摘旧视图，就会摘错（新视图没挂、旧视图留在窗口上）。
 * 必须按 attachedId 里的 mallId 反查 chatViews。
 */
function attachedChatView() {
  if (!attachedId || attachedId.indexOf('__chat__:') !== 0) return null;
  const id = attachedId.slice('__chat__:'.length);
  const v = chatViews.get(id);
  return v && !v.webContents.isDestroyed() ? v : null;
}

function detachView(targetOverride) {
  if (!mainWindow) return;
  if (!targetOverride && !attachedId) return;
  const target = targetOverride || ((attachedId === '__collector__')
    ? (collectorView && !collectorView.webContents.isDestroyed() ? collectorView : null)
    : (attachedId && attachedId.indexOf('__chat__') === 0)
      ? (attachedChatView() || (chatView && !chatView.webContents.isDestroyed() ? chatView : null))
      : (malls.get(attachedId) || {}).view);
  if (target) {
    try { mainWindow.contentView.removeChildView(target); } catch (_) { /* ignore */ }
  }
  if (!targetOverride || (attachedId && attachedId.indexOf('__chat__') === 0)) attachedId = null;
  // 视图摘掉后必须把键盘焦点交还 HTML 层，否则弹窗输入框打不进字
  focusMainWindow();
}

// ---------------------------------------------------------------- 采集会话
/**
 * 采集会话：独立 partition 的 WebContentsView，用来登录「买家账号」，
 * 打开别人的商品链接读取数据（消费者端商品页强制登录，实测 needLogin:true）。
 * 与商家店铺完全隔离：不同 partition、不同 cookie，互不影响登录态。
 */
const { COLLECTOR_READ_JS } = require('./lib/collector');

const COLLECTOR_PARTITION = 'persist:collector';
const COLLECTOR_HOME = 'https://mobile.yangkeduo.com/';
let collectorView = null;

// ---------------------------------------------------------------- 客服网页视图
// 每店只保留一个 chat 页，常驻缓存；可见视图和实时读取共用它。
// 之前「可见视图 + 隐藏监听窗」同店各开一个 chat 页，会互相踢成「账户在别处登录」。
const CHAT_URL = 'https://mms.pinduoduo.com/chat-merchant/index.html';
const chatViews = new Map();
let chatView = null;

function getChatView(mall) {
  let v = chatViews.get(mall.id);
  if (v && !v.webContents.isDestroyed()) {
    chatView = v;
    return v;
  }
  v = new WebContentsView({
    webPreferences: {
      partition: mall.partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  chatViews.set(mall.id, v);
  chatView = v;
  try { stripElectronUA(v.webContents); } catch (_) { /* ignore */ }
  try { applyMallZoom(v.webContents); } catch (_) { /* ignore */ }
  v.webContents.on('did-finish-load', () => {
    try { applyMallZoom(v.webContents); } catch (_) { /* ignore */ }
    log('info', '[智能客服] 网页加载完成: ' + v.webContents.getURL().slice(0, 100));
  });
  v.webContents.on('did-navigate', (_e, url) => {
    log('info', '[智能客服] 网页导航: ' + String(url).slice(0, 110));
  });
  v.webContents.loadURL(CHAT_URL);
  trace('chat view created for ' + mall.id);
  return v;
}


function getCollector() {
  if (collectorView && !collectorView.webContents.isDestroyed()) return collectorView;

  const sess = session.fromPartition(COLLECTOR_PARTITION);
  applyDirectProxy(sess);
  sess.setPermissionRequestHandler((_wc, _perm, cb) => cb(true));

  collectorView = new WebContentsView({
    webPreferences: {
      partition: COLLECTOR_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  /**
   * UA 必须用桌面 Chrome。
   *
   * 不能用 iPhone UA —— 实测：移动端 UA 会让拼多多判定你在手机浏览器里，
   * 直接跳到 down_download.html（App 下载引导页，页面显示「正在跳转...」永不结束）。
   * 桌面 UA 下手机站按正常响应式渲染，元素大小也正常。
   */
  try {
    collectorView.webContents.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36');
  } catch (_) { /* ignore */ }

  // 兜底：万一同一个 webContents 被跳到下载引导页，主动退回
  collectorView.webContents.on('will-navigate', (e, url) => {
    if (/down_download|app_download|market_download/i.test(url)) {
      e.preventDefault();
      log('warn', '[采集会话] 拦下一次 App 下载引导跳转，保持在当前页');
    }
  });

  collectorView.webContents.on('did-finish-load', () => {
    log('info', '[采集会话] 加载完成: ' + collectorView.webContents.getURL().slice(0, 90));
  });
  collectorView.webContents.on('did-navigate', (_e, url) => {
    log('info', '[采集会话] 导航: ' + String(url).slice(0, 110));
  });

  collectorView.webContents.loadURL(COLLECTOR_HOME);
  trace('collector view created');
  return collectorView;
}

/** 当前应该挂载哪个视图：'mall' 或 'collector' */
let viewKind = 'mall';

// viewKind 是模块级 let，拆出去的文件不能按值接收（改了不回写）。
// 需要读写它的域通过这两个函数拿，不要直接传变量。
function getViewKind() { return viewKind; }
function setViewKind(k) {
  viewKind = (k === 'collector' || k === 'chat') ? k : 'mall';
}

function activeView() {
  if (viewKind === 'collector') return getCollector();
  if (viewKind === 'chat') {
    const m = currentMall();
    return m ? getChatView(m) : null;
  }
  const m = currentMall();
  return m ? m.view : null;
}

function attachView() {
  if (!mainWindow) return;
  const v = activeView();
  if (!v || !viewVisible) {
    detachView();
    return;
  }
  const key = (viewKind === 'collector') ? '__collector__'
    : (viewKind === 'chat') ? ('__chat__:' + ((currentMall() || {}).id || ''))
      : (currentMall() || {}).id;
  if (!key) { detachView(); return; }
  if (attachedId && attachedId !== key) detachView();
  if (attachedId !== key) {
    try { mainWindow.contentView.addChildView(v); } catch (_) { /* ignore */ }
    attachedId = key;
    trace('view attached ' + key);
  }
  applyBounds();
}

function applyBounds() {
  if (!attachedId || !mainWindow) return;
  const v = (attachedId === '__collector__')
    ? (collectorView && !collectorView.webContents.isDestroyed() ? collectorView : null)
    : (attachedId && attachedId.indexOf('__chat__') === 0)
      ? (attachedChatView() || (chatView && !chatView.webContents.isDestroyed() ? chatView : null))
      : (malls.get(attachedId) || {}).view;
  if (!v) return;
  try {
    v.setBounds({
      x: Math.round(Math.max(0, viewBounds.x)),
      y: Math.round(Math.max(0, viewBounds.y)),
      width: Math.round(Math.max(120, viewBounds.width)),
      height: Math.round(Math.max(120, viewBounds.height)),
    });
  } catch (_) { /* ignore */ }
}

// ---------------------------------------------------------------- 窗口
function createWindow() {
  Menu.setApplicationMenu(null);

  // 按屏幕可用区域自适应，避免窗口比屏幕还大导致操作不了
  let wa = { width: 1360, height: 860 };
  try {
    wa = screen.getPrimaryDisplay().workAreaSize;
  } catch (_) { /* ignore */ }
  const w = Math.max(900, Math.min(1500, Math.round(wa.width * 0.96)));
  const h = Math.max(620, Math.min(980, Math.round(wa.height * 0.94)));
  trace('window size: ' + w + 'x' + h + ' (workArea ' + wa.width + 'x' + wa.height + ')');

  mainWindow = new BrowserWindow({
    width: w,
    height: h,
    minWidth: 860,
    minHeight: 600,
    backgroundColor: '#0f1420',
    title: '拼多多上货中台',
    icon: path.join(__dirname, 'assets', 'icons', 'app-256.png'),
    // 隐藏系统标题栏，由 renderer 的 .topbar 兼任（消除白色横条 + 品牌重复）
    // 不使用 titleBarOverlay：窗口按钮由渲染层 .win-controls 自绘，避免原生 overlay 与 CSS 顶栏像素错位
    titleBarStyle: 'hidden',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  trace('BrowserWindow created');

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  trace('loadFile called');

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    // 屏幕较小时直接最大化，保证所有控件都点得到
    if (w < 1200 || h < 780) {
      try { mainWindow.maximize(); } catch (_) { /* ignore */ }
    }
    trace('window shown');
  });

  // 音乐胶囊固定在主窗口右下角：主窗移动/缩放/最大化时跟着走
  mainWindow.on('move', scheduleCapsuleAnchor);
  mainWindow.on('resize', scheduleCapsuleAnchor);
  mainWindow.on('maximize', scheduleCapsuleAnchor);
  mainWindow.on('unmaximize', scheduleCapsuleAnchor);
  mainWindow.on('restore', scheduleCapsuleAnchor);

  mainWindow.on('closed', () => {
    // 胶囊是独立窗口：不关掉的话主窗没了进程还活着，只剩一个看不见的音乐窗。
    if (capsuleWin && !capsuleWin.isDestroyed()) {
      try { capsuleWin.close(); } catch (_) { /* ignore */ }
    }
    capsuleWin = null;
    for (const m of malls.values()) {
      try { m.view.webContents.close(); } catch (_) { /* ignore */ }
    }
    malls.clear();
    // 采集会话视图也要关掉：它独立于 malls 持有 WebContentsView，
    // 不关的话退出前会话一直占内存（量小但不干净）。
    if (collectorView && !collectorView.webContents.isDestroyed()) {
      try { collectorView.webContents.close(); } catch (_) { /* ignore */ }
    }
    collectorView = null;
    attachedId = null;
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

// ---------------------------------------------------------------- IPC
ipcMain.handle('malls:list', () => ({
  malls: [...malls.values()].map((m) => ({ id: m.id, name: m.name })),
  activeId,
  visible: viewVisible,
}));

ipcMain.handle('malls:add', (_e, name) => {
  const info = createMall(name || '新店铺');
  activeId = info.id;
  attachView();
  return info;
});

// 店铺后台缩放：解决大屏 / 高 DPI 下「系统缩放 × 页面缩放」非整数导致的发糊
ipcMain.handle('app:mallZoomState', () => ({
  configured: Number(userSettings.mallZoom) || 0,
  zoom: effectiveMallZoom(),
}));
ipcMain.handle('app:setMallZoom', (_e, value) => {
  const v = Number(value) || 0;
  try {
    let cur = {};
    try { cur = JSON.parse(fs.readFileSync(USER_SETTINGS_FILE, 'utf8')) || {}; } catch (_) { /* ignore */ }
    cur.mallZoom = (v >= 0.5 && v <= 2) ? v : 0;
    writeJsonAtomic(USER_SETTINGS_FILE, cur);
    userSettings = cur;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  for (const m of malls.values()) {
    try { applyMallZoom(m.view.webContents); } catch (_) { /* ignore */ }
  }
  return { ok: true, configured: Number(userSettings.mallZoom) || 0, zoom: effectiveMallZoom() };
});

ipcMain.handle('malls:remove', (_e, id) => {
  const m = malls.get(id);
  if (!m) return false;
  if (attachedId === id) {
    try { mainWindow.contentView.removeChildView(m.view); } catch (_) { /* ignore */ }
    attachedId = null;
  }
  try { m.view.webContents.close(); } catch (_) { /* ignore */ }
  // 智能客服为每店缓存了一个 chat 页，删店时一并释放，避免残留会话占着登录态
  const cv = chatViews.get(id);
  if (cv) {
    chatViews.delete(id);
    if (chatView === cv) chatView = null;
    if (attachedId === '__chat__:' + id) detachView(cv);
    try { cv.webContents.close(); } catch (_) { /* ignore */ }
  }
  malls.delete(id);
  // 采集箱里指向这个店的条目降级：清 id、留名字、打标记。
  // 否则旧条目的 sourceMallId 永远指向一个不存在的店（AGENTS §8）。
  reconcilePoolSourceMalls();
  if (activeId === id) activeId = malls.keys().next().value || null;
  saveMalls();
  attachView();
  log('warn', '店铺「' + m.name + '」已移除');
  return true;
});

ipcMain.handle('malls:activate', (_e, id) => {
  if (!malls.has(id)) return false;
  activeId = id;
  attachView();
  log('info', '切换到店铺「' + malls.get(id).name + '」');
  return true;
});

ipcMain.handle('view:toggle', (_e, visible) => {
  viewVisible = !!visible;
  attachView();
  if (!viewVisible) focusMainWindow();   // 摘视图后把键盘焦点还给 HTML 层
  return viewVisible;
});

// 智能客服：网页视图（官方 mms chat 页，共用当前店铺 partition）
ipcMain.handle('chat:viewShow', (_e, payload) => {
  const on = typeof payload === 'object' ? !!payload.on : !!payload;
  const mallId = typeof payload === 'object' ? String(payload.mallId || '') : '';
  if (on) {
    const m = (mallId && malls.get(mallId)) || currentMall();
    if (!m) return { ok: false, error: '还没有店铺' };
    const old = chatView;
    const next = getChatView(m);
    if (attachedId && attachedId.indexOf('__chat__') === 0 && old && old !== next) detachView(old);
    setViewKind('chat');
    attachView();
  } else {
    // 只有当前确实是 chat 时才切回 mall；否则会把刚切好的 collector 视图摘掉
    if (getViewKind() === 'chat') {
      setViewKind('mall');
      detachView();
    }
    focusMainWindow();
  }
  return { ok: true, kind: getViewKind() };
});

/** 渲染层弹窗打开前调用：确保窗口拿回键盘焦点 */
ipcMain.handle('window:focus', () => focusMainWindow());

/** 自绘窗口按钮（最小化/最大化/关闭） */
ipcMain.handle('window:action', (_e, action) => {
  if (!mainWindow) return false;
  try {
    if (action === 'minimize') mainWindow.minimize();
    else if (action === 'maximize') {
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
    } else if (action === 'close') mainWindow.close();
    return true;
  } catch (_) { return false; }
});

ipcMain.handle('view:bounds', (_e, b) => {
  if (b && typeof b.x === 'number') {
    viewBounds = b;
    applyBounds();
  }
  return true;
});

ipcMain.handle('view:navigate', async (_e, url) => {
  const m = currentMall();
  if (!m) return false;
  await m.view.webContents.loadURL(url || MMS_HOME);
  return true;
});

ipcMain.handle('view:reload', () => {
  const m = currentMall();
  if (!m) return false;
  m.view.webContents.reload();
  return true;
});

ipcMain.handle('ops:ping', () => runInMall((ops) => ops.ping()));
ipcMain.handle('ops:list', () => runInMall((ops) => ops.listGoods(30)));
ipcMain.handle('ops:copy', async (_e, args) => {
  // 同店复制 = 把商品又搬回自己店，会产生重复链接。
  // 默认拦截，必须显式传 allowSameStore 才放行。
  const m = currentMall();
  if (!m) return { ok: false, error: '还没有店铺' };
  if (!args || !args.allowSameStore) {
    return {
      ok: false,
      blocked: 'same-store',
      error: '这是「同店复制」——会把商品在同一个店铺里再建一条重复链接。',
      advice: '正确做法是：先「采集到采集箱」，再从采集箱选择要上架的店铺。同店真的要做新链接，请勾选「允许同店复制」。',
    };
  }
  return runInMall((ops) => ops.copyGoods(args || {}));
});
ipcMain.handle('ops:draft', (_e, commit) => runInMall((ops) => ops.draftDetail(commit)));
ipcMain.handle('ops:submit', (_e, { goods, commit }) => runInMall((ops) => ops.submitDraft(goods, commit)));

// ---------------------------------------------------------------- 采集箱
const pool = require('./lib/pool');

ipcMain.handle('pool:list', () => {
  // 每次列采集箱前对齐一次源店铺：此时 malls 一定已加载，
  // 比在启动阶段调更可靠（启动早期 malls 还是空的）。
  reconcilePoolSourceMalls();
  return pool.list();
});

ipcMain.handle('pool:collect', async (_e, { index, goodsId }) => {
  const m = currentMall();
  if (!m) return { ok: false, error: '还没有店铺' };
  const r = await runInMall((o) => o.collectGoods({ index, goodsId }));
  if (!r || !r.ok) return r || { ok: false, error: '采集失败' };

  const p = r.pack;
  if (!p) return { ok: false, error: '采集结果异常（缺 pack 数据），未入库' };
  const id = pool.add(Object.assign({}, p, {
    sourceMallId: m.id,
    sourceMallName: m.name,
  }));
  log('ok', '已采集到采集箱：' + String(p.title || '').slice(0, 20) + '（' + p.skus.length + ' SKU）');
  return { ok: true, id, pack: { title: p.title, skus: p.skus.length,
                                 images: p.gallery.length, sizes: p.sizes } };
});

ipcMain.handle('pool:remove', (_e, id) => {
  pool.remove(id);
  return { ok: true };
});

ipcMain.handle('pool:detail', (_e, id) => pool.get(id));

/** 从采集箱上架到指定店铺（跨店）
 *  做法：目标店里克隆一条它自己的商品当骨架 → 抓骨架草稿的保存载荷 →
 *        用采集箱数据覆盖标题/主图/价格 → 回放保存 → 提交
 */
/**
 * 删掉刚克隆出来的草稿。
 * 删干净 → 失败发生在「创建之前」的等价状态，可以安全重试（failed_known）；
 * 删不掉 → 草稿还在，必须报 failed_unknown，禁止自动重试。
 */
async function discardDraftOrUnknown(draft) {
  try {
    const r = await runInMall((o) => o.deleteDraft(draft.commit_id, draft.goods_id));
    if (r && r.ok) return { cleaned: true };
    return { cleaned: false, reason: (r && (r.error || JSON.stringify(r.detail))) || '删除接口无响应' };
  } catch (e) {
    return { cleaned: false, reason: errText(e) };
  }
}

/**
 * 从采集箱上架到指定店铺（跨店）—— 业务实现，IPC 与批量队列共用
 */
async function poolPublishImpl({ id, mallId, stock, factor, dryRun }) {
  const it = pool.get(id);
  if (!it) return { ok: false, error: '采集箱里没有这一条' };

  const target = mallId ? malls.get(mallId) : currentMall();
  if (!target) return { ok: false, error: '目标店铺不存在' };
  // 同店判断：优先按 id；源店的 id 已失效（删过店）时退回按名字比，
  // 这样「删掉再重加同名店」也能被正确识别，不会误放行产生重复链接。
  const sameStore = (target.id === it.sourceMallId)
    || (!it.sourceMallId && !!it.sourceMallName && it.sourceMallName === target.name);
  if (sameStore) {
    const others = Array.from(malls.values()).filter((x) => x.id !== target.id).map((x) => x.name);
    return {
      ok: false, blocked: 'same-store',
      error: '目标店铺是「' + target.name + '」，和这条商品的源店铺是同一个。',
      advice: '上架目标 = 左侧当前激活的店铺。这条商品是从「' + (it.sourceMallName || target.name) + '」采集的，'
        + '所以要在别的店里上架，得先在左侧点一下目标店铺把它切成当前店铺。'
        + (others.length ? ('当前可选的其它店铺：' + others.join('、') + '。') : '目前没有其它店铺，先添加一个。'),
    };
  }

  const steps = [];
  // 切到目标店
  activeId = target.id;
  attachView();
  await sleep(2500);
  steps.push('目标店铺: ' + target.name);

  // ① 目标店找一个骨架商品
  //
  //    优先用缓存和采集时预分配好的结果：上架不该每次都现拉 listGoods（几秒到几十秒）。
  //    缓存过期（10 分钟）才回退到现场拉取。
  const planForThis = (it.skeletonPlans || []).find((p) => p.mallId === target.id) || null;
  let ls = null;
  const cachedGoods = skeleton.getCachedMallGoods(target.id);
  if (cachedGoods && cachedGoods.items.length) {
    ls = { ok: true, items: cachedGoods.items };
    steps.push('商品清单用缓存（' + cachedGoods.ageMin + ' 分钟前，' + cachedGoods.items.length + ' 条）');
  } else {
    ls = await runInMall((o) => o.listGoods(30));
    if (ls && ls.ok && Array.isArray(ls.items)) skeleton.cacheMallGoods(target.id, ls.items);
  }
  if (!ls || !ls.ok || !ls.items || !ls.items.length) {
    return { ok: false, error: '目标店铺没有在售商品，无法作为骨架', steps };
  }
  if (planForThis && planForThis.ready) {
    const usable = (planForThis.candidates || []).filter((c) => c.ready).length;
    steps.push('采集时已预分配骨架：' + usable + ' 个可用，首选 ' + planForThis.best);
  } else if (planForThis && !planForThis.ready) {
    steps.push('⚠ 采集时的预分配结论：' + (planForThis.advice || '骨架不可用，仍在重试'));
  }

  // 先把源的颜色算出来 —— 挑骨架时要看它有没有颜色规格
  const srcColors = [];
  {
    const seen = {};
    for (const s of (it.skus || [])) {
      for (const sp of (s.spec || [])) {
        if (!/颜色|色彩|color/i.test(sp.parent_name || '')) continue;
        if (!seen[sp.spec_name]) { seen[sp.spec_name] = 1; srcColors.push(sp.spec_name); }
      }
    }
  }

  // ② 骨架必须【同类目】—— 跨类目骨架的尺码表是另一套体系（鞋码 39-45 vs 服装 150/72A），
  //    硬套只会得到一条规格错乱的商品。宁可拒绝，不产废品。
  const srcCat = Number(it.catId) || null;
  let ranked = skeleton.rank(ls.items, srcCat);
  let cands = srcCat ? ranked.sameCat : ranked.otherCat;

  // 预分配结果给的「首选骨架」提到最前面，其余仍按 LRU 排
  if (planForThis && planForThis.best && cands.length) {
    const i = cands.findIndex((x) => String(x.goods_id) === String(planForThis.best));
    if (i > 0) cands = [cands[i]].concat(cands.slice(0, i), cands.slice(i + 1));
  }

  if (srcCat && !cands.length) {
    const catName = (it.catNames && it.catNames.length)
      ? it.catNames.join(' / ')
      : ('类目 ' + srcCat);
    return {
      ok: false,
      blocked: 'no-skeleton',
      error: '目标店铺还没有「' + catName + '」这个品类的商品，无法自动上架',
      advice: skeleton.diagnosis([], srcCat) +
              '\n每个品类第一次上架前，需要目标店先有一个同类商品当「骨架」：' +
              '手动发布一个「' + catName + '」商品（规格尽量填全，比如鞋就把 36~45 都加上），' +
              '上架后可立刻下架但别删除。之后这个品类的自动上架都会克隆它 —— 一个品类只需手动铺一次。',
      steps,
    };
  }
  if (srcCat) {
    steps.push('同品类骨架 ' + cands.length + ' 个（其中 ' +
               ranked.stats.neverUsed + ' 个从未用过），按最久未用优先');
  }

  // ③ 源有颜色 → 优先挑「自己就有颜色规格」的骨架
  //    原因：改颜色是在页面已有的颜色输入框里填值。骨架本身没有颜色规格时，
  //    页面上没有输入框可填，颜色必然设不进去（实测遇到：骨架 0 个颜色框，源 5 个颜色）。
  if (srcColors.length && cands.length > 1) {
    const withColors = cands.filter((x) => Number(x.colorCount || 0) > 0);
    if (withColors.length) {
      steps.push('源有 ' + srcColors.length + ' 个颜色 → 优先挑有颜色规格的骨架 ' +
                 withColors.length + ' 个');
      cands = withColors;
    } else {
      steps.push('⚠ 同品类骨架都没有颜色规格，颜色可能设不进去（谨慎重试）');
    }
  }
  steps.push('骨架候选: ' + cands.length + ' 个');

  let draft = null;
  let base = null;
  let lastErr = null;
  const tried = [];
  for (const cand of cands) {
    const cp = await runInMall((o) => o.copyGoods({
      index: cand.idx,
      goodsId: cand.goods_id,          // 按 goods_id 精确认商品，不用下标
      title: String(it.title || '').slice(0, 60),
      submit: false,
      allowSameStore: true,
    }));
    tried.push(cand);
    if (cp && cp.ok) {
      draft = cp.result;
      base = cand;
      skeleton.markUsed(cand.goods_id);       // 记账：下次优先用别的骨架
      break;
    }
    lastErr = cp && (cp.detail || cp.error);
    const em = errText(lastErr);
    steps.push('骨架 ' + String(cand.title || '').slice(0, 14) +
               ' 失败: ' + em.slice(0, 70) +
               (cand.lastUsedMin !== null ? '（' + cand.lastUsedMin + ' 分钟前用过）' : ''));
    await sleep(1200);
  }
  if (!draft) {
    const all600102 = /600102|已被新建过/.test(errText(lastErr));
    return {
      ok: false,
      failed: 'failed_known',
      error: all600102
        ? '目标店同品类骨架全部被频控拒绝（600102）'
        : '目标店铺没有可用的骨架商品',
      advice: skeleton.diagnosis(tried, srcCat),
      steps,
      detail: lastErr,
    };
  }
  steps.push('骨架商品: ' + String(base.title || '').slice(0, 18) + '（goods ' + base.goods_id + '）');
  steps.push('骨架草稿: commit=' + draft.commit_id + ' goods=' + draft.goods_id +
             '（' + draft.images + ' 图 / ' + draft.skus + ' SKU）');

  // ③ 打开编辑页，等「保存草稿」按钮就绪（后续要点它，不是回放载荷）
  const wc = target.view.webContents;
  const editUrl = 'https://mms.pinduoduo.com/goods/goods_add/index?id=' + draft.commit_id +
                  '&goods_id=' + draft.goods_id + '&type=edit';
  const opsMod = require('./lib/ops');
  const ready = await withPlatform('openEdit', async () => {
    const nav = await gotoUrl(wc, editUrl, 2000);
    if (!nav.ok && !nav.aborted) return { ok: false, error: nav.error };
    for (let i = 0; i < 70; i++) {
      try {
        if (await wc.executeJavaScript(opsMod.hasSaveButton(), true)) return { ok: true };
      } catch (_) { /* ignore */ }
      await sleep(500);
    }
    return { ok: false, error: '编辑页未就绪' };
  }, 90000);
  steps.push('编辑页: ' + (ready.ok ? '就绪' : '失败 ' + (ready.error || '')));
  if (!ready.ok) {
    // 草稿此刻已经克隆出来了，失败发生在创建之后 —— 必须报 unknown，
    // 否则批量会重试并再克隆一个骨架，产生重复草稿（AGENTS §5）。
    return {
      ok: false,
      error: '打不开草稿编辑页：' + (ready.error || ''),
      failed: 'failed_unknown',
      advice: '草稿已存在：commit=' + draft.commit_id + ' goods=' + draft.goods_id +
              '；请先到草稿箱核对或删除，不要直接重试',
      steps, draft,
    };
  }

  // ④ 滚到规格区并等渲染，然后读改前状态
  const sc = await withPlatform('scrollSpec',
    () => wc.executeJavaScript(opsMod.scrollToSpec(), true), 60000);
  steps.push('规格区: ' + (sc && sc.ok
    ? '已渲染（颜色框 ' + sc.colors + ' 个）'
    : '未渲染（滚动 ' + (sc && sc.scrolled ? '成功' : '失败') + '）'));

  const before = await withPlatform('readSpec',
    () => wc.executeJavaScript(opsMod.readSpecState(), true), 30000);
  steps.push('改前: 颜色 ' + ((before && before.colors) || []).length +
             ' 个 / 尺码选项 ' + ((before && before.sizeOptions) || []).length +
             ' 个 / SKU 行 ' + ((before && before.skuRows) || 0));

  // ⑤ 用 DOM 改颜色（页面会自己生成合法 spec_id）
  //    srcColors 已在挑骨架前算好
  if (srcColors.length) {
    const cr = await withPlatform('setColors',
      () => wc.executeJavaScript(opsMod.setColors(srcColors), true), 180000);
    steps.push('设颜色 需要: ' + JSON.stringify((cr && cr.want) || srcColors));
    steps.push('设颜色 实际: ' + JSON.stringify((cr && cr.got) || null));
    if (!cr || !cr.ok) {
      // 颜色没设对就绝不往下走 —— 否则会产出一条「颜色错」的商品
      const dis = await discardDraftOrUnknown(draft);
      steps.push('清理草稿: ' + (dis.cleaned ? '已删除' : '删除失败 ' + (dis.reason || '')));
      return {
        ok: false,
        error: '颜色规格没设置成功，已停止（未提交）',
        failed: dis.cleaned ? 'failed_known' : 'failed_unknown',
        advice: (cr && cr.error ? errText(cr.error) : '页面颜色与源不一致') +
                (dis.cleaned
                  ? '\n刚克隆的草稿已删除，可直接重试'
                  : '\n草稿仍在目标店草稿箱：commit=' + draft.commit_id +
                    ' goods=' + draft.goods_id + '（先人工删除再重试）'),
        steps, draft,
      };
    }
  } else {
    steps.push('源商品没有颜色规格，跳过');
  }

  // ⑥ 用 DOM 勾尺码（先扫遍所有码制，挑覆盖率最高的）
  if ((it.sizes || []).length) {
    let systems = null;
    try {
      systems = await withPlatform('scanSizeSys',
        () => wc.executeJavaScript(opsMod.scanAllSizeSystems(), true), 180000);
    } catch (_) { /* ignore */ }

    const norm = (x) => String(x || '').replace(/[（(].*?[）)]/g, '')
      .replace(/[\u4e00-\u9fa5]/g, '').replace(/\s+/g, '').toUpperCase();
    const wantSet = new Set((it.sizes || []).map(norm).filter(Boolean));

    let bestSys = null, bestCover = -1, bestHave = [];
    if (systems && typeof systems === 'object') {
      for (const name of Object.keys(systems)) {
        const have = systems[name].map(norm).filter(Boolean);
        const cover = have.filter((x) => wantSet.has(x)).length;
        steps.push('  码制「' + name + '」覆盖 ' + cover + '/' + wantSet.size);
        if (cover > bestCover) { bestCover = cover; bestSys = name; bestHave = have; }
      }
    }

    if (bestSys) {
      const sw = await withPlatform('switchSize',
        () => wc.executeJavaScript(opsMod.switchSizeSystem(bestSys), true), 60000);
      steps.push('选用码制: ' + bestSys + '（覆盖 ' + bestCover + '/' + wantSet.size + '）');
      if (!sw || !sw.ok) steps.push('⚠ 切换码制失败');
    }

    const sr = await withPlatform('setSizes',
      () => wc.executeJavaScript(opsMod.setSizes(it.sizes), true), 240000);
    if (sr && sr.ok) {
      steps.push('设尺码: 勾上 ' + sr.turnedOn + ' / 取消 ' + sr.turnedOff);
    } else {
      const missing = (sr && sr.missing) || [];
      steps.push('⚠ 尺码缺 ' + missing.length + ' 个: ' + JSON.stringify(missing).slice(0, 120));
      if (bestHave.length) {
        steps.push('   该码制可用码: ' + bestHave.slice(0, 30).join(','));
      }
      // 尺码缺了就是残品，绝不提交
      const dis = await discardDraftOrUnknown(draft);
      steps.push('清理草稿: ' + (dis.cleaned ? '已删除' : '删除失败 ' + (dis.reason || '')));
      return {
        ok: false,
        error: '尺码没配齐（缺 ' + missing.length + ' 个），已停止（未提交）',
        failed: dis.cleaned ? 'failed_known' : 'failed_unknown',
        advice: '缺的码: ' + missing.join(',') +
                (dis.cleaned
                  ? '。刚克隆的草稿已删除，可直接重试'
                  : '。草稿仍在草稿箱：commit=' + draft.commit_id + ' goods=' + draft.goods_id),
        steps, draft,
      };
    }
  }

  // ⑦ 读改后规格状态
  const after = await withPlatform('readSpec2',
    () => wc.executeJavaScript(opsMod.readSpecState(), true), 30000);
  steps.push('改后: 颜色 ' + ((after && after.colors) || []).length +
             ' 个 / SKU 行 ' + ((after && after.skuRows) || 0));

  // ⑧ 点页面「保存草稿」—— 这一步让页面把规格落库并生成 spec_id
  const saveClicked = await withPlatform('clickSave', async () => {
    const r = await wc.executeJavaScript(opsMod.clickSaveDraft(), true);
    await sleep(6000);
    return r;
  }, 60000);
  steps.push('点保存: ' + JSON.stringify(saveClicked).slice(0, 80));

  // 页面自己报错就停
  let pageErrs = [];
  try { pageErrs = await wc.executeJavaScript(opsMod.readPageErrors(), true) || []; } catch (_) {}
  if (pageErrs.length) steps.push('页面提示: ' + JSON.stringify(pageErrs.slice(0, 3)));

  // ⑨ 读新 commit。页面保存通常原地更新同一个草稿，URL 里的 id 可能没变、
  //    也可能变成别的草稿（实测遇到过跳到一个已失效的旧 id → 提交报 600001）。
  //    所以：默认沿用克隆得到的 commit，只有 URL 里的 id 能通过存在性校验时才采用。
  const pg = await runInMall((o) => o.readPageCommit());
  let useCommit = draft.commit_id;
  if (pg && pg.commitId && Number(pg.commitId) !== Number(draft.commit_id)) {
    const chk = await runInMall((o) => o.draftDetail(pg.commitId));
    if (chk && chk.ok) {
      useCommit = pg.commitId;
      steps.push('commit 变化: ' + draft.commit_id + ' → ' + useCommit + '（已校验存在）');
    } else {
      steps.push('页面 commit ' + pg.commitId + ' 无效，沿用 ' + draft.commit_id);
    }
  }

  let raw2 = null;
  // 载荷是否真的覆盖成功。false 时草稿仍是骨架的标题/图/价格，绝不能提交。
  let payloadApplied = false;
  try { raw2 = await captureEditBody(wc, useCommit, draft.goods_id); } catch (_) {}
  if (raw2) {
    let body;
    try { body = JSON.parse(raw2); } catch (e) { body = null; }
    if (body) {
      body.goods_name = String(it.title || '').slice(0, 60);
      const gal = (it.gallery || []).filter(Boolean);
      if (gal.length) body.galleries = gal.map((u) => ({ url: u, width: 800, height: 800, type: 2 }));

      // 详情页装修楼层整体替换（源商品的详情图在里面）。
      // floor_id 是平台给每层分配的，整段搬过来即可；只把内嵌的商品引用清掉，避免指向源商品。
      const dd = Array.isArray(it.decorationDetail) ? it.decorationDetail : [];
      if (dd.length) {
        const clone = JSON.parse(JSON.stringify(dd));
        let imgCount = 0;
        for (const fl of clone) {
          for (const c of (fl.content_list || [])) {
            if (c.goods_id) c.goods_id = null;
            if (c.img_url) imgCount++;
          }
        }
        body.decorationDetail = clone;
        steps.push('详情装修: ' + clone.length + ' 层 / ' + imgCount + ' 张图');
      } else {
        steps.push('详情装修: 源无 → 保留骨架的');
      }
      // 逐 SKU 价格映射：按「规格组合」把源 SKU 的价格搬到目标 SKU
      // 键 = parent_name:spec_name 的拼接（父规格组名 + 规格值名）
      const skuKey = (spec) => (spec || [])
        .map((x) => String(x.parent_name || '') + ':' + String(x.spec_name || ''))
        .join('|');
      const srcMap = new Map();
      for (const s of (it.skus || [])) srcMap.set(skuKey(s.spec), s);

      const priceFactor = Number(factor) > 0 ? Number(factor) : 1;
      let mapped = 0, fallback = 0;
      for (const s of (body.skus || [])) {
        const src = srcMap.get(skuKey(s.spec));
        if (src && Number(src.group) > 0) {
          const g = Math.round(Number(src.group) * priceFactor);
          const single = Math.round(Math.max(Number(src.single) || 0, g + 100) * priceFactor);
          s.multi_price = g;
          s.price = Math.max(single, g + 100);
          mapped++;
        } else if (it.price) {
          s.multi_price = Math.round(Number(it.price) * priceFactor);
          s.price = Math.max(Math.round((Number(it.price) + 100) * priceFactor), s.multi_price + 100);
          fallback++;
        } else {
          continue;
        }
        s.multi_price_in_yuan = (s.multi_price / 100).toFixed(2);
        s.price_in_yuan = (s.price / 100).toFixed(2);
      }
      if (mapped || fallback) {
        steps.push('价格映射: 逐 SKU ' + mapped + ' 个' +
                   (fallback ? '，兜底 ' + fallback + ' 个' : '') +
                   (priceFactor !== 1 ? '（×' + priceFactor + '）' : ''));
      }
      // 参考价必须【严格大于】所有 SKU 的单买价，否则报 1000161
      const maxSingle = Math.max.apply(null, (body.skus || []).map((s) => Number(s.price) || 0));
      if (maxSingle > 0) {
        body.market_price = Math.max(maxSingle + 100, Number(body.market_price) || 0);
        body.market_price_in_yuan = (body.market_price / 100).toFixed(2);
      }
      if (stock) for (const s of (body.skus || [])) s.quantity_delta = Number(stock);

      // 页面新生成的 SKU 没有缩略图，平台会报「请上传规格缩略图」。
      // 统一用主图第一张兜底（源商品本来也是这么用的）。
      const fallbackThumb = (it.gallery || []).filter(Boolean)[0] || it.thumb || '';
      let thumbFilled = 0;
      if (fallbackThumb) {
        for (const s of (body.skus || [])) {
          if (!s.thumb_url) { s.thumb_url = fallbackThumb; thumbFilled++; }
        }
      }
      if (thumbFilled) steps.push('补 SKU 缩略图: ' + thumbFilled + ' 个');

      /**
       * 尺码表处理。
       * 实测结论：这个类目（登山鞋 11985）不强制要尺码表 —— 源商品 size_spec_id 为空也能在售。
       * 而骨架多半继承了一张旧尺码表，改过尺码集合后那张表就对不上了，
       * 提交时会报 10000014「尺码表参数或组别不能为空」。
       * 所以：源没有尺码表 → 把继承来的清掉（置 0）。
       *       源有尺码表   → 沿用源的引用（同品类才可能有效）。
       */
      if (!it.sizeSpecId) {
        body.size_spec_id = 0;
        body.size_parent_spec_id = 0;
        body.is_size_spec_sync_detail = 0;
        steps.push('尺码表: 源无 → 清空继承的引用');
      } else {
        body.size_spec_id = Number(it.sizeSpecId);
        body.size_parent_spec_id = Number(it.sizeParentSpecId) || body.size_parent_spec_id || 0;
        body.is_size_spec_sync_detail = 1;
        steps.push('尺码表: 沿用源 ' + it.sizeSpecId);
      }

      // 抓载荷那一步已经点过一次保存，紧接着再存会被频控（2000000），先等一会儿
      await sleep(12000);
      const sv = await runInMall((o) => o.applyEditBody(JSON.stringify(body), useCommit));
      const saveOk = !!(sv && sv.save && sv.save.ok);
      steps.push('覆盖标题/图/价格: ' + (saveOk ? 'ok' : JSON.stringify(sv && sv.save).slice(0, 120)));
      if (!saveOk) {
        return {
          ok: false,
          error: '最终保存失败，已停止（未提交）',
          failed: 'failed_unknown',
          advice: '草稿在目标店草稿箱：commit=' + useCommit + ' goods=' + draft.goods_id,
          steps, draft,
        };
      }
      steps.push('最终 SKU 数: ' + (body.skus || []).length);
      payloadApplied = true;
    } else {
      steps.push('⚠ 没解析到最终载荷，标题/价格未覆盖（规格已保存）');
    }
  } else {
    steps.push('⚠ 没抓到最终载荷（' + (lastCaptureError || '') + '），标题/价格未覆盖');
  }

  // 抓不到载荷 = 草稿停在骨架态。提交出去就是把骨架的标题/图/价格上架，
  // 且草稿已经存在，重试会再造一条 —— 只能报 failed_unknown 让人去草稿箱核对。
  if (!payloadApplied && !dryRun) {
    return {
      ok: false,
      error: '没抓到最终载荷，已停止（未提交）：草稿仍是骨架态',
      failed: 'failed_unknown',
      advice: '草稿在目标店草稿箱：commit=' + useCommit + ' goods=' + draft.goods_id +
              '；请人工核对或删除后再重试',
      steps, draft,
    };
  }

  await sleep(1500);

  // dryRun：把草稿填好就停，不提交。
  // 用途：验收时先确认标题/图/价格/规格都对，再决定要不要真上架。
  // 不传这个参数时行为完全不变（照旧提交）。
  if (dryRun) {
    steps.push('dryRun：已停在提交前，草稿在目标店草稿箱');
    return {
      ok: true,
      dryRun: true,
      steps,
      result: {
        goods_id: draft.goods_id,
        commit_id: useCommit,
        title: it.title,
        from: it.sourceMallName,
        to: target.name,
        skus: (body && body.skus) ? body.skus.length : null,
        galleries: (body && body.galleries) ? body.galleries.length : null,
        groupPrice: body ? body.group_price : null,
        marketPrice: body ? body.market_price : null,
      },
    };
  }

  const sub = await runInMall((o) => o.submitDraft(draft.goods_id, useCommit));
  steps.push('提交: ' + ((sub && sub.ok) ? 'ok' : JSON.stringify(sub && sub.detail)));

  return {
    ok: !!(sub && sub.ok),
    error: (sub && sub.ok) ? null : '提交被平台拒绝',
    detail: sub && sub.detail,
    steps,
    result: {
      goods_id: draft.goods_id,
      commit_id: useCommit,
      title: it.title,
      from: it.sourceMallName,
      to: target.name,
    },
  };
}

ipcMain.handle('pool:publish', (_e, args) => poolPublishImpl(args || {}));

/** 用系统文件管理器打开目录（让用户直接看到成品） */
ipcMain.handle('shell:openPath', async (_e, p) => {
  try {
    if (!p || !fs.existsSync(p)) return { ok: false, error: '路径不存在' };
    // shell.openPath 返回 Promise<string>：空串=成功，非空=系统错误描述。
    // 之前没 await，永远回 ok:true，把真实失败吞掉了。
    const err = await shell.openPath(p);
    return err ? { ok: false, error: err } : { ok: true };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

/** 从启动参数里取调试端口（restart-app.ps1 传 --remote-debugging-port=N） */
function debugPort() {
  const a = process.argv.find((x) => /^--remote-debugging-port=/.test(x));
  const n = a ? Number(a.split('=')[1]) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}
/**
 * 把本地文件塞进页面的 <input type="file">。
 *
 * 为什么最终用 Playwright 而不是自己拼 CDP：
 *
 * 实测了三种做法，都在同一个干净页面、同一批图（6 张有效 JPEG）上对比：
 *   ① CDP `DOM.setFileInputFiles`                → 上传计数始终 (0/10)
 *   ② 页面里 DataTransfer + new File + 派发事件  → 赋值成功（el.files.length=6），计数仍 (0/10)
 *   ③ Playwright `locator.setInputFiles(路径)`   → 计数变成 (6/10)，并真的发出了
 *      file.pinduoduo.com 的上传请求
 *
 * ② 的 File 对象尺寸/类型都正确，说明不是文件问题；差别在于 Playwright 派发事件的方式
 * （composed: true 等细节）以及它自己定位元素的方式。继续猜不如直接用能跑通的那个。
 *
 * 依赖说明：playwright-core 是纯 JS，不需要编译器，也不会下载浏览器
 * （用 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 安装）；这里只用 connectOverCDP 连本应用自己的调试端口。
 */
async function setFileInputFiles(wc, selector, filePaths) {
  const sel = selector || 'input[type=file]';
  const files = (Array.isArray(filePaths) ? filePaths : []).filter((p) => p && fs.existsSync(p));
  if (!files.length) return { ok: false, error: '没有可用的本地文件' };

  const port = debugPort();
  if (!port) {
    return { ok: false, error: '应用启动时没开调试端口（--remote-debugging-port），无法自动上传图片' };
  }
  let chromium;
  try {
    // Playwright 连上后会在系统临时目录里建 playwright-artifacts-* ，
    // 但本环境下 %TEMP% 不可写（EPERM，和当年 %APPDATA% 是同一类问题）。
    // Node 的 os.tmpdir() 读的是这几个环境变量，指到应用自己的数据目录即可。
    const tmp = path.join(DATA_DIR, 'tmp');
    try { fs.mkdirSync(tmp, { recursive: true }); } catch (_) { /* ignore */ }
    process.env.TEMP = tmp;
    process.env.TMP = tmp;
    process.env.TMPDIR = tmp;

    chromium = require('playwright-core').chromium;
  } catch (e) {
    return { ok: false, error: '没装 playwright-core，无法自动上传图片' };
  }

  // 给目标 webContents 打一个唯一标记，用来在 Playwright 里认出是哪一个页面
  // （两个店铺视图可能同时停在同一个 URL，只靠 URL 会认错）
  const marker = 'up_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  try {
    await wc.executeJavaScript('window.__pddUpMarker = ' + JSON.stringify(marker) + '; 1', true);
  } catch (e) {
    return { ok: false, error: '标记目标页面失败：' + ((e && e.message) || e) };
  }

  let browser = null;
  try {
    browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);

    let target = null;
    for (const c of browser.contexts()) {
      for (const p of c.pages()) {
        try {
          const hit = await p.evaluate((m) => window.__pddUpMarker === m, marker);
          if (hit) { target = p; break; }
        } catch (_) { /* 跨域页面 evaluate 会抛，忽略 */ }
      }
      if (target) break;
    }
    if (!target) return { ok: false, error: '在 Playwright 里找不到对应的页面' };

    // 等控件可交互（页面刚渲染完时 file input 可能还没挂上）
    const loc = target.locator(sel).first();
    await loc.waitFor({ state: 'attached', timeout: 20000 });
    await loc.setInputFiles(files, { timeout: 40000 });

    // 清掉标记
    try { await target.evaluate(() => { try { delete window.__pddUpMarker; } catch (e) {} }); } catch (_) {}

    return { ok: true, count: files.length, via: 'playwright', files: files.map((p) => path.basename(p)) };
  } catch (e) {
    return { ok: false, error: '上传失败：' + ((e && e.message) || e) };
  } finally {
    if (browser) { try { await browser.close(); } catch (_) { /* 只是断开连接，不关应用 */ } }
  }
}

/** 调试用：在当前店铺视图的主 frame 里执行任意 JS。
 *
 * 为什么需要：外部 CDP 的 Runtime.evaluate 有时会落到和 executeJavaScript 不同的
 * 执行上下文（拼多多页面里有 iframe），导致"看到的内容"和"生产代码看到的内容"
 * 不一致 —— 排查时会得出完全错误的结论。这个接口走的是与 runInMall 完全相同的
 * executeJavaScript 通道，保证上下文一致。
 *
 * 只在调试时用，不参与业务逻辑。
 */
ipcMain.handle('debug:eval', async (_e, { code, timeoutMs }) => {
  const m = currentMall();
  if (!m) return { ok: false, error: '还没有店铺' };
  if (typeof code !== 'string' || !code.trim()) return { ok: false, error: 'code 为空' };
  const wc = m.view.webContents;
  return withPlatform('debugEval', async () => {
    const v = await wc.executeJavaScript(code, true);
    return { ok: true, value: v };
  }, timeoutMs || 60000);
});

// ---------------------------------------------------------------- 图片上传（空白新建用）
/**
 * 骨架预分配：采集完就把「这个商品能上架到哪些店、用哪个骨架」算出来。
 *
 * 为什么提前算：上架时才找骨架有两个问题 ——
 *   ① 批量跑到第 N 个才炸，前面白做；
 *   ② 每次都要现拉 listGoods（几秒到几十秒）。
 *
 * 类目从哪来（重要）：
 *   App 端拿不到类目，类目只有网页端给。但网页登录和模拟器登录会互相踢（同一账号）。
 *   所以对「自己店铺之间搬家」这类场景，走一条更稳的路：
 *   源商品就在自己店里 → 用源店的商品清单反查 cat_id。
 *   查不到才退回用采集时记下的 catId。
 */
async function preassignSkeletons(poolId, catIdHint, colorCountHint) {
  const it = poolId ? pool.get(poolId) : null;
  if (!it) return { ok: false, error: '找不到这条采集箱条目' };

  let catId = Number(catIdHint) || Number(it.catId) || null;
  let catFrom = catId ? '采集时记录' : null;

  // 从源店反查类目 —— 自己店之间搬家时最可靠
  if (!catId && it.sourceMallId && it.sourceGoodsId) {
    try {
      const srcMall = malls.get(it.sourceMallId);
      if (srcMall) {
        let cached = skeleton.getCachedMallGoods(it.sourceMallId);
        if (!cached) {
          const prev = activeId;
          activeId = it.sourceMallId;
          attachView();
          await sleep(1800);
          const ls = await runInMall((o) => o.listGoods(50));
          if (ls && ls.ok && Array.isArray(ls.items)) skeleton.cacheMallGoods(it.sourceMallId, ls.items);
          if (prev && prev !== it.sourceMallId) { activeId = prev; attachView(); }
          cached = skeleton.getCachedMallGoods(it.sourceMallId);
        }
        const hit = cached && cached.items.find((x) => String(x.goods_id) === String(it.sourceGoodsId));
        if (hit && Number(hit.cat_id)) { catId = Number(hit.cat_id); catFrom = '从源店商品反查'; }
      }
    } catch (e) {
      log('warn', '反查源商品类目失败：' + errText(e));
    }
  }

  if (!catId) {
    const why = '这条商品没有类目信息（App 端不提供类目，网页端没登上）。' +
                '先在「采集会话」里登录网页版拼多多重采一次，或换一个自己的店之间搬家的商品';
    pool.update(poolId, { skeletonPlans: null, skeletonReady: false, skeletonAdvice: why });
    return { ok: false, error: why, plans: [] };
  }

  if (catFrom) log('info', '骨架预分配用类目 ' + catId + '（' + catFrom + '）');

  const colorCount = Number(colorCountHint) || (it.colors || []).length || 0;
  const plans = [];
  for (const m of malls.values()) {
    let p = null;
    try {
      let cached = skeleton.getCachedMallGoods(m.id);
      if (!cached && m.view && !m.view.webContents.isDestroyed()) {
        const prevActive = activeId;
        activeId = m.id;
        attachView();
        await sleep(1800);
        const ls = await runInMall((o) => o.listGoods(30));
        if (ls && ls.ok && Array.isArray(ls.items)) skeleton.cacheMallGoods(m.id, ls.items);
        if (prevActive && prevActive !== m.id) { activeId = prevActive; attachView(); }
      }
      p = skeleton.plan(m.id, catId, { colorCount });
      p.mallName = m.name;
    } catch (e) {
      p = {
        mallId: m.id, mallName: m.name, catId,
        ready: false, count: 0, candidates: [], best: null, allCooling: false,
        advice: '预分配失败：' + errText(e),
      };
    }
    plans.push(p);
  }

  const readyCount = plans.filter((x) => x.ready).length;
  pool.update(poolId, {
    catId,
    colors: it.colors || [],
    skeletonPlans: plans,
    skeletonReady: readyCount > 0,
    skeletonReadyCount: readyCount,
    skeletonPlannedAt: Date.now(),
    skeletonCatFrom: catFrom,
  });

  log(readyCount ? 'ok' : 'warn',
      '骨架预分配：' + readyCount + '/' + plans.length + ' 个店铺可上架（类目 ' + catId + '，' + catFrom + '）');
  return { ok: true, plans, readyCount, catId, catFrom };
}

ipcMain.handle('skeleton:preassign', async (_e, { poolId } = {}) => {
  if (!poolId) return { ok: false, error: '缺少 poolId' };
  return preassignSkeletons(poolId);
});

/** 只读查询：某个类目在某个店能不能上架（不刷新缓存） */
ipcMain.handle('skeleton:plan', async (_e, { mallId, catId, colorCount } = {}) => {
  const id = mallId || activeId;
  if (!id) return { ok: false, error: '没有指定店铺' };
  return { ok: true, plan: skeleton.plan(id, catId, { colorCount: Number(colorCount) || 0 }) };
});

/**
 * 把外部链接采集到的商品存进采集箱。
 * sourceMallId 用 '__external__' 标记，跨店上架时不会被误判为"同店"。
 */
ipcMain.handle('pool:addExternal', async (_e, pack) => {
  if (!pack || !pack.title) return { ok: false, error: '没有商品数据' };

  // 补充价格：若只有总价没有 SKU，用最低价兜底
  const skus = Array.isArray(pack.skus) ? pack.skus : [];
  const prices = skus.map((s) => Number(s.group) || 0).filter((n) => n > 0);
  const price = Number(pack.price) || (prices.length ? Math.min.apply(null, prices) : 0);

  const id = pool.add({
    title: String(pack.title).slice(0, 60),
    thumb: (pack.gallery || [])[0] || null,
    gallery: pack.gallery || [],
    price,
    marketPrice: Number(pack.marketPrice) || (price ? Math.round(price * 1.1) : 0),
    catId: Number(pack.catId) || null,
    catNames: pack.catNames || [],
    colors: pack.colors || [],
    property: pack.property || [],
    skus,
    sizes: pack.sizes || [],
    sizeSpecId: null,
    sizeParentSpecId: null,
    costTemplateId: null,
    shipmentLimitSecond: null,
    twoPiecesDiscount: 95,
    sourceGoodsId: null,
    sourceCommitId: null,
    sourceMallId: '__external__',
    sourceMallName: '外部链接',
    sourceUrl: pack.url || null,
  });
  log('ok', '已采集外部商品：' + String(pack.title).slice(0, 20) +
            '（' + (pack.gallery || []).length + ' 图 / ' + skus.length + ' SKU）');

  // 采集完立刻预分配骨架：把「能上架到哪些店、用哪个骨架」算好存进条目。
  // 失败不影响采集结果，只是这条暂时显示「未分配」。
  let skel = null;
  try {
    skel = await preassignSkeletons(id);
  } catch (e) {
    log('warn', '骨架预分配失败（不影响采集）：' + errText(e));
  }
  return { ok: true, id, skeleton: skel };
});

// ---------------------------------------------------------------- 草稿清理
/**
 * 列出当前店铺的草稿。
 * 为什么做成正式能力：跨店上架失败会留下草稿（实测积累到 34 条），
 * 手动去后台一条条删非常烦。而且草稿堆多了会干扰后续判断（哪个是有效的）。
 */
ipcMain.handle('drafts:list', async (_e, { mallId } = {}) => {
  const m = mallId ? malls.get(mallId) : currentMall();
  if (!m) return { ok: false, error: '还没有店铺' };
  if (mallId) { activeId = mallId; attachView(); await sleep(2200); }
  const r = await runInMall((o) => o.listDrafts(100, 0));
  return Object.assign({ mallId: m.id, mallName: m.name }, r || { ok: false });
});

/** 删除草稿。ids: [{commit_id, goods_id}] */
ipcMain.handle('drafts:delete', async (_e, { ids }) => {
  const list = Array.isArray(ids) ? ids : [];
  if (!list.length) return { ok: false, error: '没有要删的草稿' };
  const results = [];
  for (const it of list) {
    const r = await runInMall((o) => o.deleteDraft(it.commit_id, it.goods_id));
    const ok = !!(r && r.ok && (r.detail === true || r.detail === 'true' || typeof r.detail === 'boolean'));
    results.push({ commit_id: it.commit_id, goods_id: it.goods_id, ok,
                   error: ok ? null : JSON.stringify((r && r.detail) || r) });
    await sleep(700);   // 别打太密
  }
  const done = results.filter((x) => x.ok).length;
  log(done ? 'ok' : 'err', '删除草稿 ' + done + '/' + list.length);
  return { ok: done > 0, done, total: list.length, results };
});

// 初始化采集箱存储
try { pool.init(DATA_DIR); } catch (e) { trace('pool init fail: ' + e.message); }

// ---------------------------------------------------------------- 批量队列
const batch = require('./lib/batch');
try { batch.init(DATA_DIR); } catch (e) { trace('batch init fail: ' + e.message); }

// 骨架使用记账（跨店上架时按最久未用优先挑骨架）
const skeleton = require('./lib/skeleton');
try { skeleton.init(DATA_DIR); } catch (e) { trace('skeleton init fail: ' + e.message); }

let batchStopRequested = false;
let batchRunning = false;

function emitBatch(extra) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send('batch', Object.assign({
      running: batchRunning,
      stats: batch.stats(),
      items: batch.getItems(),
    }, extra || {}));
  } catch (_) { /* ignore */ }
}

function randBetween(a, b) {
  const lo = Math.max(0, Number(a) || 0);
  const hi = Math.max(lo, Number(b) || lo);
  return Math.round(lo + Math.random() * (hi - lo));
}

/** 失败分类（AGENTS.md §5） */
function classifyBatchResult(r) {
  if (r && r.ok) return { state: 'done' };
  if (r && r.failed === 'failed_unknown') {
    return { state: 'failed_unknown', errorMsg: String(r.error || '状态未知') };
  }
  if (r && r.blocked) {
    // blocked（同店 / 无骨架）都是「创建之前」就被拦下，远端没有任何资产，
    // 按 AGENTS §5 属 failed_known（确定失败），不是 failed_unknown。
    // 但它不会自己好，所以带 noRetry，getRunnable 不会自动重试。
    return { state: 'failed_known', errorCode: r.blocked, noRetry: true,
             errorMsg: String((r.error || r.blocked) || '已被拦截').slice(0, 160) };
  }
  const det = (r && r.detail) || {};
  const code = det.error_code || det.errorCode || null;
  const msg = det.error_msg || det.errorMsg || (r && r.error) || (r && r.blocked) || '未知';
  return { state: 'failed_known', errorCode: code, errorMsg: String(msg).slice(0, 160) };
}

async function runBatchLoop(opts) {
  const o = Object.assign({ stock: 50, factor: 1, intervalMin: 15, intervalMax: 25, maxAttempts: 2 }, opts || {});
  batchRunning = true;
  batchStopRequested = false;
  batch.setRunning(true);
  emitBatch({ phase: 'start' });
  log('info', '批量开始：' + JSON.stringify(batch.stats()));

  const todo = batch.getRunnable(o.maxAttempts);
  for (let k = 0; k < todo.length; k++) {
    if (batchStopRequested) {
      log('warn', '批量被手动停止');
      break;
    }
    const { index, item } = todo[k];
    batch.update(index, {
      state: 'running', attempts: (item.attempts || 0) + 1,
      startedAt: new Date().toISOString(), errorCode: null, errorMsg: null,
    });
    log('info', '[' + (k + 1) + '/' + todo.length + '] ' + String(item.title || '').slice(0, 20) + ' ...');
    emitBatch({ phase: 'item-start', index });

    let r;
    try {
      r = await poolPublishImpl({ id: item.poolId, mallId: item.mallId, stock: o.stock, factor: o.factor });
    } catch (e) {
      // 异常 = 状态未知，绝不重试
      r = { ok: false, failed: 'failed_unknown', error: String((e && e.message) || e) };
    }

    const cls = classifyBatchResult(r);
    batch.update(index, Object.assign({
      state: cls.state,
      errorCode: cls.errorCode || null,
      errorMsg: cls.errorMsg || null,
      goodsId: (r && r.result && r.result.goods_id) || null,
      commitId: (r && r.result && r.result.commit_id) || null,
      endedAt: new Date().toISOString(),
    }, {}));

    log(cls.state === 'done' ? 'ok' : 'err',
        '[' + (k + 1) + '/' + todo.length + '] ' + cls.state +
        (cls.errorMsg ? '：' + cls.errorMsg : ''));
    emitBatch({ phase: 'item-end', index });

    if (k < todo.length - 1 && !batchStopRequested) {
      const gap = randBetween(o.intervalMin * 1000, o.intervalMax * 1000);
      log('info', '等 ' + Math.round(gap / 1000) + ' 秒再跑下一个 ...');
      const step = 1000;
      let waited = 0;
      while (waited < gap && !batchStopRequested) {
        await sleep(Math.min(step, gap - waited));
        waited += step;
      }
    }
  }

  batchRunning = false;
  batch.setRunning(false);
  emitBatch({ phase: 'end' });
  log('info', '批量结束：' + JSON.stringify(batch.stats()));
}

ipcMain.handle('batch:start', async (_e, { ids, options }) => {
  if (batchRunning) return { ok: false, error: '已有批量任务在跑' };
  if (!Array.isArray(ids) || !ids.length) return { ok: false, error: '没有选中商品' };
  const m = currentMall();
  if (!m) return { ok: false, error: '还没有店铺' };

  const items = [];
  for (const id of ids) {
    const it = pool.get(id);
    if (it) items.push({ poolId: it.id, title: it.title, mallId: m.id });
  }
  if (!items.length) return { ok: false, error: '采集箱里找不到这些商品' };

  batch.create(items);
  // 不 await —— 立刻返回，让界面能收进度
  runBatchLoop(options).catch((e) => {
    log('err', '批量异常终止: ' + ((e && e.message) || e));
    batchRunning = false;
    batch.setRunning(false);
    emitBatch({ phase: 'error', error: String((e && e.message) || e) });
  });
  return { ok: true, count: items.length };
});

ipcMain.handle('batch:stop', () => {
  batchStopRequested = true;
  return { ok: true, stopping: true };
});

ipcMain.handle('batch:list', () => ({
  running: batchRunning,
  stats: batch.stats(),
  items: batch.getItems(),
  createdAt: batch.list().createdAt,
}));

ipcMain.handle('batch:clear', () => {
  if (batchRunning) return { ok: false, error: '正在跑，不能清空' };
  batch.clear();
  return { ok: true };
});

ipcMain.handle('batch:retryKnown', () => {
  if (batchRunning) return { ok: false, error: '正在跑，不能重试' };
  batch.resetFailedKnown();
  return { ok: true };
});

// ---------------------------------------------------------------- 账单下载查询
ipcMain.handle('bill:lastDownload', () => lastBillDownload);
ipcMain.handle('bill:openFolder', () => {
  try {
    const dir = path.join(DATA_DIR, 'bills');
    fs.mkdirSync(dir, { recursive: true });
    shell.openPath(dir);
    return { ok: true, dir };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ---------------------------------------------------------------- 资金复盘
const cashierOps = require('./lib/cashier');
const ordersOps = require('./lib/orders');
const freightOps = require('./lib/freight');
const aftersaleDetail = require('./lib/aftersale-detail');
const financeCore = require('./lib/finance-core');

/** 在指定店铺视图上执行一段注入脚本 */
async function runInWebContents(wc, js, timeoutMs) {
  return withPlatform('cashier', async () => {
    const deadline = Date.now() + (timeoutMs || 30000);
    while (Date.now() < deadline) {
      try {
        // executeJavaScript 在页面导航/客户端路由跳转期间可能永不 settle（Promise 既不
        // resolve 也不 reject）。资金中心与售后详情页都是 SPA，goto 返回后路由还在变，
        // 一旦撞上就会把整条采集拖到 withPlatform 的 30 秒超时，表现为「平台操作超时」。
        // 单次调用加 8 秒上限，超时按失败重试，下一次通常就落在稳定页面上。
        const r = await Promise.race([
          wc.executeJavaScript(js, true),
          new Promise((_, rej) => {
            const t = setTimeout(() => rej(new Error('eval timeout')), 8000);
            if (t.unref) t.unref();
          }),
        ]);
        if (r && r.__blocked) { await sleep(800); continue; }
        return r;
      } catch (e) {
        await sleep(600);
      }
    }
    return { ok: false, error: '页面未就绪' };
  }, (timeoutMs || 30000) + 10000);
}

async function runInMallView(mall, js, timeoutMs) {
  return runInWebContents(mall.view.webContents, js, timeoutMs);
}

/** 资金采集专用隐藏窗口：与店铺共享 partition，但不碰用户当前页面 */
function createHiddenMallWindow(mall) {
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 800,
    skipTaskbar: true,
    webPreferences: {
      partition: mall.partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // 隐藏窗口默认被 Chromium 节流（定时器/渲染降频），注入脚本里的 sleep 轮询
      // 和 DOM 渲染都会变慢甚至停摆 —— 资金/订单采集全靠这个窗口渲染页面，必须显式关掉。
      backgroundThrottling: false,
    },
  });
  try {
    stripElectronUA(win.webContents);
    win.webContents.setAudioMuted(true);
  } catch (_) { /* ignore */ }
  return win;
}

/** 把某个 webContents 导航到 cashier 的资金中心（走 mms 的 ticket 跳转） */
async function gotoCashierFinance(wc) {
  const r = await withPlatform('gotoCashier', async () => {
    try {
      await wc.loadURL('https://mms.pinduoduo.com/cashier/finance/balance');
    } catch (e) { /* 跳转中断是常态 */ }
    for (let i = 0; i < 40; i++) {
      await sleep(700);
      let u = '';
      try { u = wc.getURL() || ''; } catch (_) { u = ''; }
      if (u.indexOf('cashier.pinduoduo.com') >= 0) return { ok: true, url: u };
    }
    let u = '';
    try { u = wc.getURL() || ''; } catch (_) {}
    return { ok: false, url: u };
  }, 60000);
  return r;
}

async function gotoCashierBills(wc) {
  return withPlatform('gotoBills', async () => {
    try { await wc.loadURL('https://cashier.pinduoduo.com/main/bills?__app_code=113'); } catch (_) {}
    for (let i = 0; i < 30; i++) {
      await sleep(600);
      let u = '';
      try { u = wc.getURL() || ''; } catch (_) {}
      if (u.indexOf('/main/bills') >= 0) { await sleep(1500); return { ok: true }; }
    }
    return { ok: false };
  }, 50000);
}

/** 消费者体验提升计划 · 运费补偿页面 */
async function gotoFreight(wc) {
  return withPlatform('gotoFreight', async () => {
    try { await wc.loadURL(freightOps.FREIGHT_URL); } catch (_) { /* 跳转中断是常态 */ }
    for (let i = 0; i < 30; i++) {
      await sleep(500);
      let u = '';
      try { u = wc.getURL() || ''; } catch (_) {}
      if (u.indexOf('/freight/return_freight') >= 0) return { ok: true, url: u };
    }
    return { ok: false };
  }, 30000);
}

async function waitForFreightApi(wc, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const ok = await Promise.race([
        wc.executeJavaScript('!!(window.__mms && window.__mms.fetch && typeof window.__mms.fetch.sync === "function")', true),
        sleep(1000).then(() => false),
      ]);
      if (ok) return true;
    } catch (_) { /* ignore */ }
    await sleep(300);
  }
  return false;
}

ipcMain.handle('finance:collect', async (_e, opts) => {
  const o = Object.assign({ withDetail: false, withDaily: false, withFreight: true, maxPages: 20, mallId: null }, opts || {});
  const list = Array.from(malls.values()).filter((m) => !o.mallId || m.id === o.mallId);
  if (!list.length) return { ok: false, error: '还没有店铺' };

  const results = [];
  for (const mall of list) {
    // 进度上报：渲染层用它在采集期间画进度环（0/2 → 1/2 → 2/2）
    try {
      if (_e && _e.sender && !_e.sender.isDestroyed()) {
        _e.sender.send('finance:progress', { done: results.length, total: list.length, mallName: mall.name });
      }
    } catch (_) { /* ignore */ }
    const item = { mallId: mall.id, mallName: mall.name };
    let temp = null;
    try {
      // 用独立隐藏窗口采集，不劫持用户当前商品编辑页（布丁2 的 goods_add beforeunload 会拦截 loadURL）
      temp = createHiddenMallWindow(mall);
      const wc = temp.webContents;
      await sleep(500);

      // ① 资金中心 → 读余额和账号
      const nav = await gotoCashierFinance(wc);
      if (!nav.ok) {
        item.error = '打不开资金中心（' + (nav.url || '超时') + '）';
        results.push(item);
        continue;
      }
      const acc = await runInWebContents(wc, cashierOps.readAccount(), 20000);
      item.account = (acc && acc.account) || null;
      const bal = await runInWebContents(wc, cashierOps.readBalance(), 20000);
      item.balance = bal && bal.ok ? bal : null;
      // 账号名兜底：从余额页原文里再抠一次（readAccount 有时赶在渲染前）
      if (!item.account && bal && bal._raw) {
        const m2 = String(bal._raw).match(/返回商家后台\s*(\S+)\s*退出/);
        if (m2) item.account = m2[1];
      }


      // ③ 对账中心 → 月汇总
      const b2 = await gotoCashierBills(wc);
      if (!b2.ok) {
        item.error = '打不开对账中心';
        results.push(item);
        continue;
      }
      const mon = await runInWebContents(wc, cashierOps.readMonthSummary(), 40000);
      if (mon && mon.ok) item.months = mon.months;

      // ④ 可选：日汇总（现金流）+ 货款明细（分类要用）
      if (o.withDetail || o.withDaily) {
        // ④a 先切「日汇总」，设最近 30 天范围（明细页/日汇总页共用同一个日期筛选）
        const dt = await runInWebContents(wc, cashierOps.clickDailyTab(), 30000);
        if (dt && dt.ok) {
          const rg = await runInWebContents(wc, cashierOps.setRange30d(), 3000);
          const ds = await runInWebContents(wc, cashierOps.readDailySummary(), 20000);
          if (ds && ds.ok && ds.days && ds.days.length) item.daily = ds.days;
        }

        if (o.withDetail) {
        // ④b 切「货款明细」逐页读（分类明细，按入账时间归到对应日）
        const tab = await runInWebContents(wc, cashierOps.clickDetailTab(), 30000);
        if (tab && tab.ok) {
          const all = [];
          for (let p = 0; p < o.maxPages; p++) {
            const pg = await runInWebContents(wc, cashierOps.readDetailPage(), 25000);
            if (!pg || !pg.ok) break;
            if (!pg.rows || !pg.rows.length) break;
            all.push.apply(all, pg.rows);
            if (pg.total && all.length >= pg.total) break;
            const nx = await runInWebContents(wc, cashierOps.clickNextPage(), 15000);
            if (!nx || !nx.ok) break;
            await sleep(1800);
          }
          item.detail = all;

          // 按入账时间（天）+ 业务描述 code 归组：日账单分类明细
          const byDay = {};
          for (const row of all) {
            const day = (row.time || '').slice(0, 10);
            if (!day) continue;
            if (!byDay[day]) byDay[day] = { date: day, rows: [] };
            const desc = row.desc || '';
            const code = (desc.split('|')[0] || '').trim();
            const cat = cashierOps.catOf(code);
            byDay[day].rows.push({
              time: row.time, orderSn: row.orderSn,
              code, label: cat.label, group: cat.group, color: cat.color,
              bizType: row.bizType, amount: row.amount, remark: row.remark, desc,
            });
          }
          // 把 ④a 的日汇总余额合并进来（明细没有余额列，期末余额唯一来源）
          if (item.daily) {
            for (const d of item.daily) {
              if (byDay[d.date]) byDay[d.date].beginBalance = d.beginBalance;
              if (byDay[d.date]) byDay[d.date].endBalance = d.endBalance;
            }
          }
          item.days = Object.keys(byDay).sort().map(k => byDay[k]);
        }
        }
      }

      // ⑤ 消费者体验提升计划：服务费支出 + 已获运费补偿（近 6 个月）
      if (o.withFreight !== false) {
        try {
          const gf = await gotoFreight(wc);
          if (!gf.ok) {
            item.freightError = '打不开消费者体验页';
          } else if (!(await waitForFreightApi(wc, 12000))) {
            item.freightError = '运费补偿接口未就绪';
          } else {
            const fr = await runInWebContents(wc, freightOps.collectJs(6), 60000);
            if (fr && fr.ok) item.freight = fr;
            else item.freightError = (fr && fr.error) || '运费补偿读取失败';
          }
        } catch (e) {
          item.freightError = '运费补偿读取异常：' + String((e && e.message) || e);
        }
      }
    } catch (e) {
      item.error = String((e && e.message) || e);
    } finally {
      if (temp) {
        try { if (!temp.isDestroyed()) temp.destroy(); } catch (_) { /* ignore */ }
      }
    }
    results.push(item);
    await sleep(300);
  }

  // 汇总
  const curMonth = financeMonth();
    // 循环结束补发满格进度，让环显示 2/2 再消失
    try {
      if (_e && _e.sender && !_e.sender.isDestroyed()) {
        _e.sender.send('finance:progress', { done: results.length, total: list.length, mallName: null });
      }
    } catch (_) { /* ignore */ }
  const agg = { income: 0, expense: 0, profit: 0, stores: results.length, months: {} };
  for (const r of results) {
    if (!r.months) continue;
    for (const m of r.months) {
      const k = m.month;
      if (!agg.months[k]) agg.months[k] = { month: k, income: 0, expense: 0, profit: 0 };
      agg.months[k].income += m.income || 0;
      agg.months[k].expense += m.expense || 0;
      agg.months[k].profit += m.profit || 0;
    }
    const cm = r.months.find((m) => m.month === curMonth);
    if (cm) {
      agg.income += cm.income || 0;
      agg.expense += cm.expense || 0;
      agg.profit += cm.profit || 0;
    }
  }

  const result = { ok: true, at: Date.now(), month: curMonth, aggregate: agg, stores: results };
  const saved = saveFinanceSnapshot(result);
  result.snapshot = saved.ok ? saved.index : null;
  if (!saved.ok) result.snapshotError = saved.error || '快照保存失败';
  return result;
});

/** 读取上次保存的资金快照（应用重启后仍可展示） */
ipcMain.handle('finance:last', () => readFinanceSnapshot());

/**
 * 轮询等订单页的 __mms.fetch.sync 就绪，就绪即返回，最多等 timeoutMs。
 * 以前是固定 sleep(8000)，快的时候白等 6-7 秒/店；慢的时候 8 秒又不够。
 */
async function waitForOrderApi(wc, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    let ok = false;
    try {
      ok = await Promise.race([
        wc.executeJavaScript('!!(window.__mms && window.__mms.fetch && typeof window.__mms.fetch.sync === "function")', true),
        sleep(1000).then(() => false),
      ]);
    } catch (_) { /* ignore */ }
    if (ok) return Date.now() - t0;
    await sleep(250);
  }
  return -1;
}

/**
 * 售后单全量拉取（含已完成 status=5），按 id 去重。
 * 关键：不带 quickSearchType 的 queryList 返回**全部**售后；其余 2/4/7/8/18 是
 * 「待处理」筛选，补跑只为兜住极端情况。每个 qs 独立计数，不能拿累计数判终止。
 */
async function fetchAfterSalesForStore(wc) {
  const out = [];
  const seenAs = new Set();
  for (const qs of [null, 2, 4, 7, 8, 18]) {
    let qsCount = 0;
    for (let p = 1; p <= 5; p++) {
      const body = { pageSize: 50, pageNumber: p, orderByCreatedAtDesc: true };
      if (qs != null) body.quickSearchType = qs;
      let ar = null;
      try {
        ar = await Promise.race([
          wc.executeJavaScript(ordersOps.readAfterSales(body), true),
          sleep(20000).then(() => null),
        ]);
      } catch (_) { ar = null; }
      if (typeof ar === 'string') { try { ar = JSON.parse(ar); } catch (_) { ar = null; } }
      if (!ar || ar.__blocked || ar.__error || !Array.isArray(ar.list)) break;
      for (const a of ar.list) {
        const key = String(a.id || a.orderSn + '|' + a.afterSalesType);
        if (seenAs.has(key)) continue;
        seenAs.add(key);
        out.push({
          id: String(a.id || ''),
          orderSn: a.orderSn || '',
          type: a.afterSalesType,
          typeName: a.afterSalesTypeName || '',
          status: a.afterSalesStatus,
          title: a.afterSalesTitle || '',
          refundAmount: Number(a.refundAmount) || 0,
          goodsName: a.goodsName || '',
          goodsNumber: Number(a.goodsNumber) || 0,
          goodsSpec: a.goodsSpec || '',
          reason: a.afterSalesReasonDesc || '',
          // 退货单号：queryList 实测字段 reverseTrackingNumber
          returnSn: a.reverseTrackingNumber || '',
          // 退货快递只有数字 id（实测 44=顺丰快递），名称映射见 CARRIER_BY_ID
          carrierId: a.reverseShippingId == null ? null : Number(a.reverseShippingId),
          outSn: a.orderTrackingNumber || '',
          createdAt: Number(a.createdAt) || null,
          // 售后接口自带商品图，退货列表直接复用，不额外下载
          thumbUrl: a.thumbUrl || '',
        });
        qsCount += 1;
      }
      if (!ar.list.length || (ar.total != null && qsCount >= Number(ar.total))) break;
      await sleep(300);
    }
  }
  return out;
}

/** 读取订单列表并归一化为商品贡献原始数据（只读，不改远端） */
ipcMain.handle('finance:orders', async (_e, opts) => {
  const o = Object.assign({ days: 90, maxPages: 20, mallId: null }, opts || {});
  const orderType = o.orderType == null ? 0 : Number(o.orderType);
  const afterSaleType = o.afterSaleType == null ? 0 : Number(o.afterSaleType);
  const list = Array.from(malls.values()).filter((m) => !o.mallId || m.id === o.mallId);
  if (!list.length) return { ok: false, error: '还没有店铺' };
  const now = Math.floor(Date.now() / 1000);
  const start = now - Math.max(1, Number(o.days) || 90) * 86400;
  const results = [];
  for (const mall of list) {
    const item = { mallId: mall.id, mallName: mall.name, orders: [], total: null };
    let temp = null;
    try {
      temp = createHiddenMallWindow(mall);
      try {
        temp.setPosition(-10000, -10000);
        temp.showInactive();
      } catch (_) { /* ignore */ }
      const wc = temp.webContents;
      try { await wc.loadURL('https://mms.pinduoduo.com/orders/list'); } catch (_) { /* ignore */ }
      const readyMs = await waitForOrderApi(wc, 9000);
      if (readyMs >= 0) trace('[' + mall.name + '] order api ready in ' + readyMs + 'ms');
      else log('warn', '[' + mall.name + '] 订单接口 9 秒内未就绪，继续尝试');

      // 订单分页：终止/去重/截断判定在 lib/finance-core.js（可离线断言）。
      // 这里只负责取一页原始响应（Promise.race 30 秒超时），lib 做状态机。
      const PAGE = 20;
      const fetchOrderPage = async (p) => {
        const body = {
          orderType, afterSaleType, remarkStatus: -1, urgeShippingStatus: -1,
          groupStartTime: start, groupEndTime: now,
          pageNumber: p, pageSize: PAGE, sortType: 11,
          hideRegionBlackDelayShipping: false, mobile: '',
        };
        let r = null;
        try {
          r = await Promise.race([
            wc.executeJavaScript(ordersOps.readOrderPage(body), true),
            sleep(30000).then(() => null),
          ]);
        } catch (e) {
          throw new Error(String((e && e.message) || e));
        }
        if (typeof r === 'string') {
          try { r = JSON.parse(r); } catch (_) { throw new Error('订单返回不是合法 JSON'); }
        }
        return r;   // null = 30 秒超时，lib 会判为「订单页未就绪」
      };
      const ord = await financeCore.collectOrders({
        fetchPage: fetchOrderPage,
        maxPages: Number(o.maxPages) || 20,
        pageSize: PAGE,
        mallId: mall.id,
        mallName: mall.name,
      });
      item.orders = ord.orders;
      item.total = ord.total;
      if (ord.error) item.error = ord.error;
      item.truncated = !!ord.truncated;
      if (ord.truncatedNote) item.truncatedNote = ord.truncatedNote;
      // 售后单（仅待处理类可经接口取到；已完成退款看订单状态里的「退款成功」）
      // 全量 + 各 quickSearchType 去重逻辑收在 fetchAfterSalesForStore，售后页刷新复用同一套。
      item.afterSales = await fetchAfterSalesForStore(wc);
    } catch (e) {
      item.error = String((e && e.message) || e);
    } finally {
      if (temp) { try { if (!temp.isDestroyed()) temp.destroy(); } catch (_) { /* ignore */ } }
    }
    results.push(item);
    await sleep(300);
  }
  const out = { ok: true, at: Date.now(), range: { start, end: now, days: o.days }, stores: results };
  out.truncated = results.some((s) => s.truncated);   // Z-2 ⑤：任一店截断即整体提示
  saveFinanceOrders(out);
  return out;
});

/** 读取上次商品贡献订单快照 */
ipcMain.handle('finance:ordersLast', () => readFinanceOrders());

/**
 * 售后退货页的「刷新」：只重拉售后单，不重拉 90 天订单。
 * 以前刷新按钮只是重读本地快照，所以点了没反应；真正更新要等「商品贡献」跑完。
 * 这里复用已有的订单快照（订单状态）+ 新的售后列表，几秒就能完成。
 */
ipcMain.handle('returns:refresh', async () => {
  const snap = readFinanceOrders();
  if (!snap || !snap.ok || !snap.data) {
    return { ok: false, error: '还没有订单快照，请先在资金复盘点「商品贡献」' };
  }
  const data = snap.data;
  const byId = new Map((data.stores || []).map((s) => [String(s.mallId), s]));
  const list = Array.from(malls.values()).filter((m) => byId.has(String(m.id)));
  if (!list.length) return { ok: false, error: '快照里的店铺都已移除' };

  const results = [];
  for (const mall of list) {
    let temp = null;
    try {
      temp = createHiddenMallWindow(mall);
      try { temp.setPosition(-10000, -10000); temp.showInactive(); } catch (_) { /* ignore */ }
      const wc = temp.webContents;
      try { await wc.loadURL('https://mms.pinduoduo.com/orders/list'); } catch (_) { /* ignore */ }
      await waitForOrderApi(wc, 9000);
      const afterSales = await fetchAfterSalesForStore(wc);
      const store = byId.get(String(mall.id));
      store.afterSales = afterSales;
      results.push({ mallId: mall.id, mallName: mall.name, count: afterSales.length });
    } catch (e) {
      results.push({ mallId: mall.id, mallName: mall.name, error: String((e && e.message) || e) });
    } finally {
      if (temp) { try { if (!temp.isDestroyed()) temp.destroy(); } catch (_) { /* ignore */ } }
    }
    await sleep(200);
  }
  data.at = Date.now();
  data.afterSalesRefreshedAt = data.at;
  saveFinanceOrders(data);
  return { ok: true, at: data.at, stores: results };
});

function loadReturnTraces() {
  try {
    if (!fs.existsSync(FINANCE_TRACES_FILE)) return {};
    const o = JSON.parse(fs.readFileSync(FINANCE_TRACES_FILE, 'utf8'));
    return o && typeof o === 'object' ? o : {};
  } catch (_) { return {}; }
}

function saveReturnTraces(o) {
  fs.mkdirSync(FINANCE_DIR, { recursive: true });
  writeJsonAtomic(FINANCE_TRACES_FILE, o);
}

/**
 * 从售后详情页文本里解析「退货物流」。
 * 页面结构（实测）：物流轨迹 发货物流 退货物流 快递公司:顺丰快递 快递单号:SF... 快件到达 【泉北转运中心】 2026-11-21 03:27:40
 * 判据：出现签收类关键词 → signed=true；只有运输节点 → signed=false；解析不到退货物流区块 → null（未知）
 */
function parseReturnTrace(text) {
  const t = String(text || '');
  const i = t.indexOf('退货物流');
  if (i < 0) return null;
  // 截到下一个分区，避免把「备注」「售后状态」的内容混进来
  const rest = t.slice(i + 4);
  const endMark = rest.search(/备注\s|售后状态|协商详情|聊天记录|一键申请平台保护/);
  const block = (endMark > 0 ? rest.slice(0, endMark) : rest.slice(0, 600)).trim();
  if (!block) return null;

  const sn = (block.match(/快递单号[:：]\s*([A-Za-z0-9]+)/) || [])[1] || '';
  const carrier = (block.match(/快递公司[:：]\s*(\S+?)\s/) || [])[1] || '';

  // 签收判据：平台/快递的妥投措辞。含「放在门口/经客户同意」这类也算已送达
  const SIGNED_RE = /已签收|签收成功|已取件|已放入|已放在|已放至|已代收|代收点|本人签收|包裹已签收|已投递|已送达|已妥投|经客户同意/;
  const signed = SIGNED_RE.test(block);

  // 最新一条节点：取区块里第一个时间戳，前面那段就是节点描述
  let nodeText = '';
  let nodeTime = '';
  const tm = block.match(/(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/);
  if (tm) {
    nodeTime = tm[1];
    let before = block.slice(0, tm.index).trim();
    // 去掉前面的固定抬头「退货包裹已由物流商取走… 快递公司:X 快递单号:Y」
    const cut = before.search(/快递单号[:：]\s*[A-Za-z0-9]+/);
    if (cut >= 0) before = before.slice(cut).replace(/^快递单号[:：]\s*[A-Za-z0-9]+\s*/, '');
    nodeText = before.trim().slice(-70);
  }
  return {
    signed,
    signedText: signed ? '已签收' : '在途',
    carrier: carrier || '',
    returnSn: sn || '',
    nodeText,
    nodeTime,
    raw: block.slice(0, 400),
  };
}

/**
 * 提交上架前的"完整保存"：
 * 拼多多的类目校验读的是草稿的完整载荷状态。只调 commit/submit 而不先保存，
 * 会报 17000001「该类目商品发布必须设置满2件折扣」这类错——即使字段本身有值。
 * 所以这里：抓编辑页载荷 → 打上类目字段 → 回放 action/edit。
 */
async function prepareDraft(mall, commit, goods, opts) {
  const steps = [];
  let raw;
  try {
    raw = await captureEditBody(mall.view.webContents, commit, goods);
  } catch (e) {
    return { ok: false, error: e.message, steps };
  }
  if (!raw) {
    return { ok: false, error: '没抓到草稿保存载荷：' + (lastCaptureError || '未知原因'), steps };
  }

  let body;
  try { body = JSON.parse(raw); } catch (e) { return { ok: false, error: '载荷解析失败', steps }; }
  steps.push('载荷 ' + raw.length + ' 字节 / SKU ' + (body.skus || []).length);

  const patch = Object.assign({}, (opts && opts.patch) || {});
  if (opts && opts.factor && opts.factor > 0 && opts.factor !== 1) {
    const skus = body.skus || [];
    for (const s of skus) {
      const og = Number(s.multi_price) || 0;
      const op = Number(s.price) || 0;
      s.multi_price = Math.round(og * opts.factor);
      s.price = Math.max(Math.round(op * opts.factor), s.multi_price + 100);
      s.multi_price_in_yuan = (s.multi_price / 100).toFixed(2);
      s.price_in_yuan = (s.price / 100).toFixed(2);
    }
    steps.push('改价 ×' + opts.factor);
  }
  if (opts && opts.qty !== undefined && opts.qty !== null) {
    for (const s of (body.skus || [])) s.quantity_delta = Number(opts.qty);
    steps.push('库存 ' + opts.qty);
  }
  for (const k of Object.keys(patch)) {
    const before = body[k];
    body[k] = patch[k];
    steps.push(k + ': ' + JSON.stringify(before) + ' → ' + JSON.stringify(patch[k]));
  }

  const res = await runInMall((o) => o.applyEditBody(JSON.stringify(body), commit));
  const saveOk = !!(res && res.save && res.save.ok);
  steps.push('保存: ' + (saveOk ? 'ok' : JSON.stringify(res && res.save && res.save.err)));

  // 保存后 commit 可能被替换。优先从页面 URL 读（对草稿有效），
  // 再退到 create_by_sn（只对在售商品有效）。
  let pageCommit = null;
  const pg = await runInMall((o) => o.readPageCommit());
  if (pg && pg.commitId) pageCommit = pg.commitId;
  return { ok: saveOk, res, steps, pageCommit };
}

/**
 * 打开草稿编辑页 → 可选补库存 → 点「保存草稿」→ 读页面 URL 拿新 commit
 * 不依赖网络抓包（失败率太高），改为读页面自己的 URL。
 * 走平台锁：loadURL 会抢视图，必须串行。
 */
function saveDraftAndResolve(wc, commit, goods, stock) {
  return withPlatform('saveDraft', () => saveDraftAndResolveInner(wc, commit, goods, stock), 90000);
}

/**
 * 导航到 url，容忍 ERR_ABORTED。
 * 同一个 webContents 连续 loadURL 时，前一次会被打断并抛 ERR_ABORTED (-3)，
 * 但页面往往已经落到目标地址 —— 这种情况不应该让整个流程失败。
 */
async function gotoUrl(wc, url, settleMs) {
  try {
    await wc.loadURL(url);
    return { ok: true, aborted: false };
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/ERR_ABORTED|ERR_FAILED\s*\(-3\)|-3\)\s*loading/i.test(msg)) {
      await sleep(settleMs || 1500);
      let cur = '';
      try { cur = wc.getURL() || ''; } catch (_) { /* ignore */ }
      if (cur.indexOf('goods_add') >= 0) {
        return { ok: true, aborted: true, url: cur };
      }
      return { ok: false, aborted: true, url: cur, error: msg.slice(0, 160) };
    }
    return { ok: false, aborted: false, error: msg.slice(0, 160) };
  }
}

/**
 * 抓编辑页「保存草稿」的 action/edit 请求体（用主进程 webContents.debugger）。
 * 走平台锁：debugger 不能两处同时 attach。
 *
 * ⚠️ 返回值必须是 string | null。withPlatform 在异常时返回 {ok:false,error,...}，
 * 如果直接透传，调用方会把错误对象当载荷字符串用（raw.length → undefined，
 * JSON.parse(对象) → 「载荷解析失败」），真实原因被吞掉。
 */
let lastCaptureError = null;
async function captureEditBody(wc, commit, goods) {
  lastCaptureError = null;
  const r = await withPlatform('captureEditBody',
                               () => captureEditBodyInner(wc, commit, goods), 120000);
  if (typeof r === 'string' && r.length) return r;
  if (r && r.error) lastCaptureError = String(r.error);
  else if (r === null || r === undefined) lastCaptureError = '没有收到 action/edit 请求';
  return null;
}

async function saveDraftAndResolveInner(wc, commit, goods, stock) {
  const ops = require('./lib/ops');
  const steps = [];
  const url = 'https://mms.pinduoduo.com/goods/goods_add/index?id=' + commit +
              '&goods_id=' + goods + '&type=edit';
  const nav = await gotoUrl(wc, url, 1800);
  if (!nav.ok && !nav.aborted) {
    steps.push('导航失败: ' + (nav.error || ''));
  } else if (nav.aborted) {
    steps.push('导航被打断但页面已在编辑页，继续');
  }

  // 等「保存草稿」按钮出现
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      ready = await wc.executeJavaScript(ops.hasSaveButton(), true);
    } catch (_) { ready = false; }
    if (ready) break;
    await sleep(500);
  }
  steps.push('编辑页就绪: ' + (ready ? '是' : '否'));
  if (!ready) return { ok: false, steps, pageCommit: null };

  if (stock) {
    try {
      const r = await wc.executeJavaScript(ops.setBatchStock(stock), true);
      steps.push('批量库存: ' + JSON.stringify(r));
    } catch (e) { steps.push('批量库存异常: ' + e.message.slice(0, 60)); }
    await sleep(1200);
  }

  try {
    const clicked = await wc.executeJavaScript(ops.clickSaveDraft(), true);
    steps.push('点保存: ' + JSON.stringify(clicked));
  } catch (e) {
    steps.push('点保存异常: ' + e.message.slice(0, 60));
  }
  await sleep(4000);

  let pg = null;
  try { pg = await wc.executeJavaScript(ops.readPageCommit(), true); } catch (_) {}
  const pageCommit = pg && pg.commitId ? pg.commitId : null;
  steps.push('保存后页面 commit: ' + pageCommit);

  let errs = [];
  try { errs = await wc.executeJavaScript(ops.readPageErrors(), true); } catch (_) {}
  if (errs && errs.length) steps.push('页面提示: ' + JSON.stringify(errs.slice(0, 4)));

  return { ok: true, steps, pageCommit, pageErrors: errs || [] };
}

/**
 * 提交上架：
 *   ① 开编辑页 → 保存草稿 → 读新 commit → 提交
 *   ② 若 600001 → 再读 URL 重试
 *   ③ 若 17000001 → 说明缺满件折扣，给出明确指引
 */
ipcMain.handle('ops:publish', async (_e, args) => {
  const m = currentMall();
  if (!m) return { ok: false, error: '还没有店铺' };
  const commit = Number(args.commit);
  const goods = Number(args.goods);
  const stock = args.stock === undefined ? 0 : Number(args.stock);
  const wc = m.view.webContents;
  const steps = [];
  steps.push('目标: goods=' + goods + ' commit=' + commit);

  const prep = await saveDraftAndResolve(wc, commit, goods, stock);
  steps.push.apply(steps, prep.steps || []);

  // 编辑页都打不开 = 草稿基本已不存在，别往提交上撞
  if (prep && prep.ok === false) {
    return {
      ok: false,
      error: '编辑页打不开（草稿可能已在后台被删除）',
      advice: '这条草稿已经不存在了。回商品列表重新复制一次再上架。',
      steps,
    };
  }

  // 编辑页自己报「该编辑不存在」= 草稿已被删除，直接给出结论
  const pe = (prep && prep.pageErrors) || [];
  if (pe.some((x) => /该编辑不存在|未传goods_id/.test(String(x)))) {
    return {
      ok: false,
      error: '草稿已被删除（编辑页提示「该编辑不存在」）',
      advice: '这条草稿在后台已经没有内容了。回商品列表重新复制一次再上架。',
      steps,
      usedCommit: commit,
    };
  }

  let useCommit = prep.pageCommit || commit;

  // 提交前确认草稿还在（避免拿已删除的草稿反复提交）
  const exist = await runInMall((o) => o.draftDetail(useCommit));
  if (!exist || !exist.ok) {
    steps.push('草稿校验失败: ' + JSON.stringify((exist && (exist.error || exist.detail)) || exist || '').slice(0, 150));
    return {
      ok: false,
      error: '草稿不存在或已被删除',
      advice: '这条草稿查不到（可能已在后台删除）。回商品列表重新复制一次再上架。',
      steps,
      usedCommit: useCommit,
    };
  }
  steps.push('草稿校验通过: ' + String(exist.title || '').slice(0, 24));

  let sub = await runInMall((o) => o.submitDraft(goods, useCommit));
  steps.push('提交(' + useCommit + '): ' +
             (sub && sub.ok ? 'ok' : JSON.stringify((sub && sub.detail) || sub)));

  let err = JSON.stringify((sub && sub.detail) || '');
  if (sub && !sub.ok && /600001|该编辑不存在/.test(err)) {
    const pg = await runInMall((o) => o.readPageCommit());
    if (pg && pg.commitId) {
      steps.push('改读页面 commit: ' + useCommit + ' → ' + pg.commitId);
      useCommit = pg.commitId;
      await sleep(2000);
      sub = await runInMall((o) => o.submitDraft(pg.goodsId || goods, useCommit));
      steps.push('重试提交: ' +
                 (sub && sub.ok ? 'ok' : JSON.stringify((sub && sub.detail) || sub)));
      err = JSON.stringify((sub && sub.detail) || '');
    }
  }

  let advice = null;
  if (sub && !sub.ok) {
    if (/17000001|满2件/.test(err)) {
      advice = '缺「满2件折扣」。请在编辑页 营销 → 满2件折扣 里设 95 折，保存后再提交。';
    } else if (/610003|请先保存草稿/.test(err)) {
      advice = '草稿没有内容。删掉这条草稿，重新复制一次再上架。';
    } else if (/600001|600009/.test(err)) {
      advice = '草稿已被替换或删除。删掉旧草稿，重新复制。';
    } else if (/600102|已被新建过/.test(err)) {
      advice = '这个商品今天复制次数太多，换一个商品。';
    }
  }

  return { ok: !!(sub && sub.ok), submit: sub, advice, steps, usedCommit: useCommit };
});

// ---------------------------------------------------------------- 诊断 & 店铺在线状态
// ---------------------------------------------------------------- 网络抓包（调试用）
/**
 * 主进程侧网络抓包。外部 CDP 在 WebContentsView 上抓不到 Network 事件，
 * 但主进程的 webContents.debugger 可以（captureEditBody 用的就是它）。
 * 用法：netStart → 在渲染层点按钮 → netStop 取记录。
 */
let netSession = null;

ipcMain.handle('debug:netStart', async () => {
  const m = currentMall();
  if (!m) return { ok: false, error: '还没有店铺' };
  if (netSession) { try { netSession.dbg.removeListener('message', netSession.onMsg); } catch (_) {} }

  const dbg = m.view.webContents.debugger;
  let attached = false;
  try {
    if (!dbg.isAttached()) { dbg.attach('1.3'); attached = true; }
  } catch (e) {
    return { ok: false, error: '调试器附加失败: ' + e.message };
  }

  const records = [];
  const onMsg = (_evt, method, params) => {
    if (method !== 'Network.requestWillBeSent') return;
    const req = (params && params.request) || {};
    const url = req.url || '';
    if (url.indexOf('pinduoduo.com') < 0) return;
    records.push({
      url: url.split('?')[0].replace('https://mms.pinduoduo.com', ''),
      fullUrl: url,
      query: url.indexOf('?') >= 0 ? url.split('?')[1].slice(0, 200) : '',
      method: req.method,
      headers: req.headers || null,
      body: req.postData || null,
      ts: Date.now(),
    });
  };
  dbg.on('message', onMsg);

  try {
    await dbg.sendCommand('Network.enable', { maxTotalBufferSize: 300 * 1024 * 1024 });
  } catch (e) {
    try { dbg.removeListener('message', onMsg); } catch (_) {}
    return { ok: false, error: 'Network.enable 失败: ' + e.message };
  }

  netSession = { dbg, onMsg, records, attached };
  return { ok: true, started: true };
});

ipcMain.handle('debug:netStop', async () => {
  if (!netSession) return { ok: true, records: [] };
  const { dbg, onMsg, records, attached } = netSession;
  netSession = null;
  try { dbg.removeListener('message', onMsg); } catch (_) {}
  try { await dbg.sendCommand('Network.disable'); } catch (_) {}
  if (attached) { try { dbg.detach(); } catch (_) {} }
  return { ok: true, count: records.length, records };
});

/** 通用 MMS 接口调用（调试/维护用）
 *  在店铺视图里用页面自己的 __mms.fetch.sync 发请求，与页面同指纹。
 *  path 例：'/glide/v2/mms/edit/commit/delete'
 */
ipcMain.handle('debug:mmsCall', async (_e, { path: apiPath, body }) => {
  if (!apiPath || typeof apiPath !== 'string' || apiPath[0] !== '/') {
    return { ok: false, error: 'path 必须以 / 开头' };
  }
  const m = currentMall();
  if (!m) return { ok: false, error: '还没有店铺' };
  const payload = body && typeof body === 'object' ? body : {};
  const js = `(() => {
    const mms = window.__mms && window.__mms.fetch && window.__mms.fetch.sync;
    if (typeof mms !== 'function') return JSON.stringify({ __blocked: true, error: '页面未就绪' });
    try {
      const r = mms('POST', location.origin + ${JSON.stringify(apiPath)}, ${JSON.stringify(payload)});
      return JSON.stringify({ ok: true, data: (r && r.result !== undefined) ? r.result : r });
    } catch (e) {
      const o = {};
      for (const k of ['error_msg', 'error_code', 'errorMsg', 'message', 'success']) {
        if (e && e[k] !== undefined) o[k] = e[k];
      }
      return JSON.stringify({ ok: false, error: Object.keys(o).length ? o : String(e).slice(0, 200) });
    }
  })()`;
  return withPlatform('mmsCall', async () => {
    const wc = m.view.webContents;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        const raw = await wc.executeJavaScript(js, true);
        if (raw && raw.__blocked) { await sleep(1000); continue; }
        try { return JSON.parse(raw); } catch (_) { return { ok: false, error: String(raw).slice(0, 200) }; }
      } catch (e) {
        await sleep(800);
      }
    }
    return { ok: false, error: '页面未就绪' };
  }, 30000);
});

/** 抓取某个草稿的保存载荷（调试用，返回原始 JSON 字符串） */
ipcMain.handle('debug:captureEdit', async (_e, { commit, goods }) => {
  const m = currentMall();
  if (!m) return { ok: false, error: '还没有店铺' };
  const raw = await captureEditBody(m.view.webContents, Number(commit), Number(goods));
  if (!raw) return { ok: false, error: lastCaptureError || '没抓到' };
  return { ok: true, size: raw.length, body: raw };
});

ipcMain.handle('debug:info', () => {  const p = STORE_FILE();
  let exists = false, size = 0, raw = null;
  try {
    exists = fs.existsSync(p);
    if (exists) { size = fs.statSync(p).size; raw = fs.readFileSync(p, 'utf8').slice(0, 300); }
  } catch (_) { /* ignore */ }
  return {
    userData: app.getPath('userData'),
    sessionData: (() => { try { return app.getPath('sessionData'); } catch (_) { return null; } })(),
    storeFile: p,
    exists, size, raw,
    lastSaveError,
    mallCount: malls.size,
    mallIds: [...malls.keys()],
    partitions: [...malls.values()].map((m) => ({
      id: m.id, partition: m.partition, url: (() => {
        try { return m.view.webContents.getURL(); } catch (_) { return null; }
      })(),
    })),
  };
});

/** 查某个店铺的登录态（不需要它是当前显示的那个） */
ipcMain.handle('ops:pingMall', async (_e, id) => {
  const ops = require('./lib/ops');
  const m = malls.get(id);
  if (!m) return { online: false, reason: '店铺不存在' };
  const wc = m.view.webContents;
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    try {
      const r = await wc.executeJavaScript(ops.ping(), true);
      if (r && r.__blocked) { await sleep(600); continue; }
      return { online: !!(r && r.ok && r.login), href: r && r.href, reason: r && (r.error || r.detail) };
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (/destroyed|navigat|context|Render frame/i.test(msg)) { await sleep(500); continue; }
      return { online: false, reason: msg.slice(0, 160) };
    }
  }
  return { online: false, reason: '页面未就绪' };
});

// ---------------------------------------------------------------- 改价
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 打开该草稿的编辑页，程序点一次「保存草稿」，抓 action/edit 的完整请求体。
 * 这样不必逆向 schema —— 页面自己会给出这份草稿的合法载荷。
 */
async function captureEditBodyInner(wc, commit, goods) {
  const dbg = wc.debugger;
  let attached = false;
  try {
    if (!dbg.isAttached()) {
      dbg.attach('1.3');
      attached = true;
    }
  } catch (e) {
    throw new Error('调试器附加失败: ' + e.message);
  }

  const bodies = [];
  const onMsg = (_evt, method, params) => {
    if (method !== 'Network.requestWillBeSent') return;
    const req = (params && params.request) || {};
    const url = req.url || '';
    if (url.indexOf('action/edit') >= 0 && req.postData) bodies.push(req.postData);
  };
  dbg.on('message', onMsg);

  try {
    await dbg.sendCommand('Network.enable', { maxTotalBufferSize: 80 * 1024 * 1024 });

    const url = 'https://mms.pinduoduo.com/goods/goods_add/index?id=' + commit +
                '&goods_id=' + goods + '&type=edit';
    log('info', '打开发货编辑页抓取保存载荷 ...');
    const nav = await gotoUrl(wc, url, 2000);
    if (!nav.ok) {
      log('err', '编辑页导航失败: ' + (nav.error || ''));
      return null;
    }
    // 必须确认落在【这一条】草稿上。ERR_ABORTED 容忍逻辑只看了「在 goods_add」，
    // 如果页面还停在别的草稿上，会把别人的载荷当成本条的（实测踩过）。
    let nowUrl = '';
    for (let i = 0; i < 20; i++) {
      try { nowUrl = wc.getURL() || ''; } catch (_) { nowUrl = ''; }
      if (nowUrl.indexOf('id=' + commit) >= 0 && nowUrl.indexOf('goods_id=' + goods) >= 0) break;
      await sleep(500);
    }
    if (nowUrl.indexOf('id=' + commit) < 0 || nowUrl.indexOf('goods_id=' + goods) < 0) {
      log('err', '导航后页面不是目标草稿（期望 commit=' + commit + ' goods=' + goods +
                 '，实际 ' + nowUrl.slice(0, 120) + '）');
      return null;
    }
    if (nav.aborted) log('warn', '导航被打断但页面已在目标草稿，继续');
    await sleep(7000);

    const ops = require('./lib/ops');
    const clicked = await wc.executeJavaScript(ops.clickSaveDraft(), true);
    log('info', '点击「保存草稿」: ' + JSON.stringify(clicked));

    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && !bodies.length) await sleep(500);

    return bodies[0] || null;
  } finally {
    try { dbg.removeListener('message', onMsg); } catch (_) { /* ignore */ }
    if (attached) {
      try { await dbg.sendCommand('Network.disable'); } catch (_) { /* ignore */ }
      try { dbg.detach(); } catch (_) { /* ignore */ }
    }
  }
}

ipcMain.handle('ops:changePrice', async (_e, args) => {
  const ops = require('./lib/ops');
  const m = currentMall();
  if (!m) return { ok: false, error: '还没有店铺' };

  const commit = Number(args.commit);
  const goods = Number(args.goods);
  const factor = args.factor === undefined || args.factor === null ? null : Number(args.factor);
  const setGroup = args.setGroup === undefined || args.setGroup === null ? null : Number(args.setGroup);
  const qty = args.qty === undefined || args.qty === null ? null : Number(args.qty);
  if (factor === null && setGroup === null) {
    return { ok: false, error: '需要 factor 或 setGroup' };
  }

  const steps = [];
  let raw;
  try {
    raw = await captureEditBody(m.view.webContents, commit, goods);
  } catch (e) {
    return { ok: false, error: e.message };
  }
  if (!raw) {
    return { ok: false, error: '没抓到保存载荷：编辑页可能没加载完，或「保存草稿」按钮结构变了', steps };
  }
  steps.push('抓到载荷 ' + raw.length + ' 字节');

  let body;
  try {
    body = JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: '载荷解析失败: ' + e.message, steps };
  }

  const skus = body.skus || [];
  steps.push('SKU 数 ' + skus.length);
  if (!skus.length) return { ok: false, error: '载荷里没有 skus', steps };

  for (const s of skus) {
    const og = Number(s.multi_price) || 0;
    const op = Number(s.price) || 0;
    if (setGroup !== null) {
      s.multi_price = setGroup;
      s.price = Math.max(setGroup + 100, op);
    } else {
      s.multi_price = Math.round(og * factor);
      s.price = Math.round(op * factor);
      if (s.price <= s.multi_price) s.price = s.multi_price + 100;
    }
    s.multi_price_in_yuan = (s.multi_price / 100).toFixed(2);
    s.price_in_yuan = (s.price / 100).toFixed(2);
  }

  const gs = skus.map((s) => Number(s.multi_price) || 0);
  const ss = skus.map((s) => Number(s.price) || 0);
  body.market_price = Math.max(Number(body.market_price) || 0, Math.max.apply(null, ss) + 100);
  body.market_price_in_yuan = (body.market_price / 100).toFixed(2);
  if (body.groups && typeof body.groups === 'object') {
    body.groups.group_price = Math.min.apply(null, gs);
    body.groups.single_price = Math.max.apply(null, ss);
  }
  steps.push('拼单价 ' + (Math.min.apply(null, gs) / 100).toFixed(2) + ' ~ ' +
             (Math.max.apply(null, gs) / 100).toFixed(2) + ' 元');

  // 类目必填项（例如满2件折扣），由调用方传入
  if (args.patch && typeof args.patch === 'object') {
    for (const k of Object.keys(args.patch)) {
      const before = body[k];
      body[k] = args.patch[k];
      steps.push('类目字段 ' + k + ': ' + JSON.stringify(before) + ' → ' + JSON.stringify(args.patch[k]));
    }
  }

  if (qty !== null) {
    for (const s of skus) s.quantity_delta = qty;
    steps.push('quantity_delta = ' + qty + '（草稿态不一定回显库存）');
  }

  const payload = JSON.stringify(body);
  const res = await runInMall((o) => o.applyEditBody(payload, commit));
  return Object.assign({}, res, { steps: steps.concat((res && res.steps) || []) });
});

/**
 * 平台访问互斥锁。
 * 所有对拼多多页面的操作（runInMall / captureEditBody / 打开编辑页）都必须排队，
 * 否则并发时会互相 loadURL 抢占，抓到错载荷、状态变成"未知"。
 * AGENTS.md §1.2.3 要求：批量任务必须有全局互斥锁 + 看门狗。
 */
let platformQueue = Promise.resolve();
let platformDepth = 0;

/**
 * 把任意异常转成可读文本。
 *
 * 为什么需要：Electron 的 executeJavaScript 在页面抛出非 Error 值时，
 * reject 出来的就是一个普通对象。直接 String(e) 会得到 "[object Object]"，
 * 真实原因全丢（这个坑已经在 captureEditBody 上踩过一次）。
 */
function errText(e) {
  if (e === null || e === undefined) return '未知错误';
  if (typeof e === 'string') return e;
  if (e instanceof Error) return e.message || String(e);
  if (typeof e === 'object') {
    if (typeof e.error === 'string') return e.error;
    if (typeof e.message === 'string') return e.message;
    if (typeof e.reason === 'string') return e.reason;
    try {
      const s = JSON.stringify(e);
      if (s && s !== '{}') return s;
    } catch (_) { /* ignore */ }
    return Object.prototype.toString.call(e);
  }
  return String(e);
}

function withPlatform(label, fn, timeoutMs) {
  const limit = timeoutMs || 120000;
  const run = async () => {
    platformDepth++;
    trace('platform+ ' + label + ' (depth ' + platformDepth + ')');
    let timer = null;
    try {
      const work = fn();
      const guard = new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error('平台操作超时（' + limit + 'ms）：' + label)), limit);
      });
      return await Promise.race([work, guard]);
    } catch (e) {
      const msg = errText(e);
      log('err', '平台操作失败[' + label + ']: ' + msg.slice(0, 200));
      return { ok: false, error: msg.slice(0, 400), unknown: true, label };
    } finally {
      if (timer) clearTimeout(timer);
      platformDepth--;
      trace('platform- ' + label + ' (depth ' + platformDepth + ')');
    }
  };

  // 串行化：前一个完成（无论成败）才轮到下一个
  const next = platformQueue.then(run, run);
  platformQueue = next.catch(() => {});   // 队列本身不能被 reject 打断
  return next;
}

async function runInMall(build) {
  let ops;
  try {
    ops = require('./lib/ops');
  } catch (e) {
    return { ok: false, error: 'ops 模块加载失败: ' + e.message };
  }
  const m = currentMall();
  if (!m) return { ok: false, error: '还没有店铺，先点「添加店铺」' };
  if (!m.view || !m.view.webContents) return { ok: false, error: '店铺视图未就绪' };

  const js = build(ops);
  const wc = m.view.webContents;

  // 守卫：视图可能停在「打单中心」（/print/...），那个页面不暴露 window.__mms，
  // 所有 ops 注入都会报「页面未就绪」。先导航回商家后台首页。
  try {
    const cur = wc.getURL() || "";
    if (/\/print\//.test(cur)) {
      trace("runInMall: 视图停在打单页，先回首页 " + m.name);
      await wc.loadURL(MMS_HOME);
      await sleep(900);
    }
  } catch (_) { /* ignore */ }

  return withPlatform('runInMall', async () => {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      try {
        const res = await wc.executeJavaScript(js, true);
        if (res && res.__blocked) {
          await sleep(1200);
          continue;
        }
        return res;
      } catch (e) {
        const msg = String((e && e.message) || e);
        if (/destroyed|navigat|context|Render frame/i.test(msg) && Date.now() < deadline) {
          await sleep(1000);
          continue;
        }
        log('err', '执行失败: ' + msg.slice(0, 200));
        return { ok: false, error: msg.slice(0, 300) };
      }
    }
    return { ok: false, error: '页面未就绪（__mms 一直不可用）。请在右侧浏览器里确认已登录商家后台。' };
  }, 40000);
}

// ---------------------------------------------------------------- 启动
// ---------------------------------------------------------------- 悬浮胶囊音乐播放器
// 用独立无边框置顶小窗，而不是在 #pane-print 里做 HTML 浮层 ——
// 打单页是原生 WebContentsView，任何 HTML 浮层都会被它盖住。
let capsuleWin = null;
let appTheme = 'dark';
const CAPSULE_W = 400;
const CAPSULE_H = 76;

/** 夹到当前显示器工作区内，防止换分辨率后胶囊跑到屏幕外 */
function clampToWorkArea(x, y, w, h) {
  let wa = { x: 0, y: 0, width: 1920, height: 1080 };
  try {
    const d = screen.getDisplayNearestPoint({ x: Math.round(x + w / 2), y: Math.round(y + h / 2) });
    wa = d.workArea;
  } catch (_) { /* ignore */ }
  return {
    x: Math.max(wa.x + 4, Math.min(Math.round(x), wa.x + wa.width - w - 4)),
    y: Math.max(wa.y + 4, Math.min(Math.round(y), wa.y + wa.height - h - 4)),
  };
}

/** 右下角固定锚点（跟随主窗口移动/缩放） */
function capsuleAnchor(w, h) {
  const b = mainWindow && !mainWindow.isDestroyed()
    ? mainWindow.getBounds()
    : { x: 100, y: 100, width: 1280, height: 860 };
  const W = Math.max(300, Math.min(620, Math.round(w || CAPSULE_W)));
  const H = Math.max(72, Math.min(1000, Math.round(h || CAPSULE_H)));
  const at = clampToWorkArea(b.x + b.width - W - 20, b.y + b.height - H - 20, W, H);
  return { x: at.x, y: at.y, width: W, height: H };
}

function positionCapsule() {
  if (!capsuleWin || capsuleWin.isDestroyed()) return;
  try {
    const b = capsuleWin.getBounds();
    capsuleWin.setBounds(capsuleAnchor(b.width, b.height));
  } catch (_) { /* ignore */ }
}

let capsuleMoveTimer = 0;
function scheduleCapsuleAnchor() {
  clearTimeout(capsuleMoveTimer);
  capsuleMoveTimer = setTimeout(positionCapsule, 60);
}

function createCapsuleWindow() {
  if (capsuleWin && !capsuleWin.isDestroyed()) {
    try { capsuleWin.show(); } catch (_) { /* ignore */ }
    positionCapsule();
    return { ok: true, visible: true };
  }
  const at = capsuleAnchor(CAPSULE_W, CAPSULE_H);
  capsuleWin = new BrowserWindow({
    width: at.width, height: at.height,
    x: at.x, y: at.y,
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    frame: false, transparent: true, resizable: false, movable: false,
    alwaysOnTop: false, skipTaskbar: true, hasShadow: false, show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: false,
    },
  });
  capsuleWin.loadFile(path.join(__dirname, 'renderer', 'music.html'));
  capsuleWin.once('ready-to-show', () => {
    try { capsuleWin.showInactive(); } catch (_) { /* ignore */ }
    try { capsuleWin.webContents.send('music:theme', appTheme); } catch (_) { /* ignore */ }
    positionCapsule();
  });
  capsuleWin.on('closed', () => { clearTimeout(capsuleMoveTimer); capsuleWin = null; });
  return { ok: true, visible: true };
}

/** 展开/收起：右边和下边固定，向上长 */
function resizeCapsule(w, h) {
  if (!capsuleWin || capsuleWin.isDestroyed()) return { ok: false };
  const W = Math.max(300, Math.min(620, Math.round(w || CAPSULE_W)));
  const H = Math.max(72, Math.min(1000, Math.round(h || CAPSULE_H)));
  capsuleWin.setBounds(capsuleAnchor(W, H));
  return { ok: true, width: W, height: H };
}

function toggleCapsuleWindow() {
  if (capsuleWin && !capsuleWin.isDestroyed()) { capsuleWin.close(); capsuleWin = null; return { ok: true, visible: false }; }
  return createCapsuleWindow();
}

// 音乐窗跟随主窗口右下角；主题也要同步（浅色/深色）
ipcMain.handle('music:theme', (_e, theme) => {
  appTheme = theme === 'light' ? 'light' : 'dark';
  if (capsuleWin && !capsuleWin.isDestroyed()) {
    try { capsuleWin.webContents.send('music:theme', appTheme); } catch (_) { /* ignore */ }
  }
  return { ok: true, theme: appTheme };
});
ipcMain.handle('music:themeState', () => ({ theme: appTheme }));

trace('registering whenReady');
// ---------------------------------------------------------------- IPC 注册
// 按域拆到 app/ipc/*.js，这里只做装配。新增域时加一行 require，不要往本文件堆 handler。
require('./ipc/risk')({
  ipcMain, fs, path,
  RISK_DIR, RISK_INDEX_FILE,
  malls, createHiddenMallWindow, sleep, trace, writeJsonAtomic,
});

require('./ipc/aftersale')({
  ipcMain, fs, path, DATA_DIR, APPEAL_DIR, APPEAL_TEMPLATES_FILE,
  malls, currentMall, createHiddenMallWindow, withPlatform,
  sleep, trace, writeJsonAtomic,
  loadReturnTraces, readFinanceOrders, aftersaleDetail,
});

require('./ipc/finance-extra')({
  ipcMain, app, fs, path, shell, DATA_DIR, FINANCE_DIR, FINANCE_COSTS_FILE,
  FINANCE_PRODUCT_COSTS_FILE, FINANCE_FEES_FILE, FINANCE_RETURNS_FILE, FINANCE_TRACES_FILE, FINANCE_CARRIER_FILE,
  CARRIER_BY_ID, malls, currentMall, createHiddenMallWindow, withPlatform,
  sleep, trace, writeJsonAtomic, loadCarrierLearned, saveCarrierLearned,
  carrierOf, loadReturnTraces, saveReturnTraces, parseReturnTrace, loadFinanceCosts,
  saveFinanceCosts, loadProductCosts, saveProductCosts, readFinanceFees, saveFinanceFees,
  readFinanceOrders,
});

require('./ipc/size')({
  ipcMain, fs, path, SIZE_TPL_FILE: path.join(__dirname, 'data', 'size-templates.json'), trace,
});

require('./ipc/inspect')({
  ipcMain, fs, path, DATA_DIR, pool,
  log,
});

// 智能客服：本地话术库 + 聊天页实时读取 / 自动回复
require('./ipc/kb')({
  ipcMain, path, DATA_DIR, writeJsonAtomic, trace,
});
require('./ipc/chat')({
  ipcMain, path, DATA_DIR, malls, currentMall,
  getChatView, sleep, trace,
  getMainWindow: () => mainWindow,
  app,
});

require('./ipc/collect')({
  ipcMain, fs, path, DATA_DIR, getCollector,
  sleep, log, trace, pool, currentMall,
  detachView, attachView, setFileInputFiles, errText, withPlatform,
  COLLECTOR_PARTITION, COLLECTOR_HOME, getViewKind, setViewKind,
});

require('./ipc/update')({
  ipcMain, app,
  getMainWindow: () => mainWindow,
  trace,
  dataDir: DATA_DIR,
});

require('./ipc/music')({
  ipcMain, fs, path, DATA_DIR, dialog, writeJsonAtomic, trace,
  capsule: { toggle: () => toggleCapsuleWindow(), resize: (w, h) => resizeCapsule(w, h) },
});

app.whenReady().then(() => {
  applyDirectProxy(session.defaultSession);
  trace('whenReady fired');
  createWindow();

  const saved = loadMalls();
  trace('saved malls: ' + saved.length);
  for (const s of saved) {
    try { createMall(s.name, s.id); } catch (e) { trace('restore fail: ' + e.message); }
  }
  if (malls.size) activeId = malls.keys().next().value;

  mainWindow.webContents.once('did-finish-load', () => {
    trace('renderer did-finish-load');
    attachView();
    log('ok', '应用已启动');
    if (!malls.size) {
      log('info', '点左侧「＋ 添加」，在右侧内置浏览器里扫码登录（只需一次）');
    }
  });
});

process.on('uncaughtException', (e) => {
  trace('uncaughtException: ' + (e && e.stack ? e.stack : e));
});
process.on('unhandledRejection', (e) => {
  trace('unhandledRejection: ' + (e && e.stack ? e.stack : e));
});

/**
 * 退出前把各店铺 session 的 cookie / storage 落盘。
 * 不做这一步时，强制结束进程会让刚扫码的登录态丢失（Chromium 是异步刷盘的）。
 */
let flushed = false;
app.on('before-quit', async (event) => {
  if (flushed) return;
  flushed = true;
  event.preventDefault();
  trace('before-quit: flushing sessions');
  for (const m of malls.values()) {
    try {
      await session.fromPartition(m.partition).flushStorageData();
      trace('flushed ' + m.partition);
    } catch (e) {
      trace('flush fail ' + m.partition + ': ' + e.message);
    }
  }
  // 采集会话（买家账号）也必须 flush，否则退出后登录态丢失，网页补图会全部失败
  try {
    await session.fromPartition(COLLECTOR_PARTITION).flushStorageData();
    trace('flushed ' + COLLECTOR_PARTITION);
  } catch (e) {
    trace('flush fail ' + COLLECTOR_PARTITION + ': ' + e.message);
  }
  try { await session.defaultSession.flushStorageData(); } catch (_) { /* ignore */ }
  trace('flush done, quitting');
  app.quit();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
