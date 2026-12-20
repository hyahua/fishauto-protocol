#!/usr/bin/env node
// [anchor:岸(An)] —— 这行别删，删了会被当成改版
// 锚 · 回归自检
//
//   node selftest.mjs                 默认连 127.0.0.1:3000
//   node selftest.mjs --port 3000
//   node selftest.mjs --skip-forward  跳过发消息那几条
//
// 干什么：把「改完必须再验一遍」的几件事写成一条命令。
// 今天栽过的坑都在这儿：get_image 漏写、审核没挂上、合并转发被误伤。
//
// 它只往**自己私聊**发东西，发完就撤，不碰任何群、不碰别人。
// 所有动作都是可回退的，跑完等于没跑。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
// 端口和目录都跟着环境变量走 —— 一台机器跑两份锚的时候，
// 写死 3000 会打到别人那份上（踩过）。
const PORT = Number(argOf('--port', process.env.ANCHOR_HTTP_PORT || '3000'));
const BASE = `http://127.0.0.1:${PORT}`;
const SKIP_FORWARD = args.includes('--skip-forward');

let pass = 0;
let fail = 0;
const fails = [];

function ok(name, extra = '') {
  pass += 1;
  console.log(`  ✓ ${name}${extra ? '  ' + extra : ''}`);
}
function bad(name, why) {
  fail += 1;
  fails.push(`${name}：${why}`);
  console.log(`  ✗ ${name}  ${why}`);
}
function head(t) {
  console.log(`\n${t}`);
}

