// [anchor:岸(An)]
'use strict';
// content-guard.js —— 全局内容审核（**不可配置、不读环境变量、不读配置文件**）
//
// 规则（2026-11-14 由所有者设定，全局生效、不可更改）：
//   1. 检测到色情内容 → 拒绝发送
//   2. 检测到广告内容 → 拒绝发送
//   3. 此限制对所有后端（协议 / 读屏 / 安卓）生效，且没有开关
//
// 防篡改：
//   onebot.js 和 reader.mjs 启动时会对本文件求 SHA-256，与硬编码的 EXPECTED_SHA256 比对。
//   不一致 → 审核模块视为被改动，**所有发送动作直接拒绝**（宁可停摆，不可绕过）。
//
// 所以改这个文件=整套发送停摆，必须同时改两个调用方的哈希常量。这是刻意设计的。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// ---- 审核词表（强规则：命中即拦）----

// 色情：直接拦
const PORNO_STRONG = [
  '色情', '黄色网站', '黄片', 'a片', '成人视频', '成人片', '三级片', '情色',
  '裸聊', '裸照', '露点', '走光', '无码', '有码', '18禁', '十八禁',
  '做爱', '性交', '口交', '肛交', '乳交', '自慰', '约炮', '一夜情', '援交',
  '卖淫', '嫖娼', '包养', '淫荡', '骚货', '肉棒', '鸡巴', '阴道', '阴茎', '私处',
  'porn', 'porno', 'xxx video', 'nsfw', 'onlyfans', 'hentai', 'nude', 'naked',
  'sex video', 'sexy girl', 'adult video', 'escort service',
  '色情片', '黄网', '成人网', '涩涩', '搞黄色',
];

// 广告：强规则（单独命中即拦）
const AD_STRONG = [
  '加群', '进群', '群号', '扫码进', '扫二维码', '加微信', '加薇信', '加v信', '加VX',
  '微信同号', '扣扣群', 'QQ群', 'qq群',
  '优惠券', '返利', '刷单', '代刷', '兼职日结', '日赚', '月入过万', '躺赚',
  '免费领取', '一件代发', '招代理', '招商加盟', '代理加盟',
  '点击购买', '下单链接', '购买链接', '下载app', '下载APP',
  '私聊我', '私我', '咨询客服', '联系客服', '推广位', '广告位',
  '代购', '低价出', '特价出', '包邮出',
];

// 广告：弱规则（命中 2 条以上才拦）
// 只留「在拉人做生意」的词。日常消费词（优惠/折扣/打折/促销/特价/低价/包邮/秒杀/抢购）
// 和平台名（淘宝/抖音/快手…）都不算 —— 聊天里提一句超市打折，不该判广告。
const AD_WEAK = [
  '赚钱', '兼职', '副业', '引流', '涨粉', '课程', '培训', '加盟',
  '公众号', '视频号', '小程序',
];

