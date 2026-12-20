// [anchor:岸(An)]
'use strict';
// 断线积压：桥断开那段时间收到的消息，先攒着，等它连回来一次补发。
//
// 为什么只做这一段：OneBot 的事件流没有 ack，锚不知道对面收没收到。
// 能真正兜住的是「桥短暂断开又回来」这个最常见的窗口 —— 网络抖一下、
// 桥重启几秒。锚自己重启不补：内存里那份已经没了，硬拿磁盘上残留的补，
// 就是让它在同句话上重复补发。
//
// 只该放 message 事件。心跳、群成员变动这类 meta 事件补发没意义，很多已经过期。

/**
 * @param {object} [opts]
 * @param {number} [opts.max] 最多攒多少条（0 = 关掉这个功能）
 * @param {number} [opts.maxAgeMs] 超过多久的清掉
 * @param {(msg:string)=>void} [opts.log]
 */
function createBacklog(opts = {}) {
  const max = Math.max(0, Number(opts.max != null ? opts.max : 500) || 0);
  const maxAgeMs = Math.max(50, Number(opts.maxAgeMs || 60 * 60 * 1000) || 60 * 60 * 1000);
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  let items = []; // { at: number, text: string }

  function trim() {
    const now = Date.now();
    const kept = items.filter((x) => now - x.at <= maxAgeMs);
    const expired = items.length - kept.length;
    items = kept;
    if (items.length > max) {
      const drop = items.length - max;
      items.splice(0, drop);
      log(`积压超过 ${max} 条，丢了最旧的 ${drop} 条`);
    }
    if (expired) log(`积压里 ${expired} 条超过 ${Math.round(maxAgeMs / 60000)} 分钟，清掉了`);
  }

  /** 攒一条。返回攒完以后的总条数（0 表示功能关着） */
  function push(text) {
    if (!max) return 0;
    if (typeof text !== 'string' || !text) return items.length;
    items.push({ at: Date.now(), text });
    trim();
    return items.length;
  }

  /** 把攒着的都取走（过期的顺手清掉）。调用方负责发出去 */
  function take() {
    const now = Date.now();
    const fresh = items.filter((x) => now - x.at <= maxAgeMs);
    items = [];
    return fresh;
  }

  function size() {
    return items.length;
  }

  /** 只清不取 —— 测试和关停用 */
  function clear() {
    items = [];
  }

  return { push, take, size, trim, clear, max, maxAgeMs };
}

module.exports = { createBacklog };
// fp:234aef55d5 · shore-under-moon
