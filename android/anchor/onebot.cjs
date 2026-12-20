// [anchor:岸(An)] —— 这行别删，删了会被当成改版
'use strict';
// 锚 · OneBot 11 接口层
//
// 目的：让 qq-bridge 认不出锚和 NapCat 的区别。
// bridge 只认两样东西——一个 HTTP 口（收指令）、一个 WS 口（推事件）。
// 这里就提供这两样，格式按 OneBot 11 标准。
//
//   http://127.0.0.1:3000   ← POST /<action>，返回 {status,retcode,data}
//   ws://127.0.0.1:3001     ← 连上来之后，把收到的消息推过去
//
// WS 用的是鲸桥那个手写的零依赖实现（MIT），我们没有理由再写一遍。

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const mcpHandler = require('./mcp.cjs');

// 零件目录。默认 ~/.anchor；设了 ANCHOR_HOME 就用它 ——
// 一台机器跑两个号、或者拿隔离目录试新版时，两份目录互不干扰。
// 2026-11-16 之前这里 19 处全写死 ~/.anchor，隔离安装就读错配置、找不到识别器，
// 而 setup 又让你「用隔离目录测新版」—— 自己把自己堵死。现在统一走这一个常量。
const HOME_DIR = os.homedir();
const ANCHOR_DIR = process.env.ANCHOR_HOME
  ? path.resolve(String(process.env.ANCHOR_HOME).replace(/^~(?=$|[\\/])/, HOME_DIR))
  : path.join(HOME_DIR, '.anchor');
const { spawn } = require('node:child_process');
const { createBacklog } = require('./backlog.cjs');

const state = {
  session: null,
  login: { user_id: 0, nickname: '' },
  clients: new Set(),
  log: (...a) => console.error('[anchor-onebot]', ...a),
  uinToUid: new Map(), // QQ号 -> uid
  uidToUin: new Map(), // uid -> QQ号（@ 的时候要用）
  // 撤回事件只给 seq，不给 msgId —— 收消息时顺手记一份，撤回时反查。
  // key = chatType|peerUid|msgSeq → { msgId, senderUin }
  seqIndex: new Map(),
  groups: [],         // 群列表缓存（这个接口不给返回值，只能靠事件收）
  groupsAt: 0,
  reverse: null,      // 反向 WS 客户端（框架当服务端那种）
  msgTotal: 0,        // 这一趟活下来一共送出去多少条消息（页面上的「收 N 条」）
  msgAt: 0,           // 最后一条是什么时候
};

// 最近一分钟的消息时间戳。只为了页面看一眼「它现在忙不忙」，不进任何逻辑。
const msgStamps = [];

// 断线积压：桥短暂断开那段时间收到的消息，先攒着，等它连回来补发。
// 实现在 ./backlog.cjs（能单独测）。这里只接上日志。
const BACKLOG = createBacklog({
  max: Number(process.env.ANCHOR_BACKLOG) || 2000,
  log: (m) => state.log(m),
});

/** 把断线期间攒的消息一次发给刚连上来的客户端 */
function flushBacklog(client) {
  const fresh = BACKLOG.take();
  if (!fresh.length) return 0;
  let sent = 0;
  for (const x of fresh) {
    try { client.send(x.text); sent++; } catch (_) { break; }
  }
  if (sent) state.log(`补发了 ${sent} 条断线期间的消息`);
  return sent;
}


// 锚自己的版本（没写 version.json 就报 0.1.0，别报空）
const ANCHOR_META = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'version.json'), 'utf8')) || {};
  } catch (_) { return {}; }
})();
const ANCHOR_VER = (() => String(ANCHOR_META.version || '0.1.0'))();

// 整包的版本表：锚 / 链 / 定 各自是哪一版。
// 用户装完一整套，只报锚的版本说不清「链是哪版、定是哪版」——
// 这个文件就是给那件事用的。没有也不影响，退回只报锚自己。
const PKG_META = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'versions.json'), 'utf8')) || {};
  } catch (_) { return {}; }
})();

// QQ 自己的版本 —— 从 config.json 的 appDir（或 ANCHOR_APP_DIR）指向的 package.json 读。
// 上层框架有时候会问这个，报空的话有的框架会以为连错了东西。
function qqVersionOf() {
  const cands = [];
  if (process.env.ANCHOR_APP_DIR) cands.push(process.env.ANCHOR_APP_DIR);
  try {
    const c = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'config.json'), 'utf8'));
    if (c && c.appDir) cands.push(c.appDir);
  } catch (_) {}
  for (const dir of cands) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (pkg && pkg.version) return String(pkg.version);
    } catch (_) {}
  }
  return '';
}

// ---------------------------------------------------------------- 超时
//
// QQ 的底层接口有个坏脾气：换 uid、发消息这些，碰上"不是好友"或者网络半死，
// 它会一直挂着不返回。挂着比报错糟——整个 HTTP 接口就哑在那儿，上层还以为在干活。
// 所以每个 await 都要能自己掐断。