async function call(action, params = {}, timeoutMs = 30000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(`${BASE}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: ac.signal,
    });
    const j = await r.json();
    return j;
  } catch (e) {
    return { status: 'failed', retcode: -1, message: String(e && e.message || e) };
  } finally {
    clearTimeout(t);
  }
}

const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// ── 一、文件层面 ──────────────────────────────────────────────────────────
function checkFiles() {
  head('一、文件');
  const dir = process.env.ANCHOR_HOME
    ? path.resolve(String(process.env.ANCHOR_HOME).replace(/^~(?=$|[\\/])/, os.homedir()))
    : path.join(os.homedir(), '.anchor');
  if (!fs.existsSync(dir)) {
    bad('安装目录', `${dir} 不存在 —— 还没装吧`);
    return null;
  }
  ok('安装目录', dir);

  const guard = path.join(dir, 'filters', 'content-guard.cjs');
  if (!fs.existsSync(guard)) {
    bad('内容审核模块', 'filters/content-guard.cjs 不在 —— 审核是关着的，别上线');
  } else {
    ok('内容审核模块', `${(fs.statSync(guard).size / 1024).toFixed(1)}KB`);
  }

  // 期望的哈希从 onebot.cjs 里读，两边对上才算数
  const onebot = path.join(dir, 'onebot.cjs');
  if (fs.existsSync(onebot) && fs.existsSync(guard)) {
    const src = fs.readFileSync(onebot, 'utf8');
    const m = src.match(/CONTENT_GUARD_SHA256 = '([0-9a-f]{64})'/);
    if (!m) {
      bad('审核哈希锁定', 'onebot.cjs 里找不到 CONTENT_GUARD_SHA256');
    } else if (sha256(guard) !== m[1]) {
      bad('审核哈希锁定', `对不上：文件 ${sha256(guard).slice(0, 12)}… 代码期望 ${m[1].slice(0, 12)}…`);
    } else {
      ok('审核哈希锁定', '对得上');
    }
  }

  const silk = path.join(dir, 'vendor', 'silk', 'silk.wasm');
  if (fs.existsSync(silk)) ok('语音编码器', 'silk.wasm 在');
  else bad('语音编码器', 'silk.wasm 不在 —— 发不了语音');

  return dir;
}

// ── 二、接口层面 ──────────────────────────────────────────────────────────
async function checkApi(dir) {
  head('二、接口');
  const info = await call('get_login_info', {});
  let selfId = '';
  if (info.status !== 'ok' || !info.data || !info.data.user_id) {
    bad('登录状态', `拿不到自己是谁：${info.message || info.status}`);
    return { selfId: '', media: false };
  }
  selfId = String(info.data.user_id);
  ok('登录状态', `${selfId}（${info.data.nickname || '没昵称'}）`);

  const st = await call('get_status', {});
  if (st.status === 'ok') ok('get_status', st.data && st.data.online ? '在线' : '返回了');
  else bad('get_status', st.message || '失败');

  // 关键方法：直接问锚自己，比猜可靠
  for (const svc of ['msg', 'group', 'richmedia']) {
    const r = await call('_debug', { what: 'methods', service: svc });
    const ms = (r && r.data && r.data.methods) || [];
    if (r.status !== 'ok' || (r.data && r.data.error)) {
      const why = (r.data && r.data.error) || r.message || '查不出来';
      // _debug 默认关着（正式包不该留万能口子）。要查这层，锚得起在 ANCHOR_DEBUG=1 下
      if (/ANCHOR_DEBUG/.test(String(why))) {
        console.log(`  · 服务 ${svc} 跳过（_debug 关着，要看就 ANCHOR_DEBUG=1 起锚）`);
      } else {
        bad(`服务 ${svc}`, why);
      }
      continue;
    }
    ok(`服务 ${svc}`, `${ms.length} 个方法`);
  }

  // get_image：拿磁盘上任何一张现成的图试
  const probe = findAnyPic();
  if (!probe) {
    console.log('  · get_image 先跳过（本机图库里一张图都没有）');
  } else {
    const r = await call('get_image', { file: probe });
    const d = (r && r.data) || {};
    if (r.status === 'ok' && typeof d.base64 === 'string' && d.base64.startsWith('base64://')) {
      const bytes = Math.round((d.base64.length - 9) * 3 / 4);
      ok('get_image', `${(bytes / 1024).toFixed(0)}KB`);
    } else {
      bad('get_image', r.message || '没吐 base64 —— 框架收图会变成白的');
    }
  }
  // get_record：语音跟图一个道理，没有这个接口框架只能看到「[语音]」
  const ptt = findAnyPtt();
  if (!ptt) {
    console.log('  · get_record 先跳过（本机没落过语音）');
  } else {
    const r = await call('get_record', { file: ptt });
    const d = (r && r.data) || {};
    if (r.status === 'ok' && typeof d.base64 === 'string' && d.base64.startsWith('base64://')) {
      const bytes = Math.round((d.base64.length - 9) * 3 / 4);
      ok('get_record', `${(bytes / 1024).toFixed(0)}KB`);
    } else {
      bad('get_record', r.message || '没吐 base64 —— 收到语音听不见');
    }
  }

  return { selfId, media: !!probe };
}

function findAnyPic() {
  try {
    const base = path.join(os.homedir(), '.config', 'QQ');
    if (!fs.existsSync(base)) return '';
    for (const acct of fs.readdirSync(base)) {
      if (!acct.startsWith('nt_qq_')) continue;
      const root = path.join(base, acct, 'nt_data', 'Pic');
      if (!fs.existsSync(root)) continue;
      for (const month of fs.readdirSync(root)) {
        const d = path.join(root, month, 'Ori');
        if (!fs.existsSync(d)) continue;
        for (const f of fs.readdirSync(d)) {
          if (/\.(jpg|jpeg|png|gif|webp)$/i.test(f)) return f;
        }
      }
    }
  } catch (_) {}
  return '';
}

function findAnyPtt() {
  try {
    const base = path.join(os.homedir(), '.config', 'QQ');
    if (!fs.existsSync(base)) return '';
    for (const acct of fs.readdirSync(base)) {
      if (!acct.startsWith('nt_qq_')) continue;
      const root = path.join(base, acct, 'nt_data', 'Ptt');
      if (!fs.existsSync(root)) continue;
      for (const month of fs.readdirSync(root)) {
        const d = path.join(root, month, 'Ori');
        if (!fs.existsSync(d)) continue;
        for (const f of fs.readdirSync(d)) {
          if (/\.(amr|silk|mp3|wav|ogg)$/i.test(f)) return f;
        }
      }
    }
  } catch (_) {}
  return '';
}

// ── 三、审核 ──────────────────────────────────────────────────────────────
async function checkGuard(selfId) {
  head('三、内容审核');
  if (!selfId) {
    console.log('  · 没登录，跳过');
    return;
  }
  const bad1 = await call('send_private_msg', {
    user_id: selfId,
    message: [{ type: 'text', data: { text: '加微信 abc123456 卖号 低价出' } }],
  });
  const msg = String(bad1.message || '');
  // 档位是 off 的时候放行是对的 —— 那不是「没拦住」，是主人自己关的
  let guardMode = 'strict';
  try {
    const c = JSON.parse(fs.readFileSync(path.join(process.env.ANCHOR_HOME || path.join(os.homedir(), '.anchor'), 'config.json'), 'utf8'));
    guardMode = String((c.contentGuard && c.contentGuard.mode) || 'strict');
  } catch (_) {}
  if (guardMode === 'off' || guardMode === 'loose') {
    ok('夹带广告', `档位是 ${guardMode} —— 这条按配置放行，不算问题`);
    if (bad1.status === 'ok' && bad1.data && bad1.data.message_id) {
      await call('delete_msg', { message_id: bad1.data.message_id });
    }
  } else if (bad1.status === 'failed' && /拦/.test(msg)) {
    ok('夹带广告被拦下', msg.slice(0, 40));
  } else {
    bad('夹带广告', `没拦住（返回 ${bad1.status}：${msg || 'ok'}）—— 审核没生效`);
    if (bad1.status === 'ok' && bad1.data && bad1.data.message_id) {
      await call('delete_msg', { message_id: bad1.data.message_id });
    }
  }
}

/** 造一段静音 16bit 单声道 WAV。不留文件在仓库里，现场生成最省事 */
function makeSilentWav(seconds = 0.4, rate = 24000) {
  const n = Math.round(seconds * rate);
  const dataLen = n * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);          // PCM
  buf.writeUInt16LE(1, 22);          // 单声道
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);   // byte rate
  buf.writeUInt16LE(2, 32);          // block align
  buf.writeUInt16LE(16, 34);         // 16bit
  buf.write('data', 36);
  buf.writeUInt32LE(dataLen, 40);
  return buf;
}

// ── 四、语音（跟合并转发一样，发给自己再撤回）────────────────────────────
async function checkVoice(selfId) {
  head('五、语音');
  if (!selfId) {
    console.log('  · 没登录，跳过');
    return;
  }
  if (SKIP_FORWARD) {
    console.log('  · 加了 --skip-forward，跳过');
    return;
  }
  const AD = process.env.ANCHOR_HOME ? path.resolve(String(process.env.ANCHOR_HOME)) : path.join(os.homedir(), '.anchor');
  const silkDir = path.join(AD, 'vendor', 'silk');
  if (!fs.existsSync(path.join(silkDir, 'silk.wasm'))) {
    bad('语音编码器', 'vendor/silk/silk.wasm 不在 —— 发不了语音');
    return;
  }
  const tmp = path.join(os.tmpdir(), `anchor-voice-${Date.now()}.wav`);
  try {
    fs.writeFileSync(tmp, makeSilentWav(0.4, 24000));
    const r = await call('send_private_msg', {
      user_id: selfId,
      message: [{ type: 'record', data: { file: tmp } }],
    }, 45000);
    if (r.status === 'ok') {
      ok('发一条 WAV 语音', `msgId ${(r.data && r.data.message_id) || '?'}`);
      if (r.data && r.data.message_id) {
        const d = await call('delete_msg', { message_id: r.data.message_id });
        if (d.status === 'ok') ok('撤回语音');
        else bad('撤回语音', d.message || '失败 —— 自己私聊里多了一条静音');
      }
    } else {
      bad('发一条 WAV 语音', r.message || `返回 ${r.status}`);
    }
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

// ── 四、合并转发（会往自己私聊发东西，发完就撤）──────────────────────────
async function checkForward(selfId) {
  head('四、合并转发');
  if (!selfId) {
    console.log('  · 没登录，跳过');
    return;
  }
  if (SKIP_FORWARD) {
    console.log('  · 加了 --skip-forward，跳过');
    return;
  }
  const tag = `回归自检 ${new Date().toISOString().slice(11, 19)}`;
  const sent = await call('send_private_forward_msg', {
    user_id: selfId,
    nodes: [{
      type: 'node',
      data: {
        name: '回归自检',
        uin: selfId,
        content: [{ type: 'text', data: { text: tag } }],
      },
    }],
  }, 45000);

  if (sent.status !== 'ok' || !sent.data || !sent.data.message_id) {
    bad('发一条合并转发', sent.message || `返回 ${sent.status}`);
    return;
  }
  const mid = String(sent.data.message_id);
  ok('发一条合并转发', `msgId ${mid}`);

  const back = await call('get_forward_msg', { message_id: mid }, 30000);
  const msgs = (back && back.data && back.data.messages) || [];
  const flat = JSON.stringify(msgs);
  if (back.status === 'ok' && flat.includes(tag)) {
    ok('读回来内容一致');
  } else {
    bad('读回合并转发', back.message || '内容对不上');
  }

  const del = await call('delete_msg', { message_id: mid });
  if (del.status === 'ok') ok('撤回测试消息', '没留痕迹');
  else bad('撤回', del.message || '失败 —— 自己私聊里可能多了一条');
}

// ── 跑 ───────────────────────────────────────────────────────────────────
console.log('锚 · 回归自检');
console.log('='.repeat(38));

const dir = checkFiles();
const { selfId } = dir ? await checkApi(dir) : { selfId: '' };
await checkGuard(selfId);
await checkForward(selfId);
await checkVoice(selfId);

console.log('\n' + '='.repeat(38));
if (fail === 0) {
  console.log(`全过（${pass} 项）`);
  process.exit(0);
}
console.log(`${pass} 过 / ${fail} 不过：`);
for (const f of fails) console.log('  - ' + f);
process.exit(1);
// fp:234aef55d5 · shore-under-moon
