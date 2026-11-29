'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pdd', {
  // 店铺
  listMalls: () => ipcRenderer.invoke('malls:list'),
  musicList: () => ipcRenderer.invoke('music:list'),
  musicPick: () => ipcRenderer.invoke('music:pick'),
  musicAddFiles: () => ipcRenderer.invoke('music:addFiles'),
  musicSave: (patch) => ipcRenderer.invoke('music:save', patch),
  musicResize: (w, h) => ipcRenderer.invoke('music:resize', { w, h }),
  musicCapsule: () => ipcRenderer.invoke('music:capsule'),
  musicTheme: (theme) => ipcRenderer.invoke('music:theme', theme),
  musicThemeState: () => ipcRenderer.invoke('music:themeState'),
  onMusicTheme: (cb) => {
    const h = (_e, theme) => cb(theme);
    ipcRenderer.on('music:theme', h);
    return () => ipcRenderer.removeListener('music:theme', h);
  },
  addMall: (name) => ipcRenderer.invoke('malls:add', name),
  mallZoomState: () => ipcRenderer.invoke('app:mallZoomState'),
  setMallZoom: (value) => ipcRenderer.invoke('app:setMallZoom', value),
  removeMall: (id) => ipcRenderer.invoke('malls:remove', id),
  activateMall: (id) => ipcRenderer.invoke('malls:activate', id),

  // 内置浏览器
  toggleView: (visible) => ipcRenderer.invoke('view:toggle', visible),
  focusWindow: () => ipcRenderer.invoke('window:focus'),
  windowAction: (action) => ipcRenderer.invoke('window:action', action),
  setBounds: (b) => ipcRenderer.invoke('view:bounds', b),
  navigate: (url) => ipcRenderer.invoke('view:navigate', url),
  reload: () => ipcRenderer.invoke('view:reload'),

  // 业务
  ping: () => ipcRenderer.invoke('ops:ping'),
  listGoods: () => ipcRenderer.invoke('ops:list'),
  copyGoods: (args) => ipcRenderer.invoke('ops:copy', args),
  draft: (commit) => ipcRenderer.invoke('ops:draft', commit),
  submit: (goods, commit) => ipcRenderer.invoke('ops:submit', { goods, commit }),
  publish: (args) => ipcRenderer.invoke('ops:publish', args),
  changePrice: (args) => ipcRenderer.invoke('ops:changePrice', args),

  // 采集箱
  poolList: () => ipcRenderer.invoke('pool:list'),
  poolCollect: (index, goodsId) => ipcRenderer.invoke('pool:collect', { index, goodsId }),
  poolRemove: (id) => ipcRenderer.invoke('pool:remove', id),
  poolDetail: (id) => ipcRenderer.invoke('pool:detail', id),
  skeletonPreassign: (poolId) => ipcRenderer.invoke('skeleton:preassign', { poolId }),
  skeletonPlan: (args) => ipcRenderer.invoke('skeleton:plan', args || {}),
  poolPublish: (args) => ipcRenderer.invoke('pool:publish', args),
  // 批量队列
  batchStart: (ids, options) => ipcRenderer.invoke('batch:start', { ids, options }),
  batchStop: () => ipcRenderer.invoke('batch:stop'),
  batchList: () => ipcRenderer.invoke('batch:list'),
  batchClear: () => ipcRenderer.invoke('batch:clear'),
  batchRetryKnown: () => ipcRenderer.invoke('batch:retryKnown'),
  onBatch: (cb) => {
    const h = (_e, payload) => cb(payload);
    ipcRenderer.on('batch', h);
    return () => ipcRenderer.removeListener('batch', h);
  },

  // 商品检测
  inspectItem: (args) => ipcRenderer.invoke('inspect:item', args),
  inspectPool: () => ipcRenderer.invoke('inspect:pool'),

  // 主图水印
  watermarkItem: (args) => ipcRenderer.invoke('img:watermark', args),
  openPath: (p) => ipcRenderer.invoke('shell:openPath', p),

  // 草稿清理
  draftsList: (args) => ipcRenderer.invoke('drafts:list', args || {}),
  draftsDelete: (ids) => ipcRenderer.invoke('drafts:delete', { ids }),

  // 智能客服（知识库 + 只读监听）
  kbList: () => ipcRenderer.invoke('kb:list'),
  kbSave: (entry) => ipcRenderer.invoke('kb:save', entry),
  kbDelete: (id) => ipcRenderer.invoke('kb:delete', id),
  kbTest: (text) => ipcRenderer.invoke('kb:test', { text }),
  chatConfig: () => ipcRenderer.invoke('chat:config'),
  chatConfigSet: (patch) => ipcRenderer.invoke('chat:configSet', patch),
  chatStart: (mallId) => ipcRenderer.invoke('chat:start', { mallId }),
  chatStop: () => ipcRenderer.invoke('chat:stop'),
  chatStatus: () => ipcRenderer.invoke('chat:status'),
  chatConversations: () => ipcRenderer.invoke('chat:conversations'),
  chatLog: (limit) => ipcRenderer.invoke('chat:log', { limit }),
  chatLogClear: () => ipcRenderer.invoke('chat:logClear'),
  onChat: (cb) => {
    const h = (_e, payload) => cb(payload);
    ipcRenderer.on('chat:event', h);
    return () => ipcRenderer.removeListener('chat:event', h);
  },

  // 采集会话（买家账号登录，读别人的商品链接）
  collectorShow: (on) => ipcRenderer.invoke('collector:show', on),
  chatShow: (on, mallId) => ipcRenderer.invoke('chat:viewShow', { on, mallId }),
  collectorNavigate: (url) => ipcRenderer.invoke('collector:navigate', url),
  collectorEval: (code) => ipcRenderer.invoke('collector:eval', { code }),
  collectorRead: () => ipcRenderer.invoke('collector:read'),
  poolAddExternal: (pack) => ipcRenderer.invoke('pool:addExternal', pack),

  // 从安卓 App 采集（价格/颜色/尺码，网页端拿不到）
  appCollect: (target, deep) => ipcRenderer.invoke('app:collect', { target, deep }),
  collectFull: (target, deep) => ipcRenderer.invoke('collect:full', { target, deep }),
  // 账单下载
  billLastDownload: () => ipcRenderer.invoke('bill:lastDownload'),
  billOpenFolder: () => ipcRenderer.invoke('bill:openFolder'),
  onBillDownloaded: (cb) => {
    const h = (_e, payload) => cb(payload);
    ipcRenderer.on('bill:downloaded', h);
    return () => ipcRenderer.removeListener('bill:downloaded', h);
  },
  // 资金复盘
  financeCollect: (opts) => ipcRenderer.invoke('finance:collect', opts),
  financeLast: () => ipcRenderer.invoke('finance:last'),
  financeOrders: (opts) => ipcRenderer.invoke('finance:orders', opts),
  financeOrdersLast: () => ipcRenderer.invoke('finance:ordersLast'),
  riskGoodsCheck: (opts) => ipcRenderer.invoke('risk:goodsCheck', opts),
  riskLast: () => ipcRenderer.invoke('risk:last'),
  appealScenes: () => ipcRenderer.invoke('appeal:scenes'),
  appealTemplates: () => ipcRenderer.invoke('appeal:templates'),
  appealTemplateSave: (tpl) => ipcRenderer.invoke('appeal:templateSave', tpl),
  appealTemplateDelete: (id) => ipcRenderer.invoke('appeal:templateDelete', id),
  appealTemplateMark: (p) => ipcRenderer.invoke('appeal:templateMark', p),
  appealOpenWorkbench: () => ipcRenderer.invoke('appeal:openWorkbench'),
  aftersaleDetail: (p) => ipcRenderer.invoke('aftersale:detail', p),
  aftersaleTriage: (opts) => ipcRenderer.invoke('aftersale:triage', opts),
  aftersaleTriageLast: () => ipcRenderer.invoke('aftersale:triageLast'),
  financeReturns: () => ipcRenderer.invoke('finance:returns'),
  returnsRefresh: () => ipcRenderer.invoke('returns:refresh'),
  financeReturnSet: (entry) => ipcRenderer.invoke('finance:returnSet', entry),
  financeReturnTrace: (opts) => ipcRenderer.invoke('finance:returnTrace', opts),
  financeReturnRemove: (orderSn) => ipcRenderer.invoke('finance:returnRemove', orderSn),
  returnsExport: (payload) => ipcRenderer.invoke('returns:export', payload),
  financeFeeGet: () => ipcRenderer.invoke('finance:feeGet'),
  financeFeeSet: (x) => ipcRenderer.invoke('finance:feeSet', x),
  // 采集进度：main 每进一个店铺发一条（只加不改，原有通道不动）
  onFinanceProgress: (cb) => { ipcRenderer.on('finance:progress', (_e, d) => cb(d)); },
  financeCostList: () => ipcRenderer.invoke('finance:costList'),
  financeCostAdd: (entry) => ipcRenderer.invoke('finance:costAdd', entry),
  financeCostUpdate: (entry) => ipcRenderer.invoke('finance:costUpdate', entry),
  financeCostDelete: (id) => ipcRenderer.invoke('finance:costDelete', id),
  financeProductCostList: () => ipcRenderer.invoke('finance:productCostList'),
  financeProductCostSet: (entry) => ipcRenderer.invoke('finance:productCostSet', entry),
  financeProductCostDelete: (entry) => ipcRenderer.invoke('finance:productCostDelete', entry),

  // 状态与诊断
  pingMall: (id) => ipcRenderer.invoke('ops:pingMall', id),
  debugInfo: () => ipcRenderer.invoke('debug:info'),
  netStart: () => ipcRenderer.invoke('debug:netStart'),
  netStop: () => ipcRenderer.invoke('debug:netStop'),
  debugEval: (code, timeoutMs) => ipcRenderer.invoke('debug:eval', { code, timeoutMs }),

  // 图片上传（空白新建用）
  fetchImagesToLocal: (args) => ipcRenderer.invoke('img:fetchToLocal', args),
  setFileInput: (args) => ipcRenderer.invoke('img:setFileInput', args),
  mmsCall: (path, body) => ipcRenderer.invoke('debug:mmsCall', { path, body }),
  captureEdit: (commit, goods) => ipcRenderer.invoke('debug:captureEdit', { commit, goods }),

  // 尺码表模板
  sizeList: () => ipcRenderer.invoke('size:list'),
  sizeMatch: (catNames) => ipcRenderer.invoke('size:match', catNames),

  // 日志
  onLog: (cb) => {
    const h = (_e, line) => cb(line);
    ipcRenderer.on('log', h);
    return () => ipcRenderer.removeListener('log', h);
  },

  // 自动更新（electron-updater）
  updateVersion: () => ipcRenderer.invoke('update:version'),
  updateCheck: () => ipcRenderer.invoke('update:check'),
  updateInstall: () => ipcRenderer.invoke('update:install'),
  updateState: () => ipcRenderer.invoke('update:state'),
  onUpdateEvent: (cb) => {
    const h = (_e, evt) => cb(evt);
    ipcRenderer.on('update:event', h);
    return () => ipcRenderer.removeListener('update:event', h);
  },

  // 设置页：数据目录
  dataDir: () => ipcRenderer.invoke('app:dataDir'),
  openDataDir: () => ipcRenderer.invoke('app:openDataDir'),
  settingsGet: () => ipcRenderer.invoke('app:settingsGet'),
  settingsSet: (patch) => ipcRenderer.invoke('app:settingsSet', patch),
  relaunch: () => ipcRenderer.invoke('app:relaunch'),
});