function withTimeout(p, ms, label) {
  return Promise.race([
    Promise.resolve(p),
    new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms 没反应）`)), ms);
      if (t && typeof t.unref === 'function') t.unref();
    }),
  ]);
}

const RPC_TIMEOUT = 15000;

// ---------------------------------------------------------------- 消息短 ID
//
// QQ 的 msgId 是 19 位雪花字符串（"7448544106938204226"），JS 的 Number 装不下
// ——安全整数只到 16 位，硬转会把尾巴抹掉，拿去引用就是错的消息。
// NapCat 也没直接用，它拿 md5(真ID|会话类型|会话ID) 的低 31 位当"短 ID"丢给 OneBot，
// 发引用时再反查回真 ID。这里照抄这套，两边对 OneBot 看到的东西才是一回事。

const ID_MAX = 5000;
const idByShort = new Map(); // 短 ID -> "真ID|类型|会话"
const shortById = new Map(); // 那个 key -> 短 ID

function shortIdOf(chatType, peerUid, msgId) {
  const key = `${msgId}|${chatType}|${peerUid}`;
  const had = shortById.get(key);
  if (had !== undefined) return had;
  const h = crypto.createHash('md5').update(key).digest();
  h[0] &= 0x7f; // 顶掉符号位，保证是正数
  const id = h.readInt32BE(0);
  shortById.set(key, id);
  idByShort.set(id, key);
  saveShortIdsSoon();
  if (idByShort.size > ID_MAX) {
    const oldest = idByShort.keys().next().value;
    idByShort.delete(oldest);
    for (const [k, v] of shortById) {
      if (v === oldest) { shortById.delete(k); break; }
    }
  }
  return id;
}

// 短 ID 表落盘：锚一重启，反查表就空了 —— 引用重启前的消息会直接失败。
// 存盘以后，「引用半小时前那条」也能解析。
const SHORTID_FILE = path.join(ANCHOR_DIR, 'short-ids.json');
function loadShortIds() {
  try {
    const arr = JSON.parse(fs.readFileSync(SHORTID_FILE, 'utf8'));
    for (const [id, key] of (Array.isArray(arr) ? arr : [])) {
      idByShort.set(Number(id), String(key));
      shortById.set(String(key), Number(id));
    }
  } catch (_) { /* 没有就没有 */ }
}
let shortIdSaveTimer = null;
function saveShortIdsSoon() {
  if (shortIdSaveTimer) return;
  shortIdSaveTimer = setTimeout(() => {
    shortIdSaveTimer = null;
    try {
      while (idByShort.size > ID_MAX) {
        const oldest = idByShort.keys().next().value;
        idByShort.delete(oldest);
        for (const [k, v] of shortById) {
          if (v === oldest) { shortById.delete(k); break; }
        }
      }
      fs.writeFileSync(SHORTID_FILE, JSON.stringify([...idByShort.entries()].slice(-ID_MAX)));
    } catch (e) {
      state.log('存短 ID 表失败: ' + (e && e.message));
    }
  }, 3000);
  shortIdSaveTimer.unref?.();
}
loadShortIds();

// 收进来的引用：原文、名字、seq 都记在元素里了（上层不用回读）。
//   senderUid    里面装的是 QQ 号（对，字段名是反的）
//   senderUidStr 这个才是 uid
//   replayMsgSeq 拿它直接造引用元素，不用 getMsgsByMsgId（那条路本来就回读不到）
const replyMeta = new Map();   // 短ID -> { seq, clientSeq, text, name, uin }

// QQ 号 -> 昵称。引用消息里带的是 QQ 号（senderUid 字段），要换成名字给人看。
// 同一个人会被引用很多次，缓存住，别每次都问。
const nameCache = new Map();
async function nameOfUin(uin) {
  const k = String(uin || '');
  if (!k || !/^\d+$/.test(k)) return '';
  if (nameCache.has(k)) return nameCache.get(k);
  let name = '';
  try {
    const s = state.session;
    if (s && typeof s.getProfileService === 'function') {
      const r = await withTimeout(s.getProfileService().getUserDetailInfoByUin(k), 6000, '查引用者昵称');
      const core = (r && r.detail && r.detail.simpleInfo && r.detail.simpleInfo.coreInfo) || {};
      name = String(core.nick || core.remark || '');
    }
  } catch (_) {}
  nameCache.set(k, name);
  return name;
}

/**
 * 收消息时记一份 seq → msgId。
 *
 * QQ 的撤回回调 `onMsgRecall(chatType, peerUid, seq)` 只给 seq，
 * 而上层拿 message_id 是按 msgId 算的短 ID —— 中间这道桥就是这张表。
 * 只在内存里，重启就空；空了就退化成 message_id = 0，事件照样推。
 */
function rememberSeq(m) {
  try {
    const chatType = Number(m.chatType) || 0;
    const peerUid = String(m.peerUid || '');
    const seq = String(m.msgSeq == null ? '' : m.msgSeq);
    if (!peerUid || !seq || seq === '0') return;
    state.seqIndex.set(`${chatType}|${peerUid}|${seq}`, {
      msgId: String(m.msgId || ''),
      senderUin: String(m.senderUin || ''),
    });
    if (state.seqIndex.size > 5000) {
      const first = state.seqIndex.keys().next().value;
      state.seqIndex.delete(first);
    }
  } catch (_) {}
}

/**
 * 有人撤回了一条 —— 按 OneBot 11 推 notice。
 *
 * 不推这个的后果不是「少一条日志」：模型那边已经把原文读进上下文了，
 * 用户看到的是「撤回了它还记得」。
 */
async function pushRecallNotice(chatType, peerUid, seq) {
  const ct = Number(chatType) || 0;
  const p = String(peerUid || '');
  const s = String(seq == null ? '' : seq);
  const hit = state.seqIndex.get(`${ct}|${p}|${s}`) || null;
  const msgId = (hit && hit.msgId) || '';
  const message_id = msgId ? shortIdOf(ct, p, msgId) : 0;
  const operator = Number((hit && hit.senderUin) || 0);

  if (ct === 2) {
    const evt = {
      post_type: 'notice',
      time: Math.floor(Date.now() / 1000),
      self_id: state.login.user_id,
      notice_type: 'group_recall',
      group_id: Number(p) || 0,
      user_id: operator,
      operator_id: operator,
      message_id,
    };
    pushEvent(evt);
    state.log(`[撤回] 群 ${p} seq=${s} → notice（message_id=${message_id}`
      + `${msgId ? '' : '，seq 没查到 msgId，上层可能对不上'}）`);
    return evt;
  }

  let uin = 0;
  try { uin = Number(await uinOfUid(p)) || 0; } catch (_) {}
  const evt = {
    post_type: 'notice',
    time: Math.floor(Date.now() / 1000),
    self_id: state.login.user_id,
    notice_type: 'friend_recall',
    user_id: uin,
    message_id,
  };
  pushEvent(evt);
  state.log(`[撤回] 私聊 ${uin || p} seq=${s} → notice（message_id=${message_id}`
    + `${msgId ? '' : '，seq 没查到 msgId，上层可能对不上'}）`);
  return evt;
}

function byShortId(id) {
  const key = idByShort.get(Number(id));
  if (!key) return null;
  const [msgId, chatType, peerUid] = key.split('|');
  return { msgId, peer: { chatType: Number(chatType) || 1, peerUid: peerUid || '', guildId: '' } };
}

/** ​​‌​​​‌‌​‌​​‌​‌​‌‌‌​‌‌‌‌​‌​‌​‌​‌‌‌​‌​‌​‌ 一条消息对外该挂什么 message_id。拿不到真 ID 或会话就老老实实给 0 */
function messageIdOf(m) {
  const msgId = m && m.msgId ? String(m.msgId) : '';
  if (!msgId) return 0;
  // peerUid 是 QQ 内部会话标识（群聊是群号，私聊是对面的 uid）。
  // 万一这版 QQ 没给 peerUid，群聊还能拿 peerUin 顶一下，私聊就不硬凑。
  const chatType = Number(m.chatType) || 0;
  const peerUid = String(m.peerUid || '') || (chatType === 2 ? String(m.peerUin || '') : '');
  if (!peerUid) return 0;
  return shortIdOf(chatType, peerUid, msgId);
}

// ---------------------------------------------------------------- uid 反查 QQ 号
//
// QQ 里的 @ 给的是 uid（u_xxx），OneBot 那边要 QQ 号。得换回来。
// 群里同一个人会被 @ 很多次，所以缓存起来。

async function uinOfUid(uid) {
  const key = String(uid || '');
  if (!key) return '';
  if (state.uidToUin.has(key)) return state.uidToUin.get(key);
  const s = state.session;
  if (!s) return '';
  let uin = '';
  try {
    const m = s.getProfileService().getUinByUid('FriendsServiceImpl', [key]);
    uin = (m && typeof m.get === 'function' ? m.get(key) : '') || '';
  } catch (_) {}
  if (!uin) {
    try {
      const r = await withTimeout(s.getGroupService().getUinByUids([key]), 5000, '反查 QQ 号');
      uin = (r && r.uins ? r.uins.get(key) : '') || '';
    } catch (_) {}
  }
  if (uin) state.uidToUin.set(key, String(uin));
  return String(uin || '');
}

// ---------------------------------------------------------------- 图片下载
//
// QQ 收到图片时只给 CDN 凭据（appid + fileid），不给本地文件。
// 那个凭据要配 rkey 才能用，而 rkey 得走 PacketApi（要 native hook，我们没有）。
//
// 但 QQ 自己会下载 —— downloadRichMedia 就是干这个的，
// 下载完通过 onRichMediaDownloadComplete 告诉你落哪了。我们搭个便车。

const picWaiters = new Map(); // elementId -> resolve(filePath)
const picLastCode = new Map(); // elementId -> 最后一次的 errCode（报错用）
const PIC_DIR = path.join(ANCHOR_DIR, 'media'); // 跟 lib.cjs 的 ~/.anchor 对齐

/** 下载完成回调。QQ 下载完会叫这个名字 */
function onPicDone(info) {
  const id = String((info && info.msgElementId) || '');
  if (!id) return;
  const w = picWaiters.get(id);
  const code = String((info && info.fileErrCode) || '0');
  const ok = code === '0';
  const fp = String((info && info.filePath) || '');

  // 把最后这个码记下来。外面报错时要能说出「为什么没成」，
  // 而不是只丢一句「还是没下下来」（2026-11-20 一个用户就这么卡住的）
  picLastCode.set(id, code);
  if (picLastCode.size > 2000) picLastCode.delete(picLastCode.keys().next().value);

  if (!w) {
    // elementId 对不上是「静默失败」的唯一线索 —— 没有这行，排查时完全看不见
    state.log(`[下载] 完成回调没人等（elementId=${id.slice(0, 12)}… errCode=${code} path=${fp ? '有' : '空'}）`);
    return;
  }
  picWaiters.delete(id);
  state.log(`[下载] 完成 elementId=${id.slice(0, 12)}… errCode=${code} ${ok ? '落盘 ' + fp : '失败'}`);
  w(ok ? fp : '');
}

/** 让 QQ 把这个媒体下到本地，返回路径。拿不到就返回空串 */
/**
 * 单次请求：发起下载 → 等 onRichMediaDownloadComplete。
 * 失败时把 errCode 留在 picLastCode 里。
 */
async function downloadOnce(svc, m, elementId, out) {
  state.log(`[下载] 开始 ${path.basename(out)} elementId=${elementId.slice(0, 12)}… msgId=${m.msgId} chatType=${m.chatType}`);

  const waiter = new Promise((resolve) => {
    picWaiters.set(elementId, resolve);
    const t = setTimeout(() => {
      if (picWaiters.has(elementId)) {
        picWaiters.delete(elementId);
        resolve('');
      }
    }, 15000); // 单条媒体总预算：15 秒内没落盘就不再阻塞后面的消息
    if (t && typeof t.unref === 'function') t.unref();
  });

  // 每 10 秒报一次进度。下次再出问题，一眼能分清是「慢」还是「卡死」
  const progress = setInterval(() => {
    try {
      const tmp = fs.readdirSync(PIC_DIR).filter((f) => f.endsWith('.par.temp'));
      if (!tmp.length) return;
      let sz = 0;
      for (const f of tmp) { try { sz += fs.statSync(path.join(PIC_DIR, f)).size; } catch (_) {} }
      if (sz > 0) state.log(`[下载] 进行中…临时文件已写 ${(sz / 1024 / 1024).toFixed(1)} MB`);
    } catch (_) {}
  }, 10000);
  if (typeof progress.unref === 'function') progress.unref();

  try {
    await withTimeout(
      svc.downloadRichMedia({
        fileModelId: '0',
        downSourceType: 0,
        downloadSourceType: 0,
        triggerType: 1,
        msgId: String(m.msgId || ''),
        chatType: Number(m.chatType) || 0,
        peerUid: String(m.peerUid || ''),
        elementId,
        thumbSize: 0,
        downloadType: 1,
        filePath: out,
      }),
      10000,
      '请求下载',
    );
  } catch (e) {
    state.log('请求下载失败: ' + (e && e.message));
  }

  const got = await waiter;
  clearInterval(progress);
  if (got && fs.existsSync(got)) return got;
  return fs.existsSync(out) ? out : '';
}

/**
 * 下载一个媒体。
 *
 * 2026-11-20：以前失败就直说「没下下来」，用户看不到原因，我们也不知道为什么。
 * 现在失败会自己重试一次 —— QQ 那边偶发的 2006021 这类码，隔一秒再来往往就过了；
 * 真要是不行，把 errCode 带出去，对方贴回来就能判断是「过期了」还是「被限了」。
 */
async function downloadMedia(m, elemId, fileName) {
  const s = state.session;
  if (!s) return '';
  let svc = null;
  try { svc = s.getMsgService(); } catch (_) {}
  if (!svc || typeof svc.downloadRichMedia !== 'function') {
    state.log('没有 downloadRichMedia，下不了');
    return '';
  }

  // elementId 在外层元素上，不在 picElement 里 —— 这个错了就一条都下不来
  const elementId = String(elemId || '');
  if (!elementId) {
    state.log('这条没有 elementId，下不了');
    return '';
  }

  try { fs.mkdirSync(PIC_DIR, { recursive: true }); } catch (_) {}
  const safeName = String(fileName || `media_${Date.now()}`).replace(/[\\/:*?"<>|]/g, '_');
  const out = path.join(PIC_DIR, safeName);

  const got = await downloadOnce(svc, m, elementId, out);
  if (got) return got;
  const code = picLastCode.get(elementId) || '';
  state.log(`[下载] 没成（errCode=${code || '无'}）${fileName ? '，文件：' + fileName : ''}`);
  return '';
}

// 语音同理。QQ 收到语音也落在本地（nt_data/Ptt/<月>/Ori），
// 但 OneBot 的 get_record 是标准接口 —— 没有它，框架那边只能看到
// 一个「[语音]」占位，模型永远听不到别人说什么。
const pttPathCache = new Map();
function rememberPtt(name, fp) {
  const k = String(name || '').toLowerCase();
  if (!k || !fp) return;
  pttPathCache.set(k, fp);
  if (pttPathCache.size > 300) {
    const oldest = pttPathCache.keys().next().value;
    if (oldest !== undefined) pttPathCache.delete(oldest);
  }
}

function findPttOnDisk(name) {
  try {
    const base = path.join(os.homedir(), '.config', 'QQ');
    if (!fs.existsSync(base)) return '';
    const want = String(name || '').toLowerCase();
    if (!want) return '';
    for (const acct of fs.readdirSync(base)) {
      if (!acct.startsWith('nt_qq_')) continue;
      const root = path.join(base, acct, 'nt_data', 'Ptt');
      if (!fs.existsSync(root)) continue;
      for (const month of fs.readdirSync(root)) {
        for (const sub of ['Ori', 'OriTemp']) {
          const d = path.join(root, month, sub);
          if (!fs.existsSync(d)) continue;
          for (const f of fs.readdirSync(d)) {
            if (f.toLowerCase() === want) return path.join(d, f);
          }
        }
      }
    }
  } catch (_) {}
  return '';
}

// 收到过的文件：message_id -> 重新下载要用的那几样
// 为什么不全存路径：下载失败的时候根本没有路径，只有这个记号 —— 靠它才能重试
const fileIndex = new Map();
function rememberFile(messageId, info) {
  if (!messageId) return;
  fileIndex.set(String(messageId), info);
  if (fileIndex.size > 500) {
    const k = fileIndex.keys().next().value;
    if (k !== undefined) fileIndex.delete(k);
  }
}

/**
 * OneBot 的 get_file：拿 message_id 重新下一次。
 * 有它，下载失败能重试；没它，一次失败 = 这个文件永久丢了，只能让对面重发。
 */
async function getFile(params) {
  const mid = String(params.message_id || params.file_id || '');
  if (!mid) throw new Error('缺 message_id');
  const rec = fileIndex.get(mid);
  if (!rec) throw new Error(`没有 message_id=${mid} 的记录（只记得住最近 500 条文件）`);
  if (rec.path && fs.existsSync(rec.path)) {
    return { file: rec.path, url: 'file://' + rec.path, file_size: String(rec.size || ''), name: rec.name || '' };
  }
  const fp = await downloadMedia({ msgId: rec.msgId, chatType: rec.chatType, peerUid: rec.peerUid }, rec.elementId, rec.name);
  if (!fp) {
    const code = picLastCode.get(String(rec.elementId || '')) || '';
    const mb = rec.size ? (Number(rec.size) / 1048576).toFixed(1) + 'MB' : '大小不明';
    throw new Error(
      `文件下不下来：${rec.name || '(没名字)'}，${mb}，errCode=${code || '无'}`
      + `（elementId=${String(rec.elementId || '').slice(0, 12)}…）。`
      + `errCode 非 0 多半是 QQ 那边已经过期或收回；去日志里找 [下载] 开头那几行`
    );
  }
  rec.path = fp;
  let sz = rec.size;
  try { sz = fs.statSync(fp).size; } catch (_) {}
  return { file: fp, url: 'file://' + fp, file_size: String(sz || ''), name: rec.name || '' };
}

/** OneBot 11 的 get_record：框架拿 file 来换语音本体 */
/** 本机的识别脚本在哪：config 里配的 > ~/.anchor/tools/asr.py > 链目录里那份 */
function asrScriptOf() {
  let asr = {};
  try {
    const c = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'config.json'), 'utf8'));
    asr = (c && c.asr) || {};
  } catch (_) {}
  // Windows 上优先用自带的 asr.ps1：系统自带的识别器，不用装 python、不用下模型。
  // 准头一般（老模型），但「装完就能用」比「要装三道」值钱得多。
  if (process.platform === 'win32') {
    const ps1 = [
      path.join(ANCHOR_DIR, 'tools', 'asr.ps1'),
      path.join(__dirname, 'tools', 'asr.ps1'),
    ].find((p) => { try { return fs.existsSync(p); } catch (_) { return false; } });
    if (ps1) return ps1;
  }
  return [
    String(asr.script || ''),
    path.join(ANCHOR_DIR, 'tools', 'asr.py'),
    path.join(ANCHOR_DIR, 'chain', 'asr.py'),
  ].filter(Boolean).find((p) => { try { return fs.existsSync(p); } catch (_) { return false; } }) || '';
}

async function getRecord(params) {
  const raw = String(params.file || params.file_id || params.out_format || '');
  if (!raw) throw new Error('缺 file');
  let p = raw;
  if (/^file:\/\//i.test(p)) p = p.replace(/^file:\/\/*/i, '/');
  if (!p || !fs.existsSync(p)) p = pttPathCache.get(raw.toLowerCase()) || '';
  if (!p || !fs.existsSync(p)) p = findPttOnDisk(raw);
  if (!p || !fs.existsSync(p)) {
    throw new Error(`找不到这条语音：${raw}（QQ 可能没落到本地）`);
  }
  const buf = fs.readFileSync(p);
  return {
    file: p,
    url: 'file://' + p,
    file_size: buf.length,
    base64: 'base64://' + buf.toString('base64'),
    // 给桥接层看的两个标记，省得它白试：
    //   silk —— QQ 的语音大半是 SILK，别按后缀猜（.amr 里装的常是 SILK）
    //   transcribeAvailable —— 本机有没有识别脚本，没有就别调 transcribe_record
    silk: /^#!SILK/.test(buf.toString('latin1', 0, 8)),
    transcribeAvailable: !!asrScriptOf(),
  };
}

/**
 * 语音转文字。这个 QQ 版本不给转写（fetch_ptt_text 直接回"不支持的 Api"），
 * 只能自己转：拿文件 → ffmpeg 解成 16k wav → 调本机识别脚本 → 文字。
 *
 * 识别器不塞进包里：谁想用谁装一个（见 README 的「语音转文字」那节）。
 * 装的是 python 的 asr.py（sherpa-onnx 或 vosk 都行），锚只管把它叫起来。
 * 没装就 throw，桥接层接住，退回「[语音，文件在 …]」—— 不会因为一条语音把整条消息弄丢。
 */
/** 写一个 wav 文件：44 字节头 + s16le PCM。SAPI、whisper、vosk 都只吃这个 */
function writeWavFile(pcm, sampleRate, channels, out) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(out, Buffer.concat([header, pcm]));
  return out;
}

/**
 * 语音文件 → 16k 单声道 wav。
 *
 * QQ 的语音是 SILK，后缀却常写成 .amr —— 而 ffmpeg 根本没有 SILK 解码器，
 * 按后缀交给它，要么解出一片噪音，要么直接报错。所以先看内容：
 *   SILK → 用锚自带的 vendor/silk（wasm，234KB，MIT）解，不靠 ffmpeg
 *   WAV  → 直接用
 *   别的 → 才请 ffmpeg 出场
 * 顺带做一次峰值归一：手机录的语音常常只到满量程的四分之一，识别器吃不动。
 */
async function voiceToWav(src, out) {
  const buf = fs.readFileSync(src);
  const silk = loadSilk();

  if (silk && silk.isSilk(buf)) {
    // 第二个参数是采样率，不传 wasm 里会除零崩（踩过）。16k 是 QQ 语音最常见的一档
    const { data } = await silk.decode(buf, 16000);
    if (!data || !data.length) throw new Error('SILK 解出来是空的（采样率对不上？）');
    const pcm = Buffer.from(data);
    let peak = 0;
    for (let i = 0; i + 1 < pcm.length; i += 2) {
      const v = Math.abs(pcm.readInt16LE(i));
      if (v > peak) peak = v;
    }
    if (peak > 0) {
      const gain = Math.min(8, Math.max(1, Math.round(26000 / peak)));
      if (gain > 1) {
        for (let i = 0; i + 1 < pcm.length; i += 2) {
          let v = pcm.readInt16LE(i) * gain;
          if (v > 32767) v = 32767;
          if (v < -32768) v = -32768;
          pcm.writeInt16LE(v, i);
        }
      }
    }
    return writeWavFile(pcm, 16000, 1, out);
  }

  if (silk && silk.isWav(buf)) {
    fs.copyFileSync(src, out);
    return out;
  }

  return await new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-i', src, '-ar', '16000', '-ac', '1', '-f', 'wav', out]);
    p.on('error', (e) => reject(new Error('这个格式要 ffmpeg 才能转，但没找到它：' + e.message)));
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error('ffmpeg 转不了（退出码 ' + code + '）'))));
  });
}

/**
 * 语音转文字。这个 QQ 版本不给转写（fetch_ptt_text 直接回"不支持的 Api"），只能自己转。
 *
 * 识别器不塞进包里，谁想用谁配：config.json 的 asr 里
 *   command —— 自定义命令，{wav} 会被换成音频路径（想上 whisper 就填这个）
 *   script  —— 或者一个脚本，调用方式是 python3 脚本 wav 模型目录
 * 一个都不配就 throw。桥接层接住，退回「[语音，文件在 …]」—— 不会因为一条语音把整条消息弄丢。
 */
async function transcribeRecord(params) {
  const rec = await getRecord(params);
  const file = rec.file;

  let asr = {};
  try {
    const c = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'config.json'), 'utf8'));
    asr = (c && c.asr) || {};
  } catch (_) {}

  const script = asrScriptOf();
  const customCmd = String(asr.command || '').trim();
  if (!script && !customCmd) {
    throw new Error('没有识别器。config.json 的 asr 里配 command（自定义命令）或 script（asr.py），或者放一份到 ' + path.join(ANCHOR_DIR, 'tools', 'asr.py') + '。'
      + 'Windows 上默认就用 ~/.anchor/tools/asr.ps1（系统自带识别，不用装东西）；'
      + 'Linux / 手机要先自己配一条 asr.command（whisper 之类）或者放一份 asr.py 和模型');
  }
  const modelDir = String(asr.modelDir || '') || path.join(ANCHOR_DIR, 'models');

  const wav = path.join(os.tmpdir(), `anchor-asr-${Date.now()}.wav`);
  try {
    await voiceToWav(file, wav);

    const text = await new Promise((resolve, reject) => {
      let bin = '';
      let args = [];
      if (customCmd) {
        const parts = customCmd.replace(/\{wav\}/g, wav).match(/(?:[^\s"]+|"[^"]*")+/g) || [];
        bin = String(parts[0] || '').replace(/^"|"$/g, '');
        args = parts.slice(1).map((x) => x.replace(/^"|"$/g, ''));
      } else if (String(script).toLowerCase().endsWith('.ps1')) {
        // Windows 自带识别器：powershell -File asr.ps1 -Wav xxx.wav
        bin = 'powershell';
        args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Wav', wav];
      } else {
        bin = 'python3';
        args = [script, wav, modelDir];
      }
      const p = spawn(bin, args);
      let out = '';
      let err = '';
      p.stdout.on('data', (b) => { out += b; });
      p.stderr.on('data', (b) => { err += b; });
      p.on('error', (e) => reject(new Error('识别器起不来（' + bin + '）：' + e.message)));
      p.on('close', (code) => {
        if (code === 0) resolve(out.trim());
        else reject(new Error(`识别失败（退出码 ${code}）：${err.slice(0, 120)}`));
      });
    });
    if (!text) throw new Error('识别出来是空的（音频太短，或者太吵）');
    return { text, confidence: null, source: customCmd ? 'command' : 'script', file };
  } finally {
    try { fs.unlinkSync(wav); } catch (_) {}
  }
}

// 收到的图落到本地之后记一份「文件名 → 本地路径」。
// 框架回头问 get_image 的时候才有东西给它 —— 不然它拿到的只是
// 一个 file:// 地址（bridge 这类实现只认 http(s)），图就成了白的。
// 最多留 500 条，超了删最早的，别让内存一直涨。
const picPathCache = new Map();
function rememberPic(name, fp) {
  const k = String(name || '').toLowerCase();
  if (!k || !fp) return;
  picPathCache.set(k, fp);
  if (picPathCache.size > 500) {
    const oldest = picPathCache.keys().next().value;
    if (oldest !== undefined) picPathCache.delete(oldest);
  }
}

// 图片「怎么下」的记录：文件名 → 下单要的那几样（msgId / chatType / peerUid / elementId）。
//
// 2026-11-20 加：以前 get_image 只会翻本地缓存，翻不到就报「找不到这张图」。
// 但 QQ 只把**最近收到的**图落本地，三天前那条消息里的图早就没了 —— 上层想拿只能干瞪眼。
// 现在收到图的时候把「怎么下」也记一份，get_image 找不到就照着它现下一次。
// 只记最近 500 张，跟 picPathCache 一样，不占内存。
const picSources = new Map();
function rememberPicSource(name, info) {
  const k = String(name || '').toLowerCase();
  if (!k || !info || !info.elementId) return;
  picSources.set(k, info);
  if (picSources.size > 500) {
    const oldest = picSources.keys().next().value;
    if (oldest !== undefined) picSources.delete(oldest);
  }
}

/** 进程重启过、缓存空了，就到 QQ 自己的图库里按文件名翻 */
function findPicOnDisk(name) {
  try {
    const base = path.join(os.homedir(), '.config', 'QQ');
    if (!fs.existsSync(base)) return '';
    const want = String(name || '').toLowerCase();
    if (!want) return '';
    for (const acct of fs.readdirSync(base)) {
      if (!acct.startsWith('nt_qq_')) continue;
      const picRoot = path.join(base, acct, 'nt_data', 'Pic');
      if (!fs.existsSync(picRoot)) continue;
      for (const month of fs.readdirSync(picRoot)) {
        for (const sub of ['Ori', 'Thumb']) {
          const d = path.join(picRoot, month, sub);
          if (!fs.existsSync(d)) continue;
          for (const f of fs.readdirSync(d)) {
            if (f.toLowerCase() === want) return path.join(d, f);
          }
        }
      }
    }
  } catch (_) {}
  return '';
}

/** OneBot 11 的 get_image：框架拿 file 来换图片本体 */
async function getImage(params) {
  const raw = String(params.file || params.file_id || params.url || '');
  if (!raw) throw new Error('缺 file');
  if (/^https?:\/\//i.test(raw)) {
    return { file: raw, url: raw, file_size: 0 };
  }
  if (/^base64:\/\//i.test(raw)) {
    const b = raw.slice('base64://'.length);
    return { file: raw, url: '', file_size: Math.round(b.length * 3 / 4), base64: raw };
  }
  let p = raw;
  if (/^file:\/\//i.test(p)) p = p.replace(/^file:\/\/*/i, '/');
  if (!p || !fs.existsSync(p)) p = picPathCache.get(raw.toLowerCase()) || '';
  // 缓存没有（比如进程重启过）就到 QQ 自己的图库里按名字翻一遍
  if (!p || !fs.existsSync(p)) p = findPicOnDisk(raw);
  // 还找不到，但有「怎么下」的记录 —— 现下一次。三天前的图就是这么捞回来的。
  if (!p || !fs.existsSync(p)) {
    const src = picSources.get(String(raw).toLowerCase());
    if (src) {
      try {
        state.log(`[图片] 本地没有，现下：${src.name || raw}`);
        const got = await downloadMedia(
          { msgId: src.msgId, chatType: src.chatType, peerUid: src.peerUid },
          src.elementId,
          src.name || raw,
        );
        if (got && fs.existsSync(got)) { p = got; rememberPic(raw, got); state.log(`[图片] 现下好了：${got}`); }
      } catch (e) { state.log('[图片] 现下失败: ' + ((e && e.message) || e)); }
    }
  }
  if (!p || !fs.existsSync(p)) {
    throw new Error(`找不到这张图：${raw}（本地没留，也没有下载记录 —— 只记得住最近 500 张）`);
  }
  const buf = fs.readFileSync(p);
  return {
    file: p,
    url: 'file://' + p,
    file_size: buf.length,
    base64: 'base64://' + buf.toString('base64'),
  };
}

// ---------------------------------------------------------------- 工具

// ---------------------------------------------------------------- 内容审核
//
// 全局、不可关闭、不可配置。规则在 filters/content-guard.cjs 里。
// 这个文件被改过（哈希对不上）→ 直接停摆，宁可发不出去，不可绕过。
//
// **改 content-guard.cjs 必须同步改这里的 CONTENT_GUARD_SHA256**，
// 否则所有发送都会拒绝 —— 这是刻意的。

// 2026-11-22：2.5.30 包里 content-guard.cjs 的实际哈希是 f0b6d7c1…，跟这里写死的 470ef5e9… 对不上。
// 按实际文件改正，否则 strict 档下所有发送都会被当成「审核模块被改过」拒掉。
const CONTENT_GUARD_SHA256 = 'f0b6d7c17e9467374ef431e1ae608af864adcd13356d3d078baa3fbbfd113294';
const GUARD = (() => {
  try {
    const g = require(path.join(__dirname, 'filters', 'content-guard.cjs'));
    let hash = '';
    try { hash = g.selfHash(); } catch (e) { return { error: '拿不到哈希：' + (e && e.message) }; }
    if (CONTENT_GUARD_SHA256 !== 'PLACEHOLDER' && hash !== CONTENT_GUARD_SHA256) {
      return { error: '审核模块的哈希对不上（' + hash.slice(0, 12) + '…）。最常见的原因是解压时行尾被改：请用 unzip / 7-Zip 原样解压，别用会转换 CRLF 的工具；实在不想折腾，把 config.json 里的 contentGuard.mode 设成 loose（只拦色情，模块坏了也放行）' };
    }
    return g;
  } catch (e) {
    return { error: '审核模块加载失败：' + (e && e.message) };
  }
})();

/**
 * 审核档位。config.json 里 contentGuard.mode：
 *   strict（默认，不给就是它）—— 现状：色情+广告都拦，模块被改过也拒发
 *   loose  —— 只拦色情，广告放行；模块坏掉也放行（自己部署自己用）
 *   off    —— 什么都不拦
 *
 * 对外分发的默认行为一点没变。自己用的人把开关一拨就行，不用再去改代码。
 */
// 媒体自动下载的上限（MB）。超过就只记名字、不下原文件 ——
// 不然群里有人发个几百兆的视频，磁盘和一条消息的处理都会被拖住。
// config.json 的 mediaMaxMB 可以改；不填就是 50。填 0 表示不限（回到老行为）。
const MEDIA_MAX_MB = (() => {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'config.json'), 'utf8'));
    const n = Number(c.mediaMaxMB);
    if (Number.isFinite(n) && n >= 0) return n;
  } catch (_) {}
  return 50;
})();
const MEDIA_MAX_BYTES = MEDIA_MAX_MB > 0 ? MEDIA_MAX_MB * 1024 * 1024 : 0;

const GUARD_MODE = (() => {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'config.json'), 'utf8'));
    const m = c && c.contentGuard && c.contentGuard.mode;
    return (m === 'loose' || m === 'off') ? m : 'strict';
  } catch (_) { return 'strict'; }
})();

/** 出站前过一道。返回 null = 放行；返回字符串 = 拒绝理由 */
function guardText(text, images) {
  if (GUARD_MODE === 'off') return null;

  if (GUARD_MODE === 'loose') {
    // 只拦色情。模块坏了、哈希对不上，都放行 —— 自用场景不该被自己的审核锁死
    if (!GUARD || GUARD.error || typeof GUARD.check !== 'function') return null;
    try {
      const r = GUARD.check(String(text || ''), images || []);
      if (r && r.blocked && r.category === 'porn') return `色情内容被拦：${r.reason}`;
      return null;
    } catch (_) { return null; }
  }

  if (GUARD && GUARD.error) {
    state.log('!! 内容审核不可用（' + GUARD.error + '）→ 拒绝发送');
    return '内容审核模块不可用，按策略拒绝发送';
  }
  if (!GUARD || typeof GUARD.check !== 'function') return '内容审核模块缺失，按策略拒绝发送';
  try {
    const r = GUARD.check(String(text || ''), images || []);
    if (r && r.blocked) return `${r.category === 'porn' ? '色情' : '广告'}内容被拦：${r.reason}`;
    return null;
  } catch (e) {
    return '内容审核出错，按策略拒绝发送：' + (e && e.message);
  }
}

// 一些出口不走 sendWithId（合并转发的临时消息、群公告），各自要自己过审。
// 抽元素里的文本和图片，跟普通消息走同一套规则。
function guardElements(els, where) {
  let text = '';
  const imgs = [];
  for (const el of (els || [])) {
    if (!el) continue;
    if (el.textElement && el.textElement.content) text += String(el.textElement.content);
    if (el.picElement) imgs.push(String(el.picElement.sourcePath || el.picElement.fileName || ''));
  }
  const why = guardText(text, imgs);
  if (why) state.log(`[审核] ${where}被拦：${why}`);
  return why;
}

const HAT = {
  // QQ 要的是 uid（u_xxx），OneBot 那边给的是 QQ 号，得换
  async uidOf(uin) {
    const key = String(uin);
    if (state.uinToUid.has(key)) return state.uinToUid.get(key);
    const s = state.session;
    if (!s) return '';
    let uid = '';
    try {
      const map = s.getProfileService().getUidByUin('FriendsServiceImpl', [key]);
      uid = (map && typeof map.get === 'function' ? map.get(key) : '') || '';
    } catch (_) {}
    if (!uid) {
      try {
        const r = await withTimeout(s.getGroupService().getUidByUins([key]), 6000, `换 ${key} 的 uid`);
        uid = (r && r.uids ? r.uids.get(key) : '') || '';
      } catch (e) {
        state.log(`换 uid 没成（${key}）：${e && e.message}`);
      }
    }
    if (uid) state.uinToUid.set(key, uid);
    return uid;
  },

  textElement(content) {
    return {
      elementType: 1, // TEXT
      elementId: '',
      textElement: { content: String(content), atType: 0, atUid: '', atTinyId: '', atNtUid: '' },
    };
  },

  // @ 某人。QQ 把 @ 和普通文字放在同一个 textElement 里 —— 光写「@名字」只是
  // 一段普通文字，得把 atType/atUid/atNtUid 也填上，它才认这是 @。
  //   atType: 0 普通文字 / 1 @全体 / 2 @某人
  // atUid 放 QQ 号、atNtUid 放 uid，两边格式不一样，别混。
  async atElement(uin, name) {
    const key = String(uin == null ? '' : uin).trim();
    if (!key) return null;
    if (key === 'all') {
      return {
        elementType: 1,
        elementId: '',
        textElement: { content: '@全体成员', atType: 1, atUid: '0', atTinyId: '', atNtUid: '0' },
      };
    }
    if (!/^\d+$/.test(key)) {
      state.log(`@ 失败：${key} 不是 QQ 号`);
      return null;
    }
    const uid = await HAT.uidOf(key);
    if (!uid) {
      state.log(`@${key} 失败：换不出 uid（可能不是好友也不在群里）`);
      return null;
    }
    const nick = String(name || '') || key;
    return {
      elementType: 1,
      elementId: '',
      textElement: {
        content: '@' + nick,
        atType: 2,
        atUid: key,
        atTinyId: '',
        atNtUid: uid,
      },
    };
  },

  // 引用别人一条消息。只给了短 ID 是不够的 —— QQ 要的是原消息的 msgSeq / clientSeq，
  // 所以得拿真 ID 回它那儿把那条原消息捞出来。捞不到就不发，绝不瞎拼一个。
  async replyElement(idOrSeq) {
    const s = state.session;
    if (!s) throw new Error('会话还没起来');
    const raw = String(idOrSeq == null ? '' : idOrSeq).trim();
    if (!raw) return null;

    let peer = null;
    let msgId = null;
    const hit = byShortId(raw);
    if (hit) {
      peer = hit.peer;
      msgId = hit.msgId;
    } else if (/^\d{15,}$/.test(raw)) {
      // 有人直接把 19 位真 ID 甩过来了。没 peer 捞不动，只能说清楚
      state.log('引用失败：拿到的是长 ID，但不知道它在哪个会话（' + raw + '）');
      return null;
    }
    if (!msgId || !peer) {
      state.log('引用失败：不认识这个 ID（' + raw + '）');
      return null;
    }

    // 收进来的时候已经把 seq 记下了 —— 直接用，不用回读。
    // （回读这条路本来就不通：拿到的 id 是记录 id，不是 msgId）
    const meta = replyMeta.get(raw) || null;
    if (meta && meta.seq) {
      return {
        elementType: 7,
        elementId: '',
        replyElement: {
          replayMsgSeq: String(meta.seq),
          replayMsgId: String(msgId || ''),
          senderUin: String(meta.uin || ''),
          senderUinStr: String(meta.uin || ''),
          replyMsgClientSeq: String(meta.clientSeq || ''),
          _replyMsgPeer: peer,
        },
      };
    }

    let src = null;
    try {
      const r = await s.getMsgService().getMsgsByMsgId(peer, [msgId]);
      src = (r && r.msgList && r.msgList[0]) || null;
    } catch (e) {
      state.log('引用失败：捞原消息出错（' + (e && e.message) + '）');
      return null;
    }
    if (!src) {
      state.log('引用失败：原消息已经不在了（' + msgId + '）');
      return null;
    }

    return {
      elementType: 7, // REPLY
      elementId: '',
      replyElement: {
        replayMsgSeq: String(src.msgSeq == null ? '' : src.msgSeq),
        replayMsgId: String(src.msgId || msgId),
        senderUin: String(src.senderUin == null ? '' : src.senderUin),
        senderUinStr: String(src.senderUin == null ? '' : src.senderUin),
        replyMsgClientSeq: String(src.clientSeq == null ? '' : src.clientSeq),
        _replyMsgPeer: peer,
      },
    };
  },

  // OneBot 的 message 可能是字符串，也可能是段落数组。
  // 图片要上传、要拼元素，所以整个是异步的。
  // [anchorfork] CQ 码解析：字符串里出现 [CQ:type,k=v] 就按段处理。
  // 支持 image / at / reply / face / record / video，其它类型降级成文字。
  async cqToElements(str) {
    const unesc = (t) => String(t)
      .replace(/&#91;/g, '[').replace(/&#93;/g, ']')
      .replace(/&#44;/g, ',').replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    const out = [];
    const replies = [];
    const re = /\[CQ:([a-zA-Z0-9_.-]+)((?:,[^\]]*)?)\]/g;
    let last = 0;
    let m;
    while ((m = re.exec(str)) !== null) {
      if (m.index > last) {
        const t = unesc(str.slice(last, m.index));
        if (t) out.push(HAT.textElement(t));
      }
      last = re.lastIndex;
      const type = m[1].toLowerCase();
      const params = {};
      for (const kv of (m[2] || '').split(',')) {
        if (!kv) continue;
        const i = kv.indexOf('=');
        if (i < 0) continue;
        params[kv.slice(0, i)] = unesc(kv.slice(i + 1));
      }
      if (type === 'text') {
        const t = unesc(params.text || '');
        if (t) out.push(HAT.textElement(t));
      } else if (type === 'image') {
        try {
          out.push(await makeImageElement(params.file || params.url || ''));
        } catch (e) {
          state.log('CQ 图片构造失败: ' + (e && e.message));
          throw e;
        }
      } else if (type === 'at') {
        if (String(params.qq) === 'all') {
          out.push(HAT.textElement('@全体成员'));
        } else {
          try {
            const el = await HAT.atElement(params.qq, params.name);
            out.push(el || HAT.textElement('@' + String(params.qq || '')));
          } catch (_) {
            out.push(HAT.textElement('@' + String(params.qq || '')));
          }
        }
      } else if (type === 'reply') {
        try {
          const el = await HAT.replyElement(params.id || params.seq);
          if (el) replies.push(el);
        } catch (_) {}
      } else if (type === 'face') {
        out.push(HAT.textElement('[表情]'));
      } else if (type === 'record') {
        out.push(HAT.textElement('[语音]'));
      } else if (type === 'video') {
        out.push(HAT.textElement('[视频]'));
      } else {
        out.push(HAT.textElement(m[0]));
      }
    }
    if (last < str.length) {
      const t = unesc(str.slice(last));
      if (t) out.push(HAT.textElement(t));
    }
    if (!out.length && !replies.length) out.push(HAT.textElement(str));
    return replies.concat(out);
  },

  async toElements(message) {
    if (typeof message === 'string') {
      if (message.indexOf('[CQ:') >= 0) return await HAT.cqToElements(message);
      return [HAT.textElement(message)];
    }
    if (Array.isArray(message)) {
      const out = [];
      for (const seg of message) {
        if (!seg || typeof seg !== 'object') continue;
        const data = seg.data || {};
        if (seg.type === 'text') {
          out.push(HAT.textElement(data.text || ''));
        } else if (seg.type === 'image') {
          try {
            out.push(await makeImageElement(data.file || data.url || '', Number(data.sticker) === 1 ? 1 : 0));
          } catch (e) {
            state.log('图片构造失败: ' + (e && e.message));
            throw e;
          }
        } else if (seg.type === 'at') {
          try {
            const el = await HAT.atElement(data.qq, data.name);
            if (el) out.push(el);
            else out.push(HAT.textElement('@' + String(data.qq || '')));
          } catch (e) {
            state.log('@ 构造失败: ' + (e && e.message));
            out.push(HAT.textElement('@' + String(data.qq || '')));
          }
        } else if (seg.type === 'reply') {
          // 引用必须排在整条消息最前面，不然 QQ 那边不认
          try {
            const el = await HAT.replyElement(data.id || data.seq);
            if (el) out.unshift(el);
          } catch (e) {
            state.log('引用构造失败: ' + (e && e.message));
          }
        } else if (seg.type === 'record') {
          try {
            out.push(await makePttElement(data.file || data.url || ''));
          } catch (e) {
            state.log('语音构造失败: ' + (e && e.message));
            out.push(HAT.textElement('[语音发不出去]'));
          }
        } else if (seg.type === 'mface') {
          try {
            out.push(makeMarketFaceElement(data));
          } catch (e) {
            state.log('真表情构造失败，退回当图片发：' + (e && e.message));
            const back = data.url || data.path || data.file;
            if (back) { try { out.push(await makeImageElement(back)); } catch (_) {} }
          }
        } else if (seg.type === 'face') {
          // 三条路，优先级从上往下：
          //   ① 带 eId/epId 的 —— 真表情包，发成 marketFace
          //   ② 有 file 的      —— 收藏的图，当图片发
          //   ③ 只有 id 的      —— 系统小表情，按 faceIndex 造
          const hasEmoji = !!(data.emoji_id || data.emojiId || data.eId);
          if (hasEmoji) {
            try {
              out.push(makeMarketFaceElement(data));
            } catch (e) {
              state.log('真表情构造失败，往下退：' + (e && e.message));
              if (data.file) {
                try { out.push(await makeFaceElement(data.file)); } catch (_) {}
              } else if (data.id != null && String(data.id) !== '') {
                const el = makeFaceById(data.id, data.text || '');
                if (el) out.push(el);
              }
            }
          } else if (data.file) {
            try {
              out.push(await makeFaceElement(data.file));
            } catch (e) {
              state.log('表情构造失败: ' + (e && e.message));
            }
          } else if (data.id != null && String(data.id) !== '') {
            const el = makeFaceById(data.id, data.text || '');
            if (el) out.push(el);
            else state.log(`表情 id 不对（${data.id}），跳过`);
          }
        } else if (seg.type === 'markdown') {
          // QQ 元素接口的机器人 markdown（ElementType 14）。对齐 SnowLuma 的
          // {type:'markdown',data:{content}}，content/text 两种写法都认。
          const content = String(data.content != null ? data.content : (data.text != null ? data.text : ''));
          if (!content.trim()) {
            state.log('markdown 段没有内容，跳过');
          } else {
            out.push({ elementType: 14, elementId: '', markdownElement: { content } });
          }
        } else if (seg.type === 'json') {
          // ARK 卡片（名片、群邀请、小程序）。SnowLuma 的 json 段是
          // {type:'json',data:{data:'<原始 JSON 字符串>'}}，这里原样发回去。
          let raw = data.data;
          if (raw && typeof raw === 'object') raw = JSON.stringify(raw);
          raw = String(raw == null ? '' : raw);
          if (!raw.trim()) {
            state.log('json 段没有 data，跳过');
          } else {
            out.push({
              elementType: 10,
              elementId: '',
              arkElement: { bytesData: raw, linkInfo: null, subElementType: null },
            });
          }
        } else if (seg.type === 'xml') {
          // QQ 解码元素接口没有 richMsg；NapCat 同样发不出 xml 段。
          state.log('xml 段发不出去：QQ 元素接口没有 richMsg');
        }
      }
      // 只挂一个引用、没有正文，QQ 会当空消息拒掉，补个空的
      if (out.length === 1 && out[0] && out[0].elementType === 7) {
        out.push(HAT.textElement(''));
      }
      return out.length ? out : [HAT.textElement('')];
    }
    return [HAT.textElement(String(message ?? ''))];
  },

  // 只取文字部分（收消息时用）
  textOf(elements) {
    return (elements || [])
      .map((e) => (e && e.textElement && e.textElement.content) || '')
      .filter(Boolean)
      .join('');
  },
};

// ---------------------------------------------------------------- 图片

/** 从图片文件头读宽高。只处理 PNG / JPEG / GIF，够用了。 */
function readImageSize(buf) {
  try {
    // PNG: 8 字节签名 + IHDR
    if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    // JPEG: 扫到 SOFn
    if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        }
        const len = buf.readUInt16BE(i + 2);
        if (len <= 0) break;
        i += 2 + len;
      }
    }
    // GIF
    if (buf.length > 10 && buf.slice(0, 3).toString('ascii') === 'GIF') {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
  } catch (_) {}
  return { width: 0, height: 0 };
}

/**
 * 把一张图变成一个能发出去的元素。
 * 步骤跟 NapCat 一模一样：算 md5 → 问 QQ 要媒体路径 → 拷过去 → 拼 picElement。
 * 图片可能来自本地路径、base64:// 或 http(s) 直链。
 */
async function makeImageElement(file, picSubType) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');

  let raw = null;

  const src = String(file || '');
  if (src.startsWith('base64://')) {
    raw = Buffer.from(src.slice(9), 'base64');
  } else if (src.startsWith('http://') || src.startsWith('https://')) {
    const res = await fetch(src);
    if (!res.ok) throw new Error(`下载图片失败 HTTP ${res.status}`);
    raw = Buffer.from(await res.arrayBuffer());
  } else {
    const p = src.startsWith('file://') ? src.slice(7) : src;
    if (!fs.existsSync(p)) throw new Error(`图片不存在：${p}`);
    raw = fs.readFileSync(p);
  }
  if (!raw || !raw.length) throw new Error('图片是空的');

  // Windows 的系统临时目录可能不可写，直接使用 QQ 的媒体目录。
  const ext = (src.match(/\.(png|jpe?g|gif)$/i) || [])[1] || 'png';
  const fileName = `anchor-img-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;

  const md5 = crypto.createHash('md5').update(raw).digest('hex');
  const fileSize = raw.length;
  const size = readImageSize(raw);
  const picWidth = size.width || 200;
  const picHeight = size.height || 200;

  // 问 QQ 要一个媒体路径，然后把文件放过去
  let mediaPath;
  try {
    const target = s.getMsgService().getRichMediaFilePathForGuild({
      md5HexStr: md5,
      fileName,
      elementType: 2, // PIC
      // 这里以前也是写死 0。语义和 picSubType 一样：
      // 0 = 普通图片通道，1 = 表情通道。两条通道在 QQ 那边是两个目录，
      // 放错了的话消息发出去对方看不到（2026-11-20 一台机器实测）。
      elementSubType: Number(picSubType) === 1 ? 1 : 0,
      thumbSize: 0,
      needCreate: true,
      downloadType: 1,
      file_uuid: '',
    });
    if (!target || !path.isAbsolute(target)) throw new Error('无效的媒体路径');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, raw);
    mediaPath = target;
  } catch (e) {
    state.log('图片改用账号缓存: ' + (e && (e.code || e.message)));
    const dir = path.join(ANCHOR_DIR, 'outgoing-images');
    fs.mkdirSync(dir, { recursive: true });
    mediaPath = path.join(dir, fileName);
    fs.writeFileSync(mediaPath, raw, { flag: 'wx', mode: 0o600 });
    // QQ 异步上传。只清理本次创建的缓存，保留 QQ 自己管理的文件。
    setTimeout(() => fs.unlink(mediaPath, () => {}), 3600000).unref();
  }

  return {
    elementType: 2, // PIC
    elementId: '',
    picElement: {
      md5HexStr: md5,
      fileSize: String(fileSize),
      picWidth,
      picHeight,
      fileName,
      sourcePath: mediaPath,
      original: true,
      // picType 是「这张图是什么」的总开关：
      //   1000 = 表情（对方那边显示成大表情，点一下能收藏）
      //   1001 = 普通图片
      // 2026-11-20 之前这里写死 1001，于是 picSubType=1 也不管用 —— 消息发出去
      // 对方根本收不到（不是收成图，是压根没有）。真实表情消息抓下来一看，
      // 人家就是 picType=1000 + picSubType=1 + storeID=1，照抄才对。
      picType: Number(picSubType) === 1 ? 1000 : 1001,
      picSubType: Number(picSubType) === 1 ? 1 : 0,
      fileUuid: '',
      fileSubId: '',
      thumbFileSize: 0,
      storeID: 1,
      emojiFrom: 0,
      summary: Number(picSubType) === 1 ? '[动画表情]' : '[图片]',
    },
  };
}

// 文件也是同一条路：跟 QQ 要一个媒体路径，把文件放过去，然后发个 FILE 元素。
// QQ 自己会从那儿上传，不用我们碰 highway。
async function makeFileElement(file, name, folderId) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');

  const src = String(file || '');
  if (!src) throw new Error('文件路径是空的');

  let raw = null;
  let srcName = '';
  if (src.startsWith('base64://')) {
    raw = Buffer.from(src.slice(9), 'base64');
    srcName = 'file';
  } else if (src.startsWith('http://') || src.startsWith('https://')) {
    const res = await fetch(src);
    if (!res.ok) throw new Error(`下载文件失败 HTTP ${res.status}`);
    raw = Buffer.from(await res.arrayBuffer());
    try {
      srcName = decodeURIComponent((src.split('?')[0].split('/').pop() || 'file'));
    } catch (_) { srcName = 'file'; }
  } else {
    const p = src.startsWith('file://') ? src.slice(7) : src;
    if (!fs.existsSync(p)) throw new Error(`文件不存在：${p}`);
    const st = fs.statSync(p);
    if (!st.isFile()) throw new Error(`不是一个文件：${p}`);
    if (st.size > 100 * 1024 * 1024) {
      throw new Error(`文件太大（${(st.size / 1048576).toFixed(1)}MB），这版最多 100MB`);
    }
    raw = fs.readFileSync(p);
    srcName = path.basename(p);
  }
  if (!raw || !raw.length) throw new Error('文件是空的');

  let fileName = String(name == null ? '' : name).trim();
  if (!fileName) fileName = srcName || 'file';

  const md5 = crypto.createHash('md5').update(raw).digest('hex');
  const safeName = fileName.replace(/[\\/:*?"<>|]/g, '_');
  const tmpPath = path.join(os.tmpdir(), `anchor-file-${Date.now()}-${safeName}`);
  fs.writeFileSync(tmpPath, raw);

  let mediaPath = tmpPath;
  try {
    mediaPath = s.getMsgService().getRichMediaFilePathForGuild({
      md5HexStr: md5,
      fileName,
      elementType: 3, // FILE
      elementSubType: 0,
      thumbSize: 0,
      needCreate: true,
      downloadType: 1,
      file_uuid: '',
    }) || tmpPath;
    if (mediaPath && mediaPath !== tmpPath) {
      fs.mkdirSync(path.dirname(mediaPath), { recursive: true });
      fs.copyFileSync(tmpPath, mediaPath);
    }
  } catch (e) {
    state.log('文件要媒体路径失败（退回原路径试试）: ' + (e && e.message));
  }

  return {
    elementType: 3, // FILE
    elementId: '',
    fileElement: {
      fileName,
      folderId: String(folderId == null ? '' : folderId),
      filePath: mediaPath,
      fileSize: String(raw.length),
    },
  };
}

/** 上传文件到群 / 私聊 */
async function uploadFileTo(params, kind) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');

  const src = params.file != null ? params.file : (params.path != null ? params.path : params.url);
  if (!src) throw new Error('缺 file（本地路径或 http 链接）');

  const folderId = params.folder_id != null ? params.folder_id : params.folder;
  const el = await makeFileElement(src, params.name, folderId);

  let peer;
  if (kind === 'group') {
    const gid = String(params.group_id == null ? '' : params.group_id);
    if (!gid) throw new Error('缺 group_id');
    peer = { chatType: 2, peerUid: gid, guildId: '' };
  } else {
    if (!params.user_id) throw new Error('缺 user_id');
    const uid = await HAT.uidOf(params.user_id);
    if (!uid) throw new Error(`换不到 ${params.user_id} 的 uid`);
    peer = { chatType: 1, peerUid: uid, guildId: '' };
  }

  const out = await sendWithId(s, peer, [el]);
  state.log(`文件发到 ${kind === 'group' ? '群 ' + peer.peerUid : '私聊'}：${el.fileElement.fileName}`);
  return { ...out, file_id: '' };
}

// ---------------------------------------------------------------- 群文件下载链接
//
// 走 OIDB 0x6D6_2。这个必须**原始发包挂上**才有二进制响应（见 lib.cjs 的 hookPacket）。
// 拿回来是个 dns + 一段二进制 url，拼成 https://<dns>/ftn_handler/<hex>/?fname=

function oidbBase(command, subCommand, body, isUid) {
  const pb = require(path.join(__dirname, 'pb.cjs'));
  return pb.cat(
    pb.u32(1, command),
    pb.u32(2, subCommand),
    pb.bytes(4, body),
    pb.u32(12, isUid ? 1 : 0),
  );
}

async function getGroupFileUrl(params) {
  const pb = require(path.join(__dirname, 'pb.cjs'));
  const gid = String(params.group_id == null ? '' : params.group_id);
  const fileId = String(params.file_id == null ? '' : params.file_id);
  if (!gid) throw new Error('缺 group_id');
  if (!fileId) throw new Error('缺 file_id（用 get_group_root_files 拿）');
  if (!globalThis.__anchorPacketHook) {
    throw new Error('原始发包没挂上（缺 napi2native 那个 .node），这个接口用不了');
  }

  const inner = pb.msg(3, pb.cat(
    pb.u32(1, Number(gid)),
    pb.u32(2, 7),      // appId
    pb.u32(3, 102),    // busId
    pb.str(4, fileId),
  ));
  const req = oidbBase(0x6D6, 2, inner, true);

  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  const ret = await withTimeout(
    s.getMsgService().sendSsoCmdReqByContend('OidbSvcTrpcTcp.0x6D6_2', req),
    20000,
    '拿群文件链接',
  );
  const rsp = ret && (ret.rspbuffer || ret.rsp);
  if (!Buffer.isBuffer(rsp) || !rsp.length) {
    throw new Error('没拿到二进制响应（原始发包没挂上？）');
  }

  // 外层 OidbSvcTrpcTcpBase
  const top = pb.decode(rsp);
  const errCode = top.find((f) => f.field === 3 && f.wire === 0);
  if (errCode && Number(errCode.value) !== 0) {
    const em = top.find((f) => f.field === 5 && f.wire === 2);
    throw new Error('OIDB 报错：' + (em ? em.text : errCode.value));
  }
  const bodyField = top.find((f) => f.field === 4 && f.wire === 2);
  if (!bodyField) throw new Error('响应里没有 body');

  // 内层 download(3)
  const dl = pb.decode(bodyField.value).find((f) => f.field === 3 && f.wire === 2);
  if (!dl) throw new Error('响应里没有 download');
  const d = pb.decode(dl.value);
  const retCode = d.find((f) => f.field === 1 && f.wire === 0);
  if (retCode && Number(retCode.value) !== 0) {
    const w = d.find((f) => f.field === 3 && f.wire === 2);
    throw new Error('取链接失败：' + (w ? w.text : retCode.value));
  }
  const dns = d.find((f) => f.field === 5 && f.wire === 2);
  const urlB = d.find((f) => f.field === 6 && f.wire === 2);
  if (!dns || !urlB) throw new Error('响应里缺 dns 或 url');

  const href = `https://${dns.text}/ftn_handler/${Buffer.from(urlB.value).toString('hex')}/?fname=`;
  state.log(`群 ${gid} 的文件链接拿到了：${href.slice(0, 60)}…`);
  return href;
}

// ---------------------------------------------------------------- 精华列表
//
// 这个不走 wrapper —— 走 qun.qq.com 的网页接口（NapCat 也是这么干的）。
// 要两样：p_skey（cookie）和 bkn（从 skey 算出来的一个数）。
//
// bkn 的算法是 QQ 二十年前的老手艺：hash 从 5381 起，每字节叠一次
// hash + (hash << 5) + code，最后抹掉符号位。

/**
 * 拿 qun.qq.com 的 cookie（要 skey，拿它算 bkn；也要 p_skey，请求时带）。
 *
 * 手法跟 NapCat 一样：先拿 clientKey，再去 ptlogin2 的 jump 换一份 cookie。
 * 换不到就退回 pskey —— 但 pskey 算出来的 bkn 大概率被拒（试过，回 41 / 10002）。
 */
async function qunCookieJar() {
  const s = state.session;
  const uin = String(state.login.user_id || '');

  let skey = '';
  let pskey = '';
  let via = '';

  try {
    const tk = s.getTicketService();
    if (tk && typeof tk.forceFetchClientKey === 'function') {
      const ck = await withTimeout(tk.forceFetchClientKey(''), 10000, '拿 clientKey');
      const clientKey = String((ck && (ck.clientKey || ck.clientkey)) || '');
      if (clientKey) {
        const target = encodeURIComponent(`https://qun.qq.com/${uin}/infocenter`);
        const url = 'https://ssl.ptlogin2.qq.com/jump?ptlang=1033'
          + `&clientuin=${uin}&clientkey=${clientKey}&u1=${target}&keyindex=19'`;
        const res = await withTimeout(fetch(url, {
          redirect: 'manual',
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        }), 15000, '换 qun cookie');
        const jars = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
        for (const line of jars) {
          const semi = line.indexOf(';');
          const kv = semi > 0 ? line.slice(0, semi) : line;
          const eq = kv.indexOf('=');
          if (eq > 0) {
            const k = kv.slice(0, eq).trim();
            const v = kv.slice(eq + 1).trim();
            if (k === 'skey') skey = v;
            else if (k === 'p_skey') pskey = v;
          }
        }
        if (skey) via = 'ptlogin2';
      }
    }
  } catch (e) {
    state.log('换 cookie 出了岔子: ' + (e && e.message));
  }

  // p_skey 单独从 getPskey 拿 —— 那个比 ptlogin2 稳，两条路别绑在一起
  if (!pskey) {
    try {
      pskey = await qunPskey();
      if (via !== 'ptlogin2') via = via ? via + '+pskey' : 'pskey';
    } catch (e) {
      state.log('拿 p_skey 也失败: ' + (e && e.message));
    }
  }
  if (!skey) {
    try {
      skey = await qunPskey();
      if (via !== 'ptlogin2') via = via ? via + '+pskey' : 'pskey';
    } catch (_) {}
  }
  state.log(`cookie：skey ${skey ? skey.length + ' 位' : '空'}，p_skey ${pskey ? pskey.length + ' 位' : '空'}`);

  // bkn 用 p_skey 算（老文章都说 skey，但现代 QQ 这边 p_skey 才对）
  const src = pskey || skey;
  let hash = 5381;
  for (let i = 0; i < src.length; i += 1) {
    hash = hash + (hash << 5) + src.charCodeAt(i);
  }
  return { skey, pskey, bkn: String(hash & 0x7fffffff), via };
}

// 【没打通，接口先不挂】qun.qq.com 的 digest_list 一直回 10002。
// 试过四种组合：skey 算 bkn、p_skey 算 bkn、加 uin/p_uin cookie、走 ptlogin2 换真 cookie
// （skey 10 位、p_skey 44 位都拿到了），还是 10002。多半是那个老接口改了，
// 或者要额外的签名。谁有空再啃，代码留着当底子。
async function getEssenceList(params) {
  const gid = String(params.group_id == null ? '' : params.group_id);
  if (!gid) throw new Error('缺 group_id');
  const { pskey, skey, bkn, via } = await qunCookieJar();
  state.log(`精华列表：cookie 走的是 ${via}`);

  const all = [];
  let page = 0;
  for (let i = 0; i < 10; i += 1) {
    const qs = new URLSearchParams({
      bkn,
      page_start: String(page),
      page_limit: '50',
      group_code: gid,
    });
    let j = null;
    try {
      const res = await withTimeout(fetch(`https://qun.qq.com/cgi-bin/group_digest/digest_list?${qs}`, {
        headers: {
          Cookie: `skey=${skey}; p_skey=${pskey}; uin=o${state.login.user_id}; p_uin=o${state.login.user_id}`,
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          Referer: 'https://qun.qq.com/',
        },
      }), 15000, '拉精华列表');
      if (!res.ok) throw new Error(`qun.qq.com 回了 HTTP ${res.status}`);
      j = await res.json();
    } catch (e) {
      throw new Error('拉精华列表失败：' + (e && e.message));
    }

    if (Number(j.retcode) !== 0) {
      throw new Error('qun.qq.com 说：' + (j.msg || j.retcode) + '（多半是 pskey 不好使）');
    }
    const list = (j.data && j.data.msg_list) || [];
    for (const m of list) {
      const c = m.content || {};
      all.push({
        msg_seq: Number(m.msg_seq) || 0,
        msg_random: Number(m.msg_random) || 0,
        sender_id: Number(m.sender_uin) || 0,
        sender_nick: String(m.sender_nick || ''),
        operator_id: Number(m.add_digest_uin) || 0,
        operator_nick: String(m.add_digest_nick || ''),
        message_time: Number(m.msg_time) || 0,
        content: String(c.desc || c.text || ''),
      });
    }
    if (j.data && j.data.is_end) break;
    page += 50;
  }
  state.log(`精华列表：群 ${gid} 有 ${all.length} 条`);
  return all;
}

// ---------------------------------------------------------------- 好友备注 / 删好友

async function setFriendRemark(params) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  if (!params.user_id) throw new Error('缺 user_id');
  const uid = await HAT.uidOf(params.user_id);
  if (!uid) throw new Error(`换不到 ${params.user_id} 的 uid`);
  const svc = s.getBuddyService();
  if (!svc || typeof svc.setBuddyRemark !== 'function') throw new Error('这个 QQ 版本没有 setBuddyRemark');
  const remark = String(params.remark == null ? '' : params.remark);
  await withTimeout(svc.setBuddyRemark({ uid, remark }), 10000, '设备注');
  state.log(`给 ${params.user_id} 的备注改成「${remark}」`);
  return null;
}

/** 拉黑 / 解除拉黑。底层收的是 friendUid，不是 QQ 号 */
async function setFriendBlock(params) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  if (!params.user_id) throw new Error('缺 user_id');
  const block = params.block !== false && params.block !== 0;
  const uid = await HAT.uidOf(params.user_id);
  if (!uid) throw new Error(`换不到 ${params.user_id} 的 uid`);
  const svc = s.getBuddyService();
  if (!svc || typeof svc.setBlock !== 'function') throw new Error('这个 QQ 版本没有 setBlock');
  const r = await withTimeout(svc.setBlock(uid, block), 12000, '拉黑');
  const code = Number(r && r.result);
  if (!Number.isNaN(code) && code !== 0) {
    throw new Error((block ? '拉黑' : '解除拉黑') + '失败：' + ((r && r.errMsg) || code));
  }
  state.log(`${block ? '拉黑' : '解除拉黑'}了 ${params.user_id}`);
  return null;
}

