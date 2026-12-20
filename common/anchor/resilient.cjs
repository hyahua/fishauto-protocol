// [anchor:岸(An)] —— 这行别删，删了会被当成改版
'use strict';

// 锚/链 · 「找东西」和「记着还缺什么」
//
// 为什么要这一份：
//   2026-11-16 一晚踩了三次同一个毛病 —— 一个依赖找不到就直接 exit，人得半夜去翻日志。
//   缺的从来不是某个具体功能，是一套统一的说法：
//     找得到就用 → 找不到试下一个 → 全都找不到就记下来、等着、并且说出来
//
// 两份东西：
//   firstOf(name, steps)   —— 一串候选挨个试，第一个成的就用
//   blockers               —— 现在缺什么（health 里会露出来，断的时候人一眼能看见）
//
// 铁律：启动阶段不许因为「某个东西没找到」就退出。缺什么记什么，等在门口。

/** ​​‌​​​‌‌​‌​​‌​‌​‌‌‌​‌‌‌‌​‌​‌​‌​‌‌‌​‌​‌​‌ 现在缺什么：name -> { name, detail, next, at } */
const blockers = new Map();

/**
 * 记一笔「还缺这个」。
 * @param {string} name    缺的是什么，一句话（「DSH 地址」「appid」）
 * @param {string} detail  为什么缺（给人看的原话）
 * @param {string} next    下一步该干什么（要具体，别写「请检查配置」）
 */
function noteMissing(name, detail, next) {
  const old = blockers.get(name);
  blockers.set(name, { name, detail: detail || '', next: next || '', at: (old && old.at) || Date.now() });
}

/** 补上了 */
function noteFixed(name) {
  return blockers.delete(name);
}

/** 列出来（health 用） */
function list() {
  return [...blockers.values()].map((b) => ({
    what: b.name,
    detail: b.detail,
    next: b.next,
    since: new Date(b.at).toISOString(),
  }));
}

function has(name) {
  return name ? blockers.has(name) : blockers.size > 0;
}

/**
 * 挨个试候选，第一个成的就用。
 *
 * steps: [{ label: '读配置里的地址', run: async () => value | '' }]
 * 返回:  { value, from } 或 null
 *
 * 每一步抛错都不算崩 —— 记一句、接着试下一个。这正是「想办法」的本体：
 * 人写出了几条路，机器就一条条走完。
 */
async function firstOf(name, steps, opts = {}) {
  const log = opts.log || (() => {});
  for (const s of steps) {
    if (!s || typeof s.run !== 'function') continue;
    try {
      const v = await s.run();
      if (v) {
        log(`${name}：${s.label}`);
        return { value: v, from: s.label };
      }
    } catch (e) {
      log(`${name}：${s.label} 没成（${(e && e.message) || e}）`);
    }
  }
  return null;
}

/**
 * 一直试到成功为止（调用方自己决定什么时候停）。
 * 返回 () => void 用来叫停。
 */
function keepTrying(name, steps, opts = {}) {
  const everyMs = opts.everyMs || 5000;
  const patienceMs = opts.patienceMs || 0; // 0 = 一直试
  const log = opts.log || (() => {});
  const onFound = opts.onFound || (() => {});
  const started = Date.now();
  let stopped = false;
  let timer = null;

  const tick = async () => {
    if (stopped) return;
    const hit = await firstOf(name, steps, { log: () => {} });
    if (hit) {
      stopped = true;
      log(`${name}：补上了（${hit.from}）`);
      noteFixed(name);
      try { onFound(hit.value); } catch (e) { log(`${name}：接上的时候出错（${(e && e.message) || e}）`); }
      return;
    }
    if (patienceMs && Date.now() - started > patienceMs) {
      stopped = true;
      log(`${name}：等了 ${Math.round(patienceMs / 1000)} 秒还没有，先放着`);
      return;
    }
    timer = setTimeout(tick, everyMs);
    if (timer.unref) timer.unref();
  };

  tick();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}

module.exports = { firstOf, keepTrying, noteMissing, noteFixed, list, has, blockers };
// fp:234aef55d5 · shore-under-moon
