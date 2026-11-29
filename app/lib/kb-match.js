'use strict';
/**
 * 客服知识库匹配层（纯函数、零依赖、可离线断言）。
 *
 * 设计：
 *   - 归一化：全角→半角、去空白、转小写；
 *   - 命中：关键词「包含」匹配，得分 = 命中关键词长度和 + 命中数 × 2；
 *   - 排除词：命中任一 exclude 直接淘汰（例如「退货」话术不能被「退货退款到账了吗」误命中）；
 *   - 只返回候选，不发送、不读网络、不依赖任何平台 DOM。
 *
 * 传输层（工作台/安卓）只负责把买家消息文本送进来、把 body 送出去。
 */

function toHalfWidth(s) {
  return String(s == null ? '' : s).replace(/[\uFF01-\uFF5E]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
}

function normalize(s) {
  return toHalfWidth(s)
    .replace(/\s+/g, '')
    .toLowerCase();
}

function keywordList(v) {
  return (Array.isArray(v) ? v : [])
    .map(normalize)
    .filter(Boolean);
}

/**
 * @param {string} text 买家消息
 * @param {Array} entries KbEntry[]
 * @returns {{hit:object|null, score:number, hitKeywords:string[], candidates:Array}}
 */
function matchReply(text, entries) {
  const t = normalize(text);
  if (!t) return { hit: null, score: 0, hitKeywords: [], candidates: [] };

  const list = [];
  for (const e of (entries || [])) {
    if (!e || e.enabled === false) continue;
    const kws = keywordList(e.keywords);
    if (!kws.length) continue;

    const hitKeywords = kws.filter((k) => t.includes(k));
    if (!hitKeywords.length) continue;

    const excludes = keywordList(e.exclude);
    if (excludes.some((k) => t.includes(k))) continue;

    const score = hitKeywords.reduce((n, k) => n + k.length, 0) + hitKeywords.length * 2;
    list.push({ entry: e, score, hitKeywords });
  }

  list.sort((a, b) => b.score - a.score);
  if (!list.length) return { hit: null, score: 0, hitKeywords: [], candidates: [] };

  return {
    hit: list[0].entry,
    score: list[0].score,
    hitKeywords: list[0].hitKeywords,
    candidates: list.slice(0, 5).map((x) => ({
      id: x.entry.id, title: x.entry.title, score: x.score, hitKeywords: x.hitKeywords,
    })),
  };
}

module.exports = { normalize, matchReply };