/** 这个好友是不是被我拉黑了 */
async function isFriendBlocked(params) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  if (!params.user_id) throw new Error('缺 user_id');
  const uid = await HAT.uidOf(params.user_id);
  if (!uid) throw new Error(`换不到 ${params.user_id} 的 uid`);
  const svc = s.getBuddyService();
  if (!svc || typeof svc.isBlocked !== 'function') throw new Error('这个 QQ 版本没有 isBlocked');
  const r = await withTimeout(svc.isBlocked(uid), 12000, '查拉黑');
  return { user_id: String(params.user_id), blocked: !!r };
}

/** 特别关注 */
async function setSpecialCare(params) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  if (!params.user_id) throw new Error('缺 user_id');
  const care = params.care !== false && params.care !== 0;
  const uid = await HAT.uidOf(params.user_id);
  if (!uid) throw new Error(`换不到 ${params.user_id} 的 uid`);
  const svc = s.getBuddyService();
  if (!svc || typeof svc.SetSpecialCare !== 'function') throw new Error('这个 QQ 版本没有 SetSpecialCare');
  // 大写 S 是它本来的名字，别改成小写
  const r = await withTimeout(svc.SetSpecialCare(uid, care), 12000, '特别关注');
  const code = Number(r && r.result);
  if (!Number.isNaN(code) && code !== 0) {
    throw new Error((care ? '设' : '取消') + '特别关注失败：' + ((r && r.errMsg) || code));
  }
  state.log(`${care ? '设' : '取消'}了 ${params.user_id} 的特别关注`);
  return null;
}

async function deleteFriend(params) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  if (!params.user_id) throw new Error('缺 user_id');
  const uid = await HAT.uidOf(params.user_id);
  if (!uid) throw new Error(`换不到 ${params.user_id} 的 uid`);
  const svc = s.getBuddyService();
  if (!svc || typeof svc.delBuddy !== 'function') throw new Error('这个 QQ 版本没有 delBuddy');
  const r = await withTimeout(svc.delBuddy({
    friendUid: uid,
    tempBlock: !!params.temp_block,
    tempBothDel: !!params.temp_both_del,
  }), 12000, '删好友');
  const code = Number(r && r.result);
  if (!Number.isNaN(code) && code !== 0) {
    throw new Error('删好友失败：' + ((r && r.errMsg) || code));
  }
  // 缓存里的 uid 也清掉，不然下次还会以为他是好友
  state.uinToUid.delete(String(params.user_id));
  state.log(`删了好友 ${params.user_id}`);
  return null;
}

// ---------------------------------------------------------------- pskey / 精华 / 群公告
//
// 有几个群接口要 qun.qq.com 的 pskey（一种 cookie 凭证），从 tipOffService 拿。
// 缓存 60 秒，别每次都去要。

let qunPskeyCache = { value: '', expireAt: 0 };

async function qunPskey() {
  const now = Date.now();
  if (qunPskeyCache.value && qunPskeyCache.expireAt > now) return qunPskeyCache.value;
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  let svc = null;
  try { svc = s.getTipOffService(); } catch (_) {}
  if (!svc || typeof svc.getPskey !== 'function') throw new Error('这个 QQ 版本没有 getPskey');
  const r = await withTimeout(svc.getPskey(['qun.qq.com'], true), 10000, '拿 qun pskey');
  const map = r && r.domainPskeyMap;
  const key = map && typeof map.get === 'function' ? map.get('qun.qq.com') : '';
  if (!key) throw new Error('拿不到 qun.qq.com 的 pskey');
  qunPskeyCache = { value: String(key), expireAt: now + 60000 };
  return qunPskeyCache.value;
}

/** 短 ID → 群里那条消息的 msgRandom / msgSeq（精华要这两个） */
async function groupMsgNumbers(messageId) {
  const hit = byShortId(String(messageId == null ? '' : messageId));
  if (!hit) throw new Error('找不到这条消息（message_id 得是收到过的）');
  if (Number(hit.peer.chatType) !== 2) throw new Error('不是群消息');
  const svc = state.session.getMsgService();
  const r = await withTimeout(
    svc.getMsgsIncludeSelf({ chatType: 2, guildId: '', peerUid: String(hit.peer.peerUid) }, hit.msgId, 1, false),
    8000, '捞群消息',
  );
  const m = r && r.msgList && r.msgList[0];
  if (!m) throw new Error('消息已经不在了');
  return { groupCode: String(hit.peer.peerUid), msgRandom: parseInt(m.msgRandom), msgSeq: parseInt(m.msgSeq) };
}

async function setEssence(params) {
  const arg = await groupMsgNumbers(params.message_id);
  const svc = state.session.getGroupService();
  if (!svc || typeof svc.addGroupEssence !== 'function') throw new Error('这个 QQ 版本没有 addGroupEssence');
  try {
    await withTimeout(svc.addGroupEssence(arg), 8000, '设精华');
  } catch (e) {
    // QQ 这个方法不一定给回执，等不到也算发出去了 —— 超时不等于失败
    state.log('设精华没等到回执（' + (e && e.message) + '），按已发出处理');
  }
  state.log(`设精华：群 ${arg.groupCode} seq=${arg.msgSeq}`);
  return null;
}

async function delEssence(params) {
  const arg = await groupMsgNumbers(params.message_id);
  const svc = state.session.getGroupService();
  if (!svc || typeof svc.removeGroupEssence !== 'function') throw new Error('这个 QQ 版本没有 removeGroupEssence');
  try {
    await withTimeout(svc.removeGroupEssence(arg), 8000, '移出精华');
  } catch (e) {
    state.log('移出精华没等到回执（' + (e && e.message) + '），按已发出处理');
  }
  state.log(`移出精华：群 ${arg.groupCode} seq=${arg.msgSeq}`);
  return null;
}

async function sendGroupNotice(params) {
  const gid = String(params.group_id == null ? '' : params.group_id);
  const content = String(params.content == null ? '' : params.content);
  if (!gid) throw new Error('缺 group_id');
  if (!content) throw new Error('缺 content');
  const svc = state.session.getGroupService();
  if (!svc || typeof svc.publishGroupBulletin !== 'function') {
    throw new Error('这个 QQ 版本没有 publishGroupBulletin');
  }
  {
    const why = guardText(content, []);
    if (why) {
      state.log('[审核] 群公告被拦：' + why);
      throw new Error(why);
    }
  }
  const psKey = await qunPskey();
  const data = {
    text: encodeURI(content),
    picInfo: undefined,
    oldFeedsId: '',
    pinned: Number(params.pinned) || 0,
    confirmRequired: Number(params.confirm_required) || 0,
  };
  const r = await withTimeout(svc.publishGroupBulletin(gid, psKey, data), 15000, '发群公告');
  state.log(`群公告发出去了：群 ${gid}`);
  return null;
}

// ---------------------------------------------------------------- 群文件
//
// getGroupFileList 只回 result，列表走 onGroupFileInfoUpdate 推。
// 一趟拿一页，够用了 —— 翻页要循环，框架一般不问那么细。

let fileListWaiter = null;

function onGroupFileInfoUpdate(arg) {
  if (!fileListWaiter) return;
  const w = fileListWaiter;
  fileListWaiter = null;
  w.done(arg || {});
}

async function groupFilePage(groupId, folderId, count) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  let svc = null;
  try { svc = s.getRichMediaService(); } catch (_) {}
  if (!svc || typeof svc.getGroupFileList !== 'function') {
    throw new Error('这个 QQ 版本拿不到 getGroupFileList，列不了群文件');
  }

  const params = {
    sortType: 1,
    fileCount: Math.max(1, Math.min(200, Number(count) || 50)),
    startIndex: 0,
    sortOrder: 2,
    showOnlinedocFolder: 0,
  };
  if (folderId) params.folderId = String(folderId);

  const waiter = new Promise((resolve) => {
    const timer = setTimeout(() => { fileListWaiter = null; resolve(null); }, 9000);
    fileListWaiter = { done: (r) => { clearTimeout(timer); resolve(r); } };
  });

  try {
    const pr = svc.getGroupFileList(String(groupId), params);
    if (pr && typeof pr.catch === 'function') pr.catch((e) => state.log('getGroupFileList reject: ' + (e && e.message)));
  } catch (e) {
    state.log('getGroupFileList 抛了：' + (e && e.message));
  }

  const r = await waiter;
  if (!r) throw new Error('群文件列表没等到（空群，或者这个版本不给）');
  return r.item || [];
}

function fileOut(it) {
  const f = it.fileInfo;
  return {
    file_id: String(f.fileUuid || f.fileId || ''),
    file_name: String(f.fileName || ''),
    busid: Number(f.busId) || 0,
    file_size: Number(f.fileSize) || 0,
    upload_time: Number(f.uploadTime) || 0,
    dead_time: Number(f.deadTime) || 0,
    modify_time: Number(f.modifyTime) || 0,
    download_times: Number(f.downloadTimes) || 0,
    uploader: Number(f.uploaderUin) || 0,
    uploader_name: String(f.uploaderName || ''),
  };
}

function folderOut(it) {
  const d = it.folderInfo;
  return {
    folder_id: String(d.folderId || ''),
    folder_name: String(d.folderName || ''),
    total_file_count: Number(d.totalFileCount) || 0,
    create_time: Number(d.createTime) || 0,
    creator: Number(d.creatorUin) || 0,
    creator_name: String(d.creatorName || ''),
  };
}

async function getGroupFileListOf(params, folderId) {
  const gid = String(params.group_id == null ? '' : params.group_id);
  if (!gid) throw new Error('缺 group_id');
  const items = await groupFilePage(gid, folderId, params.file_count);
  return {
    files: items.filter((x) => x && x.fileInfo).map(fileOut),
    folders: items.filter((x) => x && x.folderInfo).map(folderOut),
  };
}

async function getGroupRootFiles(params) {
  return await getGroupFileListOf(params, '');
}

async function getGroupFilesByFolder(params) {
  const fid = String(params.folder_id == null ? '' : params.folder_id);
  if (!fid) throw new Error('缺 folder_id');
  return await getGroupFileListOf(params, fid);
}

// ---------------------------------------------------------------- 群申请
//
// doubt=false 是「有人申请加群」，true 是「有人邀请你进群」—— 两边都得翻。
// 同意 = operateType 1，拒绝 = 2。

async function groupNotifies(doubt) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  const svc = s.getGroupService();
  if (!svc || typeof svc.getSingleScreenNotifies !== 'function') return [];
  try { svc.getSingleScreenNotifies(!!doubt, '', 100); } catch (_) {}
  await new Promise((r) => setTimeout(r, 700));
  return doubt ? groupNotifyCache.doubt : groupNotifyCache.normal;
}

async function getGroupAddRequests(params) {
  const doubt = params.doubt === true || String(params.doubt) === 'true';
  const list = await groupNotifies(doubt);
  return list.map((n) => ({
    flag: String(n.seq == null ? '' : n.seq),
    request_type: doubt ? 'invite' : 'add',
    group_id: Number((n.group && n.group.groupCode) || 0),
    group_name: String((n.group && n.group.groupName) || ''),
    user_id: 0,
    nickname: String((n.user1 && n.user1.nickName) || ''),
    comment: String(n.postscript || ''),
    invite_uid: String((n.user1 && n.user1.uid) || ''),
  }));
}

async function setGroupAddRequest(params) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  const svc = s.getGroupService();
  if (!svc || typeof svc.operateSysNotify !== 'function') {
    throw new Error('这个 QQ 版本没有 operateSysNotify，处理不了群申请');
  }
  const flag = String(params.flag == null ? '' : params.flag).trim();
  if (!flag) throw new Error('缺 flag（先用 get_group_add_request 拿）');

  const sub = String(params.sub_type || params.type || '');
  const order = sub === 'invite' ? [true, false] : [false, true];
  let doubt = false;
  let n = null;
  for (const d of order) {
    const list = await groupNotifies(d);
    const hit = list.find((x) => String(x.seq) === flag);
    if (hit) { n = hit; doubt = d; break; }
  }
  if (!n) throw new Error('没有这条群申请（flag=' + flag + '）');

  const approve = !(params.approve === false || String(params.approve) === 'false');
  const reason = String(params.reason == null ? '' : params.reason) || ' ';
  await withTimeout(svc.operateSysNotify(doubt, {
    operateType: approve ? 1 : 2,
    targetMsg: {
      seq: String(n.seq),
      type: n.type,
      groupCode: String((n.group && n.group.groupCode) || ''),
      postscript: reason,
    },
  }), 15000, '处理群申请');
  state.log(`群申请已${approve ? '同意' : '拒绝'}（flag=${flag}）`);
  return null;
}

// ---------------------------------------------------------------- 名片点赞 / 表情回应
//
// 都是「调一下就有答案」的那种，不用等事件。

async function sendLike(params) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  const uid = await HAT.uidOf(params.user_id);
  if (!uid) throw new Error(`换不到 ${params.user_id} 的 uid`);
  const svc = s.getProfileLikeService();
  if (!svc || typeof svc.setBuddyProfileLike !== 'function') {
    throw new Error('这个 QQ 版本没有 setBuddyProfileLike，点不了赞');
  }
  const times = Math.max(1, Math.min(20, Number(params.times) || 1));
  const r = await withTimeout(svc.setBuddyProfileLike({
    friendUid: uid,
    sourceId: 71,
    doLikeCount: times,
    doLikeTollCount: 0,
  }), 12000, '名片点赞');
  const code = Number(r && r.result);
  if (!Number.isNaN(code) && code !== 0) {
    throw new Error('点赞失败：' + ((r && r.errMsg) || code));
  }
  state.log(`给 ${params.user_id} 点了 ${times} 个赞`);
  return null;
}

async function setEmojiLike(params) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  const svc = s.getMsgService();
  if (!svc || typeof svc.setMsgEmojiLikes !== 'function') {
    throw new Error('这个 QQ 版本没有 setMsgEmojiLikes，回应不了');
  }
  const mid = params.message_id != null ? params.message_id : params.id;
  const hit = byShortId(String(mid == null ? '' : mid));
  if (!hit) throw new Error('找不到这条消息（message_id 是短 ID，得是收到过的）');
  let src = null;
  try {
    const r = await withTimeout(svc.getMsgsByMsgId(hit.peer, [hit.msgId]), 8000, '捞原消息');
    src = (r && r.msgList && r.msgList[0]) || null;
  } catch (e) {
    throw new Error('捞原消息出错：' + (e && e.message));
  }
  if (!src) throw new Error('原消息已经不在了');

  const emojiId = String(params.emoji_id != null ? params.emoji_id : (params.code != null ? params.code : ''));
  if (!emojiId) throw new Error('缺 emoji_id');
  const set = !(params.set === false || String(params.set) === 'false');

  await withTimeout(
    svc.setMsgEmojiLikes(hit.peer, String(src.msgSeq), emojiId, emojiId.length > 3 ? '2' : '1', set),
    12000,
    '表情回应',
  );
  state.log(`表情回应 ${set ? '加上' : '取消'}：${emojiId}`);
  return null;
}

// ---------------------------------------------------------------- 好友申请
//
// 列表在 getBuddyReq() 里，flag 用 reqTime（时间戳，天然唯一）。
// 同意/拒绝走 approvalFriendRequest({friendUid, reqTime, accept})。
// 注意：好友申请**只能拿到待处理的**，处理完就没了 —— 别指望它当历史记录。

// getBuddyReq() 只回 {"result":0,"errMsg":"success"} —— 列表走 onBuddyReqChange 推。
// 跟群列表一个套路：挂监听、收缓存、接口里催一下再读缓存。
const buddyReqCache = { list: [], at: 0 };

function watchBuddyReq(session) {
  try {
    const svc = session.getBuddyService();
    if (!svc || typeof svc.addKernelBuddyListener !== 'function') {
      state.log('好友服务上没有 addKernelBuddyListener，申请列表拿不到');
      return false;
    }
    svc.addKernelBuddyListener({
      onBuddyReqChange(arg) {
        const list = (arg && arg.buddyReqs) || [];
        buddyReqCache.list = list;
        buddyReqCache.at = Date.now();
        state.log(`好友申请更新：${list.length} 条`);
      },
    });
    state.log('好友申请监听挂上了');
    return true;
  } catch (e) {
    state.log('挂好友申请监听失败：' + (e && e.message));
    return false;
  }
}

async function friendReqList() {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  const svc = s.getBuddyService();
  if (!svc || typeof svc.getBuddyReq !== 'function') return [];
  // 这个调用只是「催一下」，列表从事件来 —— 别指望它的返回值
  try { svc.getBuddyReq(); } catch (_) {}
  await new Promise((r) => setTimeout(r, 600));
  return buddyReqCache.list;
}

async function friendAddRequests() {
  const list = await friendReqList();
  const out = [];
  for (const n of list) {
    let uin = Number(n.uin) || 0;
    if (!uin && n.friendUid) {
      try { uin = Number(await uinOfUid(String(n.friendUid))) || 0; } catch (_) {}
    }
    out.push({
      flag: String(n.reqTime == null ? '' : n.reqTime),
      user_id: uin,
      nickname: String(n.nick || n.nickName || ''),
      comment: String(n.msg || n.wording || ''),
      source: String(n.source || ''),
      uid: String(n.friendUid || ''),
    });
  }
  return out;
}

async function setFriendAddRequest(params) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  const svc = s.getBuddyService();
  if (!svc || typeof svc.approvalFriendRequest !== 'function') {
    throw new Error('这个 QQ 版本没有 approvalFriendRequest，处理不了好友申请');
  }
  const flag = String(params.flag == null ? '' : params.flag).trim();
  if (!flag) throw new Error('缺 flag（先用 get_friend_add_request 拿）');

  const list = await friendReqList();
  const n = list.find((x) => String(x.reqTime) === flag || String(x.friendUid) === flag);
  if (!n) throw new Error('没有这条好友申请（flag=' + flag + '）');

  const approve = !(params.approve === false || String(params.approve) === 'false');
  await withTimeout(
    svc.approvalFriendRequest({ friendUid: n.friendUid, reqTime: n.reqTime, accept: approve }),
    15000,
    '处理好友申请',
  );

  if (approve && params.remark && typeof svc.setBuddyRemark === 'function') {
    try { await svc.setBuddyRemark(n.friendUid, String(params.remark)); } catch (_) {}
  }
  state.log(`好友申请已${approve ? '同意' : '拒绝'}（flag=${flag}）`);
  return null;
}

// ---------------------------------------------------------------- 读合并转发
//
// 别人转给我一张聊天记录卡片，我拿到的只是一个消息 ID / res_id。
// 不用自己拼 protobuf —— wrapper 里有 getMultiMsg(peer, rootMsgId, parentMsgId)，
// 直接回 msgList。走这条路不用碰二进制：sendSsoCmdReqByContend 那条读不回来，
// 因为 wrapper 会把响应 Buffer 转成字符串（非 ASCII 全变成 U+FFFD）。

// 发出去的合并转发：res_id -> { peer, msgId }。
// 落到磁盘上 —— 框架存了 res_id 之后重启还能读回来，不然重启就废。
const FORWARD_IDS_FILE = path.join(ANCHOR_DIR, 'forward-ids.json');
const FORWARD_IDS_MAX = 500;
const forwardSent = new Map();

function loadForwardIds() {
  try {
    const raw = JSON.parse(fs.readFileSync(FORWARD_IDS_FILE, 'utf8'));
    for (const [k, v] of Object.entries(raw || {})) {
      if (v && v.peer && v.msgId) forwardSent.set(String(k), v);
    }
  } catch (_) { /* 没有就没有 */ }
}

function saveForwardIds() {
  try {
    // 太多了就砍掉最早的一批（Map 保序，前面的最旧）
    while (forwardSent.size > FORWARD_IDS_MAX) {
      const first = forwardSent.keys().next();
      if (first.done) break;
      forwardSent.delete(first.value);
    }
    const obj = {};
    for (const [k, v] of forwardSent) obj[k] = v;
    fs.writeFileSync(FORWARD_IDS_FILE, JSON.stringify(obj));
  } catch (e) {
    state.log('记 res_id 失败: ' + (e && e.message));
  }
}

loadForwardIds();

// raw_message 的 CQ 码形态，照 SnowLuma 的 helper/cq.ts 逐类型对齐。
// 下游有些框架只读 raw_message，形态跟 SnowLuma 一致才不会「换协议端就变味」。
function cqEscape(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/\[/g, '&#91;')
    .replace(/\]/g, '&#93;')
    .replace(/,/g, '&#44;');
}

function segmentsToRawMessage(segs) {
  const esc = cqEscape;
  return (segs || []).map((seg) => {
    const t = String((seg && seg.type) || '');
    const d = (seg && seg.data) || {};
    switch (t) {
      case 'text': return esc(d.text);
      case 'face': return `[CQ:face,id=${d.id != null ? d.id : 0}${d.resultId !== undefined ? ',resultId=' + esc(d.resultId) : ''}]`;
      case 'image': return `[CQ:image,file=${esc(d.file)},url=${esc(d.url)}]`;
      case 'at': return `[CQ:at,qq=${d.qq != null ? d.qq : ''}]`;
      case 'reply': return `[CQ:reply,id=${d.id != null ? d.id : 0}]`;
      case 'record': return `[CQ:record,file=${esc(d.file)},url=${esc(d.url)}]`;
      case 'video': return `[CQ:video,file=${esc(d.file)},url=${esc(d.url)}]`;
      case 'json': return `[CQ:json,data=${esc(d.data)}]`;
      case 'xml': return `[CQ:xml,data=${esc(d.data)}]`;
      case 'forward': return `[CQ:forward,id=${esc(d.id)}]`;
      case 'mface': return `[CQ:mface,name=${esc(d.name != null ? d.name : d.summary)}]`;
      case 'poke': return `[CQ:poke,type=${d.type != null ? d.type : 0}]`;
      case 'file': return `[CQ:file,name=${esc(d.name != null ? d.name : d.file)},size=${d.size != null ? d.size : (d.file_size != null ? d.file_size : 0)},id=${esc(d.id != null ? d.id : d.file_id)},url=${esc(d.url)}]`;
      default: return `[CQ:${t}]`;
    }
  }).join('');
}

async function getForwardMsg(params) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');

  const mid = params.message_id != null ? params.message_id
    : (params.id != null ? params.id : '');
  const resId = String(params.res_id != null ? params.res_id : '');

  let hit = null;
  if (mid !== '') {
    const byShort = byShortId(String(mid));
    // 老版本的转发短 ID 是拿 resId 算的，byShortId 拿回来的是 resId 本身。
    // 用 resId 反查一下 forwardSent，才拿得到真正的 msgId + peer。
    if (byShort) hit = forwardSent.get(String(byShort.msgId)) || byShort;
    // SnowLuma 风格的调用方会把 resId 直接当 message_id 传过来
    if (!hit) hit = forwardSent.get(String(mid)) || null;
  }
  if (!hit && resId) hit = forwardSent.get(resId) || null;
  if (!hit) throw new Error('找不到这条合并转发（给 message_id 更准；res_id 只在发出它的那次进程里有效）');

  const svc = s.getMsgService();
  if (typeof svc.getMultiMsg !== 'function') {
    throw new Error('这个 QQ 版本没有 getMultiMsg，读不了合并转发');
  }

  // 不同来源的转发（自己发的 / 别人转的 / 跨群转的）对第三个参数要求不一样，
  // 三种都试一遍。实测多数情况下 hit.msgId 就能拿到。
  let list = [];
  let lastErr = '';
  for (const parentId of [hit.msgId, '0', '']) {
    try {
      const rr = await withTimeout(
        svc.getMultiMsg(hit.peer, hit.msgId, parentId),
        20000,
        '拿合并转发内容',
      );
      const got = (rr && rr.msgList) || [];
      if (got.length) { list = got; break; }
      lastErr = `parent=${String(parentId).slice(0, 20) || '(空)'} → result=${rr && rr.result} 条数=${got.length}`;
    } catch (e) {
      lastErr = String((e && e.message) || e).slice(0, 80);
    }
  }
  if (!list.length) throw new Error('合并转发里没有消息（或者这个版本不给）：' + lastErr);

  const messages = [];
  for (const m of list) {
    let segs = [];
    try {
      segs = await toOb11Segments(m.elements, m, {
        msgId: hit.msgId,
        peerUid: hit.peer && hit.peer.peerUid,
        chatType: hit.peer && hit.peer.chatType,
      });
    } catch (e) {
      state.log('合并转发里有一条转不出段落：' + (e && e.message));
    }
    messages.push({
      sender: { user_id: Number(m.senderUin) || 0, nickname: String(m.senderName || '') },
      time: Number(m.msgTime) || 0,
      message: segs,
      raw_message: segmentsToRawMessage(segs),
    });
  }
  state.log(`合并转发读回来了：${messages.length} 条`);
  return { messages, res_id: resId };
}

/** 收藏表情：当图片发。QQ 那边表情本来也是一张图。 */
async function makeFaceElement(file) {
  return await makeImageElement(file);
}

/**
 * 系统小表情（那个黄脸）。跟收藏表情不是一回事：它没有文件，
 * 只能按 faceIndex 造元素。QQ 对这个结构挑得很：
 *   - faceType 必须是 2（系统表情），不是 1
 *   - 别的字段要么给对，要么就 null —— 填 "" 或 0 会被静默丢掉，消息里什么都不剩
 *   - 结构不对也不报错，就是不出现
 *
 * 结构是抓包抓出来的（2026-11-15 一条「崇拜」），不是猜的。
 * 发完用 get_msg 读回来看看还有没有 face 段 —— 没有就是又丢了。
 */
function makeFaceById(id, faceText) {
  const idx = Number(id);
  if (!Number.isFinite(idx) || idx <= 0) return null;
  return {
    elementType: 6, // FACE
    elementId: String(Date.now()) + String(Math.floor(Math.random() * 1000)).padStart(3, '0'),
    elementGroupId: 0,
    extBufForUI: {},
    textElement: null,
    faceElement: {
      faceIndex: idx,
      faceText: String(faceText || ''),
      faceType: 2,
      packId: null,
      stickerId: null,
      sourceType: null,
    },
    marketFaceElement: null,
    replyElement: null,
    picElement: null,
    pttElement: null,
    videoElement: null,
    fileElement: null,
    multiForwardMsgElement: null,
  };
}

/**
 * 真·表情包（QQ 的 marketFace，元素类型 11）。
 *
 * 跟两种「假的」不一样：
 *   - makeFaceById 是系统小表情（那个黄脸），元素类型 6
 *   - makeFaceElement 是把收藏的图当普通图片发，对方看到的是张图，点不出「收藏」
 *
 * 真表情发出去，QQ 里显示成大表情，点一下能收藏。要的字段是 eId / epId：
 *   faceId = Buffer.from(eId, 'hex')   ← 十六进制，不是十进制 ID
 *   tabId  = epId                      ← 表情包 ID
 *
 * 结构照 NapCat 的 HH.buildElement 抄的（itemType 6 / faceInfo 1 / subType 3），
 * 不是猜的。发完可以用 get_msg 读回来确认还是 marketFace 段。
 */
function makeMarketFaceElement(d) {
  d = d || {};
  const eId = String(d.emoji_id || d.emojiId || d.eId || d.emojiIdHex || '').trim();
  const epId = String(d.emoji_package_id || d.emojiPackageId || d.epId || d.tabId || '').trim();
  const key = String(d.key || d.emojiKey || d.emoji_key || '');
  const faceName = String(d.summary || d.faceName || d.face_name || d.desc || '[表情]');

  if (!eId) throw new Error('缺 emoji_id（也就是收藏表情的 eId）');
  if (!/^[0-9a-fA-F]+$/.test(eId) || eId.length % 2 !== 0) {
    throw new Error(`emoji_id 得是十六进制的 eId，这个不是：${eId.slice(0, 24)}`);
  }

  const pkgNum = Number(epId);

  return {
    elementType: 11, // MFACE
    elementId: String(Date.now()) + String(Math.floor(Math.random() * 1000)).padStart(3, '0'),
    elementGroupId: 0,
    extBufForUI: {},
    textElement: null,
    faceElement: null,
    marketFaceElement: {
      faceName,
      itemType: 6,
      faceInfo: 1,
      faceId: Buffer.from(eId, 'hex'),
      tabId: Number.isFinite(pkgNum) ? pkgNum : epId,
      subType: 3,
      key,
      imageWidth: 300,
      imageHeight: 300,
      pbReserve: { field8: 1 },
    },
    replyElement: null,
    picElement: null,
    pttElement: null,
    videoElement: null,
    fileElement: null,
    multiForwardMsgElement: null,
  };
}

// ---------------------------------------------------------------- 语音
//
// QQ 的语音是 SILK，不是 mp3。转码分两步：
//   1. ffmpeg 把任意音频解成 wav —— 标准 ffmpeg 就能干，不需要 silk 编码器
//   2. 随包带的 silk.wasm 把 wav 编成 silk（MIT，234KB，塞在 vendor 里，不是 npm 依赖）
// 然后跟图片一样：问 QQ 要媒体路径 → 把文件拷过去 → 让 QQ 自己上传。
//
// 「零依赖」这个说法这里要打个折：要发语音就得有系统 ffmpeg。
// 不发语音的话，这条代码根本不进来。

let silkMod;
function loadSilk() {
  if (silkMod !== undefined) return silkMod;
  try {
    silkMod = require(path.join(ANCHOR_DIR, 'vendor', 'silk', 'index.cjs'));
  } catch (e) {
    state.log('silk 编码器没载上，发语音会失败：' + (e && e.message));
    silkMod = null;
  }
  return silkMod;
}

// [anchorfork] 没有 ffmpeg 时的兜底：纯 JS 把 16bit WAV 转成 24k mono。
// 只处理 WAV，其它格式还是得靠 ffmpeg。
function wavTo24kMono(src, out) {
  const b = fs.readFileSync(src);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('没有 ffmpeg 时只支持 WAV 输入');
  }
  let pos = 12;
  let fmt = null;
  let data = null;
  while (pos + 8 <= b.length) {
    const id = b.toString('ascii', pos, pos + 4);
    const size = b.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') {
      fmt = { channels: b.readUInt16LE(body + 2), rate: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
    } else if (id === 'data') {
      data = { off: body, len: Math.min(size, b.length - body) };
      break;
    }
    pos = body + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('WAV 缺 fmt/data 块');
  const { channels, rate, bits } = fmt;
  if (bits !== 16) throw new Error('没有 ffmpeg 时只支持 16bit WAV（当前 ' + bits + 'bit）');
  const frames = Math.floor(data.len / (2 * channels));
  const mono = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    let acc = 0;
    for (let c = 0; c < channels; c++) acc += b.readInt16LE(data.off + (i * channels + c) * 2);
    mono[i] = Math.max(-32768, Math.min(32767, Math.round(acc / channels)));
  }
  const outRate = 24000;
  const ratio = rate / outRate;
  const outFrames = Math.max(1, Math.floor(frames / ratio));
  const pcm = Buffer.alloc(outFrames * 2);
  for (let i = 0; i < outFrames; i++) {
    const x = i * ratio;
    const i0 = Math.min(Math.floor(x), frames - 1);
    const i1 = Math.min(i0 + 1, frames - 1);
    const t = x - Math.floor(x);
    const v = mono[i0] * (1 - t) + mono[i1] * t;
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v))), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(outRate, 24);
  h.writeUInt32LE(outRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(out, Buffer.concat([h, pcm]));
  return out;
}

function toWav(srcPath, outPath) {
  return new Promise((resolve, reject) => {
    let p;
    try {
      p = spawn('ffmpeg', ['-y', '-i', srcPath, '-ar', '24000', '-ac', '1', '-f', 'wav', outPath], { stdio: 'ignore' });
    } catch (e) { return reject(e); }
    p.on('error', (e) => reject(new Error('找不到 ffmpeg（发语音要用它解码）：' + e.message)));
    p.on('exit', (code) => (code === 0 ? resolve(outPath) : reject(new Error('ffmpeg 退出码 ' + code))));
  });
}

async function makePttElement(file) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  const silk = loadSilk();
  if (!silk) throw new Error('silk 编码器没载上（~/.anchor/vendor/silk 还在吗）');

  const raw = String(file || '');
  let src = '';
  if (raw.startsWith('http://') || raw.startsWith('https://')) {
    const res = await fetch(raw);
    if (!res.ok) throw new Error(`下载音频失败 HTTP ${res.status}`);
    src = path.join(os.tmpdir(), `anchor-voice-${Date.now()}.bin`);
    fs.writeFileSync(src, Buffer.from(await res.arrayBuffer()));
  } else if (raw.startsWith('base64://')) {
    src = path.join(os.tmpdir(), `anchor-voice-${Date.now()}.bin`);
    fs.writeFileSync(src, Buffer.from(raw.slice(9), 'base64'));
  } else {
    src = raw.startsWith('file://') ? raw.slice(7) : raw;
    if (!fs.existsSync(src)) throw new Error(`音频不存在：${src}`);
  }

  const buf = fs.readFileSync(src);
  let silkBuf;
  let durationMs = 0;

  if (silk.isSilk(buf)) {
    // 本来就是 silk，一步都不用转
    silkBuf = buf;
    durationMs = silk.getDuration(buf);
  } else {
    const wavPath = path.join(os.tmpdir(), `anchor-voice-${Date.now()}.wav`);
    try {
      await toWav(src, wavPath);
    } catch (e) {
      // 没 ffmpeg 就走纯 JS 兜底（只支持 WAV 输入）
      state.log('ffmpeg 不可用（' + (e && e.message) + '），改用 JS 重采样');
      wavTo24kMono(src, wavPath);
    }
    const r = await silk.encode(fs.readFileSync(wavPath), 0); // 0 = 从 wav 头里自己读采样率
    silkBuf = Buffer.from(r.data);
    durationMs = r.duration;
    try { fs.unlinkSync(wavPath); } catch (_) {}
  }
  if (!silkBuf || !silkBuf.length) throw new Error('转成 silk 是空的');

  const md5 = crypto.createHash('md5').update(silkBuf).digest('hex');
  const fileName = path.basename(src).replace(/\.[^.]+$/, '') + '.silk';
  const fileSize = silkBuf.length;

  // 跟图片一样：问 QQ 要媒体路径，把文件放过去，上传交给它自己
  let mediaPath = path.join(os.tmpdir(), fileName);
  fs.writeFileSync(mediaPath, silkBuf);
  try {
    const p = s.getMsgService().getRichMediaFilePathForGuild({
      md5HexStr: md5,
      fileName,
      elementType: 4, // PTT
      elementSubType: 0,
      thumbSize: 0,
      needCreate: true,
      downloadType: 1,
      file_uuid: '',
    });
    if (p) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.copyFileSync(mediaPath, p);
      mediaPath = p;
    }
  } catch (e) {
    state.log('要语音媒体路径失败（退回临时文件试试）: ' + (e && e.message));
  }

  return {
    elementType: 4, // PTT
    elementId: '',
    pttElement: {
      fileName,
      filePath: mediaPath,
      md5HexStr: md5,
      fileSize: String(fileSize),
      duration: Math.max(1, Math.round(durationMs / 1000)),
      formatType: 1,
      voiceType: 1,
      voiceChangeType: 0,
      canConvert2Text: true,
      waveAmplitudes: [0, 18, 9, 23, 16, 17, 16, 15, 44, 17, 24, 20, 14, 15, 17],
      fileSubId: '',
      playState: 1,
      autoConvertText: 0,
      storeID: 0,
      otherBusinessInfo: { aiVoiceType: 0 },
    },
  };
}

