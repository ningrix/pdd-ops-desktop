'use strict';
/**
 * 内置客服话术骨架（鞋服向）。builtin=true，可编辑，不可删除。
 * 只放「咨询应答」，不放营销、不引导加微信、不发链接。
 */

const SEED = [
  {
    id: 'seed_welcome', enabled: true, scene: '欢迎', builtin: true,
    title: '欢迎语',
    keywords: ['你好', '您好', '在吗', '亲'],
    exclude: [],
    body: '亲，在的～您看中哪款可以直接发我，我帮您看尺码和库存。',
  },
  {
    id: 'seed_ship_time', enabled: true, scene: '发货', builtin: true,
    title: '发货时间',
    keywords: ['什么时候发', '多久发', '几天发', '发货'],
    exclude: ['催', '尽快', '急'],
    body: '亲，现货一般 48 小时内发出，节假日顺延；发出后物流单号会自动同步到订单里。',
  },
  {
    id: 'seed_tracking', enabled: true, scene: '物流', builtin: true,
    title: '单号查询',
    keywords: ['单号', '物流', '到哪了', '快递'],
    exclude: ['退货单号', '退回'],
    body: '亲，物流单号在订单详情里可以直接看到；如果超过 24 小时没有更新，您把订单号发我，我帮您催一下快递。',
  },
  {
    id: 'seed_size', enabled: true, scene: '尺码', builtin: true,
    title: '尺码推荐',
    keywords: ['尺码', '穿多大', '码数', '选码', '多大码'],
    exclude: ['偏大', '偏小'],
    body: '亲，您平时穿多大码？把身高体重和脚长（或平时穿的码）发我，我按我们家尺码表帮您推荐。',
  },
  {
    id: 'seed_size_fit', enabled: true, scene: '尺码', builtin: true,
    title: '偏大偏小',
    keywords: ['偏大', '偏小', '码偏', '大半码', '小半码'],
    exclude: [],
    body: '亲，这款版型正常，脚背高或喜欢宽松建议选大半码；您把平时穿的码和脚长发我，我帮您确认。',
  },
  {
    id: 'seed_return_fee', enabled: true, scene: '售后', builtin: true,
    title: '退货运费',
    keywords: ['退货运费', '运费谁出', '运费', '退货'],
    exclude: ['仅退款', '不退货', '到账', '进度', '退款到账'],
    body: '亲，非质量问题退货运费由买家承担；如果是质量问题或发错货，运费我们承担，您拍照发我确认即可。',
  },
  {
    id: 'seed_refund_only', enabled: true, scene: '售后', builtin: true,
    title: '仅退款说明',
    keywords: ['仅退款', '不退货', '只退款'],
    exclude: [],
    body: '亲，仅退款需要您先说明具体问题；如果是质量问题，麻烦拍一下商品照片，我这边帮您走售后流程。',
  },
  {
    id: 'seed_out_of_stock', enabled: true, scene: '库存', builtin: true,
    title: '缺货',
    keywords: ['缺货', '没货', '断货', '无货'],
    exclude: [],
    body: '亲，这款暂时缺货，预计 3–5 天补到；您可以先收藏，到货我提醒您，或者看看同款其他颜色。',
  },
  {
    id: 'seed_urge_ship', enabled: true, scene: '发货', builtin: true,
    title: '催发货',
    keywords: ['催', '尽快发', '急', '快点发'],
    exclude: [],
    body: '亲，我这边已经帮您标记加急，仓库会优先安排；发出后单号会自动同步，您留意一下订单消息。',
  },
  {
    id: 'seed_price', enabled: true, scene: '价格', builtin: true,
    title: '比价/优惠',
    keywords: ['便宜', '优惠', '少点', '讲价', '最低'],
    exclude: [],
    body: '亲，价格已经是店铺活动价了；您可以领一下店铺券再下单，会更划算。',
  },
];

module.exports = { SEED };
