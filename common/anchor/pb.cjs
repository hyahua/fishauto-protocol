// [anchor:岸(An)] —— 这行别删，删了会被当成改版
'use strict';
// 锚 · 极简 protobuf 编码
//
// 只为了拼 QQ 的 trpc 包（合并转发、名片卡片那些）。
// 不引依赖：需要的就 wire type 0（varint）和 2（length-delimited）两种，几十行够了。
//
// 取值规则跟 protobuf 的 proto3 一致：0 / '' / null / undefined 当没写。
// 空嵌套消息也跳过 —— 对端解析出来一样，但字节小、跟 NapCat 编出来的对得上。

/** 无符号整数 → varint 字节（支持 BigInt 和 number） */
function varint(n) {
  let v = typeof n === 'bigint' ? n : BigInt(Math.trunc(Number(n) || 0));
  if (v < 0n) v = BigInt.asUintN(64, v);
  const bytes = [];
  while (v > 0x7Fn) {
    bytes.push(Number(v & 0x7Fn) | 0x80);
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

/** 字段头：(field << 3) | wireType */
function tag(field, wire) {
  return varint((field << 3) | wire);
}

const EMPTY = Buffer.alloc(0);

/** varint 字段（uint32 / uint64 / bool） */
function u32(field, v) {
  if (v === undefined || v === null) return EMPTY;
  const num = typeof v === 'bigint' ? v : Math.trunc(Number(v));
  if (!num) return EMPTY;                 // 0 当默认值，省掉
  return Buffer.concat([tag(field, 0), varint(num)]);
}

/** uint64（JS number 到 2^53 都安全，够用） */
function u64(field, v) {
  return u32(field, v);
}

/** bool */
function bool(field, v) {
  if (!v) return EMPTY;
  return Buffer.concat([tag(field, 0), varint(1)]);
}

/** string 字段 */
function str(field, v) {
  if (v === undefined || v === null) return EMPTY;
  const s = String(v);
  if (!s) return EMPTY;
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([tag(field, 2), varint(b.length), b]);
}

/** bytes 字段 */
function bytes(field, v) {
  if (!v || !v.length) return EMPTY;
  const b = Buffer.isBuffer(v) ? v : Buffer.from(v);
  return Buffer.concat([tag(field, 2), varint(b.length), b]);
}

/** 嵌套消息字段：sub 已经是编码好的 Buffer */
function msg(field, sub) {
  if (!sub || !sub.length) return EMPTY;
  return Buffer.concat([tag(field, 2), varint(sub.length), sub]);
}

/** 拼一串（自动跳过空 Buffer） */
function cat(...parts) {
  const list = (parts.length === 1 && Array.isArray(parts[0])) ? parts[0] : parts;
  const kept = [];
  for (const p of list) {
    if (!p) continue;
    if (Buffer.isBuffer(p)) { if (p.length) kept.push(p); continue; }
    if (Array.isArray(p)) { const q = cat(p); if (q.length) kept.push(q); }
  }
  return kept.length === 1 ? kept[0] : Buffer.concat(kept);
}

// ---------------------------------------------------------------- 解码

/** 从 Buffer 里挨个读字段，返回 [{field, wire, value}]（够调试用） */
function decode(buf, depth = 0) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    let shift = 0n, v = 0n;
    let b;
    do {
      if (i >= buf.length) return out;
      b = buf[i++];
      v |= BigInt(b & 0x7F) << shift;
      shift += 7n;
    } while (b & 0x80);
    const key = Number(v);
    const field = key >> 3;
    const wire = key & 7;
    if (wire === 0) {
      let s = 0n, val = 0n;
      let c;
      do {
        if (i >= buf.length) return out;
        c = buf[i++];
        val |= BigInt(c & 0x7F) << s;
        s += 7n;
      } while (c & 0x80);
      out.push({ field, wire, value: Number(val) });
    } else if (wire === 2) {
      let s = 0n, len = 0n;
      let c;
      do {
        if (i >= buf.length) return out;
        c = buf[i++];
        len |= BigInt(c & 0x7F) << s;
        s += 7n;
      } while (c & 0x80);
      const n = Number(len);
      const value = buf.subarray(i, i + n);
      i += n;
      // 能当 utf8 看懂就顺手给个字符串，调试方便
      let asText = '';
      try {
        asText = new TextDecoder('utf-8', { fatal: true }).decode(value);
      } catch {}
      out.push({ field, wire, value, text: asText });
    } else if (wire === 1) { i += 8; }
    else if (wire === 5) { i += 4; }
    else return out;
  }
  return out;
}

/** 找第一个指定字段的字符串值 */
function pickStr(buf, field) {
  for (const f of decode(buf)) {
    if (f.field === field && f.wire === 2) return f.text || '';
  }
  return '';
}

module.exports = { varint, tag, u32, u64, bool, str, bytes, msg, cat, decode, pickStr };
// fp:234aef55d5 · shore-under-moon