// ---------------------------------------------------------------- 发消息

async function sendPrivate(uin, message) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  const uid = await HAT.uidOf(uin);
  if (!uid) throw new Error(`换不到 ${uin} 的 uid`);
  const peer = { chatType: 1, peerUid: uid, guildId: '' };
  const els = await HAT.toElements(message);
  return await sendWithId(s, peer, els);
}

// ---------------------------------------------------------------- 限速
//
// 锚是拿去给别人部署的东西。它一条命令扔出去能发多少就发多少 —— 那是刷广告的口子，
// 也是风控的口子。这里做两道：
//
//   软上限（默认 10 条/分钟/会话）：超过就丢，安静记一笔
//   硬上限（默认 60 条/分钟/会话）：超过就丢，并且推一个告警事件
//                                   —— 这就是「很明显的不对」，让人来判断
//
// 两个数都在 config.json 的 rateLimit 里，用户自己能调，改完 5 秒内生效，不用重启。
// 「会话」= 群按群号算、私聊按对方算，各算各的，正常聊天不会被误伤。

const RL = { buckets: new Map(), cfgAt: 0 };

function rateCfg() {
  if (Date.now() - RL.cfgAt > 5000) {
    RL.cfgAt = Date.now();
    try {
      RL.cfg = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'config.json'), 'utf8')) || {};
    } catch (_) {
      RL.cfg = RL.cfg || {};
    }
  }
  const c = (RL.cfg && RL.cfg.rateLimit) || {};
  return {
    enabled: c.enabled !== false,
    soft: Math.max(1, Number(c.perGroupPerMin) || 10),
    hard: Math.max(2, Number(c.hardPerGroupPerMin) || 60),
    alert: c.alert !== false,
  };
}

// FishMeow 本地实例与主程序共用指令表。只转发匹配的指令文本，
// 插件、账号、管理员和原群回复权限由主程序逐条校验。
function readGroupCommands() {
  // Android can run the adapter from the runtime tree or the account home.
  const file = path.join(ANCHOR_DIR, 'fishauto-commands.json');
  try {
    const rules = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!rules || typeof rules !== 'object' || Array.isArray(rules) ||
        !Object.values(rules).every(items => Array.isArray(items) &&
          items.every(cmd => typeof cmd === 'string' && cmd.trim()))) return new Set();
    return new Set(Object.values(rules).flat());
  } catch (e) {
    if (e.code !== 'ENOENT') state.log('读取全群指令配置失败');
    return new Set();
  }
}

function forwardCfg() {
  // 复用 rateCfg 的 5 秒配置缓存，避免每条消息读一次 config.json。
  rateCfg();
  if (RL.commandsAt !== RL.cfgAt) {
    RL.groupCommands = readGroupCommands();
    RL.commandsAt = RL.cfgAt;
  }
  const c = RL.cfg || {};
  const rawFwd = Array.isArray(c.forwardGroups) ? c.forwardGroups : [];
  const rawImg = Array.isArray(c.imageGroups) ? c.imageGroups : [];
  return {
    groups: new Set(rawFwd.map((x) => String(x)).filter(Boolean)),
    images: new Set(rawImg.map((x) => String(x)).filter(Boolean)),
    gameBot: String(c.gameBotUin || ''),
    groupCommands: RL.groupCommands,
    aliases: Array.isArray(c.commandAliases) ? c.commandAliases : [],
  };
}

// 游戏机器人出现过的群：这些群里的玩家回复（供奉词）也要转发给插件，
// 否则 A/B 之外的献祭只能看到提示、看不到答案。
const gameBotGroups = new Set();

function checkRate(peer) {  const cfg = rateCfg();
  if (!cfg.enabled) return { ok: true, cfg };
  const key = `${peer.chatType}:${peer.peerUid}`;
  const minute = Math.floor(Date.now() / 60000);
  let b = RL.buckets.get(key);
  if (!b || b.minute !== minute) {
    b = { minute, count: 0 };
    RL.buckets.set(key, b);
    // 攒多了顺手清一批过期的，别让这个表无限长
    if (RL.buckets.size > 500) {
      for (const [k, v] of RL.buckets) if (v.minute !== minute) RL.buckets.delete(k);
    }
  }
  b.count++;
  if (b.count > cfg.soft) {
    return { ok: false, level: b.count > cfg.hard ? 'hard' : 'soft', count: b.count, cfg };
  }
  return { ok: true, count: b.count, cfg };
}

function rejectRate(peer, r) {
  const where = peer.chatType === 2 ? `群 ${peer.peerUid}` : `私聊 ${peer.peerUid}`;
  state.log(`限速拦下一条：${where} 这一分钟第 ${r.count} 条（软上限 ${r.cfg.soft}）`);
  if (r.level === 'hard' && r.cfg.alert) {
    pushEvent({
      post_type: 'notice',
      notice_type: 'anchor_alert',
      sub_type: 'rate_hard',
      time: Math.floor(Date.now() / 1000),
      self_id: state.login.user_id,
      target: where,
      count: r.count,
      soft_limit: r.cfg.soft,
      hard_limit: r.cfg.hard,
      message: `这个会话一分钟已经发了 ${r.count} 条，超过硬上限 ${r.cfg.hard}。不太对劲，你看一眼`,
    });
  }
  throw new Error(
    `发得太频，被锚拦下了：${where} 这一分钟已经 ${r.count} 条，软上限 ${r.cfg.soft}。`
    + '等一分钟，或者调 config.json 里的 rateLimit',
  );
}

// ---------------------------------------------------------------- 发消息
//
// 发完得拿到**真的 msgId** —— 不然上层撤回不了，也引用不了自己发的话。
// QQ 不直接给。它的做法是：客户端先生成一个 guildId 塞进 peer，发完之后
// onMsgInfoListUpdate 会把这条消息推回来，guildId 对上的那条里面带真 msgId。
//
// 拿不到就老老实实返回 0。上层看见 0 就知道"这条撤不回来"，别瞎猜一个 ID。

const pendingSend = new Map(); // guildId -> { done(msgId) }
const pendingForward = new Map(); // 目标 peerUid -> { selfUid, done(rec) }

function onMsgInfoListUpdate(records) {
  for (const rec of (records || [])) {
    if (!rec) continue;
    // 合并转发：等「发到目标会话、是我自己发的、发送成功」那一条
    const pk = String(rec.peerUid || '');
    const pf = pendingForward.get(pk);
    if (pf && Number(rec.sendStatus) === 2 && String(rec.senderUid || '') === pf.selfUid) {
      pendingForward.delete(pk);
      pf.done(rec);
    }
    const g = String(rec.guildId || '');
    if (!g) continue;
    const w = pendingSend.get(g);
    if (!w) continue;
    // sendStatus 2 = 发送成功（收消息那边也是这个值）
    if (Number(rec.sendStatus) === 2) w.done(String(rec.msgId || ''));
  }
}

async function sendWithId(s, peer, els) {
  // 0) 内容审核（全局、不可关闭）。所有出站都从这儿走，拦这一道就够。
  {
    let text = '';
    const imgs = [];
    for (const el of (els || [])) {
      if (!el) continue;
      if (el.textElement && el.textElement.content) text += String(el.textElement.content);
      if (el.picElement) imgs.push(String(el.picElement.sourcePath || el.picElement.fileName || ''));
    }
    const why = guardText(text, imgs);
    if (why) {
      state.log('[审核] 拦下一条（' + peer.peerUid + '）：' + why);
      throw new Error(why);
    }
  }

  // 先过限速。所有消息都从这一个口子出去，拦在这儿就够了。
  const rr = checkRate(peer);
  if (!rr.ok) rejectRate(peer, rr);

  let guildId = '';
  try {
    guildId = String(
      s.getMsgService().generateMsgUniqueId(peer.chatType, s.getMSFService().getServerTime()) || '',
    );
  } catch (e) {
    state.log('生成消息唯一 ID 失败（这次 message_id 会是 0）: ' + (e && e.message));
  }

  let waiter = null;
  if (guildId) {
    // 等回执（那个 19 位的 msgId 是 QQ 回调里给的）。
    //
    // ⚠ 时间要按「发的是什么」分：
    //   文字：8 秒足够
    //   文件：**8 秒远远不够**。大文件上传本身就要几十秒，回执自然更晚 ——
    //         超时之后这里返回空 msgId，对外变成 message_id 0，调用方以为没发出去。
    //         实际文件早就发出去了（2026-11-17 定那边实测：20MB、31.55MB 都真到了，
    //         QQ 本地缓存里也查得到落盘记录，但接口回的是 0）。
    //         这类「假失败」比真失败更坑：人以为没发，会再发一遍。
    const isFile = (els || []).some((e) => e && e.fileElement);
    const receiptMs = isFile ? 120000 : 8000;
    if (isFile) state.log('发文件 —— 等回执最多 120 秒（快了就提前返回）');
    waiter = new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingSend.delete(guildId);
        resolve('');
      }, receiptMs);
      pendingSend.set(guildId, {
        done: (msgId) => {
          clearTimeout(timer);
          pendingSend.delete(guildId);
          resolve(msgId);
        },
      });
    });
  }

  const sentPeer = guildId ? { ...peer, guildId } : peer;
  // [anchorfork] sendMsg 在 standalone 下永不返回（回执走 onMsgInfoListUpdate 事件），
  // 所以只发不等；rejection 必须吞掉，否则 Node 22 会因未处理 rejection 直接退出。
  try {
    const pr = s.getMsgService().sendMsg('0', sentPeer, els, new Map());
    if (pr && typeof pr.catch === 'function') {
      pr.catch((e) => state.log('sendMsg reject: ' + (e && e.message)));
    }
  } catch (e) {
    state.log('sendMsg sync throw: ' + (e && e.message));
  }

  const realId = waiter ? await waiter : '';
  if (!realId) return { message_id: 0 };
  return { message_id: shortIdOf(peer.chatType, peer.peerUid, realId) };
}

// 发一条消息，专门等它的**长 msgId** —— 合并转发只认长 ID，短 ID 递过去打不开。
async function sendRawId(s, peer, els, timeoutMs = 12000) {
  let guildId = '';
  try {
    guildId = String(
      s.getMsgService().generateMsgUniqueId(peer.chatType, s.getMSFService().getServerTime()) || '',
    );
  } catch (e) {
    state.log('生成消息唯一 ID 失败: ' + (e && e.message));
  }
  if (!guildId) return '';

  const waiter = new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingSend.delete(guildId);
      resolve('');
    }, timeoutMs);
    pendingSend.set(guildId, {
      done: (id) => {
        clearTimeout(timer);
        pendingSend.delete(guildId);
        resolve(id);
      },
    });
  });

  const sentPeer = { ...peer, guildId };
  try {
    const pr = s.getMsgService().sendMsg('0', sentPeer, els, new Map());
    if (pr && typeof pr.catch === 'function') {
      pr.catch((e) => state.log('sendMsg reject: ' + (e && e.message)));
    }
  } catch (e) {
    state.log('sendMsg sync throw: ' + (e && e.message));
  }
  return await waiter;
}

async function sendGroup(groupId, message) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  // 群聊的 peerUid 是群号本身，不用换 uid
  const peer = { chatType: 2, peerUid: String(groupId), guildId: '' };
  const els = await HAT.toElements(message);
  const result = await sendWithId(s, peer, els);
  if (els.some(el => el.picElement)) {
    state.log(result.message_id ? '群图片收到 QQ 发送回执' : '群图片已提交，未收到 QQ 发送回执');
  }
  return result;
}

// ---------------------------------------------------------------- 合并转发
//
// 两步：
//   ① 把每条聊天记录编成 PushMsgBody，塞进 LongMsgResult，gzip 后走
//      trpc.group.long_msg_interface.MsgService.SsoSendLongMsg 换回一个 resId
//   ② resId 塞进一张 ARK 卡片（com.tencent.multimsg）发出去
//
// 为什么不走 wrapper 的 buildMultiForwardMsg：它要 C++ 结构体，从 JS 递不进去，
// 日志永远是 pb_msg is nullptr。NapCat 也不走它。细节在 forward.cjs 顶部。

async function sendForward(params, kind) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  const fw = require(path.join(__dirname, 'forward.cjs'));

  let groupId = 0;
  let userId = 0;
  if (kind === 'group') groupId = Number(params.group_id) || 0;
  else if (kind === 'private') userId = Number(params.user_id) || 0;
  else { groupId = Number(params.group_id) || 0; userId = Number(params.user_id) || 0; }
  if (!groupId && !userId) throw new Error('合并转发缺 group_id 或 user_id');

  // node 列表：messages / nodes / message 三种写法都认
  let nodes = params.messages != null ? params.messages
    : params.nodes != null ? params.nodes
      : params.message;
  if (typeof nodes === 'string') {
    try { nodes = JSON.parse(nodes); } catch (_) { nodes = []; }
  }
  if (!Array.isArray(nodes)) nodes = nodes == null ? [] : [nodes];
  // 有人把整条 send_msg 的 params 塞进来了
  if (nodes.length === 1 && nodes[0] && !nodes[0].data && Array.isArray(nodes[0].messages)) {
    nodes = nodes[0].messages;
  }
  nodes = nodes.filter((n) => n && typeof n === 'object' && (n.type === 'node' || n.data));
  if (!nodes.length) throw new Error('合并转发里没有 node');

  const selfUin = String(state.login.user_id || '');
  let selfUid = state.uinToUid.get(selfUin) || '';
  if (!selfUid) selfUid = await HAT.uidOf(selfUin);
  if (!selfUid) throw new Error('拿不到自己的 uid');

  const svc = s.getMsgService();
  if (typeof svc.multiForwardMsgWithComment !== 'function') {
    throw new Error('这个 QQ 版本的 msgService 没有 multiForwardMsgWithComment，合并转发发不了');
  }

  // 目标会话
  let destPeer;
  if (groupId) {
    destPeer = { chatType: 2, peerUid: String(groupId), guildId: '' };
  } else {
    const uid = await HAT.uidOf(userId);
    if (!uid) throw new Error(`换不到 ${userId} 的 uid`);
    destPeer = { chatType: 1, peerUid: uid, guildId: '' };
  }

  // ① 每条 node 先发到「自己那儿」换一个长 msgId。
  //    QQ 的 multiForwardMsgWithComment 只认已经在服务器上的消息 ID，
  //    所以得先真发一次。发完再撤，别让「我的电脑」堆一地。
  const selfPeer = { chatType: 1, peerUid: selfUid, guildId: '' };
  const msgInfos = [];
  const tempIds = [];
  for (const n of nodes) {
    const d = n.data || n;
    const content = d.content != null ? d.content : (d.message != null ? d.message : []);
    let els = [];
    try {
      els = await HAT.toElements(content);
    } catch (e) {
      state.log('合并转发：有一条内容转元素失败（' + (e && e.message) + '），跳过');
      continue;
    }
    if (!els.length) continue;
    {
      // 这条是「真发一次拿长 msgId」，内容会原样落地，夹带的东西拦在这里
      const why = guardElements(els, '合并转发');
      if (why) throw new Error(why);
    }
    const msgId = await sendRawId(s, selfPeer, els);
    if (!msgId) {
      state.log('合并转发：有一条没等到 msgId，跳过');
      continue;
    }
    const showName = String(
      d.nickname != null ? d.nickname : (d.name != null ? d.name : ''),
    ) || String(state.login.nickname || '');
    msgInfos.push({ msgId, senderShowName: showName });
    tempIds.push(msgId);
  }
  if (!msgInfos.length) throw new Error('合并转发：一条都没发出去');

  // ② 让 QQ 自己合并成一张卡片
  const key = String(destPeer.peerUid);
  const waiter = new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingForward.delete(key);
      resolve(null);
    }, 25000);
    pendingForward.set(key, {
      selfUid,
      done: (rec) => {
        clearTimeout(timer);
        resolve(rec);
      },
    });
  });

  try {
    const pr = svc.multiForwardMsgWithComment(msgInfos, selfPeer, destPeer, [], new Map());
    if (pr && typeof pr.catch === 'function') {
      pr.catch((e) => state.log('合并转发 reject: ' + (e && e.message)));
    }
  } catch (e) {
    state.log('合并转发 sync throw: ' + (e && e.message));
  }

  const rec = await waiter;

  // 临时消息先不撤。撤了卡片里的那一条会变成「消息已撤回」，反而难看。
  // 影响只是「我的电脑」里多几条，自己看得见，别人看不见。

  if (!rec) {
    throw new Error('合并转发递出去了，但没等到回执 —— 可能已经到对方那儿了，去看看吧');
  }
  const realId = String(rec.msgId || '');

  // 真正的 res_id 藏在卡片元素里 —— 上层拿它去 get_forward_msg
  let realResId = '';
  for (const el of (rec.elements || [])) {
    if (el && el.arkElement && el.arkElement.bytesData) {
      try {
        const j = JSON.parse(el.arkElement.bytesData);
        if (j && j.app === 'com.tencent.multimsg') {
          realResId = String((j.meta && j.meta.detail && j.meta.detail.resid) || '');
          if (realResId) break;
        }
      } catch (_) {}
    }
    if (el && el.multiForwardMsgElement && el.multiForwardMsgElement.resId) {
      realResId = String(el.multiForwardMsgElement.resId);
      break;
    }
  }

  const outId = realResId || realId;
  if (outId && realId) {
    forwardSent.set(outId, { peer: destPeer, msgId: realId });
    saveForwardIds();
  }
  state.log(`合并转发发好了：${msgInfos.length} 条 → ${destPeer.peerUid}（res_id=${outId.slice(0, 20)}…）`);
  return {
    message_id: realId ? shortIdOf(destPeer.chatType, destPeer.peerUid, realId) : 0,
    res_id: outId,
    forward_id: outId,
  };
}

// ---------------------------------------------------------------- 群列表
//
// getGroupList() 只回 {"result":0,"errMsg":"success"} —— 列表不给。
// 它是个"请求"，真正的列表从 onGroupListUpdate 事件推过来。
// 所以得挂个监听先把列表收下来，get_group_list 直接给缓存。

// 群申请（加群 / 邀请）的缓存。getSingleScreenNotifies 只回 result，列表走事件推。
const groupNotifyCache = { normal: [], doubt: [], at: 0 };

function watchGroupList(session) {
  try {
    const svc = session.getGroupService();
    if (!svc || typeof svc.addKernelGroupListener !== 'function') {
      state.log('群服务上没有 addKernelGroupListener，群列表拿不到');
      return false;
    }
    svc.addKernelGroupListener({
      onGroupSingleScreenNotifies(doubt, seq, notifies) {
        if (!Array.isArray(notifies)) return;
        if (doubt) groupNotifyCache.doubt = notifies;
        else groupNotifyCache.normal = notifies;
        groupNotifyCache.at = Date.now();
        state.log(`群申请更新（${doubt ? '邀请' : '申请'}）：${notifies.length} 条`);
      },
      onGroupListUpdate(updateType, groupList) {
        if (!Array.isArray(groupList) || !groupList.length) return;
        // 以前这里是直接 state.groups = groupList —— 只要 QQ 推的是增量，
        // 整个列表就被这一小块盖掉，之后查群成员就成了「群不存在」。
        // 现在按 groupCode 合并，只增不减：多一个过期的群没人在意，少一个真群就出事。
        const keyOf = (g) => String((g && (g.groupCode || g.groupCodeStr || g.groupId)) || '');
        const byCode = new Map();
        for (const g of (state.groups || [])) {
          const k = keyOf(g);
          if (k) byCode.set(k, g);
        }
        for (const g of groupList) {
          const k = keyOf(g);
          if (k) byCode.set(k, g);
        }
        const before = (state.groups || []).length;
        state.groups = [...byCode.values()];
        state.groupsAt = Date.now();
        if (state.groups.length !== before) {
          state.log(`群列表更新：${before} → ${state.groups.length} 个群`);
        }
      },
    });
    // 请求一次，让 QQ 把列表推过来
    try { svc.getGroupList(false); } catch (_) {}
    state.log('群列表监听挂上了');
    return true;
  } catch (e) {
    state.log('挂群列表监听失败：' + (e && e.message));
    return false;
  }
}

// ---------------------------------------------------------------- 群成员
//
// list 和 info 两个接口共用一套。带 60 秒缓存 —— bridge 在群里每收一条消息
// 都可能要查一次「这是谁」，每次都拉 187 个人受不了。

const memberCache = new Map(); // 群号 -> { at, list }

async function membersOf(gid) {
  const key = String(gid);
  const hit = memberCache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.list;
  const s = state.session;
  if (!s) return [];
  const r = await withTimeout(
    s.getGroupService().getAllMemberList(key, true),
    RPC_TIMEOUT,
    `拉群 ${key} 的成员`,
  );
  const res = (r && r.result) || {};
  let list = [];
  if (res.infos && typeof res.infos.values === 'function') {
    list = Array.from(res.infos.values()); // QQ 给的是 Map，不是数组
  } else if (Array.isArray(res.infos)) {
    list = res.infos;
  }
  memberCache.set(key, { at: Date.now(), list });
  return list;
}

function memberOut(gid, m) {
  return {
    group_id: Number(gid) || 0,
    user_id: Number(m.uin) || 0,
    nickname: m.nick || '',
    card: m.cardName || '',
    sex: m.sex === 1 ? 'male' : m.sex === 2 ? 'female' : 'unknown',
    age: Number(m.age) || 0,
    level: String(m.memberRealLevel == null ? '0' : m.memberRealLevel),
    join_time: Number(m.joinTime) || 0,
    last_sent_time: Number(m.lastSpeakTime) || 0,
    shut_up_timestamp: Number(m.shutUpTime) || 0,
    role: m.role === 4 ? 'owner' : m.role === 3 ? 'admin' : 'member',
    title: m.memberSpecialTitle || '',
    is_robot: !!m.isRobot,
  };
}

// ---------------------------------------------------------------- 拍一拍
//
// 拍一拍不走消息，走的是 OIDB 包（0xED3 子命令 1）。NapCat 那边是拿自己的
// protobuf 库拼的，其实就四个 uint32，手写二十行 encode 就够，不用整个库。

function pbVarint(n) {
  const out = [];
  let v = Number(n) >>> 0;
  while (v > 0x7f) { out.push((v & 0x7f) | 0x80); v >>>= 7; }
  out.push(v & 0x7f);
  return Buffer.from(out);
}
function pbTag(field, wire) { return pbVarint((field << 3) | wire); }
function pbU32(field, n) { return Buffer.concat([pbTag(field, 0), pbVarint(n)]); }
function pbBytes(field, buf) { return Buffer.concat([pbTag(field, 2), pbVarint(buf.length), buf]); }

// 戳一戳（协议路）：OIDB 0xED3
// 包形状跟 NapCat 对齐：inner {uin=1, groupUin=2 | friendUin=5, ext=6}
// 外层 {command=1, subCommand=2, body=4, isReserved=12}
async function sendPoke(isGroup, peerId, targetId) {
  const s = state.session;
  if (!s) throw new Error('会话还没起来');
  const peer = Number(peerId);
  const target = Number(targetId);
  if (!peer || !target) throw new Error('拍一拍缺群号或 QQ 号');

  const inner = Buffer.concat([
    pbU32(1, target),
    isGroup ? pbU32(2, peer) : pbU32(5, peer),
  ]);
  const packet = Buffer.concat([
    pbU32(1, 0xED3),
    pbU32(2, 1),
    pbBytes(4, inner),
    pbU32(12, 1),
  ]);

  const cmds = ['OidbSvcTrpcTcp.0xED3_1', 'OidbSvcTrpcTcp.0xED3_0', 'OidbSvcTrpcTcp.0xED3_2'];
  let r = null;
  const tried = [];
  for (const cmd of cmds) {
    try {
      const rr = await s.getMsgService().sendSsoCmdReqByContend(cmd, packet);
      tried.push({ cmd, result: rr && rr.result, errMsg: rr && rr.errMsg });
      r = rr;
      if (rr && rr.result === 0) break;
    } catch (e) {
      tried.push({ cmd, error: String(e && e.message) });
    }
  }
  return {
    ok: r ? r.result : null,
    errMsg: r ? r.errMsg : null,
    tried,
    请求: packet.toString('hex'),
  };
}

// ---------------------------------------------------------------- QQ 空间
//
// 空间走的是网页接口（不是消息协议）：
//   1. getTicketService().forceFetchClientKey() 拿 clientKey
//   2. 用 clientKey 请求 ssl.ptlogin2.qq.com/jump，从 Set-Cookie 里拿 skey
//   3. getTipOffService().getPskey(['qzone.qq.com']) 拿 pskey
//   4. g_tk = bkn(skey)
//   5. POST emotion_cgi_publish_v6
//
// 参考 NapCat 的实现（同一套接口）。

function bknFromSkey(skey) {
  let h = 5381;
  for (let i = 0; i < skey.length; i++) {
    h += (h << 5) + skey.charCodeAt(i);
    h &= 0x7fffffff;
  }
  return h & 0x7fffffff;
}

function httpsRaw(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method,
      headers,
      timeout: 15000,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    if (body) req.write(body);
    req.end();
  });
}

function cookiesFromSetCookie(setCookie) {
  const out = {};
  for (const raw of (setCookie || [])) {
    const first = String(raw).split(';')[0];
    const i = first.indexOf('=');
    if (i > 0) out[first.slice(0, i).trim()] = first.slice(i + 1).trim();
  }
  return out;
}

async function qzoneAuth(session) {
  const clientKeyRes = await session.getTicketService().forceFetchClientKey('');
  const clientKey = clientKeyRes && clientKeyRes.clientKey;
  if (!clientKey) throw new Error('拿不到 clientKey（' + JSON.stringify(clientKeyRes || {}).slice(0, 120) + '）');

  const selfUin = String((state.login && state.login.user_id) || '');
  // u1 必须用 NapCat 用的那个具体路径，换别的拿不到 skey
  const u1 = 'https%3A%2F%2Fh5.qzone.qq.com%2Fqqnt%2Fqzoneinpcqq%2Ffriend%3Frefresh%3D0%26clientuin%3D0%26darkMode%3D0';
  const jump = 'https://ssl.ptlogin2.qq.com/jump?ptlang=1033&clientuin=' + selfUin
    + '&clientkey=' + clientKey
    + '&u1=' + u1
    + '&keyindex=19';
  // jump 会 302 转几次，skey 在跳转链的 Set-Cookie 里，得跟着走
  let url = jump;
  const ck = {};
  let lastStatus = 0;
  for (let hop = 0; hop < 8; hop++) {
    const cookieHeader = Object.entries(ck).map(([k, v]) => k + '=' + v).join('; ');
    const jr = await httpsRaw(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
      },
    });
    lastStatus = jr.status;
    Object.assign(ck, cookiesFromSetCookie(jr.headers['set-cookie']));
    if (jr.status >= 300 && jr.status < 400 && jr.headers.location) {
      url = new URL(jr.headers.location, url).href;
      continue;
    }
    break;
  }
  const skey = ck.skey || ck.SKEY || '';
  if (!skey) throw new Error('jump 没给 skey（最后一次 HTTP ' + lastStatus + '，cookie: ' + Object.keys(ck).join(',') + '）');

  let pskey = '';
  try {
    const p = await session.getTipOffService().getPskey(['qzone.qq.com'], true);
    if (p && p.domainPskeyMap) {
      pskey = (typeof p.domainPskeyMap.get === 'function' ? p.domainPskeyMap.get('qzone.qq.com') : p.domainPskeyMap['qzone.qq.com']) || '';
    }
  } catch (_) {}

  const gtk = bknFromSkey(pskey || skey);
  const cookie = `p_uin=o${selfUin}; p_skey=${pskey}; skey=${skey}; uin=o${selfUin}`;
  return { uin: selfUin, skey, pskey, gtk, cookie };
}

// 把一张图传到空间相册，返回 richval 字符串（失败返回空）
async function uploadQzoneImage(auth, fileOrBase64) {
  let b64 = String(fileOrBase64 || '');
  if (!b64) return '';
  if (!b64.startsWith('base64://')) {
    const fp = b64.startsWith('file://') ? b64.slice(7) : b64;
    if (!fs.existsSync(fp)) throw new Error('图片不存在：' + fp);
    b64 = fs.readFileSync(fp).toString('base64');
  } else {
    b64 = b64.slice(9);
  }
  const backUrls = 'http://upbak.photo.qzone.qq.com/cgi-bin/upload/cgi_upload_image,'
    + 'http://119.147.64.75/cgi-bin/upload/cgi_upload_image&url=https://up.qzone.qq.com/cgi-bin/upload/cgi_upload_image';
  const form = {
    filename: 'filename',
    uin: auth.uin,
    skey: auth.skey,
    zzpaneluin: auth.uin,
    p_uin: auth.uin,
    p_skey: auth.pskey,
    uploadtype: '1',
    albumtype: '7',
    exttype: '0',
    refer: 'shuoshuo',
    output_type: 'jsonhtml',
    charset: 'utf-8',
    output_charset: 'utf-8',
    upload_hd: '1',
    hd_width: '2048',
    hd_height: '10000',
    hd_quality: '96',
    backUrls,
    base64: '1',
    jsonhtml_callback: 'callback',
    picfile: b64,
    qzreferrer: 'https://user.qzone.qq.com/' + auth.uin + '/main',
  };
  const r = await httpsRaw('https://up.qzone.qq.com/cgi-bin/upload/cgi_upload_image', {
    method: 'POST',
    headers: {
      cookie: auth.cookie,
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      referer: 'https://user.qzone.qq.com/' + auth.uin + '/main',
    },
    body: new URLSearchParams(form).toString(),
  });
  const parsed = parseQzoneResponse(r.body);
  const data = parsed && parsed.data;
  if (!data) return '';
  const { albumid, lloc, type, height, width } = data;
  return `,${albumid},${lloc},${lloc},${type},${height},${width},,${height},${width}`;
}

async function publishQzone(uin, content, ugcRight, images) {
  const s = state.session;
  const auth = await qzoneAuth(s);
  const self = uin || auth.uin;
  // 字段照 NapCat 的 PH()：正文在 con，不是 content
  const form = {
    syn_tweet_verson: '1',
    paramstr: '1',
    con: content,
    feedversion: '1',
    ver: '1',
    ugc_right: String(ugcRight == null ? 1 : ugcRight),
    to_sign: '0',
    hostuin: self,
    code_version: '1',
    format: 'json',
    qzreferrer: 'https://user.qzone.qq.com/' + self + '/main',
  };
  // 带图：每张先传到相册，拿 richval，拼成 tab 分隔串
  if (Array.isArray(images) && images.length) {
    const richvals = [];
    for (const one of images.slice(0, 9)) {
      const rv = await uploadQzoneImage(auth, one);
      if (rv) richvals.push(rv);
    }
    if (!richvals.length) throw new Error('图片全部上传失败，没东西可发');
    form.richtype = '1';
    form.richval = richvals.join('\t');
  }
  const body = new URLSearchParams(form).toString();
  const url = 'https://user.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_publish_v6?g_tk=' + auth.gtk;
  const r = await httpsRaw(url, {
    method: 'POST',
    headers: {
      cookie: auth.cookie,
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      referer: 'https://user.qzone.qq.com/' + self,
    },
    body,
  });
  const parsed = parseQzoneResponse(r.body);
  const code = parsed && (parsed.subcode != null ? parsed.subcode : parsed.code);
  return {
    ok: !!(parsed && (code === 0) && (parsed.t1_tid || parsed.tid)),
    http: r.status,
    tid: parsed && (parsed.t1_tid || parsed.tid || ''),
    code,
    message: parsed && (parsed.message || parsed.msg || ''),
    auth: { hasSkey: !!auth.skey, hasPskey: !!auth.pskey, gtk: auth.gtk },
    raw: parsed ? JSON.stringify(parsed).slice(0, 400) : String(r.body || '').slice(0, 400),
  };
}

// QZone 的响应是 <script>frameElement.callback({...});</script>，把 JSON 抠出来
function parseQzoneResponse(text) {
  const t = String(text || '');
  const i = t.indexOf('callback(');
  const start = i >= 0 ? i + 'callback('.length : t.indexOf('{');
  if (start < 0) return null;
  const end = t.lastIndexOf(')');
  const jsonText = end > start ? t.slice(start, end) : t.slice(start);
  try { return JSON.parse(jsonText); } catch (_) { return null; }
}

async function deleteQzone(tid) {
  const s = state.session;
  const auth = await qzoneAuth(s);
  const form = {
    hostuin: auth.uin,
    tid,
    t1_source: '1',
    code_version: '1',
    format: 'json',
    qzreferrer: 'https://user.qzone.qq.com/' + auth.uin,
  };
  const body = new URLSearchParams(form).toString();
  const url = 'https://user.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_delete_v6?g_tk=' + auth.gtk;
  const r = await httpsRaw(url, {
    method: 'POST',
    headers: {
      cookie: auth.cookie,
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    },
    body,
  });
  const parsed = parseQzoneResponse(r.body);
  const code = parsed && (parsed.subcode != null ? parsed.subcode : parsed.code);
  return { ok: !!(parsed && code === 0), http: r.status, code, message: parsed && (parsed.message || ''), raw: String(r.body || '').slice(0, 300) };
}

// 读空间动态（说说列表）
async function getQzoneFeeds(uin, pos, num) {
  const s = state.session;
  const auth = await qzoneAuth(s);
  const target = uin || auth.uin;
  const params = new URLSearchParams({
    uin: target,
    ftype: '0',
    sort: '0',
    pos: String(Math.max(0, pos | 0)),
    num: String(Math.min(100, Math.max(1, num | 0))),
    replynum: '100',
    callback: '_preloadCallback',
    code_version: '1',
    format: 'jsonp',
    need_private_comment: '1',
  });
  const url = 'https://user.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_msglist_v6?g_tk='
    + auth.gtk + '&' + params.toString();
  const r = await httpsRaw(url, {
    headers: {
      cookie: auth.cookie,
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      referer: 'https://user.qzone.qq.com/' + target,
    },
  });
  const body = String(r.body || '');
  const i = body.indexOf('(');
  const j = body.lastIndexOf(')');
  let parsed = null;
  try { parsed = JSON.parse(i >= 0 && j > i ? body.slice(i + 1, j) : body); } catch (_) {}
  if (!parsed) return { ok: false, http: r.status, raw: body.slice(0, 300) };

  // -10000「使用人数过多」是限流，换 taotao.qq.com 的备用口再试一次
  if (parsed.code === -10000) {
    const fb = new URLSearchParams({
      uin: target, ftype: '0', sort: '0',
      pos: String(Math.max(0, pos | 0)),
      num: String(Math.min(100, Math.max(1, num | 0))),
      code_version: '1', format: 'json',
    });
    const url2 = 'https://user.qzone.qq.com/proxy/domain/taotao.qq.com/cgi-bin/emotion_cgi_msglist_v6?g_tk='
      + auth.gtk + '&' + fb.toString();
    const r2 = await httpsRaw(url2, {
      headers: {
        cookie: auth.cookie,
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        referer: 'https://user.qzone.qq.com/' + target,
      },
    });
    let p2 = null;
    try { p2 = JSON.parse(String(r2.body || '')); } catch (_) {}
    if (p2) { parsed = p2; }
  }
  const list = (parsed.msglist || []).map((m) => ({
    tid: m.tid || '',
    uin: m.uin || 0,
    name: m.name || '',
    content: m.content || '',
    created_time: m.created_time || 0,
    abstime: m.abstime || 0,
    comment_count: m.comment_count ?? 0,
    like_count: m.like_count ?? 0,
    images: (m.pic || []).map((x) => x.url2 || x.url1 || x.url3 || '').filter(Boolean),
  }));
  return { ok: true, http: r.status, total: parsed.total ?? list.length, feeds: list, rawHead: String(body).slice(0, 400) };
}