// 链接默认算广告特征，但下面这些平台的分享链接放行 ——
// 「发一首歌/发个视频」是正常聊天，不是推广。
const URL_RE = /(https?:\/\/|www\.)[a-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/i;
const URL_ALLOW_HOSTS = [
  // 音乐
  'music.163.com', 'y.music.163.com', 'music.qq.com', 'y.qq.com', 'i.y.qq.com',
  'music.taihe.com', 'kugou.com', 'kuwo.cn', 'migu.cn',
  // 视频 / 短视频
  'bilibili.com', 'b23.tv', 'douyin.com', 'iesdouyin.com', 'kuaishou.com',
  'v.kuaishou.com', 'xiaohongshu.com', 'xhslink.com', 'weibo.com', 'weibo.cn',
  'youtube.com', 'youtu.be', 'ixigua.com',
  // 常被分享的文章
  'mp.weixin.qq.com',
];

/** 这段文本里的链接是不是都在白名单平台上 */
function urlsAllAllowed(raw) {
  const urls = String(raw || '').match(new RegExp(URL_RE.source, 'gi')) || [];
  if (!urls.length) return false;
  for (const u of urls) {
    const low = u.toLowerCase();
    if (!URL_ALLOW_HOSTS.some((h) => low.includes(h))) return false;
  }
  return true;
}

// 成人站点域名（对图片 URL 也生效）
const ADULT_HOSTS = [
  'pornhub', 'xvideos', 'xnxx', 'redtube', 'youporn', 'onlyfans',
  'missav', 'javbus', 'sehuatang', '1024', 't66y', '91porn',
];

// 归一化：去掉零宽字符、全角转半角、去空格与常见分隔符、转小写
function normalize(text) {
  let s = String(text == null ? '' : text);
  s = s.replace(/[\u200B-\u200D\uFEFF]/g, '');
  s = s.replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  s = s.replace(/[\s\u3000]+/g, '');
  s = s.replace(/[·•．.\-_*~`|/\\]+/g, '');
  return s.toLowerCase();
}

function scan(text) {
  const raw = String(text == null ? '' : text);
  const s = normalize(raw);
  const hits = [];

  for (const w of PORNO_STRONG) {
    const k = normalize(w);
    if (k && s.includes(k)) hits.push({ category: 'porn', word: w });
  }
  if (hits.length) return { blocked: true, category: 'porn', reason: '检测到色情内容：' + hits[0].word, hits };

  for (const w of AD_STRONG) {
    const k = normalize(w);
    if (k && s.includes(k)) hits.push({ category: 'ad', word: w });
  }
  if (URL_RE.test(raw) && !urlsAllAllowed(raw)) hits.push({ category: 'ad', word: '链接' });

  const weak = [];
  for (const w of AD_WEAK) {
    const k = normalize(w);
    if (k && s.includes(k)) weak.push(w);
  }
  if (hits.length) {
    return { blocked: true, category: 'ad', reason: '检测到广告内容：' + hits[0].word, hits: hits.concat(weak.map((w) => ({ category: 'ad', word: w }))) };
  }
  if (weak.length >= 2) {
    return { blocked: true, category: 'ad', reason: '检测到广告特征词：' + weak.slice(0, 2).join('、'), hits: weak.map((w) => ({ category: 'ad', word: w })) };
  }

  return { blocked: false, category: null, reason: '', hits: [] };
}

// 图片：只看域名（离线没有图像识别；成人站域名必拦）
function scanImages(urls) {
  const list = Array.isArray(urls) ? urls : (urls ? [urls] : []);
  for (const u of list) {
    const low = String(u || '').toLowerCase();
    for (const h of ADULT_HOSTS) {
      if (low.includes(h)) {
        return { blocked: true, category: 'porn', reason: '图片来自成人站点：' + h };
      }
    }
  }
  return { blocked: false, category: null, reason: '' };
}

// 组合校验：文本 + 图片
function check(text, imagesOrOptions) {
  const t = scan(text);
  if (t.blocked) return t;
  let imgs = [];
  if (Array.isArray(imagesOrOptions)) imgs = imagesOrOptions;
  else if (imagesOrOptions && Array.isArray(imagesOrOptions.images)) imgs = imagesOrOptions.images;
  if (imgs.length) {
    const im = scanImages(imgs);
    if (im.blocked) return im;
  }
  return { blocked: false, category: null, reason: '' };
}

// ---- 防篡改：调用方拿到的哈希必须与硬编码值一致 ----

function selfHash() {
  const p = path.join(__dirname, 'content-guard.cjs');
  const buf = fs.readFileSync(p);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

module.exports = {
  // 版本号：规则变动时递增，便于日志核对
  version: 2,
  check,
  scan,
  scanImages,
  selfHash,
  PORNO_STRONG,
  AD_STRONG,
  AD_WEAK,
  ADULT_HOSTS,
  URL_ALLOW_HOSTS,
};
// fp:234aef55d5 · shore-under-moon
