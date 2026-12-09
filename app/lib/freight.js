'use strict';
/**
 * 消费者体验提升计划 · 运费补偿数据采集（纯注入脚本，零依赖）。
 *
 * 页面：https://mms.pinduoduo.com/freight/return_freight?chanel=1033
 * 两个接口（页面自己的 __mms.fetch.sync，带 Anti-Content）：
 *   POST /mms-gateway/rfreight/postpaid/order_insurance_list
 *        服务费记录：每单 3.xx 元，queryFeeStatusList [1,2]（待收费/收费成功）
 *   POST /mms-gateway/rfreight/postpaid/compensation_list
 *        运费补偿记录：statusList [5]（已补贴运费），金额是商家已获补偿
 *
 * 时间跨度限制：服务费接口最多 1 个月，所以按月循环；默认取最近 6 个月。
 * 金额单位统一为分（整数）。
 */

const FREIGHT_URL = 'https://mms.pinduoduo.com/freight/return_freight?chanel=1033';

function monthRanges(count) {
  const n = Math.max(1, Math.min(12, Number(count) || 6));
  const now = new Date();
  const out = [];
  for (let i = 0; i < n; i++) {
    const start = new Date(now.getFullYear(), now.getMonth() - i, 1, 0, 0, 0, 0);
    const end = new Date(start.getFullYear(), start.getMonth() + 1, 1, 0, 0, 0, 0).getTime() - 1;
    const key = start.getFullYear() + '-' + String(start.getMonth() + 1).padStart(2, '0');
    out.push({ key, start: start.getTime(), end });
  }
  return out;
}

function collectJs(count) {
  return `(() => {
    const sync = window.__mms && window.__mms.fetch && window.__mms.fetch.sync;
    if (typeof sync !== 'function') return { ok: false, error: 'mms-fetch-missing' };
    const months = ${JSON.stringify(monthRanges(count))};
    const num = (v) => {
      if (v == null) return 0;
      const n = Number(String(v).replace(/[,+\\s]/g, ''));
      return Number.isFinite(n) ? Math.round(n * 100) : 0;
    };
    const pageAll = (path, body) => {
      const out = [];
      let page = 0;
      let total = null;
      for (;;) {
        const b = Object.assign({}, body, { pageSize: 100, pageNumber: page });
        const r = sync('POST', path, b, { dataType: 'json' });
        const rows = (r && (r.orderInsurances || r.compensations)) || [];
        if (total == null && r && r.total != null) total = Number(r.total);
        out.push.apply(out, rows);
        page += 1;
        if (rows.length < 100) break;
        if (total != null && out.length >= total) break;
        if (page >= 10) break;
      }
      return { rows: out, total };
    };
    const result = { ok: true, at: Date.now(), months: {} };
    for (const m of months) {
      const feeRows = [];
      const compRows = [];
      let feeError = null;
      let compError = null;
      try {
        const fr = pageAll('/mms-gateway/rfreight/postpaid/order_insurance_list', {
          queryFeeStatusList: [1, 2],
          clientType: 1,
          createBeginTime: m.start,
          createEndTime: m.end,
        });
        feeRows.push.apply(feeRows, fr.rows);
      } catch (e) {
        feeError = String((e && e.message) || e);
      }
      try {
        const cr = pageAll('/mms-gateway/rfreight/postpaid/compensation_list', {
          statusList: [5],
          clientType: 1,
          shippingBeginTime: m.start,
          shippingEndTime: m.end,
        });
        compRows.push.apply(compRows, cr.rows);
      } catch (e) {
        compError = String((e && e.message) || e);
      }

      let serviceFee = 0;
      let serviceCharged = 0;
      let servicePending = 0;
      const fees = [];
      for (const r of feeRows) {
        const amount = num(r.serviceAmountVO && r.serviceAmountVO.value) || num(r.costVO && r.costVO.value);
        if (!amount) continue;
        const desc = String(r.feeStatusDesc || '');
        const charged = desc.indexOf('收费成功') >= 0;
        serviceFee += amount;
        if (charged) serviceCharged += amount;
        else servicePending += amount;
        fees.push({
          orderSn: String(r.orderSn || ''),
          serviceFee: amount,
          feeStatus: desc || (charged ? '收费成功' : '待收费'),
          charged,
          effectiveTime: Number(r.effectiveTime) || 0,
          shippingTime: Number(r.shippingTime) || 0,
        });
      }

      let compensation = 0;
      const comps = [];
      for (const r of compRows) {
        if (Number(r.status) !== 5) continue;
        const amount = num(r.amountVO && r.amountVO.value);
        if (!amount) continue;
        compensation += amount;
        comps.push({
          orderSn: String(r.orderSn || ''),
          afterSalesId: String(r.afterSalesId || ''),
          compensation: amount,
          shippingTime: Number(r.shippingTime) || 0,
        });
      }

      result.months[m.key] = {
        serviceFee,
        serviceCharged,
        servicePending,
        serviceCount: fees.length,
        compensation,
        compensationCount: comps.length,
        fees,
        comps,
        feeError,
        compError,
      };
    }
    return result;
  })()`;
}

module.exports = { FREIGHT_URL, monthRanges, collectJs };