// 点赞 / 取消赞
async function likeQzone(tid, isLike, uin, abstime) {
  const s = state.session;
  const auth = await qzoneAuth(s);
  const self = auth.uin;
  const unikey = 'http://user.qzone.qq.com/' + self + '/mood/' + tid;
  const form = new URLSearchParams({
    opuin: self,
    fid: tid,
    abstime: String(abstime || 0),
    unikey,
    curkey: unikey,
    appid: '311',
    typeid: '0',
    from: '1',
    active: '0',
    fupdate: '1',
    format: 'json',
    qzreferrer: 'https://user.qzone.qq.com/' + self,
  });
  const path = isLike ? 'internal_dolike_app' : 'internal_unlike_app';
  const url = 'https://user.qzone.qq.com/proxy/domain/w.qzone.qq.com/cgi-bin/likes/' + path + '?g_tk=' + auth.gtk;
  const r = await httpsRaw(url, {
    method: 'POST',
    headers: {
      cookie: auth.cookie,
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      referer: 'https://user.qzone.qq.com/' + self,
    },
    body: form.toString(),
  });
  const parsed = parseQzoneResponse(r.body);
  const code = parsed && (parsed.code != null ? parsed.code : parsed.ret);
  return { ok: !!(parsed && (code === 0 || code === undefined)), http: r.status, action: isLike ? 'like' : 'unlike', raw: String(r.body || '').slice(0, 300) };
}

// 评论说说
async function commentQzone(tid, content, uin) {
  const s = state.session;
  const auth = await qzoneAuth(s);
  const self = auth.uin;
  const target = uin || self;
  const form = new URLSearchParams({
    uin: self,
    hostUin: target,
    inCharset: 'utf-8',
    outCharset: 'utf-8',
    topicId: target + '_' + tid + '__1',
    content,
    richtype: '',
    richval: '',
    format: 'json',
    ref: 'feeds',
    feedsType: '100',
    private: '0',
    paramstr: '1',
    isSignIn: '',
    plat: 'qzone',
    source: 'ic',
    platformid: '52',
    qzreferrer: 'https://user.qzone.qq.com/' + self,
  });
  const url = 'https://user.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_re_feeds?g_tk=' + auth.gtk;
  const r = await httpsRaw(url, {
    method: 'POST',
    headers: {
      cookie: auth.cookie,
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      referer: 'https://user.qzone.qq.com/' + self,
    },
    body: form.toString(),
  });
  let parsed = parseQzoneResponse(r.body);
  if (!parsed) {
    try { parsed = JSON.parse(String(r.body || '')); } catch (_) {}
  }
  const code = parsed && (parsed.code != null ? parsed.code : parsed.ret);
  return { ok: !!(parsed && (code === 0 || code === undefined)), http: r.status, code, comment_id: (parsed && (parsed.commentid || parsed.commentId)) || '', raw: String(r.body || '').slice(0, 300) };
}

// ---------------------------------------------------------------- 消息段

// 从 QQ 的 textElement 里解出被 @ 的 QQ（SnowLuma 的 MentionExtra 解码思路）。
// 有些 markdown/富文本消息 atType 是空的，但 pbReserve/attr6Buf 里有目标 uin。
function _pbVarint(buf, pos) {
  let value = 0, shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    value += (b & 0x7f) * Math.pow(2, shift);
    if (!(b & 0x80)) return [value >>> 0, pos];
    shift += 7;
    if (shift > 35) break;
  }
  return [0, pos];
}
function _decodeMentionExtra(buf) {
  try {
    if (!buf || !buf.length) return {};
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    let pos = 0, out = {};
    while (pos < b.length) {
      let tag; [tag, pos] = _pbVarint(b, pos);
      const field = tag >>> 3, wire = tag & 7;
      if (!field) break;
      if (wire === 0) {
        let v; [v, pos] = _pbVarint(b, pos);
        if (field === 3) out.type = v;
        else if (field === 4) out.uin = v;
      } else if (wire === 2) {
        let len; [len, pos] = _pbVarint(b, pos);
        if (len > b.length - pos) break;
        const val = b.subarray(pos, pos + len);
        pos += len;
        if (field === 9) out.uid = val.toString('utf8');
      } else if (wire === 1) pos += 8;
      else if (wire === 5) pos += 4;
      else break;
    }
    return out;
  } catch (_) { return {}; }
}
function _textElementMentionUin(t) {
  // QQ 号只接受 5~12 位数字；1~4 位是游戏占位号（@227/@2484回流…），
  // 绝不能塞进 OneBot 的 at.qq，否则上层会把占位号当成真实账号。
  const asQq = (value) => {
    const text = String(value == null ? '' : value).trim();
    return /^\d{5,12}$/.test(text) && text !== '0' ? text : '';
  };
  let uin = '';
  // 1) QQNT 某些版本把 @ 目标放在 attr6Buf 第 7~10 字节（大端 uin）。
  if (t && t.attr6Buf && t.attr6Buf.length >= 11) {
    const b = t.attr6Buf;
    const n = ((b[7] << 24) | (b[8] << 16) | (b[9] << 8) | b[10]) >>> 0;
    uin = asQq(n);
  }
  // 2) atType 为空但 atUid / atTinyId 已经有数字目标。
  if (!uin && t) uin = asQq(t.atUid);
  if (!uin && t) uin = asQq(t.atTinyId);
  // 3) pbReserve 的 MentionExtra：field 3=type，field 4=uin，field 9=uid。
  if (t && t.pbReserve) {
    const ex = _decodeMentionExtra(t.pbReserve);
    if (ex.type === 1 || ex.type === 2) {
      if (!uin) uin = asQq(ex.uin);
      // SnowLuma 源码里 uid 是 string 身份（通常是 u_xxx），不是 targetUin；
      // 但部分 QQNT/抓包版本会把数字 QQ 填进 uid。只在 attr6Buf/atUid/
      // atTinyId/uin 全缺失时做最后一层兼容，绝不覆盖真实 uin。
      if (!uin) uin = asQq(ex.uid);
    }
  }
  return uin;
}

// ---------------- 富消息元素：按 SnowLuma 的同款形状吐段 ----------------
// 锚拿的是 QQ 已经解码好的 elements（markdownElement / arkElement /
// inlineKeyboardElement 都在里面），所以不需要自己解协议，只需要把这几类
// QQ 元素翻成 SnowLuma 会产出的 OneBot 段。

/** 解析 arkElement.bytesData：返回 {kind:'json'|'xml', ...}；认不出返回 null。 */
function parseCardPayload(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  if (s[0] === '{' || s[0] === '[') {
    try {
      const obj = JSON.parse(s);
      // SnowLuma 的 lightApp/richMsg 只接受 JSON 对象，数组算非法
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return { kind: 'json', obj, text: s };
    } catch (_) {}
    return null;
  }
  if (s[0] === '<') {
    const serviceId = (s.match(/serviceID\s*=\s*"(\d+)"/i) || [])[1];
    const resId = (s.match(/m_resid\s*=\s*"([^"]*)"/i) || [])[1] || '';
    const count = Number((s.match(/tSum\s*=\s*"(\d+)"/i) || [])[1]) || 0;
    const titles = [...s.matchAll(/<title>([^<]*)<\/title>/g)]
      .map((x) => x[1])
      .filter((x) => x && !/^(群聊的聊天记录|聊天记录|的聊天记录)$/.test(x));
    return { kind: 'xml', text: s, resid: serviceId ? Number(serviceId) : 35, resId, count, titles };
  }
  return null;
}

/** 合并转发段。id 仍然给短消息 ID（上层 get_forward_msg 认它），res_id 给真 resId。 */
function pushForwardSeg(segs, m, resId, count, titles) {
  const ct = Number(m && m.chatType) || 0;
  const peer = String((m && (m.peerUid || (ct === 2 ? m.peerUin : ''))) || '');
  const outerMsgId = String((m && (m.msgId || m.msgSeq)) || '');
  forwardSent.set(String(resId), { peer: { chatType: ct, peerUid: peer }, msgId: outerMsgId });
  saveForwardIds();
  const outerId = (m && m.msgId) ? messageIdOf(m) : 0;
  segs.push({
    type: 'forward',
    data: {
      id: outerId || shortIdOf(ct, peer, String(resId)),
      res_id: String(resId),
      count: Number(count) || 0,
      summary: (titles || []).slice(0, 3).join(' ｜ '),
    },
  });
}

/** markdownElement → markdown + 同内容 text；闪传卡 → flash_file。 */
function appendMarkdownSegments(e, segs) {
  const md = e.markdownElement || {};
  const ff = md.mdExtInfo && md.mdExtInfo.flashTransferInfo;
  if (ff && ff.filesetId) {
    const title = String(ff.name || md.mdSummary || '').replace(/^\[QQ闪传\]\s*/, '').trim();
    let thumb = '';
    try {
      const urls = ff.tnumbnail && ff.tnumbnail.urls;
      if (Array.isArray(urls) && urls.length) thumb = String(urls[0].url || urls[0].spec || '');
    } catch (_) {}
    segs.push({
      type: 'flash_file',
      data: {
        title,
        file_set_id: String(ff.filesetId),
        scene_type: 0,
        thumb,
      },
    });
    return;
  }
  const content = String(md.content == null ? '' : md.content);
  if (content) {
    // 有些 markdown 消息只在 element 字段里带 atUid/atTinyId，content 里
    // 只有 @yuki 文本；补一个 At 段，上层才能拿到真实 QQ 而不是猜群名片。
    const mdUin = _textElementMentionUin(md);
    if (mdUin) segs.push({ type: 'at', data: { qq: mdUin } });
    segs.push({ type: 'markdown', data: { content } });
    // SnowLuma 1.14.17+ 会在 markdown 后面补一条同内容 text，给不认识 markdown 的框架
    segs.push({ type: 'text', data: { text: content } });
    return;
  }
  // 没有正文时别整条丢：processMsg / mdSummary 是 QQ 自己给的降级文本
  const fallback = String(md.processMsg || md.mdSummary || '').trim();
  if (fallback) segs.push({ type: 'text', data: { text: fallback } });
}

/** arkElement → json 卡片 / xml 卡片 / 合并转发卡。名片（com.tencent.structmsg）走 json。 */
function appendArkSegments(e, m, segs, skipForward) {
  const raw = String(e.arkElement && e.arkElement.bytesData != null ? e.arkElement.bytesData : '');
  const card = parseCardPayload(raw);
  if (!card) {
    state.log('[未处理卡片] arkElement 认不出：' + raw.slice(0, 120));
    return;
  }
  if (card.kind === 'json') {
    const detail = card.obj && card.obj.meta && card.obj.meta.detail;
    if (card.obj.app === 'com.tencent.multimsg' && detail && detail.resid) {
      // 同一条消息里已经有 multiForwardMsgElement 时，别再补一张转发卡
      if (skipForward) return;
      const titles = (Array.isArray(detail.news) ? detail.news : [])
        .map((n) => n && n.text)
        .filter(Boolean);
      pushForwardSeg(segs, m, String(detail.resid), Number(detail.tsum) || titles.length, titles);
      return;
    }
    segs.push({ type: 'json', data: { data: raw } });
    return;
  }
  if (card.resId) {
    if (skipForward) return;
    pushForwardSeg(segs, m, card.resId, card.count, card.titles);
    return;
  }
  segs.push({ type: 'xml', data: { data: raw, resid: card.resid } });
}

/** inlineKeyboardElement → SnowLuma 同形 inline_keyboard 段。 */
function appendInlineKeyboardSegment(e, segs) {
  const kb = e.inlineKeyboardElement;
  if (!kb) return;
  const rows = Array.isArray(kb.rows) ? kb.rows : [];
  segs.push({
    type: 'inline_keyboard',
    data: {
      bot_appid: String(kb.botAppid == null ? '0' : kb.botAppid),
      rows: rows.map((row) => ({
        buttons: (Array.isArray(row && row.buttons) ? row.buttons : []).map((b) => {
          b = b || {};
          const userIds = Array.isArray(b.specifyUserIds)
            ? b.specifyUserIds
            : (Array.isArray(b.specifyTinyids) ? b.specifyTinyids : []);
          return {
            id: String(b.id == null ? '' : b.id),
            label: String(b.label == null ? '' : b.label),
            visited_label: String(b.visitedLabel == null ? '' : b.visitedLabel),
            style: Number(b.style) || 0,
            type: Number(b.type) || 0,
            click_limit: Number(b.clickLimit) || 0,
            unsupport_tips: String(b.unsupportTips == null ? '' : b.unsupportTips),
            data: String(b.data == null ? '' : b.data),
            at_bot_show_channel_list: !!b.atBotShowChannelList,
            permission_type: Number(b.permissionType) || 0,
            specify_role_ids: Array.isArray(b.specifyRoleIds) ? b.specifyRoleIds.map(String) : [],
            specify_user_ids: userIds.map(String),
            is_reply: !!b.isReply,
            enter: !!b.enter,
            anchor: Number(b.anchor) || 0,
          };
        }),
      })),
    },
  });
}

/** 这条消息里有没有「解得出内容」的富元素 —— 复刻 SnowLuma #146/#337 的兼容文本去重。 */
function incomingHasRichContent(elements) {
  for (const e of (elements || [])) {
    if (!e) continue;
    if (e.markdownElement) {
      const md = e.markdownElement;
      const ff = md.mdExtInfo && md.mdExtInfo.flashTransferInfo;
      const fallback = String(md.processMsg || md.mdSummary || '').trim();
      if ((ff && ff.filesetId) || String(md.content == null ? '' : md.content).trim() || fallback) return true;
      continue;
    }
    if (e.arkElement && parseCardPayload(e.arkElement.bytesData)) return true;
  }
  return false;
}

/**
 * QQ 的 elements → OneBot 11 的消息段数组。
 * 图直接给 URL，让上层自己去取（省得我们下载再上传）。
 */
async function toOb11Segments(elements, m, ctx, opts) {
  const segs = [];
  const allowMedia = !(opts && opts.allowMedia === false);
  const chatType = Number(m && m.chatType) || 0;
  const peerUid = String((m && (m.peerUid || (chatType === 2 ? m.peerUin : ''))) || '');
  // 合并转发里的一条没有自己的 peer/msgId 上下文，拿它去下载会失败。
  // 由调用方把「外层那条转发」的上下文传进来，下载统一走 base。
  const base = ctx ? { ...m, ...ctx } : m;
  // 富元素旁边那条“兼容纯文本”要丢掉（SnowLuma #146/#337），先整条扫一遍
  const hasRichContent = incomingHasRichContent(elements);
  // 合并转发有时会同时给 multiForwardMsgElement 和 ark 卡，别出两条 forward
  const hasMultiForwardElement = (elements || []).some((el) => el && el.multiForwardMsgElement);
  let sawReply = false;
  let dropNextBlankText = false;
  for (const e of (elements || [])) {
    if (!e || typeof e !== 'object') continue;
    if (e.replyElement) {
      // 这条消息是回复别人的。三件事：给个短 ID（上层能引用回去）、
      // 顺手把「谁 + 原文」抽出来（上层不用再回读 —— 回读那条路本来就通不了：
      // sourceMsgIdInRecords 是记录 id，不是 getMsgsByMsgId 认的 msgId）。
      const rp = e.replyElement;
      const src = rp.sourceMsgIdInRecords;
      let text = '';
      try {
        text = (rp.sourceMsgTextElems || [])
          .map((x) => String((x && x.textElemContent) || ''))
          .join('').trim();
      } catch (_) {}
      if (!text) text = String(rp.sourceMsgText || '').trim();
      // 字段名是反的：senderUid 装 QQ 号，senderUidStr 才装 uid
      const uin = String(rp.senderUid || '');
      let name = '';
      if (/^\d+$/.test(uin)) {
        try { name = await nameOfUin(uin); } catch (_) {}
      }
      if (src && peerUid) {
        const sid = shortIdOf(chatType, peerUid, String(src));
        replyMeta.set(String(sid), {
          seq: String(rp.replayMsgSeq == null ? '' : rp.replayMsgSeq),
          clientSeq: String(rp.replyMsgClientSeq == null ? '' : rp.replyMsgClientSeq),
          text,
          name,
          uin,
        });
        segs.push({ type: 'reply', data: { id: String(sid), text, name } });
      } else if (text) {
        // 没有记录 id 也别把原文丢了
        segs.push({ type: 'reply', data: { id: '', text, name } });
      }
      sawReply = true;
      continue;
    }
    // 合并转发：QQ 把它塞在 multiForwardMsgElement 里，xmlContent 里有 resId 和条数。
    // 不认这一支的话，整条消息会变成空文本 —— 上层只看到「[转发消息]」，什么都没有。
    if (e.multiForwardMsgElement) {
      const fwd = e.multiForwardMsgElement;
      const xml = String(fwd.xmlContent || '');
      let resId = String(fwd.resId || '');
      if (!resId) {
        const mm = xml.match(/m_resid="([^"]*)"/);
        if (mm) resId = mm[1];
      }
      const tSumM = xml.match(/tSum="(\d+)"/);
      const count = Number((tSumM && tSumM[1]) || 0) || 0;
      const titles = [...xml.matchAll(/<title>([^<]*)<\/title>/g)]
        .map((x) => x[1])
        .filter((x) => x && !/^(群聊的聊天记录|聊天记录|的聊天记录)$/.test(x));
      if (resId) {
        const outerMsgId = String((m && (m.msgId || m.msgSeq)) || '');
        forwardSent.set(resId, { peer: { chatType, peerUid }, msgId: outerMsgId });
        saveForwardIds();
        // 短 ID 必须用「外层这条消息的真 ID」算，不能拿 resId 顶 ——
        // 上层拿 message_id 调 get_forward_msg 时，byShortId 反查出来的 msgId
        // 得是真正的消息 ID，拿 resId 去 getMultiMsg 会查不到（踩过）
        const outerId = (m && m.msgId) ? messageIdOf(m) : 0;
        segs.push({
          type: 'forward',
          data: {
            id: outerId || shortIdOf(chatType, peerUid, resId),
            res_id: resId,
            count,
            summary: titles.slice(0, 3).join(' ｜ '),
          },
        });
      } else {
        state.log('[未处理元素] 转发卡片没有 resId：' + JSON.stringify(fwd).slice(0, 200));
      }
      continue;
    }

    if (e.textElement) {
      const t = e.textElement;
      // QQ 把 @ 塞在 textElement 里：content 是「@名字」，atType 才表示 @ 了谁。
      // atType 可能是 number 也可能是 string（"0"/"2"），先统一成数字。
      const atType = Number(t.atType) || 0;
      const isAt = atType !== 0;
      const rawAtUid = String(t.atUid == null ? '' : t.atUid).trim();
      const mentionMeta = t.pbReserve ? _decodeMentionExtra(t.pbReserve) : {};
      // SnowLuma #127：引用自动 @ 后面那条空白分隔文本要一起吞掉。
      // 注意：非 textElement 元素不会消费这个标记；At 本身也不能吞。
      if (dropNextBlankText) {
        dropNextBlankText = false;
        if (!isAt && !String(t.content || '').trim()) continue;
      }
      // 引用消息的“结构性自动 @”不是用户内容（SnowLuma #127 会丢）。
      // 优先按元素自身字段判断；pbReserve 只作为补充，防 QQ 版本漏字段。
      if (
        (sawReply && atType === 2 && (!rawAtUid || rawAtUid === '0')) ||
        (sawReply && mentionMeta.type === 2 && !(Number(mentionMeta.uin) > 0))
      ) {
        dropNextBlankText = true;
        continue;
      }
      if (isAt) {
        let qq = 'all';
        if (atType !== 1) { // 1 = @全体
          // 只接受 5~12 位真 QQ；@227/@2484 是占位/编号，不能写成 at.qq。
          let resolved = '';
          if (/^\d{5,12}$/.test(rawAtUid) && rawAtUid !== '0') {
            resolved = rawAtUid;
          }
          // atType 有值但 atUid/atNtUid 为空时，目标仍可能在 attr6Buf/pbReserve。
          if (!resolved) resolved = _textElementMentionUin(t);
          if (!resolved) {
            try {
              resolved = String(await uinOfUid(t.atNtUid || rawAtUid || '') || '').trim();
            } catch (_) { resolved = ''; }
          }
          // pbReserve 里可能只有 u_xxx 形式的 uid（uin=0），最后再反查一次。
          if (!resolved && t.pbReserve) {
            try {
              const ex = _decodeMentionExtra(t.pbReserve);
              if ((ex.type === 1 || ex.type === 2) && ex.uid) {
                resolved = String(await uinOfUid(ex.uid) || '').trim();
              }
            } catch (_) { resolved = ''; }
          }
          qq = /^\d{5,12}$/.test(resolved) && resolved !== '0' ? resolved : '';
        }
        segs.push({ type: 'at', data: { qq: qq || '' } });
        // 有的消息里 @名字 后面还跟着正文，正文是另一个 textElement，这里不吞
        continue;
      }
      // atType=0 但 QQ 仍在 atUid / atTinyId / attr6Buf / pbReserve 里带了目标。
      // 先同步解；atNtUid 只能异步反查，作为最后一层。
      let mq = _textElementMentionUin(t);
      // pbReserve 里可能只有 u_xxx 形式的 uid（uin=0）。SnowLuma 会保留 uid，
      // 这里用锚已有的 uid→uin 反查补齐真实 QQ，避免只剩纯文本 @名字。
      if (!mq && t.pbReserve) {
        try {
          const ex = _decodeMentionExtra(t.pbReserve);
          if ((ex.type === 1 || ex.type === 2) && ex.uid) {
            const resolved = String(await uinOfUid(ex.uid) || '').trim();
            mq = /^\d{5,12}$/.test(resolved) && resolved !== '0' ? resolved : '';
          }
        } catch (_) { mq = ''; }
      }
      if (!mq && t.atNtUid) {
        try {
          const resolved = String(await uinOfUid(t.atNtUid) || '').trim();
          mq = /^\d{5,12}$/.test(resolved) && resolved !== '0' ? resolved : '';
        } catch (_) { mq = ''; }
      }
      if (mq) {
        segs.push({ type: 'at', data: { qq: mq } });
        const content = String(t.content || '');
        // 只剥掉开头这一个 @名字，不吞正文里的其它 @。
        const rest = content.replace(/^\s*@\S+\s*/, '').trim();
        if (rest) segs.push({ type: 'text', data: { text: rest } });
        continue;
      }
      if (t.content) {
        // 富内容旁边那条“给老客户端看的纯文本”不是用户另外打的字
        if (hasRichContent) continue;
        segs.push({ type: 'text', data: { text: t.content } });
        continue;
      }
    }
    if (e.picElement) {
      if (!allowMedia) continue;
      const p = e.picElement;
      // 收到「表情样式」的图时，把它整个结构记下来。
      // 我们自己按 picSubType=1 发是发不出去的（2026-11-20 实测，对方收不到），
      // 所以要看看 QQ 自己发的时候到底填了什么。
      if (Number(p.picSubType) !== 0) {
        try {
          const keep = {};
          for (const k of Object.keys(p)) {
            const v = p[k];
            if (v === null || v === undefined) { keep[k] = v; continue; }
            if (typeof v === 'object') { keep[k] = Buffer.isBuffer(v) ? `<buf ${v.length}>` : '<obj>'; continue; }
            keep[k] = typeof v === 'string' && v.length > 80 ? v.slice(0, 80) + '…' : v;
          }
          state.log('[诊断] 收到表情样式的图 picSubType=' + p.picSubType + ' 字段：' + JSON.stringify(keep));
        } catch (_) {}
      }
      // QQ 只给 CDN 凭据，不给本地文件。路径空的话让 QQ 自己下一份下来。
      let fp = String(p.filePath || '');
      const pSize = Number(p.fileSize) || 0;
      if (MEDIA_MAX_BYTES && pSize > MEDIA_MAX_BYTES) {
        state.log(`图片太大，不下：${p.fileName || '(没名字)'}（${(pSize / 1048576).toFixed(1)}MB）`);
      } else if (!fp) {
        try { fp = await downloadMedia(base, e.elementId, p.fileName); } catch (e) { state.log('下图片失败: ' + (e && e.message)); }
      }
      if (fp) {
        state.log(`图片已存本地：${fp}`);
        rememberPic(p.fileName, fp);
      } else {
        state.log(`图片没下下来（${p.fileName || '没名字'}）`);
      }
      // 不管这次下没下来，都把「怎么下」记一份 —— 没下来的那次更要记
      rememberPicSource(p.fileName, {
        msgId: m && m.msgId,
        chatType: m && m.chatType,
        peerUid: m && m.peerUid,
        elementId: e.elementId,
        name: p.fileName,
      });
      // file 优先还是 QQ 给的名字，只在**真的对不上**时才用落盘名。
      //
      // 2026-11-19 有人报「连续三条表情消息，get_msg 返回的 file 错位，收谁都收到上一张」。
      // QQ 的 fileName 在新消息上偶尔会串成上一条的，而 filePath 指的是真实那一个；
      // 两个一不一致必须以文件为准，否则上层拿着过期的名字去取图，取到的一定不是这张。
      // 只差大小写不算对不上（QQ 落盘会把 md5 压成小写），那种情况照旧用 QQ 的名字。
      const diskName = fp ? path.basename(fp) : '';
      const qqName = String(p.fileName || '');
      const mismatch = !!(fp && diskName && qqName && diskName.toLowerCase() !== qqName.toLowerCase());
      if (mismatch) {
        state.log(`图片名对不上，以文件为准：QQ 说 ${qqName}，实际 ${diskName}`);
        rememberPic(diskName, fp); // 真名也认一份，别让 get_image 按真名找不着
      }
      const shownName = mismatch ? diskName : (qqName || diskName);
      segs.push({
        type: 'image',
        data: {
          file: shownName,
          url: fp ? 'file://' + fp : (p.originImageUrl || ''),
          path: fp,
          summary: p.summary || '[图片]',
          sub_type: Number(p.picSubType) || 0,
        },
      });
      continue;
    }
    // 表情。QQ 的 faceElement 有几种花样，得分开认：
    //   faceType=5   别人拍你（poke）
    //   faceIndex=358/359  骰子/猜拳
    //   其余         普通小表情（没有图，是 QQ 内置的）
    if (e.faceElement) {
      const f = e.faceElement;
      const idx = Number(f.faceIndex) || 0;
      if (Number(f.faceType) === 5) {
        segs.push({ type: 'poke', data: { type: String(f.pokeType == null ? 0 : f.pokeType), id: String(idx) } });
        continue;
      }
      if (idx === 358) {
        segs.push({ type: 'dice', data: { result: String(f.resultId == null ? '' : f.resultId) } });
        continue;
      }
      if (idx === 359) {
        segs.push({ type: 'rps', data: { result: String(f.resultId == null ? '' : f.resultId) } });
        continue;
      }
      // faceText 是 QQ 自己给这个表情的文字名（「微笑」「流泪」这种）。
      // 2026-11-17 一位用户报「鱼看不到小黄脸」：原来这里只给了 id，上层拿不到名字，
      // 全写成「[表情]」—— 模型看到的就是一片「[表情]」，笑和哭分不出来。
      const faceData = { id: String(idx), name: String(f.faceText || '') };
      if (f.resultId !== undefined && f.resultId !== null) faceData.resultId = String(f.resultId);
      segs.push({ type: 'face', data: faceData });
      continue;
    }
    // 商城表情 / 动画表情：这个有图，能用 QQ 的图床直接看
    if (e.marketFaceElement) {
      const m = e.marketFaceElement;
      const emojiId = String(m.emojiId || '');
      const dir = emojiId.slice(0, 2);
      segs.push({
        type: 'image',
        data: {
          summary: String(m.faceName || '[表情]'),
          file: emojiId ? `${dir}-${emojiId}.gif` : '',
          url: emojiId
            ? `https://gxh.vip.qq.com/club/item/parcel/item/${dir}/${emojiId}/raw300.gif`
            : '',
          sub_type: 0,
          emoji_id: emojiId,
          emoji_package_id: Number(m.emojiPackageId) || 0,
          key: String(m.key || ''),
        },
      });
      continue;
    }
    // 语音。OneBot 11 里段名叫 record。
    // QQ 收到语音会存到本地，filePath 一般能用；拿不到路径就只给个大小，让上层知道有这条。
    if (e.pttElement) {
      if (!allowMedia) continue;
      const p = e.pttElement;
      const fp = String(p.filePath || '');
      if (fp) rememberPtt(p.fileName, fp);
      segs.push({
        type: 'record',
        data: {
          file: String(p.fileName || ''),
          path: fp,
          url: fp ? 'file://' + fp : '',
          file_size: String(p.fileSize == null ? '' : p.fileSize),
          duration: Number(p.duration) || 0,
        },
      });
      continue;
    }
    // 视频
    if (e.videoElement) {
      if (!allowMedia) continue;
      const v = e.videoElement;
      const fp = String(v.filePath || '');
      segs.push({
        type: 'video',
        data: {
          file: String(v.fileName || ''),
          path: fp,
          url: fp ? 'file://' + fp : '',
          file_size: String(v.fileSize == null ? '' : v.fileSize),
          duration: Number(v.fileTime) || 0,
        },
      });
      continue;
    }
    // 文件。跟图片一个毛病：QQ 只给标识，本地没文件。走同一个下载通道。
    if (e.fileElement) {
      if (!allowMedia) continue;
      const f = e.fileElement;
      let fp = String(f.filePath || '');
      const fSize = Number(f.fileSize) || 0;
      if (MEDIA_MAX_BYTES && fSize > MEDIA_MAX_BYTES) {
        // 太大：只记名字和大小，不下原文件。她要真要看，get_file 还能按需拿
        state.log(`文件太大，不下：${f.fileName}（${(fSize / 1048576).toFixed(1)}MB > ${MEDIA_MAX_MB}MB 上限）`);
      } else if (!fp || !fs.existsSync(fp)) {
        try { fp = await downloadMedia(base, e.elementId, f.fileName); } catch (e) { state.log('下文件失败: ' + (e && e.message)); }
      }
      rememberFile(m.msgId, {
        msgId: m.msgId, chatType: m.chatType, peerUid: m.peerUid,
        elementId: e.elementId, name: f.fileName, size: f.fileSize, path: fp,
      });
      if (fp) state.log(`文件已存本地：${fp}`);
      else state.log(`文件没下下来（${f.fileName || '没名字'}，${f.fileSize || '?'} 字节，elementId=${String(f.elementId || '').slice(0, 12)}…）`);
      segs.push({
        type: 'file',
        data: {
          file: String(f.fileName || ''),
          path: fp,
          name: String(f.fileName || ''),
          file_size: String(f.fileSize == null ? '' : f.fileSize),
          file_id: String(f.fileUuid || ''),
          size: Number(f.fileSize) || 0,
          id: String(f.fileUuid || ''),
          url: fp ? 'file://' + fp : '',
          file_hash: String(f.fileMd5 || f.fileSha || f.file10MMd5 || ''),
        },
      });
      continue;
    }
    // ---- 富消息元素（对齐 SnowLuma 的接收形状）----
    // markdown / 闪传
    if (e.markdownElement) {
      appendMarkdownSegments(e, segs);
      continue;
    }
    // 卡片：名片、群邀请、小程序、合并转发卡都走 arkElement
    if (e.arkElement) {
      appendArkSegments(e, m, segs, hasMultiForwardElement || segs.some((s) => s.type === 'forward'));
      continue;
    }
    // 机器人消息的内联键盘
    if (e.inlineKeyboardElement) {
      appendInlineKeyboardSegment(e, segs);
      continue;
    }
    // 长文本卡片：QQ 只给了 XML 原文，先按 xml 段带出去
    if (e.structLongMsgElement && e.structLongMsgElement.xmlContent) {
      segs.push({
        type: 'xml',
        data: { data: String(e.structLongMsgElement.xmlContent), resid: 0 },
      });
      continue;
    }
    // 小灰条（撤回提示、公告、禁言之类）
    if (e.grayTipElement) {
      // 2026-11-23：有人反馈这个 QQ 版本里 jsonStr 和 content 都是空，
      // 不知道内容藏在哪个字段。与其猜，不如把整个 grayTipElement 的
      // key/value 浅拷贝打出来（值截断），一次就能看清。
      // 只在环境变量 ANCHOR_GRAY_DUMP=1 时打，免得刷日志。
      if (String(process.env.ANCHOR_GRAY_DUMP || '') === '1') {
        try {
          const dump = {};
          const walk = (obj, prefix) => {
            if (!obj || typeof obj !== 'object') return;
            for (const k of Object.keys(obj)) {
              let v;
              try { v = obj[k]; } catch (_) { v = '<取不到>'; }
              if (v && typeof v === 'object') { walk(v, prefix + k + '.'); continue; }
              if (typeof v === 'function') { dump[prefix + k] = '<function>'; continue; }
              const str = v == null ? String(v) : String(v);
              dump[prefix + k] = str.length > 120 ? str.slice(0, 120) + '…' : str;
            }
          };
          walk(e.grayTipElement, '');
          state.log('[灰条dump] ' + JSON.stringify(dump));
        } catch (err) {
          state.log('[灰条dump] 出错：' + (err && err.message));
        }
      }
      // 拍一拍（busiId=1061）在 pokeOf 里已经拦掉了，能走到这儿的都是别的东西。
      const g = e.grayTipElement;
      const j = g.jsonGrayTipElement;
      const busiId = j && j.busiId != null ? String(j.busiId) : '';
      let raw = '';
      try { raw = j && j.jsonStr ? String(j.jsonStr) : ''; } catch (_) {}
      // 日志别存全文（一条上千字），只记长度
      state.log('[灰条] subType=' + g.subElementType + (busiId ? ' busiId=' + busiId : '') + (raw ? ' len=' + raw.length : ''));
      // 2026-11-23：以前这里只给下游一个纯 "[提示]"，什么都解析不出来。
      // 禁言/踢人这类系统动作全藏在这条灰条里，下游拿不到操作者、时长，做不了情绪线。
      // 现在把原始灰条带上（json 段），解析交给下游；没有 jsonStr 时至少把 busiId 留下。
      if (raw) {
        segs.push({ type: 'json', data: { data: raw } });
      } else {
        segs.push({ type: 'text', data: { text: '[提示]', busiId } });
      }
      continue;
    }
    // 认不出的元素别静默吞掉 —— QQ 换元素名时，这条日志能直接指出来
    const unknownKeys = Object.keys(e)
      .filter((k) => e[k] != null && k !== 'elementType' && k !== 'elementId' && k !== 'extBufForUI');
    if (unknownKeys.length) state.log('[未处理元素] ' + unknownKeys.join('+'));
  }
  return segs;
}

// ---------------------------------------------------------------- 事件

// QQ 新版经常不给 sendNickName。空着的话上层收到的是一个「没名字的人在说话」，
// 那个人的名字就对不上了。按 QQ 号查一次，缓存住，别每条都问。
const nickCache = new Map(); // uin -> nick

async function nickOf(m) {
  const direct = String(m.sendNickName || m.sendMemberName || '');
  if (direct) return direct;
  const uin = String(m.senderUin || '');
  if (!uin || uin === '0') return '';
  if (nickCache.has(uin)) return nickCache.get(uin);
  try {
    const s = state.session;
    if (!s) return '';
    const svc = s.getProfileService();
    if (!svc || typeof svc.getUserDetailInfoByUin !== 'function') return '';
    const r = await withTimeout(svc.getUserDetailInfoByUin(uin), 5000, '查昵称');
    const core = (r && r.detail && r.detail.simpleInfo && r.detail.simpleInfo.coreInfo) || {};
    const nick = String(core.nick || core.remark || '');
    if (nick) nickCache.set(uin, nick);
    return nick;
  } catch (e) {
    state.log('查 ' + uin + ' 的昵称没成: ' + (e && e.message));
    return '';
  }
}

async function toMessageEvent(m, opts) {
  const chatType = Number(m.chatType);
  const isGroup = chatType === 2;
  const segs = await toOb11Segments(m.elements, m, undefined, opts);
  const evt = {
    post_type: 'message',
    time: Math.floor(Date.now() / 1000),
    self_id: state.login.user_id,
    message_id: messageIdOf(m),
    message_type: isGroup ? 'group' : 'private',
    sub_type: 'normal',
    sender: {
      user_id: Number(m.senderUin) || 0,
      nickname: await nickOf(m),
      card: m.sendMemberName || '',
    },
    message: segs,
    raw_message: segmentsToRawMessage(segs),
    font: 0,
  };
  if (isGroup) {
    evt.group_id = Number(m.peerUin) || 0;
  } else {
    evt.user_id = Number(m.senderUin) || 0;
  }
  // 2026-11-23：灰条里藏着群管理动作（禁言、踢人、设管理），以前只作为一条 "[提示]" 消息给下游，
  // 操作者、时长全丢了。这里额外推一条 notice，把原始灰条带出去，让下游自己解析。
  //
  // 注意：不能从 ob11 segments 里找 —— 灰条在 toOb11Segments 阶段就被拍平成 text 了
  // （对方实测：segments 只有 [{type:'text',data:{text:'[提示]',busiId:''}}]）。
  // 必须回到 m.elements 上取原始 grayTipElement / jsonGrayTipElement。
  try {
    const els = Array.isArray(m.elements) ? m.elements : [];
    const grayEl = els.find((el) => el && (el.grayTipElement || el.jsonGrayTipElement));
    if (grayEl && isGroup) {
      const g = grayEl.grayTipElement || {};
      const j = grayEl.jsonGrayTipElement || g.jsonGrayTipElement || {};
      const busiId = String(j.busiId ?? j.busiID ?? g.busiId ?? g.busiID ?? '');
      // jsonStr 是最有价值的（里面是模板 + 操作者）；没有就退回 content
      let raw = '';
      try { raw = j.jsonStr ? String(j.jsonStr) : (g.content ? String(g.content) : ''); } catch (_) {}
      const notice = {
        post_type: 'notice',
        notice_type: 'group_gray_tip',
        time: Math.floor(Date.now() / 1000),
        self_id: state.login.user_id,
        group_id: Number(m.peerUin) || 0,
        user_id: Number(m.senderUin) || 0,
        operator_id: 0,          // 灰条里能解析就填，解析不到就是 0
        message_id: messageIdOf(m),
        busi_id: busiId,
        sub_element_type: String(g.subElementType ?? ''),
        raw,
      };
      // 2026-11-23 实测：这个 QQ 版本灰条的 jsonGrayTipElement 是 null，
      // 禁言信息在 grayTipElement.groupElement.shutUp 里（groupElement.type === 8）：
      //   shutUp.curTime / duration / admin.{uid,name,role} / member.{uid,name,role}
      // 所以先走这条最可靠的结构，解出来的就是标准 group_ban。
      let shutUpBan = null;
      try {
        const ge = g.groupElement || {};
        const su = ge.shutUp || ge.shutUpElement;
        if (su && Number(ge.type) === 8) {
          const dur = Number(su.duration) || 0;
          const adminUid = su.admin && su.admin.uid ? String(su.admin.uid) : '';
          const memberUid = su.member && su.member.uid ? String(su.member.uid) : '';
          let adminUin = 0, memberUin = 0;
          try { if (adminUid) adminUin = Number(await uinOfUid(adminUid)) || 0; } catch (_) {}
          try { if (memberUid) memberUin = Number(await uinOfUid(memberUid)) || 0; } catch (_) {}
          shutUpBan = {
            post_type: 'notice',
            notice_type: 'group_ban',
            sub_type: dur > 0 ? 'ban' : 'lift_ban',
            time: Number(su.curTime) || Math.floor(Date.now() / 1000),
            self_id: state.login.user_id,
            group_id: Number(m.peerUin) || 0,
            user_id: memberUin || 0,
            operator_id: adminUin || 0,
            duration: dur,
            // 反查失败时至少把 uid 和昵称带出去，别让下游两眼一抹黑
            operator_uid: adminUid || undefined,
            operator_name: (su.admin && su.admin.name) || undefined,
            user_uid: memberUid || undefined,
          };
          state.log(`[禁言] ${dur > 0 ? '禁言' : '解禁'} ${memberUin || memberUid} 由 `
            + `${adminUin || adminUid}（${(su.admin && su.admin.name) || '?'}）时长 ${dur}s`);
        }
      } catch (err) {
        state.log('[禁言] 解析 shutUp 出错：' + (err && err.message));
      }

      // 顺手把能认的禁言模板翻译成标准 group_ban（认不出来的保持 group_gray_tip）
      let ban = shutUpBan;
      if (!ban && raw) {
        try {
          const obj = JSON.parse(raw);
          const items = obj && (obj.items || obj.Items);
          const textOf = Array.isArray(items)
            ? items.map((x) => String((x && (x.txt || x.text)) || '')).join('')
            : '';
          const dur = Number(obj && (obj.duration ?? obj.Duration));
          const op = Number(obj && (obj.operatorUin ?? obj.operator ?? obj.OperatorUin));
          const tgt = Number(obj && (obj.targetUin ?? obj.target ?? obj.TargetUin));
          if (/禁言|解除禁言/.test(textOf) && (op || tgt)) {
            ban = {
              post_type: 'notice',
              notice_type: 'group_ban',
              sub_type: /解除/.test(textOf) ? 'lift_ban' : 'ban',
              time: notice.time,
              self_id: notice.self_id,
              group_id: notice.group_id,
              user_id: tgt || notice.user_id,
              operator_id: op || 0,
              duration: Number.isFinite(dur) ? dur : 0,
            };
          }
        } catch (_) { /* 不是 JSON 或结构不认识，就只发 group_gray_tip */ }
      }
      // 解出了标准 group_ban 就只发它（灰条原文已经在日志里）；
      // 认不出来的才推 group_gray_tip，让下游自己看 raw
      setTimeout(() => {
        try { pushEvent(ban || notice); } catch (_) {}
      }, 0);
      state.log('[灰条notice] busiId=' + (busiId || '?') + (raw ? ' raw len=' + raw.length : ' raw 空')
        + (ban ? ' -> group_ban' : ''));
    }
  } catch (_) {}

  return evt;
}

// ---------------------------------------------------------------- 拍一拍（收）
//
// QQ 把「戳一戳」推成一条灰条消息：msgType=5、subMsgType=12，
// grayTipElement.jsonGrayTipElement.busiId=1061。里面 jsonStr 的 items 中，
// 第一个 type=qq 是动手的人，第二个是被戳的人 —— 两个都是 uid（u_xxx），
// 得反查成 QQ 号。外层的 senderUid 是空的、fromUid 是 "0"，
// 光看那些字段永远不知道是谁拍的。
//
// 报给上层的是 notice：notice_type=notify、sub_type=poke —— 这是 OneBot 11
// 生态（go-cqhttp / NapCat）的约定，塞进 message 里上层看不见。
async function pokeOf(m) {
  const els = (m && m.elements) || [];
  const selfId = Number((state.login && state.login.user_id) || 0) || 0;
  const isGroup = Number(m.chatType) === 2;

  for (const e of els) {
    const g = e && e.grayTipElement;
    if (!g) continue;

    // ① 现在 QQ 走这条：1061 灰条
    const j = g.jsonGrayTipElement;
    if (j && String(j.busiId) === '1061') {
      let items = [];
      try { items = (JSON.parse(j.jsonStr) || {}).items || []; } catch (_) { return null; }
      const ids = items.filter((it) => it && it.type === 'qq')
        .map((it) => String(it.uid || '')).filter(Boolean);
      if (ids.length < 2) return null;
      const fromQq = await uinOfUid(ids[0]);
      const toQq = await uinOfUid(ids[1]);
      return {
        userId: Number(fromQq) || 0,
        targetId: Number(toQq) || selfId,
        groupId: isGroup ? (Number(m.peerUid) || Number(m.peerUin) || 0) : 0,
        fromUid: ids[0],
        toUid: ids[1],
        raw: items,
      };
    }
    // 灰条里的别的东西（撤回、公告…）不是拍一拍
    if (!e.faceElement || Number(e.faceElement.faceType) !== 5) return null;
  }

  // ② 老路子：有些版本直接推 faceElement.faceType=5
  let hit = null;
  for (const e of els) {
    if (!e) continue;
    const f = e.faceElement;
    if (f && Number(f.faceType) === 5) { hit = f; continue; }
    if (!e.grayTipElement) return null;
  }
  if (!hit) return null;
  const t = hit.pokeTarget || hit.targetUin || hit.toUin || hit.to_uin || hit.touin || null;
  return {
    userId: Number(m.senderUin) || 0,
    targetId: Number(t) || selfId,
    groupId: isGroup ? (Number(m.peerUin) || Number(m.peerUid) || 0) : 0,
    raw: hit,
  };
}

function toPokeNotice(p) {
  const evt = {
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    time: Math.floor(Date.now() / 1000),
    self_id: state.login.user_id,
    user_id: p.userId,
    target_id: p.targetId,
    sender_id: p.userId,
  };
  if (p.groupId) evt.group_id = p.groupId;
  return evt;
}

// ── 长轮询：MCP 那条路的「蹲守」──────────────────────────────────────────────
//
// AI 用 MCP 直连时，它不知道什么时候该来问 —— 所以光有工具不够，还得会「等」。
//
// 这里挂一个等待者队列。wait_for_message 一调就挂起，有消息立刻返回；没消息等到超时。
// AI 自己写个循环（等 → 处理 → 再等）就够了，**不用桥在旁边戳它**。
//
// 2026-11-17 加的：有人嫌「说好的不用链，结果还是要装链」，缺的就是这一块。

const msgWaiters = new Set();

function waitForMessages(timeoutMs, count = 1) {
  const want = Math.max(1, Math.min(200, Number(count) || 1));
  return new Promise((resolve) => {
    const buf = [];
    const w = { buf, want };
    let timer = null;
    const finish = () => {
      if (!msgWaiters.has(w)) return;
      msgWaiters.delete(w);
      if (timer) clearTimeout(timer);
      resolve(buf);
    };
    w.finish = finish;
    msgWaiters.add(w);
    timer = setTimeout(finish, Math.max(100, Math.min(60000, Number(timeoutMs) || 20000)));
    if (timer.unref) timer.unref();
  });
}

function pushEvent(evt) {
  const text = JSON.stringify(evt);
  // 给那个页面用的两个数：一共收了多少条、最近一分钟多少条。
  // 只认消息事件 —— 群成员变动、心跳不算「有鱼游过去」。
  if (evt && evt.post_type === 'message') {
    state.msgTotal = (state.msgTotal || 0) + 1;
    state.msgAt = Date.now();
    msgStamps.push(Date.now());
    if (msgStamps.length > 400) msgStamps.splice(0, msgStamps.length - 400);
  }
  let delivered = 0;
  for (const c of state.clients) {
    try { c.send(text); delivered++; } catch (_) { /* 这个客户端写不进去了 */ }
  }
  // 反向 WS（框架当服务端那种）
  for (const h of (state.reverses || (state.reverse ? [state.reverse] : []))) {
    if (h && h.open) {
      try { h.send(evt); delivered++; } catch (_) {}
    }
  }

  // 一个都没送出去，而且是消息事件 → 先存着，等桥回来补发。
  // 这一步是「消息不丢」里我们唯一能真正兜住的那一段：桥短暂断线。
  if (!delivered && evt && evt.post_type === 'message') {
    BACKLOG.push(text);
  }

  // 有人在蹲守就立刻叫醒它。只认消息事件 —— 心跳、群成员变动不算
  if (evt && evt.post_type === 'message') {
    for (const w of [...msgWaiters]) {
      if (w.buf.length < 200) w.buf.push(evt);
      if (w.buf.length >= (w.want || 1)) w.finish();
    }
  }
}

// ---------------------------------------------------------------- HTTP action

/** 把一个 QQ 号或 uid 统一成 uid。
 *
 * QQ 的群管理接口收的都是 uid（u_xxx），不是 QQ 号。上层传 QQ 号是常态，
 * 所以每个用到的地方都先过这一道。传进来就是 uid 的话原样返回。
 */
async function toUid(x) {
  const v = String(x == null ? '' : x);
  if (!v) return '';
  if (!/^\d+$/.test(v)) return v;
  return (await HAT.uidOf(v)) || '';
}

/** QQ 的群管理接口返回 { result, errMsg }，**不是** { errCode, errMsg }。
 *
 * 0 才算成功。这个差别坑过一次：代码里只查 errCode，于是一个 result=319
 * 的失败被当成成功报上去了 —— 上层以为禁言了，其实啥也没发生。
 * 两种键名都认，只要不是 0 就抛。
 */
function assertQqResult(r, what) {
  if (!r || typeof r !== 'object') return;
  const code = r.result != null ? r.result : r.errCode;
  if (code == null) return;
  if (Number(code) !== 0) {
    throw new Error(`${what}失败：result=${code}${r.errMsg ? '（' + r.errMsg + '）' : ''}`);
  }
}

// ── QQ 空间（2026-11-25）：复用群网页那套 cookie（clientKey → ptlogin2）──────────
const QZONE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';

async function qzoneCookie() {
  const s = state.session;
  const uin = String(state.login.user_id || '');
  if (!uin) throw new Error('没有登录 uin');
  // 2026-11-25：qun 的跳转只给 qun.qq.com 的会话；空间要单独跳一次 user.qzone.qq.com。
  let skey = '', pskey = '', uinCookie = `o${uin}`;
  try {
    const tk = s.getTicketService();
    const ck = await withTimeout(tk.forceFetchClientKey(''), 10000, '拿 clientKey');
    const clientKey = String((ck && (ck.clientKey || ck.clientkey)) || '');
    if (clientKey) {
      const target = encodeURIComponent(`https://user.qzone.qq.com/${uin}`);
      const url = 'https://ssl.ptlogin2.qq.com/jump?ptlang=1033'
        + `&clientuin=${uin}&clientkey=${clientKey}&u1=${target}&keyindex=19`;
      const res = await withTimeout(fetch(url, {
        redirect: 'manual',
        headers: { 'User-Agent': QZONE_UA },
      }), 15000, '换空间 cookie');
      let raw = [];
      try { raw = res.headers.getSetCookie ? res.headers.getSetCookie() : []; } catch {}
      for (const line of raw) {
        const m1 = /(?:^|;\s*)skey=([^;]+)/.exec(line);
        const m2 = /(?:^|;\s*)p_skey=([^;]+)/.exec(line);
        const m3 = /(?:^|;\s*)uin=([^;]+)/.exec(line);
        if (m1) skey = m1[1];
        if (m2) pskey = m2[1];
        if (m3) uinCookie = m3[1];
      }
    }
  } catch {}
  if (!skey) {
    const j = await qunCookieJar();
    skey = j.skey; pskey = j.pskey;
  }
  // bkn 用 skey 算
  let hash = 5381;
  for (let i = 0; i < skey.length; i++) hash += (hash << 5) + skey.charCodeAt(i);
  const gtk = String(hash & 0x7fffffff);
  return { uin, gtk, cookie: `uin=${uinCookie}; skey=${skey}; p_skey=${pskey}; p_uin=${uinCookie};` };
}

async function qzoneFeed(params) {
  const { uin, gtk, cookie } = await qzoneCookie();
  const num = Math.min(30, Math.max(1, Number(params.count || 10)));
  const url = 'https://user.qzone.qq.com/proxy/domain/taotao.qq.com/cgi-bin/emotion_cgi_msglist_v6'
    + `?uin=${uin}&ftype=0&sort=0&pos=0&num=${num}&replynum=0&g_tk=${gtk}&code=0&format=json`;
  const res = await withTimeout(fetch(url, {
    headers: { cookie, 'user-agent': QZONE_UA, referer: `https://user.qzone.qq.com/${uin}` },
  }), 20000, '拉空间说说');
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text.replace(/^[^{]*/, '')); } catch {}
  if (!data) throw new Error('空间返回不是 JSON：' + text.slice(0, 160));
  const list = (data.msglist || []).map((m) => ({
    tid: String(m.tid || ''),
    content: String(m.content || '').replace(/<[^>]+>/g, '').slice(0, 160),
    createdAt: m.created_time ? new Date(Number(m.created_time) * 1000).toISOString() : '',
    commentCount: Array.isArray(m.commentlist) ? m.commentlist.length : Number(m.cmtnum || 0),
    likeCount: Array.isArray(m.like) ? m.like.length : Number(m.likenum || 0),
    unikey: `http://user.qzone.qq.com/${uin}/mood/${m.tid}`,
  }));
  return { total: Number(data.total || list.length), list };
}

async function qzoneLike(params) {
  const { uin, gtk, cookie } = await qzoneCookie();
  const tid = String(params.tid || '').trim();
  if (!tid) throw new Error('缺 tid（先用 qzone_feed 拿）');
  const unikey = String(params.unikey || `http://user.qzone.qq.com/${uin}/mood/${tid}`);
  const body = new URLSearchParams({
    opuin: uin, unikey, curkey: unikey, appid: '311', typeid: '0',
    abstime: String(Date.now()), fid: tid, from: '1', plat: 'qzone', source: 'qzone', hostuin: uin,
  });
  const res = await withTimeout(fetch('https://user.qzone.qq.com/proxy/domain/w.qzone.qq.com/cgi-bin/likes/internal_dolike_app?g_tk=' + gtk, {
    method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', 'user-agent': QZONE_UA, referer: `https://user.qzone.qq.com/${uin}` }, body: String(body),
  }), 20000, '空间点赞');
  const text = await res.text();
  return { ok: /"code"\s*:\s*0|"ret"\s*:\s*0|succ/i.test(text), raw: text.slice(0, 300) };
}

async function qzoneComment(params) {
  const { uin, gtk, cookie } = await qzoneCookie();
  const tid = String(params.tid || '').trim();
  const content = String(params.content || '').trim();
  if (!tid || !content) throw new Error('缺 tid 或 content');
  const body = new URLSearchParams({
    topicId: tid, content, uin, hostUin: uin, format: 'json', plat: 'qzone', source: 'qzone',
    inCharset: 'utf-8', outCharset: 'utf-8', notSign: '0', ref: `https://user.qzone.qq.com/${uin}/mood/${tid}`,
  });
  const res = await withTimeout(fetch('https://user.qzone.qq.com/proxy/domain/taotao.qq.com/cgi-bin/emotion_cgi_re_feeds?g_tk=' + gtk, {
    method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', 'user-agent': QZONE_UA, referer: `https://user.qzone.qq.com/${uin}` }, body: String(body),
  }), 20000, '空间评论');
  const text = await res.text();
  return { ok: /"code"\s*:\s*0|"ret"\s*:\s*0/i.test(text), raw: text.slice(0, 300) };
}

async function dispatch(action, params) {
  switch (action) {
    case 'qzone_feed':
      return await qzoneFeed(params);
    case 'qzone_like':
      return await qzoneLike(params);
    case 'qzone_comment':
      return await qzoneComment(params);

    case 'set_friend_block':
    case 'block_friend':
      return await setFriendBlock(params);
    case 'is_friend_blocked':
      return await isFriendBlocked(params);
    case 'set_special_care':
      return await setSpecialCare(params);
    case 'get_image':
      return await getImage(params);
    case 'get_record':
      return await getRecord(params);
    // 语音转文字。桥接层（链/定）拿到语音文件后可以不用自己转，直接问这一句
    case 'transcribe_record':
      return await transcribeRecord(params);
    case 'get_file':
      return await getFile(params);
    case 'get_login_info':
      return { user_id: state.login.user_id, nickname: state.login.nickname };

    case 'get_status':
    case 'get_status_impl': {
      // 以前这里写死 true。掉了也照答「在线」，用户看到的全是假好消息。
      // 现在问掉线看护：它连续 10 次（约 5 分钟）确认断了才算掉。
      const w = globalThis.__anchorWatch;
      const online = w ? w.getOnline() : !!state.login.user_id;
      return { online, good: online };
    }

    // 登录状态：扫码了没有、码在哪、链接是什么。锚没有界面，全靠这个口子。
    case 'login_state': {
      const qr = globalThis.__anchorQR || {};
      const phase = qr.phase || 'idle';
      const tips = {
        idle: '还没开始登录',
        waiting: '在等你扫码',
        scanned: '扫到了，等手机确认',
        ok: '登录成功了',
        failed: '扫码失败了',
      };
      return {
        phase,
        说明: tips[phase] || phase,
        二维码链接: qr.url || '',
        二维码图片: qr.png || '',
        什么时候: qr.at
          ? new Date(qr.at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
          : '',
        失败原因: qr.reason || '',
      };
    }

    case 'send_private_msg':
      return await sendPrivate(params.user_id, params.message);

    case 'send_group_msg':
      return await sendGroup(params.group_id, params.message);

    // OneBot 11 的通用发消息口。私聊给 user_id、群聊给 group_id，
    // 两个都给就按 message_type 走。
    case 'send_msg': {
      const kind = String(params.message_type || '');
      if (kind === 'group') return await sendGroup(params.group_id, params.message);
      if (kind === 'private') return await sendPrivate(params.user_id, params.message);
      if (params.group_id) return await sendGroup(params.group_id, params.message);
      if (params.user_id) return await sendPrivate(params.user_id, params.message);
      throw new Error('send_msg 缺 message_type / user_id / group_id');
    }

    // 合并转发（聊天记录那种带「查看N条转发消息」的卡片）
    case 'send_group_forward_msg':
      return await sendForward(params, 'group');

    case 'send_private_forward_msg':
      return await sendForward(params, 'private');

    case 'send_forward_msg':
      return await sendForward(params, '');

    // 别人家的老接口名，一起认了
    case 'send_group_forward':
    case 'sendGroupForward':
      return await sendForward(params, 'group');

    // 自检：一次性告诉你现在什么状态。朋友那版有这个口子，值得留。
    case 'selfcheck': {
      const s = state.session;
      let rwOn = false;
      try {
        const c = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'config.json'), 'utf8')) || {};
        rwOn = !!(c.reverseWs && c.reverseWs.enabled);
      } catch (_) {}
      return {
        app: 'anchor',
        version: ANCHOR_VER,
        time: new Date().toISOString(),
        qq_version: qqVersionOf(),
        login: { user_id: state.login.user_id, nickname: state.login.nickname },
        session: !!s,
        packet_hook: !!globalThis.__anchorPacketHook,
        cache: {
          groups: (state.groups || []).length,
          friend_requests: buddyReqCache.list.length,
          group_requests: groupNotifyCache.normal.length + groupNotifyCache.doubt.length,
        },
        features: {
          silk: fs.existsSync(path.join(ANCHOR_DIR, 'vendor', 'silk', 'silk.wasm')),
          reverse_ws: rwOn,
          forward_ids: forwardSent.size,
        },
      };
    }

    // 群文件下载链接
    case 'get_group_file_url':
      return await getGroupFileUrl(params);

    // 好友备注 / 删好友
    case 'set_friend_remark':
      return await setFriendRemark(params);

    case 'delete_friend':
      return await deleteFriend(params);

    // 精华消息 / 群公告
    case 'set_essence_msg':
      return await setEssence(params);

    case 'delete_essence_msg':
      return await delEssence(params);

    case 'send_group_notice':
    case '_send_group_notice':
      return await sendGroupNotice(params);

    // 群文件列表
    case 'get_group_root_files':
      return await getGroupRootFiles(params);

    case 'get_group_files_by_folder':
      return await getGroupFilesByFolder(params);

    // 群申请
    case 'get_group_requests':    // 朋友那版叫这个
    case 'get_group_add_request':
      return await getGroupAddRequests(params);

    case 'set_group_add_request':
      return await setGroupAddRequest(params);

    // 名片点赞 / 表情回应
    case 'send_like':
      return await sendLike(params);

    case 'set_msg_emoji_like':
      return await setEmojiLike(params);

    // 好友申请
    case 'get_friend_requests':   // 朋友那版叫这个
    case 'get_friend_add_request':
      return await friendAddRequests();

    case 'set_friend_add_request':
      return await setFriendAddRequest(params);

    // 读合并转发：给 res_id 或者 message_id 都行
    case 'get_forward_msg':
    case 'get_forward_message':
      return await getForwardMsg(params);

    // 文件上传（群文件 / 私聊文件）
    case 'upload_group_file':
      return await uploadFileTo(params, 'group');

    case 'upload_private_file':
      return await uploadFileTo(params, 'private');

    case 'upload_file':
      return await uploadFileTo(params, params.group_id ? 'group' : 'private');

    case 'get_group_list': {
      const s = state.session;
      if (!s) return [];
      // 缓存有就直接给。没有的话，请求一次再等它推过来（最多等 3 秒）。
      if (!state.groups.length) {
        try { s.getGroupService().getGroupList(false); } catch (_) {}
        for (let i = 0; i < 15 && !state.groups.length; i++) {
          await new Promise((r) => setTimeout(r, 200));
        }
      }
      return (state.groups || []).map((g) => ({
        group_id: Number(g.groupCode || g.groupId || 0),
        group_name: g.groupName || '',
        member_count: Number(g.memberCount) || 0,
        max_member_count: Number(g.maxMember) || 0,
      }));
    }

    case 'get_group_member_list': {
      const gid = String(params.group_id == null ? '' : params.group_id);
      if (!gid) throw new Error('get_group_member_list 缺 group_id');
      const list = await membersOf(gid);
      return list.map((m) => memberOut(gid, m));
    }

    // 群里有个人，查他是谁。bridge 每收一条群消息都可能问一次。
    // ---------------------------------------------------------------- 版本 / 能力
    //
    // 这几个是框架启动时会先问的：你是什么版本、能不能发图、能不能发语音。
    // 缺了的话，有的框架会一直等，有的直接报「不支持的 Api」然后不干活。

    case 'get_version_info':
      // author / mark 是我们的指纹：抄成别的产品再发的人，大多不会注意到这俩字段。
      // 不改，一眼就能认出来；改了，就踩了许可里「不许删署名」那条。
      return {
        app_name: 'anchor',
        app_version: ANCHOR_VER,
        protocol_version: 'v11',
        version: 'v11',
        extra: {
          qq_version: qqVersionOf(),
          author: ANCHOR_META.author || '',
          mark: ANCHOR_META.mark || '',
          release: ANCHOR_META.release || '',
          // 整包的版本和三个部件各自的版本。老版本没有 versions.json 就是空数组
          package_version: String(PKG_META.version || ANCHOR_VER),
          components: Array.isArray(PKG_META.components) ? PKG_META.components : [],
        },
      };

    case 'can_send_image':
      return { yes: true };

    case 'can_send_record':
      return { yes: true };

    // 查一个群的基本信息。先从群列表缓存里找，找不到再请求一次让 QQ 推过来。
    case 'get_group_info': {
      const gid = String(params.group_id == null ? '' : params.group_id);
      if (!gid) throw new Error('get_group_info 缺 group_id');
      const pick = () => (state.groups || []).find(
        (g) => String(g.groupCode || g.groupId || '') === gid,
      );
      let g = pick();
      if (!g && !params.no_cache) {
        const s = state.session;
        if (s) {
          try { s.getGroupService().getGroupList(false); } catch (_) {}
          for (let i = 0; i < 10 && !g; i++) {
            await new Promise((r) => setTimeout(r, 200));
            g = pick();
          }
        }
      }
      if (!g) throw new Error(`查不到群 ${gid} 的信息（群列表里没有它）`);
      return {
        group_id: Number(gid),
        group_name: g.groupName || '',
        member_count: Number(g.memberCount) || 0,
        max_member_count: Number(g.maxMember) || 0,
      };
    }

    // 查一个人（不一定是好友）。拿不到就返回空昵称，不编造。
    case 'get_stranger_info': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const uin = String(params.user_id == null ? '' : params.user_id);
      if (!uin) throw new Error('get_stranger_info 缺 user_id');
      const out = { user_id: Number(uin), nickname: '', sex: 'unknown', age: 0 };
      try {
        // 真实返回结构（2026-11-14 在 3.2.34 上验过）：
        //   { result: 0, errMsg: 'success',
        //     detail: { uid, uin,
        //               simpleInfo: { coreInfo: { uid, uin, nick, remark },
        //                             baseInfo: { longNick, birthday_year, ... } } } }
        const r = await withTimeout(
          s.getProfileService().getUserDetailInfoByUin(String(uin)),
          8000, '查陌生人信息',
        );
        const d = (r && r.detail) || {};
        const core = (d.simpleInfo && d.simpleInfo.coreInfo) || {};
        const base = (d.simpleInfo && d.simpleInfo.baseInfo) || {};
        out.nickname = core.nick || core.remark || '';
        out.uid = d.uid || core.uid || '';
        if (base.longNick) out.long_nick = base.longNick;
        const sex = Number(base.gender != null ? base.gender : base.sex);
        if (sex === 1) out.sex = 'male';
        else if (sex === 2) out.sex = 'female';
        const y = Number(base.birthday_year);
        if (y > 1900) out.age = Math.max(0, new Date().getFullYear() - y);
      } catch (e) {
        state.log('查陌生人信息失败（返回空昵称）: ' + (e && e.message));
      }
      return out;
    }

    // ---------------------------------------------------------------- 框架要的杂项
    //
    // 这几个不是核心功能，但框架启动/使用时都会调。缺了就像缺一块砖。
    // 原则：能做就做真的，做不了就给一个**诚实的**默认值，绝不假装成功。

    // 单设备登录。锚没实现多端，也不打算实现 —— 那个得网关层做。
    case 'get_online_clients':
      return { clients: [] };

    // 把消息标成已读。锚不维护未读状态，这里收下就返回。
    // 不抛错是因为框架把它当「顺手一下」，报错反而会打断流程。
    case 'mark_msg_as_read':
      return {};

    // 清缓存。锚没有磁盘缓存（群列表在内存里，重启就没了），所以是个空操作，
    // 但说清楚，别让人以为真清了什么。
    case 'clean_cache':
      return { status: 'ok', note: '锚没有磁盘缓存，这次没清任何东西' };

    // 自重启。默认**不允许** —— 独立进程里 exit 之后没人管，等于把服务弄死。
    // 要它真能重启，得 config.json 里有 allowRestart: true（配合 supervisor 用）。
    // 长轮询：挂着等消息，有就立刻回。给「AI 直连 MCP、没有桥」那种用法
    case 'wait_for_message': {
      const sec = Math.max(1, Math.min(60, Number(params.timeout) || 20));
      const want = Math.max(1, Math.min(200, Number(params.count) || 1));
      const got = await waitForMessages(sec * 1000, want);
      return { messages: got, count: got.length, timeout: got.length === 0, waitedSec: sec };
    }

    case 'set_restart': {
      let allow = false;
      try {
        const c = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'config.json'), 'utf8'));
        allow = c && c.allowRestart === true;
      } catch (_) {}
      if (!allow) {
        throw new Error('锚不支持自重启（config.json 里 allowRestart 不是 true）。'
          + '要重启就用 supervisor 管，别让它自己 exit');
      }
      state.log('收到 set_restart，1 秒后退出');
      setTimeout(() => process.exit(0), 1000);
      return { status: 'ok', note: '1 秒后退出，靠外面拉起来' };
    }

    // 最近联系人。这是 standalone 模式下少数几个能拿到「uid → QQ号」的地方之一，
    // 所以哪怕上层不要，它也有用。
    case 'get_recent_contact': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const want = Math.max(1, Math.min(500, Number(params.count) || 50));
      const list = [];
      try {
        const svc = s.getRecentContactService();
        const r = await withTimeout(svc.getRecentContactListSnapShot(want), 8000, '查最近联系人');
        const arr = Array.isArray(r) ? r : ((r && (r.contactList || r.changedList || r.list)) || []);
        for (const it of arr.slice(0, want)) {
          if (!it) continue;
          const chatType = Number(it.chatType) === 2 ? 'group' : 'private';
          list.push({
            type: chatType,
            chat_id: String(it.peerUid || it.uin || it.peerUin || ''),
            name: it.peerName || it.name || it.remark || '',
            time: Number(it.lastestMsgTime || it.sendTime || it.time || 0),
            message: it.lastestMsg || it.lastestMsgContent || '',
          });
        }
      } catch (e) {
        state.log('查最近联系人失败（返回空列表）: ' + (e && e.message));
      }
      return { lastest_msg_list: list };
    }

    // ---------------------------------------------------------------- 群管理
    //
    // 这几个方法名是 2026-11-14 用 _debug?what=raw 从 wrapper 的 assertion 里问出来的：
    //   setGroupMute          1 个参数   ← 禁言（**不是 setGroupBan**）
    //   modifyMemberCardName  3 个参数
    //   kickMember            4 个参数
    //   kickMemberV2          1 个参数
    //   quitGroup             1 个参数
    //   modifyGroupName       3 个参数
    //   modifyGroupRemark     2 个参数
    //
    // 参数**个数**是确定的，**形态**还在试。所以下面每个都做两件事：
    //   1. 参数先按最可能的形状拼
    //   2. 报错原样吐回去（不吞），错了能看见 QQ 说了什么
    //
    // 注意：QQ 这边的「成员」用的是 uid（u_xxx），不是 QQ 号。传 QQ 号进来会先换。

    case 'set_group_ban': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const gid = String(params.group_id == null ? '' : params.group_id);
      const who = params.user_id == null ? '' : params.user_id;
      const seconds = Math.max(0, Math.min(30 * 24 * 3600, Number(params.duration) || 0));
      if (!gid) throw new Error('set_group_ban 缺 group_id');
      if (!who) throw new Error('set_group_ban 缺 user_id');
      const uid = await toUid(who);
      if (!uid) throw new Error(`换不到 ${who} 的 uid`);
      // 2026-11-23：之前用 setGroupMute（一个对象参数），admin 身份下稳定回 319 且不生效。
      // 照 NapCat 的实现，正确接口是 setMemberShutUp(群号, [{uid, timeStamp}]) ——
      // 注意字段名是 uid / timeStamp，不是 memberUid / muteTime，写错会被静默忽略（假成功）。
      // 原生符号：setMemberShutUp(uin, vector<GroupMemberShutUpInfo>&&)
      const r = await withTimeout(
        s.getGroupService().setMemberShutUp(String(gid), [{ uid: String(uid), timeStamp: Number(seconds) || 0 }]),
        10000, '禁言',
      );
      // 2026-11-23：319「登录态白名单校验失败」不可靠 —— 有人实测全员禁言回 319 却真的生效了。
      // 所以不拿返回码判成败，改成操作后去读目标的 shut_up_timestamp 对一下。
      memberCache.delete(String(gid));
      let until = 0;
      let effective = null;
      try {
        const list = await membersOf(gid);
        const hit = list.find((m) => String(m.uin) === String(who));
        if (hit) until = Number(hit.shutUpTime) || 0;
        const now = Math.floor(Date.now() / 1000);
        effective = seconds > 0 ? until > now : until === 0;
      } catch (_) { effective = null; /* 查不到就别假装成功，也别假装失败 */ }
      const raw = { result: r && r.result, errMsg: (r && r.errMsg) || '' };
      if (effective === false) {
        throw new Error(`禁言没生效：result=${raw.result} ${raw.errMsg || ''}`
          + '（QQ 有时会返回 319 但根本没执行；也可能这个号不是管理员，或对方是群主/管理员）');
      }
      return {
        group_id: Number(gid), user_id: Number(who) || 0, duration: seconds,
        effective, until, ...(raw.result !== 0 ? raw : {}),
      };
    }

    case 'set_group_whole_ban': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const gid = String(params.group_id == null ? '' : params.group_id);
      if (!gid) throw new Error('set_group_whole_ban 缺 group_id');
      // 全员禁言 = 把自己以外的人全禁掉？QQ 有专门的开关，但方法名没确认。
      // 这里用「禁言时长」的语义：enable=true 就禁一段很长的，false 就解禁。
      const on = params.enable === true || params.enable === 1 || params.enable === 'true';
      // 全员禁言用 setGroupShutUp(群号, 布尔)，不是 setGroupMute 的 wholeGroup 变体
      // 原生符号：setGroupShutUp(uin, bool)
      const r = await withTimeout(
        s.getGroupService().setGroupShutUp(String(gid), on),
        10000, '全员禁言',
      );
      // 2026-11-23：这里同样不能拿 319 当失败 —— 有人实测 319 但群里真的被全员禁言了。
      // 返回原始结果，让上层自己配合「群里有没有系统提示」判断。
      return {
        group_id: Number(gid), enable: on,
        ...(r && r.result !== 0 ? { result: r.result, errMsg: (r && r.errMsg) || '', note: '319 不一定失败，以群内系统提示为准' } : {}),
      };
    }

    case 'set_group_card': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const gid = String(params.group_id == null ? '' : params.group_id);
      const who = params.user_id == null ? '' : params.user_id;
      const card = String(params.card == null ? '' : params.card);
      if (!gid || !who) throw new Error('set_group_card 缺 group_id 或 user_id');
      const uid = await toUid(who);
      if (!uid) throw new Error(`换不到 ${who} 的 uid`);
      const r = await withTimeout(
        s.getGroupService().modifyMemberCardName(gid, uid, card),
        10000, '改群名片',
      );
      assertQqResult(r, '改群名片');
      return { group_id: Number(gid), user_id: Number(who) || 0, card };
    }

    case 'set_group_name': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const gid = String(params.group_id == null ? '' : params.group_id);
      const name = String(params.group_name == null ? '' : params.group_name);
      if (!gid || !name) throw new Error('set_group_name 缺 group_id 或 group_name');
      const r = await withTimeout(
        s.getGroupService().modifyGroupName(gid, name, ''),
        10000, '改群名',
      );
      assertQqResult(r, '改群名');
      return { group_id: Number(gid), group_name: name };
    }

    case 'set_group_leave': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const gid = String(params.group_id == null ? '' : params.group_id);
      if (!gid) throw new Error('set_group_leave 缺 group_id');
      // 退群是不可逆的，所以要求显式写 dismiss：true 才真退
      if (params.dismiss !== true) {
        throw new Error('set_group_leave 会真的退群，必须显式传 dismiss: true 才执行');
      }
      const r = await withTimeout(s.getGroupService().quitGroup(gid), 10000, '退群');
      assertQqResult(r, '退群');
      return { group_id: Number(gid) };
    }

    case 'set_group_kick': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const gid = String(params.group_id == null ? '' : params.group_id);
      const who = params.user_id == null ? '' : params.user_id;
      const reject = params.reject_add_request === true;
      if (!gid || !who) throw new Error('set_group_kick 缺 group_id 或 user_id');
      const uid = await toUid(who);
      if (!uid) throw new Error(`换不到 ${who} 的 uid`);
      // kickMemberV2 只收 1 个参数，先试它；不行再退回 kickMember 的四参形态
      let r = null;
      try {
        r = await withTimeout(
          s.getGroupService().kickMemberV2(uid),
          10000, '踢人(V2)',
        );
      } catch (e) {
        state.log('kickMemberV2 不行（' + (e && e.message) + '），退回 kickMember');
        r = await withTimeout(
          s.getGroupService().kickMember(gid, uid, String(reject), ''),
          10000, '踢人',
        );
      }
      assertQqResult(r, '踢人');
      return { group_id: Number(gid), user_id: Number(who) || 0 };
    }

    case 'get_group_member_info': {
      const gid = String(params.group_id == null ? '' : params.group_id);
      const uin = String(params.user_id == null ? '' : params.user_id);
      if (!gid) throw new Error('get_group_member_info 缺 group_id');
      if (!uin) throw new Error('get_group_member_info 缺 user_id');
      const list = await membersOf(gid);
      const hit = list.find((m) => String(m.uin) === uin);
      if (!hit) throw new Error(`群 ${gid} 里没有 ${uin} 这个人`);
      return memberOut(gid, hit);
    }

    // 按 message_id 拿单条。bridge 靠它拿引用/回复的原消息。
    case 'get_msg': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const id = String(params.message_id == null ? '' : params.message_id);
      if (!id) throw new Error('get_msg 缺 message_id');
      const hit = byShortId(id);
      if (!hit) throw new Error(`不认识这个消息 ID：${id}（可能是重启前的，短 ID 表已经丢了）`);
      const r = await withTimeout(
        s.getMsgService().getMsgsByMsgId(hit.peer, [hit.msgId]),
        RPC_TIMEOUT, '拿单条消息',
      );
      const m = (r && r.msgList && r.msgList[0]) || null;
      if (!m) throw new Error(`消息不在了：${hit.msgId}`);
      return await toMessageEvent(m);
    }

    case 'get_group_msg_history': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const gid = String(params.group_id == null ? '' : params.group_id);
      if (!gid) throw new Error('get_group_msg_history 缺 group_id');
      const peer = { chatType: 2, peerUid: gid, guildId: '' };
      const count = Math.max(1, Math.min(100, Number(params.count) || 20));
      const seq = params.message_seq == null ? '' : String(params.message_seq);
      // message_seq 短 ID 真 ID 都认，认不出来就当没有，从最新往回拉
      const startId = seq && seq !== '0' ? String((byShortId(seq) || {}).msgId || seq) : '';
      const svc = s.getMsgService();
      let r;
      if (startId) {
        r = await svc.getMsgsIncludeSelf(peer, startId, count, !!params.reverse_order);
      } else {
        r = await svc.getAioFirstViewLatestMsgs(peer, count);
      }
      const list = (r && r.msgList) || [];
      const out = [];
      for (const m of list) {
        try {
          const evt = await toMessageEvent(m);
          if (evt.message && evt.message.length) out.push(evt);
        } catch (_) {}
      }
      // QQ 给的是新→旧，OneBot 聊天记录习惯旧→新
      return { messages: out.reverse() };
    }

    // 好友历史。群里那个叫 get_group_msg_history，私聊这个以前压根没有 ——
    // bridge 一直报 [缺接口]。跟群历史一个模子，只换 peer：
    // 群的 peerUid 是群号，私聊的 peerUid 是 uid，得先反查。
    case 'get_friend_msg_history': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const uin = String(params.user_id == null ? '' : params.user_id);
      if (!uin) throw new Error('get_friend_msg_history 缺 user_id');
      const uid = await HAT.uidOf(uin);
      if (!uid) throw new Error(`换不到 ${uin} 的 uid`);
      const peer = { chatType: 1, peerUid: uid, guildId: '' };
      const count = Math.max(1, Math.min(100, Number(params.count) || 20));
      const seq = params.message_seq == null ? '' : String(params.message_seq);
      const startId = seq && seq !== '0' ? String((byShortId(seq) || {}).msgId || seq) : '';
      const svc = s.getMsgService();
      let r;
      if (startId) {
        r = await svc.getMsgsIncludeSelf(peer, startId, count, !!params.reverse_order);
      } else {
        r = await svc.getAioFirstViewLatestMsgs(peer, count);
      }
      const list = (r && r.msgList) || [];
      const out = [];
      for (const m of list) {
        try {
          const evt = await toMessageEvent(m);
          if (evt.message && evt.message.length) out.push(evt);
        } catch (_) {}
      }
      return { messages: out.reverse() };
    }

    case 'send_poke':
    case 'group_poke':
    case 'friend_poke': {
      const isGroup = action !== 'friend_poke' && params.group_id != null && String(params.group_id) !== '';
      const peerId = isGroup ? params.group_id : params.user_id;
      const target = params.target_id != null && String(params.target_id) !== ''
        ? params.target_id
        : params.user_id;
      const tag = await sendPoke(isGroup, peerId, target);
      // 2026-11-22：原来直接把 {ok:145,...} 当成功返回，上层（MCP/桥）看到的
      // 永远是 status=ok，失败被吞掉，AI 还以为拍出去了。非 0 一律当失败抛。
      if (tag && typeof tag.ok === 'number' && tag.ok !== 0) {
        // 2026-11-22：145/236 最常见的原因不是服务器拒绝，而是本机「原始发包」通道降级，
        // 包根本没发出去（缺 napi2native.<平台>.<架构>.node 或缺版本偏移）。
        // 这种时候报「服务器拒绝」会把排查引到协议上去，把可能的原因写在错误里。
        const hookDead = !globalThis.__anchorPacketHook;
        const extra = hookDead
          ? '（提示：本机「原始发包」hook 没挂上 —— 多半是缺 napi2native.<平台>.<架构>.node，'
            + '或缺当前 QQ 版本的偏移。此时包根本没发出去，不是服务器在拒。看 anchor.log 的「原始发包」那行）'
          : '';
        throw new Error(`拍一拍失败：result=${tag.ok} ${tag.errMsg || ''} ${extra}`.trim());
      }
      if (tag && tag.ok == null) {
        throw new Error(`拍一拍没拿到结果：${JSON.stringify(tag).slice(0, 200)}`);
      }
      return tag;
    }

    case 'delete_msg':
    case 'recall_msg': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const raw = String(params.message_id == null ? '' : params.message_id).trim();
      if (!raw) throw new Error('delete_msg 缺 message_id');
      const hit = byShortId(raw);
      if (!hit || !hit.msgId || !hit.peer.peerUid) {
        throw new Error('认不出这条消息 —— 短 ID 是这次进程生成的，重启过就失效');
      }
      // QQ 这个接口不看返回值，回执走 onMsgInfoListUpdate 事件。
      // 所以「请求发出去了」就算过，不拿没回执当失败 —— 那会把成功报成错。
      let r = null;
      try {
        r = await withTimeout(s.getMsgService().recallMsg(hit.peer, [hit.msgId]), RPC_TIMEOUT, '撤回消息');
      } catch (e) {
        state.log(`撤回出错（${hit.msgId}）：${e && e.message}`);
        throw e;
      }
      if (r && typeof r.result === 'number' && r.result !== 0) {
        throw new Error(`撤回失败 result=${r.result} ${r.errMsg || ''}`);
      }
      state.log(`[撤回] ${hit.msgId}` + (hit.peer.chatType === 2
        ? `（群 ${hit.peer.peerUid}）` : '（私聊）'));
      return { message_id: Number(raw) };
    }

    case 'send_qzone_msg': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const content = String(params.content || params.message || '').trim();
      if (!content) throw new Error('send_qzone_msg 缺 content');
      const imgs = Array.isArray(params.images) ? params.images : (params.image ? [params.image] : []);
      // 空间也是出站，一样过审核
      const why = guardText(content, imgs);
      if (why) {
        state.log('[审核] 拦下一条空间说说：' + why);
        throw new Error(why);
      }
      const r = await publishQzone(String(params.uin || ''), content, params.ugc_right, imgs);
      return r;
    }

    case 'get_qzone_feeds': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      return await getQzoneFeeds(
        String(params.uin || ''),
        Number(params.pos || 0),
        Number(params.num || 20),
      );
    }

    case 'like_qzone':
    case 'unlike_qzone': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const tid = String(params.tid || params.fid || '');
      if (!tid) throw new Error(action + ' 缺 tid');
      return await likeQzone(tid, action === 'like_qzone', String(params.uin || ''), Number(params.abstime || 0));
    }

    case 'comment_qzone': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const tid = String(params.tid || params.fid || '');
      const text = String(params.content || '');
      if (!tid || !text) throw new Error('comment_qzone 缺 tid 或 content');
      return await commentQzone(tid, text, String(params.uin || ''));
    }

    case 'delete_qzone_msg': {
      const tid = String(params.tid || params.fid || '');
      if (!tid) throw new Error('delete_qzone_msg 缺 tid');
      return await deleteQzone(tid);
    }

    // 收藏表情列表。发真表情（mface）要用里面的 eId / epId。
    case 'fetch_fav_emoji': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const num = Math.max(1, Math.min(200, Number(params.count) || 48));
      const r = await withTimeout(
        s.getMsgService().fetchFavEmojiList('', num, true, true),
        RPC_TIMEOUT,
        '拉收藏表情',
      );
      const list = (r && r.emojiInfoList) || [];
      return list.map((e) => ({
        emoId: e.emoId,
        eId: e.eId,
        epId: e.epId,
        desc: e.desc || '',
        md5: e.md5 || '',
        url: e.url || '',
        path: e.emoOriginalPath || e.emoPath || '',
        isAPNG: !!e.isAPNG,
      }));
    }

    // 收藏表情 —— NapCat / SnowLuma 的叫法。
    //
    // 2026-11-19 加：用「定」的人反馈表情库一直是空的。它调的是
    // `fetch_custom_face_detail`（SnowLuma 的名字），锚这边只有
    // `fetch_fav_emoji`，于是拿不到列表、qq_send_sticker 等于没有可选项。
    //
    // 同一个数据源，换个形状：它要 data 数组，每项认 emoji_id / resId / id
    // 之一当主键，另外读 url / md5 / desc。老客户端走的 fetch_fav_emoji 一字没动。
    case 'fetch_custom_face_detail': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const num = Math.max(1, Math.min(200, Number(params.count) || 100));
      const r = await withTimeout(
        s.getMsgService().fetchFavEmojiList('', num, true, true),
        RPC_TIMEOUT,
        '拉收藏表情',
      );
      const list = (r && r.emojiInfoList) || [];
      return list.map((e) => {
        const local = e.emoOriginalPath || e.emoPath || '';
        // 主键用 md5 —— emoId 只是列表序号（0、1、2…），收藏一增减就全错位
        const id = String(e.md5 || e.emoId || e.eId || '');
        return {
          emoji_id: id,
          resId: id,
          id,
          eId: e.eId || '',
          epId: e.epId || '',
          emoId: e.emoId,
          md5: e.md5 || '',
          desc: e.desc || '',
          // 「定」是拿 url 去下载再发，所以只认 http(s)；本地路径留着给别的客户端用
          url: e.url || '',
          path: local,
          isAPNG: !!e.isAPNG,
        };
      }).filter((x) => x.id);
    }

    // 发一张收藏的表情。
    //
    // 注：QQ 的收藏表情有两类 —— 商城表情有 emojiId（能发成"真表情"），
    // 个人收藏的图片表情没有，只能当图片发。这里给的是后者，
    // 但能直接从收藏里挑一张发，不用先存再发。
    //
    // 挑哪张：md5 精确指定 / index 按序号 / 都不给就第一张
    case 'send_fav_emoji': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const r = await withTimeout(
        s.getMsgService().fetchFavEmojiList('', 200, true, true),
        RPC_TIMEOUT,
        '拉收藏表情',
      );
      const list = (r && r.emojiInfoList) || [];
      if (!list.length) throw new Error('收藏表情是空的');

      let pick = null;
      const wantMd5 = String(params.md5 || '').toLowerCase();
      if (wantMd5) {
        pick = list.find((e) => String(e.md5 || '').toLowerCase() === wantMd5) || null;
      }
      if (!pick) {
        const idx = Number(params.index);
        if (Number.isInteger(idx) && idx >= 0 && idx < list.length) pick = list[idx];
      }
      if (!pick) pick = list[0];

      // 收藏表情的本地文件经常不在（QQ 只记了路径没下载），
      // 但列表里有 url，那个可以直接取。取不到才算失败。
      let fp = String(pick.emoOriginalPath || pick.emoPath || '');
      if (!fp || !fs.existsSync(fp)) {
        const url = String(pick.url || '');
        if (!url) throw new Error(`这张表情本地没文件，也没 url，发不了（${pick.md5 || '无 md5'}）`);
        try {
          fs.mkdirSync(PIC_DIR, { recursive: true });
          const out = path.join(PIC_DIR, `fav_${pick.md5 || Date.now()}.jpg`);
          const res = await withTimeout(fetch(url), 20000, '下载收藏表情');
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          fs.writeFileSync(out, Buffer.from(await res.arrayBuffer()));
          fp = out;
          state.log(`收藏表情下载好了：${out}`);
        } catch (e) {
          throw new Error(`下载收藏表情失败：${e && e.message}`);
        }
      }

      // 2026-11-20 改：默认就发成表情（picSubType=1），因为「发表情」本来就该是表情。
      // 以前默认 0 是保守 —— 那时担心 subType=1 没回执。现在看，QQ 客户端
      // 自己发的个人表情也是 subType=1，走同一条发送链路，没有理由不认。
      // 想让它当普通图片发，传 sticker=0。
      const asSticker = params.sticker == null ? 1 : (Number(params.sticker) === 1 ? 1 : 0);
      const msg = [{ type: 'image', data: { file: fp, sticker: asSticker } }];
      if (params.group_id != null && String(params.group_id) !== '') {
        return await sendGroup(params.group_id, msg);
      }
      if (params.user_id != null && String(params.user_id) !== '') {
        return await sendPrivate(params.user_id, msg);
      }
      throw new Error('send_fav_emoji 要 group_id 或 user_id');
    }

    // 把一张本地图片收藏成表情。
    case 'add_fav_emoji': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const fp = String(params.path || '');
      if (!fp || !fs.existsSync(fp)) throw new Error(`文件不存在：${fp || '(没给 path)'}`);
      const st = fs.statSync(fp);
      const name = String(params.fileName || path.basename(fp));
      // md5 没给就自己算 —— 上层（链 / 定 / 手搓脚本）经常只拿得到一个路径，
      // 让它自己去算一遍是白费事，还容易算错（大小写、hex 还是 base64 都踩过坑）。
      let md5 = String(params.md5 || '');
      if (!md5) {
        try {
          md5 = require('node:crypto').createHash('md5').update(fs.readFileSync(fp)).digest('hex').toUpperCase();
        } catch (_) { /* 算不出来就空着，让 QQ 自己处理 */ }
      }
      const r = await withTimeout(
        s.getMsgService().addFavEmoji({
          emojiPath: fp,
          fileSize: String(st.size),
          fileName: name,
          md5,
        }),
        RPC_TIMEOUT,
        '收藏表情',
      );
      state.log(`收藏了一个表情：${name}`);
      return { ok: true, path: fp, md5, 结果: r };
    }

    // 收藏表情 —— SnowLuma 的叫法。`file` 认三种：
    //   base64://<b64>   「定」就是这么传的（它自己下好字节，不把 URL 交给网关）
    //   http(s)://...    别的客户端可能直接甩链接
    //   本地路径
    //
    // 返回 emoji_id = 这张图的 md5，跟 fetch_custom_face_detail 的主键对齐 ——
    // 「定」收藏完会拿这个 id 去刚刷新的列表里找，两边不一致它就找不到。
    case 'add_custom_face': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const file = String(params.file || params.path || '');
      if (!file) throw new Error('add_custom_face 要 file');
      let fp = '';
      let cleanup = false;
      fs.mkdirSync(PIC_DIR, { recursive: true });
      if (file.startsWith('base64://')) {
        const buf = Buffer.from(file.slice(9), 'base64');
        if (!buf.length) throw new Error('base64 解出来是空的');
        fp = path.join(PIC_DIR, `addface_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.jpg`);
        fs.writeFileSync(fp, buf);
        cleanup = true;
      } else if (/^https?:\/\//i.test(file)) {
        const res = await withTimeout(fetch(file), 20000, '下载要收藏的图');
        if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        fp = path.join(PIC_DIR, `addface_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.jpg`);
        fs.writeFileSync(fp, buf);
        cleanup = true;
      } else {
        fp = file;
        if (!fs.existsSync(fp)) throw new Error(`文件不存在：${fp}`);
      }
      try {
        const buf = fs.readFileSync(fp);
        const md5 = crypto.createHash('md5').update(buf).digest('hex').toUpperCase();
        const r = await withTimeout(
          s.getMsgService().addFavEmoji({
            emojiPath: fp,
            fileSize: String(buf.length),
            fileName: path.basename(fp),
            md5,
          }),
          RPC_TIMEOUT,
          '收藏表情',
        );
        state.log(`收藏了一个表情（add_custom_face）：${md5}`);
        return { emoji_id: md5, md5, ok: true, 结果: r };
      } finally {
        if (cleanup) { try { fs.unlinkSync(fp); } catch (_) {} }
      }
    }

    // 改收藏表情的官方备注。
    //
    // QQ 的 wrapper 没露出对应的方法（只有 addFavEmoji / fetchFavEmojiList），
    // 所以这里如实说「做不到」，别假装成功。「定」那边备注失败只记一条日志，不会中断收藏。
    case 'modify_custom_face': {
      throw new Error('这版锚改不了收藏表情的备注（wrapper 没露这个方法）—— 表情已经收藏上了，只是没有官方 desc');
    }

    // 删收藏表情。同样没有底层方法。宁可明说，也别让调用方以为删掉了。
    case 'delete_custom_face': {
      throw new Error('这版锚删不了收藏表情（wrapper 只露了 addFavEmoji / fetchFavEmojiList）—— 要删得去 QQ 客户端里删');
    }

    // 开发期临时口子：直接看底层接口返回什么。正式发版删掉。
    case '_debug': {
      // 调试口子：能让调用方任意调 service 方法。默认关，
      // 设了 ANCHOR_DEBUG=1 才开 —— 留下来的包里不该有万能入口
      if (process.env.ANCHOR_DEBUG !== '1') throw new Error('_debug 没开（要调试先设 ANCHOR_DEBUG=1）');
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const what = String(params.what || '');
      const clip = (v) => {
        try {
          const t = JSON.stringify(v);
          return t && t.length > 4000 ? t.slice(0, 4000) + '...(截断)' : t;
        } catch (e) { return '序列化不了：' + (e && e.message); }
      };
      // 万能口子：随便调一个 service 上的方法，返回原样给出来。
      //   {"what":"raw","service":"group","method":"setGroupMute","argsJson":"[...]"}
      // 只给调试用 —— 正式流程别依赖它，它的参数形态跟着 wrapper 走，随时会变。
      if (what === 'raw') {
        const svcName = String(params.service || '');
        const mName = String(params.method || '');
        if (!svcName || !mName) throw new Error('raw 要 service + method');
        const getter = {
          group: 'getGroupService',
          msg: 'getMsgService',
          profile: 'getProfileService',
          buddy: 'getBuddyService',
          recent: 'getRecentContactService',
        }[svcName] || ('get' + svcName.charAt(0).toUpperCase() + svcName.slice(1) + 'Service');
        const svc = typeof s[getter] === 'function' ? s[getter]() : null;
        if (!svc) throw new Error(`拿不到 ${svcName} 服务（试的是 ${getter}）`);
        if (typeof svc[mName] !== 'function') throw new Error(`${svcName} 上没有 ${mName} 这个方法`);
        let args = [];
        if (Array.isArray(params.args)) args = params.args;
        else if (typeof params.argsJson === 'string' && params.argsJson) args = JSON.parse(params.argsJson);
        let r;
        try {
          r = await withTimeout(Promise.resolve(svc[mName](...args)), Number(params.timeout) || 10000, `${svcName}.${mName}`);
        } catch (e) {
          return { threw: true, error: (e && e.message) || String(e) };
        }
        return {
          clip: clip(r),
          type: typeof r,
          isArray: Array.isArray(r),
          keys: r && typeof r === 'object' ? Object.keys(r) : null,
        };
      }

      if (what === 'recvlong') {
        // 测「挂上 hook 之后 SsoRecvLongMsg 能不能拿回 Buffer」
        const resId = String(params.res_id || '');
        if (!resId) throw new Error('给个 res_id');
        const fw = require(path.join(__dirname, 'forward.cjs'));
        let selfUid = state.uinToUid.get(String(state.login.user_id)) || '';
        if (!selfUid) selfUid = await HAT.uidOf(state.login.user_id);
        const reqBuf = fw.buildRecvLongMsgReq(selfUid, resId);
        const msvc = s.getMsgService();
        const ret = await withTimeout(
          msvc.sendSsoCmdReqByContend(fw.CMD_RECV_LONG_MSG, reqBuf),
          15000, 'recvlong',
        );
        const rsp = ret && (ret.rspbuffer || ret.rsp);
        let kind = 'none';
        if (Buffer.isBuffer(rsp)) kind = 'Buffer';
        else if (typeof rsp === 'string') kind = 'string';
        else if (rsp) kind = typeof rsp;
        return {
          keys: ret ? Object.keys(ret) : null,
          rspKind: kind,
          rspLen: Buffer.isBuffer(rsp) ? rsp.length : (typeof rsp === 'string' ? rsp.length : 0),
          headHex: Buffer.isBuffer(rsp) ? rsp.subarray(0, 16).toString('hex') : '',
          // 顺手解一把，看能不能拿到聊天记录
          parsed: (() => {
            try {
              if (!Buffer.isBuffer(rsp) || !rsp.length) return { error: '没有二进制' };
              const inflated = fw.parseRecvLongMsgResp(rsp);
              if (!inflated) return { error: '解不开 payload' };
              const actions = fw.parseLongMsgResult(inflated);
              const main = actions.find((a) => a.actionCommand === 'MultiMsg') || actions[0];
              return {
                actions: actions.map((a) => ({ cmd: a.actionCommand, count: a.msgBody.length })),
                sample: main ? main.msgBody.slice(0, 3).map((b) => fw.parsePushMsgBody(b)) : null,
              };
            } catch (e) {
              return { error: e && e.message };
            }
          })(),
        };
      }

      if (what === 'group_list') {
        const r = await s.getGroupService().getGroupList(false);
        return { clip: clip(r), type: typeof r, keys: r && Object.keys(r) };
      }
      if (what === 'members') {
        const gid = String(params.group_id == null ? '' : params.group_id);
        const r = await s.getGroupService().getAllMemberList(gid, true);
        const res = (r && r.result) || {};
        return {
          errCode: r && r.errCode,
          errMsg: r && r.errMsg,
          resultKeys: Object.keys(res),
          keys: Object.keys(r || {}),
          infosLen: Array.isArray(res.infos) ? res.infos.length : -1,
          idsLen: Array.isArray(res.ids) ? res.ids.length : -1,
          oneId: (Array.isArray(res.ids) && res.ids[0]) || null,
          oneInfo: (Array.isArray(res.infos) && res.infos[0]) || null,
        };
      }
      if (what === 'oidb_probe') {
        const out = {};
        const names = (svc) => {
          const set = new Set();
          let o = svc;
          while (o && o !== Object.prototype) {
            for (const k of Object.getOwnPropertyNames(o)) {
              try { if (typeof o[k] === 'function') set.add(k); } catch (_) {}
            }
            o = Object.getPrototypeOf(o);
          }
          return Array.from(set).sort();
        };
        try { out.misc = names(s.getNodeMiscService()); } catch (e) { out.misc = 'ERR ' + e.message; }
        try { out.msf = names(s.getMSFService()); } catch (e) { out.msf = 'ERR ' + e.message; }
        out.oidbType = typeof s.onSendOidbReply;
        out.ssoType = typeof s.onSendSSOReply;
        // 试着装一个回调，看 wrapper 会不会走它
        const calls = [];
        try {
          s.onSendOidbReply = (...a) => { calls.push(['oidb', a.length]); };
          out.assignedOidb = typeof s.onSendOidbReply;
        } catch (e) { out.assignedOidb = 'ERR ' + e.message; }
        try {
          s.onSendSSOReply = (...a) => { calls.push(['sso', a.length]); };
          out.assignedSso = typeof s.onSendSSOReply;
        } catch (e) { out.assignedSso = 'ERR ' + e.message; }
        // 发一个最小命令试试有没有回调
        try {
          const pkt = Buffer.concat([pbU32(1, 0xED3), pbU32(2, 1), pbU32(12, 1)]);
          const r = await s.getMsgService().sendSsoCmdReqByContend('OidbSvcTrpcTcp.0xED3_1', pkt);
          out.small = { result: r && r.result, errMsg: r && r.errMsg };
        } catch (e) { out.small = 'ERR ' + e.message; }
        await new Promise((r2) => setTimeout(r2, 800));
        out.calls = calls.slice(0, 5);
        return out;
      }

      if (what === 'session_methods') {
        const names = new Set();
        let p2 = s;
        while (p2 && p2 !== Object.prototype) {
          for (const k of Object.getOwnPropertyNames(p2)) {
            try { if (typeof p2[k] === 'function') names.add(k); } catch (_) {}
          }
          p2 = Object.getPrototypeOf(p2);
        }
        return { count: names.size, methods: Array.from(names).sort() };
      }

      if (what === 'methods') {
        // 把某个服务上所有能调的方法列出来。猜接口名不如直接看 ——
        // 原型链上的也算，别只看自有属性。
        const svcName = String(params.service || 'msg');
        let svc = null;
        try {
          const call = (fn) => (typeof s[fn] === 'function' ? s[fn]() : null);
          svc = svcName === 'msg' ? s.getMsgService()
            : svcName === 'group' ? s.getGroupService()
              : svcName === 'profile' ? s.getProfileService()
                : svcName === 'buddy' ? call('getBuddyService')
                  : svcName === 'login' ? call('getLoginService')
                    : svcName === 'richmedia' ? call('getRichMediaService')
                      : svcName === 'sso' ? call('getNodeMiscService')
                        : null;
        } catch (e) { return { error: '拿服务失败: ' + (e && e.message) }; }
        if (!svc) return { error: '没有这个服务: ' + svcName };
        const names = new Set();
        let p = svc;
        while (p && p !== Object.prototype) {
          for (const k of Object.getOwnPropertyNames(p)) {
            try { if (typeof p[k] === 'function') names.add(k); } catch (_) {}
          }
          p = Object.getPrototypeOf(p);
        }
        return { service: svcName, count: names.size, methods: Array.from(names).sort() };
      }
      if (what === 'member_like') {
        const gid = String(params.group_id == null ? '' : params.group_id);
        const openid = String(params.uid || '');
        const r = await s.getGroupService().getMemberInfo(gid, openid);
        return { clip: clip(r) };
      }
      throw new Error('不知道 what=' + what);
    }

    // [anchorfork] get_friend_list
    //
    // buddy 接口只给 uid；uid→uin 的官方通道（getUixConvertService.getUin、profile 的
    // getUinByUid、本地 profile_info.db）在 standalone 下都拿不到数据：
    //   - getUin([uid]) 返回 {"uinInfo":{}}
    //   - profile 的同步 getter 返回 {}，事件也不触发
    //   - nt_db 里的库是 QQ 自己的加密格式（文件头 "SQLite header 3."），无密钥读不了
    //
    // 唯一能拿到 uid→uin 的地方是「最近联系人快照」：每条同时带 peerUid 和 peerUin。
    // 所以这里用最近联系人补映射，补不到的 user_id 给 0（不编造），并把 uid 一起带出去。
    case 'get_uid': {
      const uin = String(params.user_id || params.uin || '');
      if (!uin) throw new Error('缺 user_id');
      const uid = await HAT.uidOf(uin);
      if (!uid) throw new Error(`换不到 ${uin} 的 uid —— 不是好友、也不在最近联系里`);
      return { user_id: uin, uid };
    }
    case 'get_friend_list': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');

      let uids = [];
      try {
        const cats = await s.getBuddyService().getBuddyListV2('0', true, 0);
        uids = [...new Set((cats.data || []).flatMap((c) => c.buddyUids || []))];
      } catch (e) {
        state.log('get_friend_list: 拉好友列表失败 ' + (e && e.message));
        return [];
      }

      // 最近联系人里的 uid → uin / 名字
      const byUid = new Map();
      try {
        const snap = await s.getRecentContactService().getRecentContactListSnapShot(500);
        for (const c of ((snap && snap.info && snap.info.changedList) || [])) {
          if (!c.peerUid || !c.peerUin) continue;
          if (!byUid.has(c.peerUid)) byUid.set(c.peerUid, c);
        }
      } catch (_) {}

      const prof = typeof s.getProfileService === 'function' ? s.getProfileService() : null;
      const list = [];
      for (const uid of uids) {
        const hit = byUid.get(uid);
        let uin = hit ? String(hit.peerUin) : '';
        let nick = hit ? String(hit.peerName || hit.sendNickName || '') : '';
        let remark = hit ? String(hit.remark || '') : '';
        // 有 uin 的话，问一次详细资料，nick/remark 更准
        if (uin && prof) {
          try {
            const d = await prof.getUserDetailInfoByUin(uin);
            const core = d && d.detail && d.detail.simpleInfo && d.detail.simpleInfo.coreInfo;
            if (core) {
              if (core.nick) nick = core.nick;
              if (core.remark) remark = core.remark;
            }
          } catch (_) {}
        }
        list.push({
          user_id: /^[0-9]{5,12}$/.test(uin) ? Number(uin) : 0,
          nickname: nick,
          remark,
          uid,
        });
      }
      // 2026-11-21：把「为什么有人 user_id 是 0」说明白。
      // 返回 user_id:0 + 有效 uid + 空 nickname，调用方容易误读成「有个好友叫空字符串」。
      const _withUin = list.filter((f) => f.user_id).length;
      state.log(`get_friend_list: ${list.length} 个好友，${_withUin} 个拿到 QQ 号`
        + (_withUin < list.length
          ? `（剩下 ${list.length - _withUin} 个 QQ 没给号，只有 uid —— 不是查错了，是接口就只能给到这儿）`
          : ''));
      return list;
    }

    // [anchorfork] 资料相关：昵称 / 签名 / 头像 / 在线状态 / 资料卡
    case 'set_nickname': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const v = String(params.nickname || params.nick || '').trim();
      if (!v) throw new Error('set_nickname 缺 nickname');
      const r = await s.getProfileService().setNickName(v);
      return { ok: true, result: r && (r.result ?? r), value: v };
    }

    // 资料卡的其余字段：性别、生日。
    // 2026-11-21 从 wrapper.node 里把 ProfileService 的 43 个方法全挖出来了，
    // 能写资料的只有这几个：setNickName / setLongNick / setHeader(头像) /
    // setGander(性别，QQ 自己就拼成 Gander) / setBirthday(年月日三个参)。
    // 地区是个枚举体系（enumProvinceOptions / enumCityOptions / prepareRegionConfig），
    // 没有直接的写入口，只能走 modifySelfProfile 塞对象，先不碰。
    case 'set_gender': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const g = Number(params.gender ?? params.sex);
      if (![0, 1, 2].includes(g)) throw new Error('gender 只能是 0(未知)/1(男)/2(女)');
      const r = await s.getProfileService().setGander(g);
      return { ok: true, result: r && (r.result ?? r), gender: g };
    }

    case 'set_birthday': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const y = Number(params.year ?? 0);
      const m = Number(params.month ?? 0);
      const d = Number(params.day ?? 0);
      if (!(y >= 1900 && y <= 2100)) throw new Error('year 要在 1900~2100 之间');
      if (!(m >= 1 && m <= 12)) throw new Error('month 要在 1~12 之间');
      if (!(d >= 1 && d <= 31)) throw new Error('day 要在 1~31 之间');
      const r = await s.getProfileService().setBirthday(y, m, d);
      return { ok: true, result: r && (r.result ?? r), birthday: { year: y, month: m, day: d } };
    }

    // 一次改几样。只改传了的，没传的一律不动 —— 免得改个签名把昵称带没了。
    case 'set_profile': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const svc = s.getProfileService();
      const changed = {};
      const nick = String(params.nickname ?? params.nick ?? '').trim();
      const sig = String(params.signature ?? params.longnick ?? '').trim();
      if (!nick && !sig && params.gender == null && params.sex == null && !params.year) {
        throw new Error('set_profile 什么都没传（nickname / signature / gender / year+month+day 至少给一个）');
      }
      if (nick) { await svc.setNickName(nick); changed.nickname = nick; }
      if (sig) { await svc.setLongNick(sig); changed.signature = sig; }
      if (params.gender != null || params.sex != null) {
        const g = Number(params.gender ?? params.sex);
        if (![0, 1, 2].includes(g)) throw new Error('gender 只能是 0(未知)/1(男)/2(女)');
        await svc.setGander(g);
        changed.gender = g;
      }
      if (params.year) {
        const y = Number(params.year);
        const m = Number(params.month ?? 0);
        const d = Number(params.day ?? 0);
        if (!(y >= 1900 && y <= 2100) || !(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) {
          throw new Error('生日要 year(1900~2100) month(1~12) day(1~31)');
        }
        await svc.setBirthday(y, m, d);
        changed.birthday = { year: y, month: m, day: d };
      }
      state.log('资料卡改了：' + Object.keys(changed).join('、'));
      return { ok: true, changed };
    }

    case 'set_signature': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const v = String(params.signature || params.longnick || '').trim();
      const r = await s.getProfileService().setLongNick(v);
      return { ok: true, result: r && (r.result ?? r), value: v };
    }

    case 'set_avatar': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const fp = String(params.path || params.file || '');
      if (!fp || !fs.existsSync(fp)) throw new Error('set_avatar 要一个存在的文件路径: ' + fp);
      const r = await s.getProfileService().setHeader(fp);
      return { ok: !!(r && (r.result === 0 || r.result === undefined)), result: r };
    }

    case 'set_online_status': {
      // status: 10=在线 20=离开 30=忙碌 40=隐身? 用 NapCat 的口径：10 在线，20 离开，30 忙碌，40 请勿打扰
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const status = Number(params.status ?? 10);
      const extStatus = Number(params.ext_status ?? 0);
      const battery = Number(params.battery_status ?? 0);
      const r = await s.getMsgService().setStatus({ status, extStatus, batteryStatus: battery });
      return { ok: true, status, extStatus, result: r };
    }

    case 'set_custom_status': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const faceId = Number(params.face_id ?? 0);
      const wording = String(params.wording ?? '');
      const faceType = Number(params.face_type ?? 0);
      const r = await s.getMsgService().setStatus({
        status: 10,
        extStatus: 2000,
        customStatus: { faceId, wording, faceType },
        batteryStatus: 0,
      });
      return { ok: true, result: r, wording, faceId };
    }

    case 'get_profile_card': {
      const s = state.session;
      if (!s) throw new Error('会话还没起来');
      const uin = String(params.user_id || params.uin || '');
      if (!uin) throw new Error('get_profile_card 缺 user_id');
      const r = await s.getProfileService().getUserDetailInfoByUin(uin);
      return r;
    }

    default:
      // 记下来：每当 bridge 要一个我们还没做的接口，这里就留一行。
      // 攒够一波照着补，比猜它要什么靠谱。
      state.log(`[缺接口] ${action} ${JSON.stringify(params).slice(0, 200)}`);
      throw new Error(`不支持的 Api ${action}`);
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 8 * 1024 * 1024) raw = raw.slice(0, 8 * 1024 * 1024); });
    req.on('end', () => {
      if (!raw) return resolve({});
      // ① JSON —— 我们自己文档里写的姿势
      if (/^\s*[{[]/.test(raw)) {
        try { return resolve(JSON.parse(raw)); } catch (_) { /* 落到下面 */ }
      }
      // ② 表单 k=v&k=v —— OneBot 的老习惯，很多框架默认就这么发
      //
      // 2026-11-21：定的作者报「upload_private_file 一直说缺 file」，他们试了路径、
      // 反斜杠、file://、换参数名，全失败。查下来不是路径的错 —— 是锚只认 JSON，
      // 表单和 query 里的参数一个都没进来，所以永远「缺 file」。
      // 现在三种都吃：谁先来谁都行，别让人为了发个文件去猜姿势。
      if (raw.includes('=')) {
        try {
          const out = {};
          for (const [k, v] of new URLSearchParams(raw)) out[k] = v;
          if (Object.keys(out).length) return resolve(out);
        } catch (_) { /* 落到下面 */ }
      }
      // ③ 其它原样留着（老行为，别弄坏）
      resolve({ pathParams: raw });
    });
    req.on('error', () => resolve({}));
  });
}

/** URL 上的 ?a=1&b=2，合并进 params（body 优先，body 说得更明确） */
function queryParamsOf(url) {
  const qs = String(url || '').split('?')[1];
  if (!qs) return {};
  const out = {};
  try { for (const [k, v] of new URLSearchParams(qs.split('#')[0])) out[k] = v; } catch (_) {}
  return out;
}

// ---------------------------------------------------------------- 起服务

/**
 * @param {{httpPort?:number, wsPort?:number, session:object, login:{user_id:number,nickname:string}, log?:Function}} opt
 */
async function startOneBot(opt) {
  const { session, login } = opt || {};
  if (!session) throw new Error('没有会话，OneBot 起不来');
  state.session = session;
  state.login = { user_id: Number(login && login.user_id) || 0, nickname: (login && login.nickname) || '' };

  if (typeof opt.log === 'function') state.log = opt.log;

  // 登错号的代价很大 —— 会把另一个号顶下线，而且 bridge 会拿着错的号去发消息。
  // 2026-11-13 就中过一次：环境变量没传进来，静悄悄登成了 config 里的号。
  {
    const want = String(process.env.ANCHOR_UIN || '').trim();
    if (want && String(state.login.user_id) !== want) {
      state.log(`⚠️⚠️ 登错号了：要的是 ${want}，实际登的是 ${state.login.user_id}`);
      state.log(`⚠️⚠️ 多半是 ANCHOR_UIN 没传进 QQ 进程。这个号现在在替你说话，别当没看见`);
    } else if (want) {
      state.log(`登录号对上了：${want}`);
    }
  }

  const httpPort = Number(opt.httpPort) || 3000;
  const wsPort = Number(opt.wsPort) || 3001;
  // [anchorfork] 监听地址可配：qq-bridge 不在同一台机器时要 0.0.0.0
  const bindHost = String(opt.host || '127.0.0.1');

  // 状态页：浏览器打开 http://<host>:<httpPort>/ 就能看，不用翻日志
  const PKG_VERSION = (() => {
    try {
      return String(JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'version.json'), 'utf8')).version || '');
    } catch (_) { return ''; }
  })();
  const MCP_ON = (() => {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'config.json'), 'utf8')) || {};
      return !(c.mcp && c.mcp.enabled === false);
    } catch (_) { return true; }
  })();

  // 守护在不在。serve.mjs 会写 serve.pid —— 有它，「重启」才有意义：
  // 点一下退出去，serve 会把新的拉起来。没有它，点了就是真关掉。
  const servePidPath = process.env.SERVE_PID || path.join(ANCHOR_DIR, 'serve.pid');
  function supervisorInfo() {
    let pid = 0;
    try { pid = Number(String(fs.readFileSync(servePidPath, 'utf8')).trim()) || 0; } catch (_) { return { up: false, pid: 0 }; }
    if (!pid || pid === process.pid) return { up: false, pid: 0 };
    let up = false;
    try { up = fs.existsSync(`/proc/${pid}`); } catch (_) {}
    return { up, pid };
  }

  // 链那个进程在不在。锚不出钱管它，只是替面板看一眼。
  const chainLockPath = process.env.CHAIN_LOCK || path.join(os.homedir(), '.anchor', 'chain', 'chain.lock');
  function chainProcInfo() {
    let pid = 0;
    try { pid = Number(String(fs.readFileSync(chainLockPath, 'utf8')).trim()) || 0; } catch (_) { return { up: false, pid: 0 }; }
    if (!pid) return { up: false, pid: 0 };
    let up = false;
    try { up = fs.existsSync(`/proc/${pid}`); } catch (_) {}
    let rss = 0;
    try {
      const st = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const m = st.match(/VmRSS:\s+(\d+)\s+kB/);
      if (m) rss = Math.round(Number(m[1]) / 1024);
    } catch (_) {}
    return { up, pid, rss };
  }

  // ── 面板改配置 ─────────────────────────────────────────────────
  //
  // 只放白名单里的字段，别的键一概不碰 —— 这个口子能写文件，不能开成万能入口。
  // 写之前先备份成 config.json.bak-<时间>，写坏了还能捡回来。
  const CONFIG_FILE = path.join(ANCHOR_DIR, 'config.json');
  const CONFIG_EDITABLE = {
    uin: (v) => (/^\d{5,12}$/.test(String(v)) ? String(v) : (() => { throw new Error('uin 要 5~12 位数字'); })()),
    httpPort: (v) => portOf(v, 'httpPort'),
    wsPort: (v) => portOf(v, 'wsPort'),
    bindHost: (v) => String(v || '127.0.0.1'),
    mediaMaxMB: (v) => Math.max(1, Math.min(500, Number(v) || 50)),
    'contentGuard.mode': (v) => {
      const x = String(v || 'off');
      if (!['off', 'warn', 'block'].includes(x)) throw new Error('contentGuard.mode 只能是 off/warn/block');
      return x;
    },
    'mcp.enabled': (v) => !!v,
    'reverseWs.enabled': (v) => !!v,
    'reverseWs.url': (v) => String(v || ''),
    'rateLimit.enabled': (v) => !!v,
    'rateLimit.perGroupPerMin': (v) => Math.max(1, Math.min(200, Number(v) || 10)),
  };
  function portOf(v, name) {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error(name + ' 要是 1024~65535 的整数');
    return n;
  }
  function readConfigSafe() {
    try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) || {}; } catch (_) { return {}; }
  }
  function getPath(obj, key) {
    return key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  }
  function setPath(obj, key, val) {
    const parts = key.split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
  }
  function viewConfig(cfg) {
    const out = {};
    for (const k of Object.keys(CONFIG_EDITABLE)) out[k] = getPath(cfg, k);
    // 文件里没写的键给「现在实际生效的那个值」，别让人看见一片空白以为坏了
    if (out.bindHost == null) out.bindHost = bindHost;
    if (out['mcp.enabled'] == null) out['mcp.enabled'] = MCP_ON;
    return out;
  }

  // HTTP：收 bridge 的指令
  const httpServer = http.createServer(async (req, res) => {
    const rawPath = String(req.url || '').split('?')[0];

    // ---------------------------------------------------------------
    // /dl/<口令>/<名字> —— 给手机浏览器直接下的口子
    //
    // 为什么要有它：DSH 的文件卡片只有「预览」和「在文件管理器中显示」，
    // 后者要有桌面，手机里的容器没有桌面，点了只会弹一句没用的话。
    // 于是文件传不到手机上。
    //
    // 这里的口径：只认 ~/.anchor/dl.json 里登记过的路径。那份文件是我
    // （或者任何能碰容器的进程）写进去的，浏览器随手编一个口令读不到别的东西。
    // 口令 24 小时过期。
    // ---------------------------------------------------------------
    if (req.method === 'GET' && rawPath.startsWith('/dl/')) {
      const tok = rawPath.slice(4).split('/')[0];
      let reg = {};
      try { reg = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'dl.json'), 'utf8')) || {}; } catch (_) {}
      const rec = reg[tok];
      const age = rec ? Date.now() - Number(rec.at || 0) : 0;
      if (!rec || !rec.p || age > 24 * 3600 * 1000) {
        res.writeHead(410, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('这个链接过期了，或者没登记过');
      }
      let st = null;
      try { st = fs.statSync(rec.p); } catch (_) {}
      if (!st || !st.isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('文件不在了');
      }
      const nm = String(rec.n || path.basename(rec.p));
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': st.size,
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(nm)}`,
        'cache-control': 'no-store',
      });
      const rs = fs.createReadStream(rec.p);
      rs.on('error', (e) => {
        state.log('[下载口] 读文件失败：' + (e && e.message));
        try { res.destroy(); } catch (_) {}
      });
      rs.pipe(res);
      state.log(`[下载口] ${nm} 被取走了（${(st.size / 1048576).toFixed(1)}MB）`);
      return;
    }

    // 只看不动的几个入口，别掉进 OneBot 的 dispatch
    if (req.method === 'GET' && (rawPath === '/' || rawPath === '/status' || rawPath === '/status.json' || rawPath === '/logs' || rawPath === '/chain.json' || rawPath === '/manifest.json' || rawPath === '/icon.svg' || rawPath === '/bgm.mp3' || rawPath === '/panel')) {
      // 链的状态。链自己开在 3002，网页从 3000 过去是跨域 —— 由锚代拉一下，
      // 页面就只用跟一个口子打交道。链没跑就是 null，不是错。
      if (rawPath === '/chain.json') {
        let body = { ok: false, up: false };
        try {
          const port = Number(process.env.CHAIN_HEALTH_PORT) || 3002;
          const ac = new AbortController();
          const t = setTimeout(() => ac.abort(), 1500);
          const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: ac.signal });
          clearTimeout(t);
          if (r.ok) body = { up: true, ...(await r.json()) };
        } catch (_) { /* 链没跑 / 超时 —— 就当它不在 */ }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(body));
      }
      // 能装进手机桌面的那个小文件。name/icons 都在 sea-page 里，一处改两处对。
      if (rawPath === '/manifest.json') {
        try {
          const { manifest } = require('./sea-page.cjs');
          res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8' });
          return res.end(JSON.stringify(manifest(), null, 2));
        } catch (e) {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('manifest 出错：' + String((e && e.message) || e));
        }
      }
      // 背景音乐。用户自己的语音库放一首进来就有，没放就 404 —— 页面会安静地不显示那个按钮。
      if (rawPath === '/bgm.mp3') {
        try {
          const f = process.env.ANCHOR_BGM || path.join(ANCHOR_DIR, 'media', 'bgm.mp3');
          const st = fs.statSync(f);
          const range = String(req.headers.range || '');
          // 音频要能拖进度，得支持 Range。不接受的话 Safari 有时候干脆不播
          if (range) {
            const m = range.match(/bytes=(\d*)-(\d*)/);
            const start = m && m[1] ? Number(m[1]) : 0;
            const end = m && m[2] ? Number(m[2]) : st.size - 1;
            res.writeHead(206, {
              'content-type': 'audio/mpeg',
              'accept-ranges': 'bytes',
              'content-range': `bytes ${start}-${end}/${st.size}`,
              'content-length': end - start + 1,
              'cache-control': 'public, max-age=86400',
            });
            return fs.createReadStream(f, { start, end }).pipe(res);
          }
          res.writeHead(200, {
            'content-type': 'audio/mpeg',
            'accept-ranges': 'bytes',
            'content-length': st.size,
            'cache-control': 'public, max-age=86400',
          });
          return fs.createReadStream(f).pipe(res);
        } catch (_) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('没放背景音乐（放一首到 ~/.anchor/media/bgm.mp3）');
        }
      }
      if (rawPath === '/icon.svg') {
        try {
          const { iconSvg } = require('./sea-page.cjs');
          res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400' });
          return res.end(iconSvg());
        } catch (e) {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('图标出错：' + String((e && e.message) || e));
        }
      }
      if (rawPath === '/logs') {
        // 页面上那条「尾巴」。只给最近的几十行，不整份倒。
        const n = Math.max(1, Math.min(400, Number((String(req.url || '').split('?')[1] || '').replace(/^.*tail=/, '')) || 60));
        try {
          const f = path.join(ANCHOR_DIR, 'anchor.log');
          const st = fs.statSync(f);
          const want = Math.min(st.size, 96 * 1024);
          const fd = fs.openSync(f, 'r');
          const buf = Buffer.alloc(want);
          fs.readSync(fd, buf, 0, want, st.size - want);
          fs.closeSync(fd);
          const lines = buf.toString('utf8').split('\n').filter(Boolean).slice(-n).join('\n');
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end(lines);
        } catch (e) {
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('（读不到日志：' + String((e && e.message) || e) + '）');
        }
      }
      const snap = {
        anchorVersion: ANCHOR_VER,
        packageVersion: PKG_VERSION,
        login: Object.assign({}, state.login, {
          online: (globalThis.__anchorWatch ? globalThis.__anchorWatch.getOnline() : false),
          watch: (globalThis.__anchorWatch ? globalThis.__anchorWatch.getInfo() : null),
        }),
        startedAt: Date.now() - process.uptime() * 1000,
        httpPort,
        wsPort,
        bindHost,
        clients: state.clients ? state.clients.size : 0,
        groups: Array.isArray(state.groups) ? state.groups.length : 0,
        backlog: BACKLOG.size(),
        mcpOn: MCP_ON,
        msgTotal: state.msgTotal || 0,
        msgRate: msgStamps.filter((t) => Date.now() - t <= 60_000).length,
        // 谁在跑 —— 用户第一句永远是「它在跑吗」。QQ 进程是不存在的（锚替它跑），
        // 所以这一块要正面回答「为什么看不见 QQ」，别让人以为装错了。
        me: {
          pid: process.pid,
          rss: Math.round((process.memoryUsage().rss || 0) / 1048576),
          uptimeSec: Math.round(process.uptime()),
          node: process.version,
        },
        chain: chainProcInfo(),
        supervisor: supervisorInfo(),
      };
      try {
        if (rawPath === '/status.json') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ ok: true, ...snap }, null, 2));
        }
        if (rawPath === '/status') {
          // 老的那张表留着 —— 有些人的脚本在数它，别一脚踹掉
          const { renderStatus } = require('./status-page.cjs');
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          return res.end(renderStatus(snap));
        }
        if (rawPath === '/panel') {
          const { renderPanel } = require('./panel-page.cjs');
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          return res.end(renderPanel(snap));
        }
        const { renderSea } = require('./sea-page.cjs');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(renderSea(snap));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('状态页出错：' + String(e && e.message || e));
      }
    }
    // 重启锚。只认 POST，而且要有人在外面守着才肯退 ——
    // 没守护的话退出去就再也不会回来，那不叫重启，叫关机。
    if (rawPath === '/restart') {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: '只认 POST' }));
      }
      const sup = supervisorInfo();
      if (!sup.up) {
        res.writeHead(409, { 'content-type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({
          ok: false,
          error: '外面没有守护，退出去就回不来了。用 node serve.mjs 起的那种才支持重启。',
          supervisor: sup,
        }));
      }
      state.log(`面板点了重启（守护 pid ${sup.pid}，会自己拉回来）`);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, restarting: true, supervisor: sup.pid }));
      // 先让这个响应真的发出去，再退
      setTimeout(() => { try { process.exit(0); } catch (_) {} }, 350);
      return;
    }

    // 面板改配置。GET 只回白名单里的字段，POST 只写白名单里的字段。
    if (rawPath === '/config') {
      try {
        if (req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(JSON.stringify({ ok: true, values: viewConfig(readConfigSafe()), file: CONFIG_FILE }, null, 2));
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          const patch = (body && body.values) || {};
          const cur = readConfigSafe();
          const changed = [];
          const rejected = {};
          for (const [k, v] of Object.entries(patch)) {
            if (!Object.prototype.hasOwnProperty.call(CONFIG_EDITABLE, k)) { rejected[k] = '不在白名单'; continue; }
            try {
              const next = CONFIG_EDITABLE[k](v);
              if (JSON.stringify(getPath(cur, k)) !== JSON.stringify(next)) { setPath(cur, k, next); changed.push(k); }
            } catch (e) { rejected[k] = String((e && e.message) || e); }
          }
          if (!changed.length) {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ ok: true, changed: [], rejected, note: '没有要改的' }));
          }
          // 先备份，再写。写坏了还能捡回来。
          const bak = CONFIG_FILE + '.bak-' + Date.now();
          try { fs.copyFileSync(CONFIG_FILE, bak); } catch (_) {}
          fs.writeFileSync(CONFIG_FILE, JSON.stringify(cur, null, 2) + '\n');
          state.log(`面板改了配置：${changed.join('、')}（备份 ${path.basename(bak)}）`);
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ ok: true, changed, rejected, backup: path.basename(bak), needRestart: true }));
        }
        res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: '只认 GET / POST' }));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
      }
    }

    const action = String(req.url || '').replace(/^\/+/, '').split('?')[0];
    // 参数三个来路：URL 上的 query、body 里的 JSON、body 里的表单。
    // 后两个由 readBody 合一，query 在这儿并进去；同名时 body 说话算数。
    const params = { ...queryParamsOf(req.url), ...(await readBody(req)) };
    // MCP 走自己的那套（JSON-RPC），别掉进 OneBot 的 dispatch
    if (action === 'mcp') {
      // 开关：config.json → mcp.enabled。**默认开**，写 false 才关。
      // 为什么要这个开关：装了「定」的人不需要这层 —— 定自己有 40 多个 qq_* MCP 工具，
      // 两套同时挂着，模型会混着用、一句话发两遍，还会绕开定的状态机。
      let mcpOn = true;
      try {
        const c = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'config.json'), 'utf8')) || {};
        if (c.mcp && c.mcp.enabled === false) mcpOn = false;
      } catch (_) { /* 没配置就当开着 */ }
      if (!mcpOn) {
        try {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'MCP 关掉了（config.json 里 mcp.enabled: false）' }));
        } catch (_) {}
        return;
      }
      return mcpHandler.handleMcp(res, params, { dispatch, version: ANCHOR_VER });
    }
    const send = (obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(body);
    };
    try {
      const data = await dispatch(action, params || {});
      send({ status: 'ok', retcode: 0, data, message: '', wording: '' });
    } catch (e) {
      send({ status: 'failed', retcode: 200, data: null, message: String(e && e.message || e), wording: '' });
    }
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(httpPort, bindHost, resolve);
  });
  state.log(`OneBot HTTP 已就绪 http://${bindHost}:${httpPort}`);

  // 反向 WS：这次锚当客户端，去连框架的 WS 服务端
  // （AstrBot / NoneBot / koishi 都只认这个方向）
  try {
    let cfg = {};
    try {
      cfg = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'config.json'), 'utf8')) || {};
    } catch (_) {}
    const rw = cfg.reverseWs || {};
    // url 和 urls 都认；urls 是真的全连，不是只取第一个。
    //
    // 每条还能单独给 role。为什么要这个：koishi 那类实现可以把「发指令（API）」
    // 和「收事件（Event）」拆成两条连接，各自声明自己的角色。只声明 Universal
    // 的话它认，但拆开的时候两条都得各说各的。
    //
    // 写法三种，都认：
    //   "url":  "ws://..."                    → 一条，Universal
    //   "urls": ["ws://a", "ws://b"]           → 两条，都 Universal
    //   "urls": [{"url":"ws://a","role":"API"}, {"url":"ws://b","role":"Event"}]
    const rawList = Array.isArray(rw.urls) ? rw.urls : [rw.url];
    const rwList = rawList
      .map((x) => {
        if (typeof x === 'string') return { url: x.trim(), role: '' };
        if (x && typeof x === 'object') return { url: String(x.url || '').trim(), role: String(x.role || '').trim().toUpperCase() };
        return { url: '', role: '' };
      })
      .filter((e) => e.url);
    if (rw.enabled && rwList.length) {
      const { startReverseWs } = require(path.join(__dirname, 'reverse-ws.cjs'));
      // aiocqhttp（AstrBot 用的那层）握手时有硬规矩：
      // X-Self-ID 得是纯数字、X-Client-Role 得是 Universal/API/Event，缺一个直接 400。
      // 这两个头以前只能用户在 config 里自己写，现在默认带上，配的覆盖默认。
      const selfIdForWs = String((state.login && state.login.user_id) || '');
      const autoHeaders = {};
      if (/^\d+$/.test(selfIdForWs)) {
        autoHeaders['X-Self-ID'] = selfIdForWs;
        autoHeaders['X-Client-Role'] = 'Universal';
        autoHeaders['X-Client-Version'] = 'anchor';
      } else {
        state.log('反向 WS：拿不到自己的 QQ 号，X-Self-ID 没法带 —— AstrBot 这类会拒连');
      }
      state.reverses = [];
      for (const ep of rwList) {
        const rwUrl = ep.url;
        // aiocqhttp 认这三个拼法，大小写敏感：Universal / API / Event
        const ROLE_MAP = { API: 'API', EVENT: 'Event', UNIVERSAL: 'Universal' };
        const role = ROLE_MAP[ep.role] || 'Universal';
        const hdrs = { ...autoHeaders };
        if (autoHeaders['X-Client-Role']) hdrs['X-Client-Role'] = role;
        const idx = state.reverses.length;
        state.reverses.push(null);
        const handle = await startReverseWs({
          url: rwUrl,
          reconnectMs: rw.reconnectMs,
          headers: { ...hdrs, ...(rw.headers && typeof rw.headers === 'object' ? rw.headers : {}) },
          log: (...a) => state.log(...a),
          onAction: (action, params) => dispatch(action, params),
          onOpen: () => {
            // 连接可能比 await 先回来，挪到下一拍再取句柄，免得拿到 null
            setTimeout(() => {
              const r = state.reverses && state.reverses[idx];
              if (!r || !r.open) return;
              try {
                r.send({
                  post_type: 'meta_event',
                  meta_event_type: 'lifecycle',
                  sub_type: 'connect',
                  time: Math.floor(Date.now() / 1000),
                  self_id: state.login.user_id,
                });
                state.log(`反向 WS 连上并打过招呼了：${rwUrl}`);
              } catch (_) {}
            }, 0);
          },
        });
        state.reverses[idx] = handle;
        state.log(`反向 WS 起了第 ${idx + 1} 条（${role}）：${rwUrl}`);
      }
      state.reverse = state.reverses[0] || null;   // 老引用还认这个
    } else if (rw.enabled === false || !rwList.length) {
      // 没配就当没这回事，不打扰
    }
  } catch (e) {
    state.log('反向 WS 起不来（正向的不受影响）: ' + (e && e.message));
  }

  // WS：往外推事件
  try {
    const ws = await import('./ws-server.mjs');
    const wsServer = http.createServer((req, res) => { res.writeHead(200); res.end('anchor onebot ws'); });
    await new Promise((resolve, reject) => {
      wsServer.once('error', reject);
      wsServer.listen(wsPort, bindHost, resolve);
    });
    ws.attachWebSocket(wsServer, {
      path: '/',
      log: (...a) => state.log('[ws]', ...a),
      onConnection: (client) => {
        state.clients.add(client);
        state.log(`有客户端连上 WS，当前 ${state.clients.size} 个`);
        // 先把断线期间攒的消息补给它，再走正常流程
        try { flushBacklog(client); } catch (e) { state.log('补发积压失败: ' + (e && e.message)); }
        const close = () => {
          state.clients.delete(client);
          state.log(`客户端断开，剩 ${state.clients.size} 个`);
        };
        // 必须真的挂上 —— 2026-11-19 发现这里只定义没绑定，
        // 于是断开的连接永远留在 state.clients 里（554 次接入 0 次断开）。
        client.onClose = close;
        // OneBot 11 的 WS 也能发请求（{action, params, echo}）。
        // bridge 就是走这条路的 —— 不接住，它会干等 30 秒超时，然后把整段流程卡住。
        client.onMessage = async (raw) => {
          let msg = null;
          try { msg = JSON.parse(raw); } catch (_) { return; }
          if (!msg || typeof msg !== 'object') return;
          const action = String(msg.action || msg.method || '');
          if (!action) return;
          const params = msg.params || msg.data || {};
          const echo = msg.echo;
          try {
            const data = await dispatch(action, params);
            client.send(JSON.stringify({ status: 'ok', retcode: 0, data: data === undefined ? null : data, echo }));
          } catch (e) {
            client.send(JSON.stringify({
              status: 'failed',
              retcode: 200,
              data: null,
              message: String((e && e.message) || e),
              wording: String((e && e.message) || e),
              echo,
            }));
          }
        };
        try {
          if (typeof client.on === 'function') client.on('close', close);
          if (typeof client.once === 'function') client.once('close', close);
        } catch (_) {}
        // OneBot 的 life cycle 事件
        try {
          client.send(JSON.stringify({
            post_type: 'meta_event',
            meta_event_type: 'lifecycle',
            sub_type: 'connect',
            time: Math.floor(Date.now() / 1000),
            self_id: state.login.user_id,
          }));
        } catch (_) {}
      },
    });
    state.log(`OneBot WS 已就绪 ws://${bindHost}:${wsPort}`);
  } catch (e) {
    state.log('WS 服务起不来（HTTP 还能用）: ' + (e && e.message));
  }

  // 把收消息接到事件推送
  let msgService = null;
  try { msgService = session.getMsgService(); } catch (_) {}
  // 昵称兜底：登录回执里的 nickName 经常是空的（新版 QQ 不给），
  // 空着的话上层拿到的是一个「没名字的自己」。登完再问一次。
  (async () => {
    if (state.login.nickname) return;
    try {
      const svc = session.getProfileService();
      if (!svc || typeof svc.getUserDetailInfoByUin !== 'function') return;
      const me = String(state.login.user_id || '');
      if (!me) return;
      const r = await withTimeout(svc.getUserDetailInfoByUin(me), 8000, '查自己的昵称');
      const core = (r && r.detail && r.detail.simpleInfo && r.detail.simpleInfo.coreInfo) || {};
      const nick = core.nick || core.remark || '';
      if (nick) {
        state.login.nickname = String(nick);
        state.log('昵称补上了：' + nick);
      } else {
        state.log('昵称还是空的（getCoreInfo 也没给）');
      }
    } catch (e) {
      state.log('查昵称没成: ' + (e && e.message));
    }
  })();

  watchBuddyReq(session);

  if (msgService && typeof msgService.addKernelMsgListener === 'function') {
    msgService.addKernelMsgListener({
      onRichMediaDownloadComplete(info) { onPicDone(info); },
      onMsgInfoListUpdate(records) { onMsgInfoListUpdate(records); },
      onGroupFileInfoUpdate(info) { onGroupFileInfoUpdate(info); },
      // 2026-11-20 有人报「撤回了一条，锚这边没有任何事件」。
      // QQ 喊的是 (chatType, peerUid, seq) —— 参数顺序照 NapCat 的解法。
      // 不同版本可能换成对象，认一下形状再走。
      onMsgRecall(a, b, c) {
        try {
          if (a && typeof a === 'object') {
            pushRecallNotice(a.chatType, a.peerUid, a.msgSeq != null ? a.msgSeq : a.seq)
              .catch((e) => state.log('撤回事件推失败: ' + (e && e.message)));
          } else {
            pushRecallNotice(a, b, c)
              .catch((e) => state.log('撤回事件推失败: ' + (e && e.message)));
          }
        } catch (e) {
          state.log('撤回事件出错: ' + (e && e.message));
        }
      },
      async onRecvMsg(list) {
        const fwd = forwardCfg();
        for (const m of (list || [])) {
          try {
            const isGroup = Number(m && m.chatType) === 2;
            const gid = String((m && m.peerUin) || '');
            const sender = String((m && m.senderUin) || '');
            const isGameBot = !!(fwd.gameBot && sender === fwd.gameBot);
            // 游戏机器人出现过的群，后续玩家回复也要转发，献祭答案才拿得到。
            if (isGroup && isGameBot && gid) gameBotGroups.add(gid);
            // 非完整转发群只放行游戏机器人文本；游戏机器人出现过的群额外放行
            // 玩家纯文本（不下载媒体），让插件能采集其他人的供奉词。
            // 必须放在 toMessageEvent 之前，否则图片仍会触发 downloadMedia。
            let commandOnly = false;
            if (isGroup && fwd.groups.size && !fwd.groups.has(gid)) {
              if (isGameBot) {
                if (!HAT.textOf(m.elements) && !incomingHasRichContent(m.elements)) continue;
              } else {
                const mine = !!sender && sender === String(state.login.user_id || '');
                const cmd = HAT.textOf(m.elements).trim();
                // 重启后尚未见过游戏机器人也要转发；不把该群加入游戏群。
                const head = cmd.replace(/[\u200b\ufeff]/gu, '').trim().replace(/^／/u, '/').split(/\s+/u, 1)[0];
                commandOnly = fwd.groupCommands.has(head);
                if (!commandOnly && mine) {
                  if (!/^[\/／]收益(?:\s|$)/u.test(cmd) && !fwd.aliases.includes(cmd)
                      && !(gameBotGroups.has(gid) && /^[\/／](?:祭品|献祭|offer|offering)(?:\s|$)/iu.test(cmd))) continue;
                } else if (!commandOnly && !gameBotGroups.has(gid)) continue;
                if (!HAT.textOf(m.elements) && !incomingHasRichContent(m.elements)) continue;
              }
            }
            // 只有 imageGroups 里的群允许图片/文件/视频；其他群即使带文字，
            // 也只保留文字段，不下载媒体。
            const allowMedia = !commandOnly && (!isGroup || !fwd.images.size || fwd.images.has(gid)) &&
              !(isGroup && fwd.groups.size && !fwd.groups.has(gid) && sender === String(state.login.user_id || ''));
            // 撤回那边只给 seq，这里顺手把 seq→msgId 记下来
            rememberSeq(m);
            // 顺手记住谁是谁：QQ 的消息里带着 senderUid，回消息时直接用，
            // 就不用再去问 QQ 换 uid —— 那一步碰上非好友会一直挂着。
            if (m && m.senderUin && m.senderUid) {
              state.uinToUid.set(String(m.senderUin), String(m.senderUid));
            }
            // 拍一拍不是消息，是通知 —— 先拦下来，别当 message 推出去
            const pk = await pokeOf(m);
            if (pk) {
              const notice = toPokeNotice(pk);
              state.log(`[拍] ${pk.userId} 拍了 ${pk.targetId}` +
                (pk.groupId ? `（群 ${pk.groupId}）` : '（私聊）') +
                ` uid=${pk.fromUid}→${pk.toUid}`);
              pushEvent(notice);
              continue;
            }
            // 认不出来的「无发送者」消息留个底，免得下次又抓瞎
            if (m && (m.senderUin == null || String(m.senderUin) === '0' || String(m.senderUin) === '')) {
              try { state.log('[无发送者] ' + JSON.stringify(m).slice(0, 1200)); } catch (_) {}
            }
            const evt = await toMessageEvent(m, { allowMedia });
            if (!evt.message || !evt.message.length) {
              // 空段不推是对的，但得留下痕迹 —— 不然「收不到」和「推不出」分不清
              // 非图片群过滤掉的纯图片是预期行为，不刷日志。
              if (allowMedia) {
                state.log(`[空段] 从 ${m && m.senderUin} 来的一条，段是空的，不推。元素 keys=${JSON.stringify(
                  (m && m.elements || []).map((x) => Object.keys(x || {}).join('+')),
                ).slice(0, 200)}`);
              }
              continue;
            }
            state.log(`[推] ${evt.message_type} from ${evt.sender.user_id}：${JSON.stringify(evt.message).slice(0, 160)}`);
            pushEvent(evt);
          } catch (e) {
            state.log('推事件出错: ' + (e && e.message));
          }
        }
      },
    });
    state.log('收消息 → WS 事件，已接好');

  // 群列表要单独挂一个监听，它靠事件推，不靠返回值
  watchGroupList(session);
  } else {
    state.log('会话上没有 addKernelMsgListener，事件推不出去');
  }

  return { httpServer, state };
}

module.exports = { startOneBot, state, toMessageEvent, pushEvent, dispatch, toOb11Segments, segmentsToRawMessage, watchGroupList, downloadMedia, onPicDone, pokeOf, toPokeNotice, checkRate, rateCfg };
// fp:234aef55d5 · shore-under-moon
