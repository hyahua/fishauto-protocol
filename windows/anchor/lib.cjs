// [anchor:岸(An)] —— 这行别删，删了会被当成改版
'use strict';
// 锚 · Anchor —— 自己登录 QQ，不经过 NapCat
//
// 运行环境：QQ 的 Electron 主进程里（由 resources/app/anchor.js 引进来）
// 这一版只做「查明参数对不对」，不真登录：
//   dlopen → initConfig → connect → getLoginList
// 做完立刻把控制权交给 NapCat，她照常上线、一点都不受影响。
//
// 如果 getLoginList 能返回她的账号，说明 appid、版本、数据目录全对，
// 真正登录就只剩 quickLoginWithUin 一行的事。
//
// 开关：.anchor/anchor.probe 存在就到这一层；.anchor/anchor.step
// 里写 login 才会真的接管（默认不接管）。
// 日志：.anchor/anchor.log

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const crypto = require('node:crypto');

// 所有东西都在一个目录里，跟 QQ 装在哪无关。
// 默认 ~/.anchor；设了 ANCHOR_HOME 就用它 —— 一台机器跑两个号时，两份目录分开。
const HOME = os.homedir();
const DIR = process.env.ANCHOR_HOME
  ? path.resolve(String(process.env.ANCHOR_HOME).replace(/^~(?=$|[\\/])/, HOME))
  : path.join(HOME, '.anchor');
const CFG_FILE = path.join(DIR, 'config.json');
const LOG = path.join(DIR, 'anchor.log');
const PROBE_FLAG = path.join(DIR, 'anchor.probe');
const STEP_FILE = path.join(DIR, 'anchor.step');
const LOCK_FILE = path.join(DIR, 'anchor.lock');

try { fs.mkdirSync(DIR, { recursive: true }); } catch (_) {}

/** 配置读不到就用默认值，不抛错 */
function readConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
    return c && typeof c === 'object' ? c : {};
  } catch (_) {
    return {};
  }
}

/** 路径分隔参数：QQ 的 resources/app 由入口文件告诉我们 */
let APP_DIR = '';

// 入口会调这个，把 resources/app 的位置传进来
function setAppDir(d) { APP_DIR = d || ''; }

function log(msg) {
  const line = `[${new Date().toISOString()}] [anchor] ${msg}`;
  try { fs.appendFileSync(LOG, line + '\n'); } catch (_) {}
  try { console.log(line); } catch (_) {}
}

// 2026-11-21（2.5.16）：进程被 native 层带走时，JS 一句话都来不及说。
// 2.5.15 就死在「准备 session.init」之前，日志里半个字都没有，只能靠猜。
// 这三个钩子至少把最后一句话留下。
process.on('exit', (c) => { try { log('[退出] exit code = ' + c); } catch (_) {} });
process.on('uncaughtException', (e) => {
  try { log('[退出] uncaughtException: ' + (e && e.stack ? e.stack.split('\n').slice(0, 2).join(' | ') : e)); } catch (_) {}
});
process.on('unhandledRejection', (e) => {
  try { log('[退出] unhandledRejection: ' + (e && (e.message || e))); } catch (_) {}
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 想把 wrapper.node 装进来，只需要这一句 */

/**
 * 破冰的别名：QQ 改了名，锚不用改代码
 *
 * ~/.ice/aliases.json 里是 { 旧名: 新名 }。旧名拿不到就拿新名顶上。
 * 读不到、读坏了都不影响锚 —— 静默跳过。
 */
function applyAliases(ex) {
  try {
    const p = path.join(HOME, '.ice', 'aliases.json');
    if (!fs.existsSync(p)) {
      // 没有别名表是常态：QQ 没改过名就不需要它。
      // 但要说一句 —— 不说的话，用户永远不知道破冰到底有没有在工作
      log('破冰：还没有别名表（正常，QQ 没改过名）。真改了名，跑 tools/ice.mjs 生成一份');
      return ex;
    }
    const al = JSON.parse(fs.readFileSync(p, 'utf8'));
    let n = 0;
    for (const oldName of Object.keys(al)) {
      const newName = al[oldName];
      if (oldName && newName && !ex[oldName] && ex[newName]) {
        ex[oldName] = ex[newName];
        n++;
        log(`破冰别名：${oldName} → ${newName}`);
      }
    }
    if (n) log(`破冰别名：补了 ${n} 个名字`);
  } catch (e) {
    log(`破冰别名读不了（不影响锚）：${e && e.message}`);
  }
  return ex;
}

function loadWrapper() {
  const dir = APP_DIR || __dirname;
  const p = path.join(dir, 'wrapper.node');

  // Windows 加载 .node 时，只会在「exe 所在目录 / 系统目录 / PATH」里找它依赖的
  // 其他 DLL，不会去 resources/app 里找 —— Linux 有 $ORIGIN，Windows 没有对应物。
  // 所以先在 PATH 前面补上这两个目录，等于多给它两条路。补了不亏，没依赖也照跑。
  if (process.platform === 'win32') {
    const extra = [dir, path.dirname(dir)];
    const old = process.env.PATH || '';
    process.env.PATH = extra.join(path.delimiter) + path.delimiter + old;
  }

  const m = new Module(p, module);
  try {
    process.dlopen(m, p);
  } catch (e) {
    // 加载失败时自己算一遍：wrapper.node 要的符号，垫片 QQNT.dll 里缺哪几个。
    // 省得用户再去跑 tools/看导入表.mjs，把结果贴回来再等一轮。
    if (process.platform === 'win32') {
      try {
        const diag = require('./shim-diag.cjs');
        const shim = path.join(dir, 'QQNT.dll');
        const info = diag.diagnoseShim(p, shim);
        if (info) diag.reportShimDiag(info, { wrapper: p, shim }, log);
      } catch (_) { /* 诊断本身绝不能把原始错误盖掉 */ }
    }
    throw e;
  }
  return applyAliases(m.exports);
}

/** QQ 的版本从它自己的 package.json 读 —— 这是最准的，不用猜 */
/**
 * 挂「原始发包」的 hook。
 *
 * 干什么：把 wrapper 里收发 SSO 包那两个函数拦下来，让 sendSsoCmdReqByContend
 * 能拿回真正的 Buffer。不挂的话，响应的二进制会被转成字符串，非 ASCII 全变 U+FFFD
 * —— 合并转发的 SsoRecvLongMsg、群文件取链接，都是因为这个读不回来。
 *
 * 依赖两样：
 *   1. napi2native.<平台>.<架构>.node —— 干活的 native 模块
 *   2. napi2native.json —— QQ 各版本的内存偏移表
 *
 * **那个 .node 是 NapCat 编的，它自己的许可不允许再分发**，所以包里不带。
 * 要用的人自己从 NapCat 安装目录里拷一份到 ~/.anchor/ 下，没有也能跑，
 * 只是「原始发包」这个能力用不上。
 */
function hookPacket(qqVersion) {
  if (String(process.env.ANCHOR_PACKET_HOOK || '') === '0') {
    log('原始发包：环境变量关了，跳过');
    return false;
  }
  try {
    const arch = process.arch;
    const nodeFile = path.join(__dirname, `napi2native.${process.platform}.${arch}.node`);
    if (!fs.existsSync(nodeFile)) {
      // 2026-11-22：这条原来写「不影响别的功能」，误导性太强。
      // 没有它，「原始发包」整条通道降级，send_poke 这类包会被本地丢掉，
      // 表现成服务端回 145/236，排查半天找不到原因。
      log(`原始发包：缺少 ${path.basename(nodeFile)} —— 不是「不影响」！`
        + ' 拍一拍等走原始发包的功能会失败（包发不出去，却报成服务器拒绝）。'
        + ' 从 NapCat 安装目录拷一份同名文件到 ~/.anchor/ 即可。');
      return false;
    }
    // 2026-11-22：原来把「整份表不在」和「只缺这一版」报成同一句，会把人带偏
    // （看着像「只差一个版本号」，实际是文件都没有，怎么加版本号都不通）。分三种报。
    let table = null;
    let tableFileMissing = false;
    try {
      const all = JSON.parse(fs.readFileSync(path.join(__dirname, 'napi2native.json'), 'utf8'));
      table = all[`${qqVersion}-${arch}`];
    } catch (_) { tableFileMissing = true; }
    if (tableFileMissing) {
      log('原始发包：缺 napi2native.json（整份偏移表）—— 通道不可用，不是「只差一个版本号」。'
        + ' 这份表在 NapCat 的 packages/napcat-core/external/napi2native.json，'
        + ' 连同同目录的 napi2native.<平台>.<架构>.node 一起拷到 ~/.anchor/。');
      return false;
    }
    if (!table) {
      log(`原始发包：偏移表里没有 ${qqVersion}-${arch} 这一条 —— 只缺这一版。`
        + ' 补法见 README；拿邻近版本的偏移硬试会让锚崩（0xC0000005），别直接上。');
      return false;
    }
    const hook = require(nodeFile);
    if (typeof hook.setVerbose === 'function') hook.setVerbose(false);
    const ok = hook.initHook(table.send, table.recv);
    log('原始发包 hook：' + (ok ? '挂上了' : '没成'));
    if (ok) globalThis.__anchorPacketHook = true;
    return !!ok;
  } catch (e) {
    log('原始发包 hook 出错: ' + (e && e.message));
    return false;
  }
}

function readQQVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8'));
  return pkg.version;
}

/**
 * 拿 appid / qua。
 *
 * 2026-11-13 发现：**QQ 自己的 resources/app/package.json 里就带着 appid**，
 * 按平台分：
 *   "appid": { "win32": 537391474, "darwin": 537391499, "linux": 537391511, "ohos": ... }
 *
 * 那就不用维护外部表了 —— QQ 升级的时候它自己跟着更新，比任何表都准。
 * 表只当兜底（老版本 QQ 可能没这个字段）。
 */
function platKey() {
  if (process.platform === 'win32') return 'win32';
  if (process.platform === 'darwin') return 'darwin';
  if (process.platform === 'openharmony') return 'ohos';
  return 'linux';
}

/** 按 QQ 自己 package.json 里的信息拼 qua */
function quaOf(pkg, plat) {
  const prefix = { win32: 'V1_WIN_NQ', darwin: 'V1_MAC_NQ', linux: 'V1_LNX_NQ', ohos: 'V1_OHOS_NQ' }[plat] || 'V1_LNX_NQ';
  const ver = String((pkg && pkg.version) || '').split('-')[0];
  const build = String((pkg && pkg.buildVersion) || '').trim()
    || (String((pkg && pkg.version) || '').split('-')[1] || '');
  if (!ver) return '';
  return `${prefix}_${ver}_${build}_GW_B`;
}

// appid / qua 的解析全部搬去 appid.cjs —— 这里只留一个入口。
// 抄成三份就会出现「同一次安装报两个 appid」，2026-11-15 踩过。
const appidCore = require('./appid.cjs');

function resolveAppid(version, arch) {
  let cfg = {};
  try { cfg = readConfig() || {}; } catch (_) { /* 没配置就空着 */ }
  const r = appidCore.resolveAppid({
    appDir: APP_DIR || __dirname,
    version,
    arch,
    cfg,
  });
  if (!r) return null;
  if (r.warn) log('!! ' + r.warn);
  log(`appid=${r.appid}${r.qua ? ` qua=${r.qua}` : ''}（来自 ${r.from}）`);
  return r;
}

/** 这个目录最近一次被写过是什么时候（毫秒）。读不出来给 0。
 *
 * 为什么需要这个：2026-11-20 两台 Windows 都栽在「数据目录指错了地方」，
 * 而指错的那个目录里头 nt_qq_* 一应俱全 —— 因为它就是从真目录拷/junction 过去的。
 * **「有这些文件」不等于「这是 QQ 正在用的那个」。** 谁最近被写过，谁才是活的。
 */
function dirActivityMs(p) {
  let newest = 0;
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { return; }
    for (const name of names) {
      const fp = path.join(dir, name);
      let st;
      try { st = fs.statSync(fp); } catch (_) { continue; }
      if (st.mtimeMs > newest) newest = st.mtimeMs;
      if (st.isDirectory()) walk(fp, depth + 1);
    }
  };
  walk(p, 0);
  return newest;
}

/**
 * 问 QQ 要机器码。
 *
 * 2026-11-21：`initConfig` 里的 `machineId` 一直是硬编码的空字符串。
 * wrapper 上有 `NodeIKernelLoginService::getMachineGuid`（0 个参数），而 NT 的本地库
 * 用机器码派生密钥 —— 给空串等于给一把错钥匙。
 * 两台 Windows 的 `getLoginList` 都是 0 条（好样本能读到 2 条），差别可能就在这儿。
 *
 * 问不到就当空、跟以前一样，但日志里要说出来，别让人以为它是好的。
 */
async function askMachineId(login) {
  try {
    if (!login || typeof login.getMachineGuid !== 'function') {
      log('机器码：登录服务上没有 getMachineGuid');
      return '';
    }
    let g = login.getMachineGuid();
    if (g && typeof g.then === 'function') g = await g;
    let id = '';
    if (typeof g === 'string') id = g.trim();
    else if (g && typeof g === 'object') {
      id = String(g.machineId || g.guid || g.machineGuid || g.machineGuidStr || '').trim();
    }
    log('机器码：' + (id ? id.slice(0, 8) + '…（' + id.length + ' 位）' : '(空)'));
    return id;
  } catch (e) {
    log('机器码：问失败（' + (e && e.message) + '）');
    return '';
  }
}

/**
 * 从登录服务的杂项数据里把票据挖出来。
 *
 * 2026-11-21：扫码登录成功了，但 cfg 里的 a2 / d2 / d2Key 一直是硬编码空。
 * 「门推不开」可能就差这一样 —— 登录服务自己登完，手上应该存着票据。
 *
 * 只认长度 >= 16 的字符串，按名字认 a2 / d2 / d2key。
 * **不打值** —— 那些是凭据，进了日志就等于漏了。
 */
function pickTickets(obj) {
  const out = {};
  const seen = new Set();
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 4 || seen.has(o)) return;
    seen.add(o);
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (typeof v === 'string') {
        if (v.length >= 16) out[k] = v;
      } else if (v && typeof v === 'object') {
        walk(v, depth + 1);
      }
    }
  };
  walk(obj, 0);
  return out;
}

function pickTicket(tickets, names) {
  for (const n of names) if (tickets[n]) return tickets[n];
  const lower = {};
  for (const k of Object.keys(tickets)) lower[k.toLowerCase()] = tickets[k];
  for (const n of names) {
    const v = lower[n.toLowerCase()];
    if (v) return v;
  }
  return '';
}

/**
 * 从 QQ 的 app 目录往上退，找旁边的 `Tencent Files`。
 *
 * 2026-11-21：QQ 装在自定义目录时（`D:\QQ`），数据跟着安装目录走，
 * 在 `<安装根>\Tencent Files`。内核自己会这么算，但它在独立进程里算不出来
 * （base_path_prefix 空着）。这里替它算一遍。
 */
function guessDataDirNearApp() {
  try {
    const app = String((readConfig() || {}).appDir || process.env.ANCHOR_APP_DIR || '');
    if (!app) return '';
    let d = path.resolve(app);
    for (let i = 0; i < 6; i++) {
      const parent = path.dirname(d);
      if (parent === d) break;
      d = parent;
      const tf = path.join(d, 'Tencent Files');
      try { if (fs.statSync(tf).isDirectory()) return tf; } catch (_) {}
    }
  } catch (_) {}
  return '';
}

/**
 * 数据目录归一化 —— 2026-11-21，两台 Windows 的真实布局不一样。
 *
 *   默认安装：%APPDATA%\Tencent\QQNT\global\nt_db
 *             （QQNT 下面直接就是 global）
 *   自定义装 D 盘：D:\QQ\Tencent Files\nt_qq\global\nt_db
 *             （Tencent Files 下面先有一层 nt_qq）
 *
 * 而锚一直给 QQ 的是 `commonPath = dataPath + '\\global'`、`account_path = dataPath`。
 * 在 D 盘那种布局上，`D:\QQ\Tencent Files\global` **根本不存在** ——
 * 它一直在往一个不存在的目录写：扫码成功、本地一个字都没落、getLoginList 永远 0。
 * 空目录不算错误，所以它一声不吭，害我们查了十几轮。
 *
 * 规则：不管哪种布局，都归到「含 global 的那一层」：
 *   <p>\global\nt_db 在          → 就用 <p>
 *   <p>\nt_qq\global\nt_db 在    → 用 <p>\nt_qq
 */
function normalizeDataPath(p) {
  if (!p) return p;
  const has = (q) => { try { return fs.existsSync(q); } catch (_) { return false; } };
  if (has(path.join(p, 'global', 'nt_db'))) return p;
  const deep = path.join(p, 'nt_qq');
  if (has(path.join(deep, 'global', 'nt_db'))) return deep;
  // nt_db 还没建出来、但 nt_qq 在也算（第一次装、还没登录过的机器）
  if (has(path.join(deep, 'global'))) return deep;
  return p;
}

function resolveDataPath(ex) {
  const raw = resolveDataPathRaw(ex);
  const norm = normalizeDataPath(raw);
  if (norm !== raw) {
    log('数据目录归一化：' + raw + ' → ' + norm);
    log('  （这台是多账号布局，global 在 nt_qq 里面；之前拼的 ' + path.join(raw, 'global') + ' 不存在）');
  }
  return norm;
}

function resolveDataPathRaw(ex) {
  // 0) config.json 明确写了 dataPath 就听他的 —— 出过这档子事之后，
  //    得留一个「我不猜了，你说了算」的出口。
  try {
    const p = String(readConfig().dataPath || '').trim();
    if (p) {
      log('数据目录（config.json 的 dataPath）：' + p);
      return p;
    }
  } catch (_) {}

  // 1) 让 QQ 自己告诉我们它的数据在哪 —— 它最清楚
  try {
    const util = ex.NodeQQNTWrapperUtil && ex.NodeQQNTWrapperUtil.get
      ? ex.NodeQQNTWrapperUtil.get()
      : null;
    const p = util && typeof util.getNTUserDataInfoConfig === 'function'
      ? util.getNTUserDataInfoConfig()
      : '';
    if (p) {
      log('数据目录（QQ 自己说的）：' + p);
      return p;
    }
  } catch (e) {
    log('问数据目录失败: ' + (e && e.message));
  }

  // 2) 问不到 —— 这一步以前是「按平台猜一个，猜完接着跑」。
  //    2026-11-20 两台 Windows 就栽在这儿：猜出来的目录名字全对、内容是死的，
  //    自检那句「看着是真的」还给了个假的安心，然后人跑去怀疑 wrapper、垫片、版本。
  //    现在改成：列出所有候选，按「最近被写过」挑，并且把为什么挑它打在日志里。
  const home = os.homedir();
  const cands = [];
  const push = (label, p) => {
    if (!p) return;
    const key = path.resolve(p).toLowerCase();
    if (cands.some((c) => c.key === key)) return;
    cands.push({ label, p, key });
  };

  if (process.platform === 'win32') {
    const envRoaming = process.env.APPDATA || '';
    const userRoaming = path.join(home, 'AppData', 'Roaming');
    const localApp = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    push('APPDATA 环境变量', envRoaming ? path.join(envRoaming, 'Tencent', 'QQNT') : '');
    push('用户目录下的 Roaming', path.join(userRoaming, 'Tencent', 'QQNT'));
    push('LOCALAPPDATA', path.join(localApp, 'Tencent', 'QQNT'));

    // 单拎出来说：APPDATA 被改过这件事太隐蔽了，它会让锚无声地读到一个别处的目录
    if (envRoaming && path.resolve(envRoaming).toLowerCase() !== path.resolve(userRoaming).toLowerCase()) {
      log('!! 这个进程的 APPDATA 被指到了：' + path.resolve(envRoaming));
      log('!! 正常应该是：' + path.resolve(userRoaming));
      log('!! 如果这是个迁移/隔离出来的目录，QQ 那边可能根本不往这儿写 —— 见下面挑了哪个');
    }
  } else if (process.platform === 'darwin') {
    push('macOS 默认', path.join(home, 'Library', 'Containers', 'com.tencent.qq',
      'Data', 'Library', 'Application Support', 'QQ'));
  } else {
    push('Linux 默认', path.join(home, '.config', 'QQ'));
  }

  const exist = cands.filter((c) => {
    try { fs.accessSync(c.p); return true; } catch (_) { return false; }
  });
  for (const c of exist) c.at = dirActivityMs(c.p);
  exist.sort((a, b) => b.at - a.at);

  let pick = exist[0];
  if (!pick) {
    // 一个都不在：新建「用户目录下的 Roaming」那条，别在 APPDATA 里凭空造一个
    pick = (process.platform === 'win32')
      ? { label: '新建（用户目录）', p: path.join(home, 'AppData', 'Roaming', 'Tencent', 'QQNT'), at: 0 }
      : cands[0];
    log('!! 候选目录一个都不存在，新建：' + pick.p);
  }

  if (exist.length > 1) {
    log(`!! 问不到数据目录，有 ${exist.length} 个候选。按「最近被写过」挑，不看名字：`);
    for (const c of exist) {
      const when = c.at ? new Date(c.at).toISOString() : '读不出来';
      log(`     ${when}  ${c.p}  （${c.label}）`);
    }
  }
  log('问不到数据目录，用（' + pick.label + '）：' + pick.p);

  try { fs.mkdirSync(pick.p, { recursive: true }); } catch (_) {}

  // 活没活：多久没人写过。超过一周基本可以断定不是 QQ 正在用的那个
  if (pick.at > 0) {
    const days = (Date.now() - pick.at) / 86400000;
    if (days > 7) {
      log(`!! 这个目录已经 ${Math.round(days)} 天没人写过了 —— 它多半不是你 QQ 正在用的那个`);
      log('!! 用它起 session，七个回调大概率一个都不会来，端口也不会起');
      log('!! 想指定的话：在 config.json 里写 "dataPath": "真实路径"');
    }
  }

  // 「有没有 QQ 的东西」还是要看一眼，但它只能排除空目录，不能证明「这是活的」
  try {
    const names = fs.readdirSync(pick.p);
    const looksReal = names.some((n) => /^nt_qq_|^nt_db$|^nt_data$/i.test(n));
    if (!looksReal) {
      log('!! 这个数据目录里没有 QQ 的东西（nt_qq_* / nt_db / nt_data 一个都没有）');
      log('!! 在这一步之后 session 大概率起不来 —— 七个回调不会来，端口也不会起');
    } else {
      log('数据目录里有 QQ 的文件（' + names.slice(0, 3).join(', ') + ' …）'
        + '—— 注意这只说明「不是空目录」，不说明它是活的那个');
    }
  } catch (_) {}

  return pick.p;
}

/** 从 .qq-login.env 里读密码。读不到就返回空，绝不打印它。 */
/**
 * 拿能用的密码 md5（32 位 hex）。拿不到返回空字符串。
 *
 * 优先级：
 *   1. 环境变量 ANCHOR_PASSWORD_MD5   —— 已经是 md5，直接用
 *   2. 环境变量 ANCHOR_PASSWORD       —— 明文，当场转 md5，不落盘
 *   3. config.json 的 passwordMd5     —— 推荐，文件里只有哈希
 *   4. config.json 的 password        —— 老写法，兼容，会提示改
 *   5. ~/.anchor/.login.env           —— 更老的写法，兼容
 *
 * QQ 的 passwordLogin 本来就只要 md5，明文没有落盘的必要。
 * 测别的号时用环境变量，就别去动本号那份 config 了。
 */
/**
 * 这个 uin 有没有「属于它自己」的密码。
 *
 * 配置里通常只有一个号的密码。测别的号时如果拿这个密码去登，必然失败，
 * 而且 QQ 会直接判「安全风险、部分功能受限」——2026-11-13 我就这么把小号刷进风控。
 * 所以：只有 uin 跟配置/环境变量对得上，才允许走密码。
 */
function passwordFor(uin) {
  const want = String(uin || '').trim();
  // 不知道要登哪个号，就别把任何密码递出去
  if (!want) return '';
  const envUin = String(process.env.ANCHOR_UIN || '').trim();
  const cfgUin = String(readConfig().uin || '').trim();

  if (process.env.ANCHOR_PASSWORD || process.env.ANCHOR_PASSWORD_MD5) {
    if (envUin && want && envUin !== want) {
      log(`密码是给 ${envUin} 的，不拿来登 ${want}`);
      return '';
    }
    return readPasswordMd5();
  }

  if (cfgUin && want && cfgUin !== want) {
    log(`配置里只有 ${cfgUin} 的密码，不拿来登 ${want}`);
    return '';
  }
  return readPasswordMd5();
}

function readPasswordMd5() {
  const md5of = (t) => crypto.createHash('md5').update(String(t), 'utf8').digest('hex');

  const envMd5 = String(process.env.ANCHOR_PASSWORD_MD5 || '').trim();
  if (/^[a-fA-F0-9]{32}$/.test(envMd5)) return envMd5.toLowerCase();

  const envPw = process.env.ANCHOR_PASSWORD || '';
  if (envPw) return md5of(envPw);

  const c = readConfig();
  const fileMd5 = typeof c.passwordMd5 === 'string' ? c.passwordMd5.trim() : '';
  if (/^[a-fA-F0-9]{32}$/.test(fileMd5)) return fileMd5.toLowerCase();

  const filePw = typeof c.password === 'string' ? c.password.trim() : '';
  if (filePw) {
    log('config 里存的是明文密码 —— 这次能用，但建议改成 passwordMd5（文件里只留哈希）');
    return md5of(filePw);
  }

  try {
    const txt = fs.readFileSync(path.join(DIR, '.login.env'), 'utf8');
    for (const line of txt.split('\n')) {
      const m = /^\s*(?:NAPCAT_QUICK_PASSWORD|PASSWORD)\s*=\s*(.+?)\s*$/.exec(line);
      if (m) {
        let v = m[1];
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        log('.login.env 里存的是明文密码 —— 建议改成 passwordMd5');
        return md5of(v);
      }
    }
  } catch (_) {}
  return '';
}

/** QQ 引擎的全局回调桩（源码里 NodeIGlobalAdapter 就是一堆空函数） */
function buildGlobalAdapter() {
  return {
    onLog() {},
    onGetSrvCalTime() {},
    onShowErrUITips() {},
    fixPicImgType() {},
    getAppSetting() {},
    onInstallFinished() {},
    onUpdateGeneralFlag() {},
    onGetOfflineMsg() {},
  };
}

/**
 * 起引擎 = 把 QQ 的网络栈建起来。
 * 这一步漏了，快速登录会一直回「登录态已失效」——因为压根没连上服务器。
 * 上一版就是漏了它。
 */
function initEngine(ex, version, appidInfo, dataPathGlobal, basePrefix) {
  const engine = ex.NodeIQQNTWrapperEngine.get();
  if (!engine) throw new Error('拿不到 WrapperEngine');
  if (typeof engine.initWithDeskTopConfig !== 'function') {
    throw new Error('engine 上没有 initWithDeskTopConfig');
  }
  engine.initWithDeskTopConfig(
    {
      // 2026-11-21：这两行以前是 '' 和写死的 5（KLINUX）。
      // base_path_prefix 是内核算各种数据路径用的「根」—— 空着它就只按默认规则算（C 盘那套），
      // QQ 装在自定义目录的机器上永远算不到数据在哪。QQ 主进程启动时会自己填它。
      base_path_prefix: String(basePrefix || ''),
      // 平台编号：0 未知 / 1 安卓 / 2 iOS / 3 Windows / 4 macOS / 5 Linux。
      // 写死 5 等于在 Windows 上告诉内核「我是 Linux」。
      platform_type: ({ win32: 3, darwin: 4, linux: 5 })[process.platform] || 5,
      app_type: 4,
      app_version: version,
      os_version: os.release(),
      use_xlog: false,
      qua: appidInfo.qua,
      global_path_config: { desktopGlobalPath: dataPathGlobal },
      thumb_config: { maxSide: 324, minSide: 48, longLimit: 6, density: 2 },
    },
    buildGlobalAdapter()
  );
}

// ---------------------------------------------------------------- 扫码登录
//
// 锚是无头的，二维码得「吐」出来给人看：链接进 /login_state，图落成 PNG。
// NapCat 也只调 getQRCodePicture()，轮询是 QQ 内部做的，不用我们 startPolling。
//
// phase：idle 没事 / waiting 等扫 / scanned 扫了没确认 / ok 成了 / failed 失败

const qrState = {
  phase: 'idle',
  url: '',        // 解码链接，用户浏览器一开就出码
  png: '',        // 落盘的 PNG 路径
  at: 0,
  reason: '',
};

// 挂到全局，OneBot 那层的 /login_state 直接读它，不用绕循环 require
globalThis.__anchorQR = qrState;

function qrStore(arg) {
  const d = arg || {};
  qrState.phase = 'waiting';
  qrState.url = String(d.qrcodeUrl || '');
  qrState.at = Date.now();
  qrState.reason = '';
  if (qrState.url) log('[login] 二维码链接：' + qrState.url);
  try {
    let b64 = String(d.pngBase64QrcodeData || '');
    b64 = b64.replace(/^data:image\/png;base64,/, '');
    if (b64) {
      const out = path.join(DIR, '扫码.png');
      fs.writeFileSync(out, Buffer.from(b64, 'base64'));
      qrState.png = out;
      log('[login] 二维码图已存：' + out);
    }
  } catch (e) {
    log('[login] 存二维码图失败：' + (e && e.message));
  }
}

/** 登录服务的回调桩 —— QQ 只管调，名字对就行 */
// 登录服务连上的信号。
//
// 慢机器上 sleep(1200) 根本不够：快登会跑在「服务连上」之前，拿回 1006511
// 「登录系统连接异常」，然后被当成失败直接转扫码 —— 这就是「每次重启都要扫一次」的真凶。
// 改法：等 onLoginConnected 回调，别死等固定秒数。
const loginReady = { at: 0, waiters: [] };
function markLoginReady() {
  loginReady.at = Date.now();
  const ws = loginReady.waiters.splice(0);
  for (const w of ws) { try { w(); } catch (_) {} }
}
function waitLoginReady(ms) {
  if (loginReady.at) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (done) return; done = true; resolve(v); };
    loginReady.waiters.push(() => fin(true));
    const t = setTimeout(() => fin(false), ms);
    if (t && typeof t.unref === 'function') t.unref();
  });
}

/** 这次失败是不是「等一下就好」的暂态，而不是「登录态真没了」 ​​‌​​​‌‌​‌​​‌​‌​‌‌‌​‌‌‌‌​‌​‌​‌​‌‌‌​‌​‌​‌ */
function isTransientLoginFail(r) {
  if (!r) return true;
  const res = String(r.result == null ? '' : r.result);
  const msg = String((r.loginErrorInfo && r.loginErrorInfo.errMsg) || '');
  return res === '1006511' || res === 'timeout' ||
    /连接异常|正在连接|未连接|重复登录|系统忙/.test(msg);
}

function buildLoginListener(loggedInRef) {
  return {
    onLoginConnected() { log('[login] 服务已连接'); markLoginReady(); },
    onLoginConnecting() { log('[login] 连接中'); },
    onLoginDisConnected(...a) { log('[login] 断开了 ' + JSON.stringify(a)); },
    onLoginState(...a) { log('[login] 状态 ' + JSON.stringify(a)); },
    onQRCodeGetPicture(arg) { qrStore(arg); },
    onQRCodeLoginPollingStarted() { log('[login] 扫码轮询开始'); },
    onQRCodeLoginSucceed(r) {
      log('[login] 扫码登录成功 ' + JSON.stringify(r));
      loggedInRef.value = r;
    },
    onUserLoggedIn(...a) { watch.dupLogins = (watch.dupLogins || 0) + 1; watch.lastDupAt = Date.now(); log('[login] 已登录(重复登录) ' + JSON.stringify(a)); },
    onLoginFailed(...a) { log('[login] 登录失败 ' + JSON.stringify(a)); },
    onQRCodeSessionFailed(...a) {
      qrState.phase = 'failed';
      qrState.reason = '扫码会话失败：' + JSON.stringify(a).slice(0, 200);
      log('[login] ' + qrState.reason);
    },
    onPasswordLoginFailed(...a) { log('[login] 密码登录失败'); },
    onLogoutSucceed() { log('[login] 登出成功'); },
    onLogoutFailed() { log('[login] 登出失败'); },
    onLoginRecordUpdate(...a) { log('[login] 登录记录更新'); },
    onQQLoginNumLimited(...a) { log('[login] 登录次数受限'); },
    OnConfirmUnusualDeviceFailed(...a) { log('[login] 异常设备确认失败'); },
    onQRCodeSessionUserScaned() { qrState.phase = 'scanned'; log('[login] 已扫码，等确认'); },
    onQRCodeSessionQuickLoginFailed(...a) { log('[login] 快速登录失败 ' + JSON.stringify(a)); },
  };
}

/**
 * 探到这个程度就够判断了：参数对不对、能不能看到历史账号。
 * 不做任何会改动登录状态的事。
 */
async function probe() {
  log('==== 探底开始 ====');

  const ex = loadWrapper();
  log(`wrapper.node 已加载，${Object.keys(ex).length} 项导出`);

  const version = readQQVersion();
  const arch = process.arch;
  log(`QQ ${version} / ${arch}`);

  const appidInfo = resolveAppid(version, arch);
  if (!appidInfo) {
    log(`!! appid 表里没有 ${version}-${arch}，得自己算`);
    return { ok: false, reason: 'no-appid' };
  }
  log(`appid=${appidInfo.appid} qua=${appidInfo.qua}`);

  const dataPath = resolveDataPath(ex);
  const dataPathGlobal = path.join(dataPath, 'global');
  log(`数据目录 ${dataPath}`);

  const login = ex.NodeIKernelLoginService.get();
  log(`登录服务实例 ${login ? '拿到' : '空'}`);
  if (!login) return { ok: false, reason: 'no-login-service' };

  const machineId = await askMachineId(login);
  login.initConfig({
    machineId,
    appid: String(appidInfo.appid),
    platVer: os.release(),
    commonPath: dataPathGlobal,
    clientVer: version,
    hostName: os.hostname(),
    externalVersion: false,
  });
  log('initConfig 完成');

  const ref = { value: null };
  login.addKernelLoginListener(buildLoginListener(ref));
  login.connect();
  log('已连上登录服务');

  await sleep(1500);

  let list = null;
  try {
    list = await login.getLoginList();
    log('getLoginList -> ' + JSON.stringify(list).slice(0, 600));
  } catch (e) {
    log('getLoginList 抛了: ' + (e && e.message));
  }

  const accounts = (list && list.LocalLoginInfoList) || [];
  log(`历史账号 ${accounts.length} 个` +
    (accounts.length ? '：' + accounts.map((a) => `${a.uin}(${a.nickName || '?'})`).join(', ') : ''));

  log('==== 探底结束 ====');
  return { ok: accounts.length > 0, accounts, appidInfo, dataPath };
}

/**
 * 单实例锁。QQ 启动时会有不止一个进程执行到 main，
 * 两个进程同时去快速登录，会互相把对方挤下线 —— 上一版就是这么失败的。
 */
function acquireLock() {
  try {
    const old = fs.readFileSync(LOCK_FILE, 'utf8').trim();
    if (old) {
      const pid = Number(old);
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch (_) {}
      if (alive) {
        log(`锁被 pid=${pid} 占着（还活着）—— 上一个锚还在跑，本进程不登录`);
      log('  同一个 QQ 号只能有一个协议端在线。要换版本，先把上一个停掉再起。');
        return false;
      }
      log(`锁里的 pid=${pid} 已经死了，接管`);
    }
  } catch (_) {}
  try {
    fs.writeFileSync(LOCK_FILE, String(process.pid));
  } catch (e) {
    log('写锁失败: ' + (e && e.message));
    return false;
  }
  process.on('exit', () => {
    try {
      if (fs.readFileSync(LOCK_FILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(LOCK_FILE);
    } catch (_) {}
  });
  return true;
}

/**
 * 诊断：把 native 传回来的东西压成一行。
 * native 对象可能是循环引用、可能是 Proxy，Stringify 会炸，所以只取类型和浅层字段。
 * 这一整段只在排查会话初始化用，压完日志嫌吵就可以删。
 */
const DIAG = process.env.ANCHOR_DIAG !== '0';   // 默认开；设 ANCHOR_DIAG=0 关掉
function diag(v, depth) {
  depth = depth || 0;
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  const t = typeof v;
  if (t === 'string') { const x = v.length > 90 ? v.slice(0, 90) + '…' : v; return JSON.stringify(x); }
  if (t === 'number' || t === 'boolean' || t === 'bigint') return String(v);
  if (t === 'function') return 'fn';
  if (t === 'symbol') return String(v);
  if (depth >= 2) return t;
  if (Array.isArray(v)) return '[' + v.length + ']' + (v.length ? ':' + diag(v[0], depth + 1) : '');
  try {
    const ks = Object.keys(v).slice(0, 14);
    if (!ks.length) return '{}';
    return '{' + ks.map((k) => k + ':' + diag(v[k], depth + 1)).join(',') + '}';
  } catch (_) { return t; }
}
function dlog() {
  if (!DIAG) return;
  try { log('[诊断] ' + Array.prototype.map.call(arguments, (x) => typeof x === 'string' ? x : diag(x)).join(' ')); } catch (_) {}
}
/** 把一个对象（含原型链）上所有方法名列出来 —— 用来确认这个版本到底有没有某个接口 */
function methodNames(o) {
  const out = [];
  try {
    let cur = o, guard = 0;
    while (cur && cur !== Object.prototype && guard++ < 8) {
      for (const k of Object.getOwnPropertyNames(cur)) if (!out.includes(k)) out.push(k);
      cur = Object.getPrototypeOf(cur);
    }
  } catch (_) {}
  return out;
}

/** 会话初始化要的三个桩（源码里全是空函数） */
function buildSessionListener(ref) {
  // 「会话就绪」不认死一个回调。
  //
  // 2026-11-20 一台 Windows + QQ 9.9.33-52230 上：扫码登录成功、session.init 也调了、
  // msf 也报到线，但 `onOpentelemetryInit` 一次都没来 —— 于是 ref.ready 永远 false，
  // 等满 25 秒放弃，3000/3001 一个都不起。人看到的是「锚不工作」，其实登录是通的。
  //
  // 所以现在有几个信号认几个。旧的（opentelemetry）还在，只是不再是唯一的一条。
  const mark = (why) => {
    if (ref.ready) return;
    ref.ready = true;
    log(`[session] 就绪（${why}）`);
  };
  ref.mark = mark;   // 外面那个等待循环要用
  return {
    onNTSessionCreate() { dlog('回调 onNTSessionCreate'); },
    onGProSessionCreate() { dlog('回调 onGProSessionCreate'); },
    onSessionInitComplete() { dlog('回调 onSessionInitComplete'); log('[session] 初始化完成'); mark('onSessionInitComplete'); },
    onOpentelemetryInit(info) {
      dlog('回调 onOpentelemetryInit', info);
      const ok = !!(info && info.is_init);
      log(`[session] opentelemetry is_init=${ok}`);
      if (ok) mark('opentelemetry');
    },
    onUserOnlineResult() { dlog('回调 onUserOnlineResult'); mark('onUserOnlineResult'); },
    onGetSelfTinyId() { dlog('回调 onGetSelfTinyId'); mark('onGetSelfTinyId'); },
  };
}

function buildDependsAdapter() {
  return {
    // 2026-11-20 实测：Linux 上每次启动都是「状态 1，原因 0」，
    // 紧接着 0.9 秒后 onOpentelemetryInit 就来了、就绪。
    // 所以 1 **不是断线**，是初始/未连上那一步。别拿它当失败信号。
    onMSFStatusChange(statusType, changeReasonType) {
      dlog('depends onMSFStatusChange', { statusType, changeReasonType });
      log(`[msf] 状态 ${statusType}，原因 ${changeReasonType}`);
    },
    onMSFSsoError(code, desc) {
      dlog('depends onMSFSsoError', { code, desc });
      log(`[msf] sso 出错 ${code} ${desc}`);
      // 2026-11-23：-10003 / -10004 是「票据被服务器作废」，不是网络抖动。
      // 以前这里只打日志，msf 层照报 2（已连接），看护就永远以为她还在线。
      // 现在交给看护记账，第一次就把状态翻成离线 —— 宁可报早，不报假好消息。
      try {
        const n = Number(code);
        if (n === -10003 || n === -10004) {
          const w = globalThis.__anchorWatch;
          if (w && typeof w.markSsoDead === 'function') w.markSsoDead(n, String(desc || ''));
        }
      } catch (_) {}
    },
    getGroupCode() { dlog('depends getGroupCode'); return ''; },
    onSendMsfReply(seq, cmd, uk1, uk2, rsp) { dlog('depends onSendMsfReply', { seq, cmd, uk1, uk2 }); },
  };
}

function buildDispatcher() {
  return {
    dispatchRequest() { dlog('disp dispatchRequest'); },
    dispatchCall() { dlog('disp dispatchCall'); },
    dispatchCallWithJson() { dlog('disp dispatchCallWithJson'); },
  };
}

/**
 * 会话初始化。登录成功之后才做这一步。
 * 配置是照源码一条条抄的，空字符串的地方 QQ 内部会自己填（a2/d2 那些）。
 */
async function initSession(ex, session, startupSession, selfInfo, appidInfo, version, dataPath) {
  const login = ex.NodeIKernelLoginService.get();
  // 2026-11-21：这里原来是同步调的 `login.getMachineGuid() || ''` —— 如果它返回 Promise，
  // 拿到的就是个对象，`guid.length` 是 undefined，后面全错。现在统一走 askMachineId。
  let guid = await askMachineId(login);

  // 票据：先问登录服务要一份，能挖出来就塞进 cfg；挖不出来就还是空（跟以前一样）
  let tickets = {};
  try {
    if (typeof login.getLoginMiscData === 'function') {
      let misc = login.getLoginMiscData();
      if (misc && typeof misc.then === 'function') misc = await misc;
      tickets = pickTickets(misc);
      const keys = Object.keys(tickets);
      log('[票据] getLoginMiscData 拿到 ' + keys.length + ' 个字段：' + (keys.length ? keys.join(',') : '(空)'));
    } else {
      log('[票据] 登录服务上没有 getLoginMiscData');
    }
  } catch (e) {
    log('[票据] getLoginMiscData 抛了：' + (e && e.message));
  }
  if (guid && guid.length >= 20 && !guid.includes('-')) {
    guid = guid.slice(0, 8) + '-' + guid.slice(8, 12) + '-' + guid.slice(12, 16)
      + '-' + guid.slice(16, 20) + '-' + guid.slice(20);
  }

  // 2026-11-21（2.5.16）：NapCat 是数据根下的兄弟目录，不在 nt_qq 里面。
  // 归一化把 dataPath 推到了 ...\nt_qq，下载目录不能跟着进去 —— 那个路径不存在。
  const dlRoot = path.basename(dataPath).toLowerCase() === 'nt_qq' ? path.dirname(dataPath) : dataPath;
  const downloadPath = path.join(dlRoot, 'NapCat', 'temp');
  try { fs.mkdirSync(downloadPath, { recursive: true }); } catch (_) {}

  // 平台编号要对上 QQ 自己的枚举 —— 这里以前写死成 5（KLINUX）。
  //
  // 2026-11-20 一台 Windows 11 + QQ 52230：扫码登录成功、session.init 调了、
  // startupSession.start() 也调了，然后 onOpentelemetryInit 一次都不来，
  // 25 秒后 session 就绪 = false，端口一个都不起。两个 QQ 版本表现一模一样。
  // 同一份代码在 Linux 上跑得好好的 —— 差别只有这个 5。
  //
  // QUA 的 PlatformType：0 未知 / 1 安卓 / 2 iOS / 3 Windows / 4 macOS / 5 Linux。
  // 在 Windows 上告诉它「我是 Linux」，它内部按 Linux 那套走，回调自然等不到。
  const PLATFORM_TYPE = ({ win32: 3, darwin: 4, linux: 5 })[process.platform] || 5;
  log(`平台类型 ${PLATFORM_TYPE}（${process.platform}）`);

  const cfg = {
    selfUin: String(selfInfo.uin),
    selfUid: String(selfInfo.uid),
    desktopPathConfig: { account_path: dataPath },
    clientVer: version,
    a2: pickTicket(tickets, ['a2', 'A2']),
    d2: pickTicket(tickets, ['d2', 'D2']),
    d2Key: pickTicket(tickets, ['d2key', 'd2Key', 'D2Key']),
    machineId: guid,
    platform: PLATFORM_TYPE,
    platVer: os.release(),
    appid: String(appidInfo.appid),
    rdeliveryConfig: {
      appKey: '',
      systemId: 0,
      appId: '',
      logicEnvironment: '',
      platform: PLATFORM_TYPE,
      language: '',
      sdkVersion: '',
      userId: '',
      appVersion: '',
      osVersion: '',
      bundleId: '',
      serverUrl: '',
      fixedAfterHitKeys: [''],
    },
    defaultFileDownloadPath: downloadPath,
    deviceInfo: {
      guid,
      buildVer: version,
      localId: 2052,
      devName: os.hostname(),
      devType: os.type(),
      vendorName: '',
      osVer: os.release(),
      vendorOsName: os.type(),
      setMute: false,
      vendorType: 0, // KNOSETONIOS
    },
    deviceConfig: '{"appearance":{"isSplitViewMode":true},"msg":{}}',
  };

  const ref = { ready: false };
  dlog('cfg =', cfg);
  dlog('session 上有这些：', methodNames(session).join(','));
  try { dlog('startupSession 上有这些：', methodNames(startupSession).join(',')); } catch (_) {}
  // 2026-11-21（2.5.16）：disableIpDirect 这一版**先不调**。
  //
  // 2.5.15 的日志证明崩点在 `准备 session.init …` 之前 —— 而那一小段里只有两处新东西：
  // 这里调 disableIpDirect(true)，和下面那几个服务的问话。两个都在 init 之前碰 session，
  // 而那时候 session 还没初始化完。try/catch 抓不住 native abort，进程直接没了，
  // 连「准备 session.init」都没打出来。
  //
  // 所以：先只报「有没有这个口子」，不动手。等能跑回 70 秒了，再一个一个往回加。
  log('session 上有 disableIpDirect：'
    + (typeof session.disableIpDirect === 'function' ? '有（这一版先不调）' : '没有'));

  // 2026-11-21（2.5.19）：给「柜子」照个相。
  //
  // 内核现在会说 `db init failed` 了，但没说哪个 db、为什么。
  // 这一段全是纯 fs 操作（不碰 wrapper），把三种原因分开：
  //   路径错   -> 目录不存在
  //   权限错   -> 目录/文件读不了、写不了
  //   库本身   -> 文件在、能读，但头不对或者解不开
  // 2026-11-21（2.5.23）：真写测试挪到门口去了（doLogin 的 cfgPinned 分支）。
  // 原来放在这里（initSession 内）—— 而 initSession 要等登录成功才被调用。
  // 柜子写不进去的时候，锚根本走不到登录成功，于是这条探针永远不触发。
  // 恰好是最需要它的时候打不出来。现在门口有，这里只管拍照。
  try {
    const probeDir = (label, p) => {
      log(`[柜子] ${label} = ${p || '(空)'}`);
      if (!p) return;
      let st = null;
      try { st = fs.statSync(p); } catch (_) {}
      if (!st) { log('        ✗ 不存在'); return; }
      log('        ✓ 存在' + (st.isDirectory() ? '（目录）' : ''));
      try { fs.accessSync(p, fs.constants.W_OK); log('        ✓ 可写'); }
      catch (e) { log('        ✗ 不可写：' + (e && e.message)); }
    };
    // 2026-11-21（2.5.21）：这里原来写的是 dataPathGlobal —— 那是 doLogin 里的变量，
    // initSession 里压根没有。整段被 catch 吞了，结果只打了一行就没了。
    const _commonPath = path.join(dataPath, 'global');
    probeDir('account_path', dataPath);
    probeDir('commonPath ', _commonPath);
    const ndb = path.join(_commonPath, 'nt_db');
    probeDir('nt_db      ', ndb);
    try {
      const files = fs.readdirSync(ndb);
      log('        nt_db 里 ' + files.length + ' 个：' + files.join(', '));
    } catch (e) { log('        列不出来：' + (e && e.message)); }
    for (const f of ['login.db', 'sign.db', 'bc_09.db', 'Registry.db']) {
      const fp = path.join(ndb, f);
      try {
        const st = fs.statSync(fp);
        log(`        ${f}  ${st.size}B  ${st.mtime.toISOString()}`);
      } catch (_) { log(`        ${f}  没有`); }
    }
    // 能不能读 —— 能读出来就排除权限问题
    for (const f of ['login.db', 'sign.db']) {
      try {
        const fd = fs.openSync(path.join(ndb, f), 'r');
        const buf = Buffer.alloc(48);
        fs.readSync(fd, buf, 0, 48, 0);
        fs.closeSync(fd);
        const asc = buf.subarray(0, 32).toString('latin1').replace(/[^\x20-\x7e]/g, '.');
        log(`        ${f} 头 32 字节：${asc}`);
      } catch (e) { log(`        ${f} 读不出来：` + (e && e.message)); }
    }
  } catch (e) {
    // 2026-11-21：诊断段的 catch 不许再是空的。
    // 它把「我查了但失败了」和「我压根没查」变成同一种表现 —— 都是没输出。
    log('[柜子] 检查抛了：' + (e && e.message));
  }

  log('准备 session.init …');
  try {
    const _ret = session.init(cfg, buildDependsAdapter(), buildDispatcher(), buildSessionListener(ref));
    dlog('session.init 返回：', _ret);
    log('session.init 已调用');
  } catch (e) {
    log('session.init 抛了: ' + (e && e.stack ? e.stack.split('\n')[0] : e));
    return false;
  }

  try {
    if (startupSession && typeof startupSession.start === 'function') {
      startupSession.start();
      log('startupSession.start()');
    } else if (typeof session.startNT === 'function') {
      try { session.startNT(0); } catch (_) { session.startNT(); }
      log('session.startNT()');
    }
  } catch (e) {
    log('启动会话失败: ' + (e && e.message));
  }

  // 2026-11-21（2.5.16）：只读探询全部挪到 startupSession.start() 之后。
  // 2.5.15 证明在 init 之前碰 session 会让进程直接消失（native abort，catch 不住）。
  // 而且每一问之前先打一行 —— 真崩了也知道是谁干的。
  // 2026-11-21（2.5.17）：getAccountPath 和 getLoginMiscData 都断言 argc == 1 ——
  // 它们各要一个参数，我们一直传 0 个。而我们最缺的两样，正好各对应一个口子：
  //   getAccountPath(?)    —— 它认为的账号路径
  //   getLoginMiscData(?)  —— 登录杂项数据（a2 / d2 可能就在里面）
  //
  // 参数是什么不知道，挨个试。顺序按「最可能」到「最不可能」：
  // 先 uin 字符串（这两个方法都是按账号的语义），再 uid，再空串，最后才试数字。
  // 每一试之前先打一行 —— 真被带走了，最后那行就是答案。
  const argCands = [
    ['uin 字符串', String(cfg.selfUin || '')],
    ['uid 字符串', String(cfg.selfUid || '')],
    ['空字符串', ''],
    ['uin 数字', Number(cfg.selfUin) || 0],
    ['数字 1', 1],
  ];
  if (typeof session.getAccountPath === 'function') {
    for (const [label, arg] of argCands) {
      log(`→ 试 session.getAccountPath(${label})`);
      try {
        let r = session.getAccountPath(arg);
        if (r && typeof r.then === 'function') r = await Promise.race([r, sleep(1500).then(() => '（没答）')]);
        log('   = ' + (typeof r === 'string' ? r : JSON.stringify(r)));
      } catch (e) { log('   抛了：' + (e && e.message)); }
    }
  } else {
    log('session 上没有 getAccountPath');
  }

  const loginMisc = (() => { try { return ex.NodeIKernelLoginService.get(); } catch (_) { return null; } })();
  if (loginMisc && typeof loginMisc.getLoginMiscData === 'function') {
    for (const [label, arg] of argCands) {
      log(`→ 试 login.getLoginMiscData(${label})`);
      try {
        let r = loginMisc.getLoginMiscData(arg);
        if (r && typeof r.then === 'function') r = await Promise.race([r, sleep(1500).then(() => '（没答）')]);
        if (r && typeof r === 'object') {
          const keys = Object.keys(r);
          log('   = 有对象' + (keys.length ? '，字段：' + keys.join(',') : '（空对象）'));
        } else {
          log('   = ' + String(r).slice(0, 300));
        }
      } catch (e) { log('   抛了：' + (e && e.message)); }
    }
  } else {
    log('登录服务上没有 getLoginMiscData');
  }

  if (typeof session.getCacheErrLog === 'function') {
    log('→ 问 session.getCacheErrLog()');
    try {
      let r = session.getCacheErrLog();
      if (r && typeof r.then === 'function') r = await Promise.race([r, sleep(1500).then(() => '（没答）')]);
      const show = (typeof r === 'string') ? r.slice(0, 400)
        : (r && typeof r === 'object' ? JSON.stringify(r).slice(0, 400) : String(r));
      log('   getCacheErrLog() = ' + show);
    } catch (e) { log('   getCacheErrLog() 抛了：' + (e && e.message)); }
  }
  for (const fn of ['getTicketService', 'getDbToolsService', 'getLockService']) {
    if (typeof session[fn] !== 'function') continue;
    log('→ 问 session.' + fn + '()');
    try {
      const svc = session[fn]();
      log('   ' + fn + '() → ' + (svc ? '有对象，方法：' + methodNames(svc).slice(0, 30).join(',') : '空'));
    } catch (e) { log('   ' + fn + '() 抛了：' + (e && e.message)); }
  }

  // 等回调。但回调不一定来（见 buildSessionListener 上面那段），
  // 所以每 4 秒也自己探一下：会话服务能返回东西，就当它起来了。
  // 探针只读、不写，探失败不算错 —— 有的版本就是不实现这些方法。
  // 补调（onLine / updateTicket 挨个试参数）2026-11-21 全部撤掉。
  // 理由：那台 Windows 的日志停在 [8s]，本该接着打的 [10s] 再也没来 ——
  // 崩点就在 updateTicket({})。补调从来没换来一次「会话醒来」，倒先把进程带走了。
  // 这一版只留 MSF 诊断：它不动手，只报数。
  let probed = '';
  let lastMsf = null;
  // 2026-11-21：25 秒 → 70 秒。上一版只看见 8 秒就崩了，
  // 分不清是「MSF 连不上」还是「还没等到」。这次跑满一分多钟，一秒一报。
  for (let i = 0; i <= 70 && !ref.ready; i++) {
    if (i > 0) await sleep(1000);
    if (ref.ready) break;
    {
      try {
        // 2026-11-21：这段以前只打 dlog，而且「拿不到服务」时一声不吭 ——
        // 那台机器的日志里 34 行一条 MSF 都没有，分不清是「没打」还是「没有服务」。
        // 改成一定用 log，而且拿不到也说出来。
        let _msf = null;
        try { _msf = (typeof session.getMSFService === 'function') ? session.getMSFService() : null; } catch (e) { log(`[${i}s] getMSFService() 抛了：${e && e.message}`); }
        if (_msf && typeof _msf.getMsfStatus === 'function') {
          let st = '?';
          try { st = _msf.getMsfStatus(); } catch (e) { st = '抛:' + (e && e.message); }
          const _chg = (lastMsf !== null && String(st) !== String(lastMsf)) ? `   ← 变了（之前是 ${lastMsf}）` : '';
          log(`[${i}s] getMsfStatus() = ${st}${_chg}`);
          lastMsf = st;
          // 第一次拿到服务时，把 IP / 网络相关的方法都试一遍（只调 get/is 开头的 0 参数方法）。
          // 2026-11-21：wrapper 里有一句「ip racing failed」和「best_ip_type」，
          // 说明 MSF 是「多个 IP 同时赛跑、选最快的」。想知道它赛跑完了没有、选了谁，
          // 得从这些方法里问。
          if (!globalThis.__msfProbed) {
            globalThis.__msfProbed = true;
            const names = methodNames(_msf);
            log(`[${i}s] MSF 服务的方法：` + names.join(','));
            // 单独把能「设」的列出来 —— 这版要是真有 setCurrentUsedIPType 之类，
            // 那就是能强行指定 IPv4 的口子，比什么都值钱。
            const setNames = names.filter((n) => /^set|^config/i.test(n) || (/ip/i.test(n) && /set/i.test(n)));
            if (setNames.length) log(`[${i}s] MSF 上能设的相关方法：` + setNames.join(','));
            // 2026-11-21：光靠正则抓不全。这几个是最值钱的，点名要：
            // currentSSOIP / currentSSOAddr 说它现在连哪个 IP，isConnecting 说有没有在连，
            // getBadNetReason 说为什么坏，currentRtt 说延迟。
            const named = ['currentSSOIP', 'currentSSOAddr', 'isConnecting', 'getBadNetReason', 'currentRtt',
              'getCurrentUsedIPType', 'getLocalDNSServers', 'getApnState'];
            const fromNamed = named.filter((n) => typeof _msf[n] === 'function');
            const ipFns = fromNamed.length
              ? fromNamed.concat(names.filter((n) => /ip|net|dns|route|conn/i.test(n) && /^(get|is|has|current)/i.test(n) && !fromNamed.includes(n)))
              : names.filter((n) => /ip|net|dns|route|conn/i.test(n) && /^(get|is|has|current)/i.test(n));
            if (fromNamed.length) log(`[${i}s] 点到名的 ${fromNamed.length} 个：` + fromNamed.join(','));
            for (const fn of ipFns.slice(0, 14)) {
              try {
                const r = _msf[fn]();
                const show = (r && typeof r === 'object') ? JSON.stringify(r).slice(0, 300) : String(r);
                log(`[${i}s]   MSF.${fn}() = ` + show);
              } catch (e2) {
                log(`[${i}s]   MSF.${fn}() 抛了：` + (e2 && e2.message));
              }
            }
          }
          // 2026-11-21：30 秒还没连上，主动拍它一下。
          // wrapper 里有 MSF::notifyNetworkChange —— MSF 可能卡在「不知道网变了」，
          // 一直拿着一个连不上的地址。先喊一声再调，真崩了也看得出是谁干的。
          if (i === 30 && String(lastMsf) === '1' && typeof _msf.notifyNetworkChange === 'function') {
            log('[30s] MSF 还是 1，主动调 notifyNetworkChange()，看能不能把它拍醒');
            try { _msf.notifyNetworkChange(); log('[30s] notifyNetworkChange() 调完了'); }
            catch (e) { log('[30s] notifyNetworkChange() 抛了：' + (e && e.message)); }
          }
        } else {
          log(`[${i}s] 拿不到 MSF 服务（session.getMSFService=${typeof session.getMSFService}，返回=${_msf ? '有对象' : '空'}）`);
          if (_msf) log(`[${i}s]   它上面有这些方法：` + methodNames(_msf).join(','));
        }
      } catch (_) {}
      try {
        for (const fn of ['getSessionInfo', 'getSelfInfo', 'getLoginInfo', 'getSessionId']) {
          if (typeof session[fn] !== 'function') continue;
          const r = await Promise.resolve(session[fn]()).catch((e) => 'throws:' + (e && e.message));
          dlog(`[${i}s] session.${fn}() =`, r);
        }
        if (startupSession && typeof startupSession.getSessionIdList === 'function') {
          const ids = await Promise.resolve(startupSession.getSessionIdList()).catch((e) => 'throws:' + (e && e.message));
          dlog(`[${i}s] startupSession.getSessionIdList() =`, ids);
        }
        if (startupSession && typeof startupSession.getSessionId === 'function') {
          const id = await Promise.resolve(startupSession.getSessionId()).catch((e) => 'throws:' + (e && e.message));
          dlog(`[${i}s] startupSession.getSessionId() =`, id);
        }
      } catch (_) {}
    }
    if (i > 0 && i % 4 === 0 && !probed) {
      for (const fn of ['getSessionInfo', 'getSelfInfo', 'getLoginInfo']) {
        try {
          if (typeof session[fn] !== 'function') continue;
          const r = await Promise.resolve(session[fn]()).catch(() => null);
          if (r && (r.uin || r.uid || r.account || r.userId)) {
            probed = fn;
            log(`[session] ${fn}() 有回应了（${r.uin || r.uid || r.account || r.userId}）`);
            if (typeof ref.mark === 'function') ref.mark(`${fn} 探到了`);
            else ref.ready = true;
            break;
          }
        } catch (_) { /* 这个版本没这个方法，下一个 */ }
      }
    }
  }
  // 70 秒还是没起来，最后试一个人：wrapper 里有个 `NTWrapperSession::InternalOnLine()`，
  // 零参数，是它自己内部「上线」的入口。onLine 要 1 个参数（传什么都抛），
  // updateTicket 传空对象会把进程带走 —— 只有这个 0 参数的还没试，而且它才像正主。
  //
  // 放在最后试：前面 70 秒的诊断已经写进日志了，这里崩了也不影响前面。
  if (!ref.ready) {
    for (const name of ['internalOnLine', 'InternalOnLine']) {
      if (typeof session[name] !== 'function') continue;
      log('70 秒没起来，试一下 session.' + name + '()');
      try { session[name](); log(name + '() 调完了'); }
      catch (e) { log(name + '() 抛了：' + (e && e.message)); }
      await sleep(3000);
      log('调用后：就绪 = ' + ref.ready + '，MSF = ' + (lastMsf === null ? '?' : lastMsf));
      break;
    }
  }
  // 70 秒之后再问一次账号路径 —— init 之前可能答不出来，起来之后就有值了。
  try {
    if (typeof session.getAccountPath === 'function') {
      for (const [label, arg] of [['uin 字符串', String(cfg.selfUin || '')], ['空字符串', '']]) {
        try {
          let ap = session.getAccountPath(arg);
          if (ap && typeof ap.then === 'function') ap = await Promise.race([ap, sleep(1500).then(() => '（没答）')]);
          log(`70 秒后 getAccountPath(${label}) = ` + (typeof ap === 'string' ? ap : JSON.stringify(ap)));
        } catch (e) { log(`70 秒后 getAccountPath(${label}) 抛了：` + (e && e.message)); }
      }
    }
  } catch (e) { log('70 秒后 getAccountPath() 抛了：' + (e && e.message)); }
  // 70 秒之后再问一次账号列表 —— 要是 MSF 中途通了，这里可能就有东西了。
  try {
    if (login && typeof login.getLoginList === 'function') {
      let lst = login.getLoginList();
      if (lst && typeof lst.then === 'function') lst = await lst;
      let n = '?';
      if (Array.isArray(lst)) n = lst.length;
      else if (lst && Array.isArray(lst.list)) n = lst.list.length;
      else if (lst && Array.isArray(lst.data)) n = lst.data.length;
      log('70 秒后重新问一次 getLoginList：' + n + ' 条');
    }
  } catch (e) { log('70 秒后 getLoginList 抛了：' + (e && e.message)); }
  log('session 就绪 = ' + ref.ready + (lastMsf !== null ? `（等了 70 秒，MSF 最后是 ${lastMsf}）` : '（70 秒里一次都没问到 MSF 状态）'));
  return ref.ready;
}

/**
 * 装上耳朵：在消息服务上挂监听，收到什么就打出来。
 * 这是「备胎能顶上去」的第一道前提 —— 只能发不能收，换过去也是聋的。
 */
function startRecv(session, onMessage) {
  const msgService = session.getMsgService();
  if (!msgService) {
    log('拿不到消息服务，耳朵装不上');
    return null;
  }

  const listener = {
    onRecvMsg(list) {
      try {
        watch.lastRecvAt = Date.now();
        // 2026-11-23：能收到消息 = 票还活着。把 SSO 那笔账清掉，
        // 否则一次偶发错误会让看护在接下来两分钟里一直不当她活着。
        if (watch.ssoErrCount) { watch.ssoErrAt = 0; watch.ssoErrCount = 0; }
      } catch (_) {}
      try {
        for (const m of (list || [])) {
          const text = (m.elements || [])
            .map((e) => (e && e.textElement && e.textElement.content) || '')
            .filter(Boolean)
            .join('');
          const info = {
            chatType: m.chatType,
            from: m.senderUin,
            nick: m.sendNickName,
            peer: m.peerUin,
            seq: m.msgSeq,
            text,
          };
          log(`[收] ${JSON.stringify(info)}`);
          if (typeof onMessage === 'function') {
            try { onMessage(info, m); } catch (_) {}
          }
        }
      } catch (e) {
        log('收消息处理出错: ' + (e && e.message));
      }
    },
    // 被踢下线。QQ 会主动喊这一声，喊了就立刻认，别等 msf 那边慢慢数。
    // 2026-11-20 一个用户说「过一阵就被踢，但状态页还说在线，只能重启重扫码」——
    // 状态页说在线是因为没人告诉我们，问题就出在这儿。
    onKickedOffLine(info) {
      let why = '被踢下线';
      try {
        if (info && (info.tipsTitle || info.tipsDesc)) {
          why += '：' + [info.tipsTitle, info.tipsDesc].filter(Boolean).join(' / ');
        }
      } catch (_) {}
      log('[session] ' + why);
      try { if (globalThis.__anchorWatch) globalThis.__anchorWatch.markOffline(why); } catch (_) {}
    },
    // 别的回调先空着，QQ 调它们的频率比 onRecvMsg 高得多
    onMsgInfoListUpdate() {},
    onAddSendMsg() {},
  };

  let id = null;
  try {
    id = msgService.addKernelMsgListener(listener);
    log('消息监听挂上了 id=' + id);
  } catch (e) {
    log('挂监听失败: ' + (e && e.message));
  }
  return { id, listener };
}

/**
 * 发第一条消息。
 * QQ 这里要的是对方的 uid（u_xxx），不是 QQ 号，所以先拿 ProfileService 换一下。
 */
async function sendFirstMessage(session, uin, text) {
  try {
    const profile = session.getProfileService();
    const msg = session.getMsgService();
    if (!profile || !msg) {
      log('服务没拿全，发不了');
      return false;
    }

    let uid = '';
    try {
      const map = profile.getUidByUin('FriendsServiceImpl', [String(uin)]);
      uid = (map && typeof map.get === 'function' ? map.get(String(uin)) : '') || '';
    } catch (e) {
      log('QQ 号换 uid 抛了: ' + (e && e.message));
    }
    if (!uid) {
      // 换个来源再试一次（群成员那条路）
      try {
        const r = await session.getGroupService().getUidByUins([String(uin)]);
        uid = (r && r.uids ? r.uids.get(String(uin)) : '') || '';
      } catch (_) {}
    }
    if (!uid) {
      log(`换不到 ${uin} 的 uid，发不出去`);
      return false;
    }
    log(`uid 拿到 ${uid}`);

    const element = {
      elementType: 1, // TEXT
      elementId: '',
      textElement: {
        content: text,
        atType: 0,
        atUid: '',
        atTinyId: '',
        atNtUid: '',
      },
    };

    const peer = { chatType: 1, peerUid: uid, guildId: '' }; // 1 = 私聊
    log('准备发送 …');
    const r = await msg.sendMsg('0', peer, [element], new Map());
    log('sendMsg 返回 ' + JSON.stringify(r).slice(0, 400));
    return true;
  } catch (e) {
    log('发送失败: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
    return false;
  }
}

/** 真的快速登录。只有 anchor.step 里写了 login 才会走到这儿。 */
async function doLogin(uin) {
  if (!acquireLock()) {
    log('不是我这个进程的活，静观（不退出，免得带着整个 QQ 走）');
    return { attempted: false, ok: false };
  }

  // 要登哪个号：参数 > 环境变量。**不读 config.json 的 uin** ——
  // 配置文件里那个是「平时用的号」，拿它当目标会导致两个号互相挤。
  // 没给就直接扫码，别去碰快登和密码（拿 "undefined" 去请求，只会白挨一次风控）。
  uin = String(uin || process.env.ANCHOR_UIN || '').trim();

  log('==== 真登录开始 ====');
  // 仅消费这次由用户明确发起的扫码请求。普通重启仍使用已有登录态。
  let directQr = false;
  const once = path.join(DIR, '.fish-qr-once.json');
  if (fs.existsSync(once)) {
    const ticket = JSON.parse(fs.readFileSync(once, 'utf8'));
    fs.unlinkSync(once);
    const remaining = Number(ticket.until) - Date.now();
    directQr = !!uin && ticket.account === uin && remaining > 0 && remaining <= 120000;
    if (directQr) log('[login] 用户请求直接扫码');
  }
  try { fs.unlinkSync(path.join(DIR, '扫码.png')); } catch (_) {}
  if (uin) log('目标号：' + uin);
  else log('没指定号（ANCHOR_UIN 空着），直接扫码');
  const ex = loadWrapper();
  const version = readQQVersion();
  const appidInfo = resolveAppid(version, process.arch);
  if (!appidInfo || !appidInfo.appid) {
    // 别让这里抛 TypeError —— 那是给写代码的人看的，不是给装的人看的
    const key = `${version}-${process.arch}`;
    log('!! 这个 QQ 版本读不到 appid：' + key);
    log('!! 引擎起不来，登录也就走不下去。');
    log('!!   ① 升级 QQ 到最新版（2024 年后的版本，resources/app/package.json 里就写着 appid）');
    log('!!   ② 确认 --qq 指的是 QQ 安装目录（有 versions 那层），不是 resources/app');
    log('!!   ③ 一定要用这个老版本的话，手工补一条到 ~/.anchor/appid.json：');
    log('!!        { "' + key + '": { "appid": <数字>, "qua": "V1_<平台>_NQ_<版本>_<build>_GW_B" } }');
    log('!!      数字是 QQ 自己的，包里不预置别人的');
    return { attempted: true, ok: false, reason: 'no-appid', version: key };
  }
  // 2026-11-21（2.5.20）：config.json 里写了 dataPath，就**钉死**，后面一个字都不许改。
  //
  // 为什么：锚现在的数据目录里躺着的是 QQ 客户端写的加密库，锚打不开（db init failed）。
  // 而它自己写的库，它自己能解 —— 我们那台 Linux 就是这么过来的：第一次跑的时候那儿是空的，
  // 锚自己建了一个，从此每次快登。
  //
  // 所以现在要能做到「给它一间空房子」。而之前做不到的原因是：
  // config 里写的 dataPath 会被后面「从 appDir 往上推」的结果覆盖掉 —— 假柜子那次就是这么被盖的。
  const cfgPinned = (() => { try { return String(readConfig().dataPath || '').trim(); } catch (_) { return ''; } })();
  let dataPath = resolveDataPath(ex);
  let dataPathGlobal = path.join(dataPath, 'global');
  if (cfgPinned) {
    log('数据目录钉死了（config.json 的 dataPath）：' + cfgPinned + ' —— 这一轮不再自动改它');
    try {
      fs.mkdirSync(dataPathGlobal, { recursive: true });
      log('  空柜子已经在那儿了：' + dataPathGlobal);
    } catch (e) { log('  建空柜子失败：' + (e && e.code ? e.code + ' ' : '') + (e && e.message)); }
  }
  // 2026-11-21（2.5.23）：**真写一个文件**，别信 accessSync。
  //
  // 那台机器上：accessSync(W_OK) 说可写，读文件也能读，但 open(path,'r+') 直接 EPERM。
  // SQLite 建不了 -wal、加不了锁 → 内核报 db init failed → 后面全是下游。
  //
  // 位置很要紧：必须在这儿（doLogin 开头），不能放进 initSession ——
  // 那个函数要等登录成功才调，而写不进去时压根走不到那一步。
  try {
    const _probeEarly = path.join(dataPathGlobal, '.anchor_write_test');
    fs.writeFileSync(_probeEarly, 'ok');
    fs.unlinkSync(_probeEarly);
    log('[柜子] ✓ 真实可写（写了个文件又删了）');
  } catch (e) {
    log('[柜子] ✗ 写不进去：' + (e.code || '?') + ' ' + (e.message || e));
    log('[柜子] ★ 这一步不过，后面必定 db init failed —— 别急着往下找原因，先解决这个');
    log('[柜子] ★ 常见原因：进程被沙箱/受控文件夹访问/杀软限制在某个目录里只能读不能写');
    log('[柜子] ★ 注意：也可能是【锚自己所在的那个目录】被限制了写范围 —— 跟 dataPath 无关。');
    log('[柜子] ★   这个尤其常见：从某个工作区目录里启动的 exe，只能写它自己那一片，外面全 EPERM。');
    log('[柜子] ★   试法：把整个锚目录复制到别的盘再跑一次（比如 D:\\anchor），看是不是就通了。');
    log('[柜子] ★ 换一个能写的目录（config.json 的 dataPath），或者换个地方放锚');
  }

  // ★ 2026-11-21：找到「告诉它柜子在哪」的接口了。
  //
  // 一整晚只找到了 getter（NodeQQNTWrapperUtil::getNTUserDataInfoConfig），
  // 它在独立进程里永远返回空。而同一个对象上有个 setter：
  //   NodeQQNTWrapperUtil::setUserDataSaveDirectory  (1 个参数)
  // 还有 resetUserDataSavePathToDocument (0 个参数)。
  //
  // 先设进去，再问它认不认 —— 如果设完 getter 有值了，说明这条路通了。
  let engineBasePrefix = '';
  try {
    const util0 = ex.NodeQQNTWrapperUtil && ex.NodeQQNTWrapperUtil.get
      ? ex.NodeQQNTWrapperUtil.get() : null;
    if (util0 && typeof util0.setUserDataSaveDirectory === 'function') {
      const near = guessDataDirNearApp();
      // 以 dataPath 为准（config.json 指定的就是它），near 只用来填 base_path_prefix。
      // 这样「假柜子」那种实验才做得成：想让它开哪儿，config 里写哪儿。
      const want = dataPath;
      util0.setUserDataSaveDirectory(want);
      log('setUserDataSaveDirectory(' + want + ') 已调用');
      if (near) engineBasePrefix = near;
      try {
        const back = (typeof util0.getNTUserDataInfoConfig === 'function')
          ? String(util0.getNTUserDataInfoConfig() || '').trim() : '';
        log('  设完之后 getNTUserDataInfoConfig() = ' + (back || '(还是空)'));
        if (back && !cfgPinned) {
          dataPath = normalizeDataPath(back);
          dataPathGlobal = path.join(dataPath, 'global');
          if (!engineBasePrefix) engineBasePrefix = dataPath;
          log('  用它：' + dataPath);
        }
      } catch (e2) {
        log('  设完再问抛了：' + (e2 && e2.message));
      }
    } else {
      log('wrapper util 上没有 setUserDataSaveDirectory（这版 QQ 不提供）');
    }
  } catch (e) {
    log('设数据目录抛了：' + (e && e.message));
  }

  // ★★★ 顺序是这一版最大的改动 ★★★
  // 上一版是「引擎 → 登录」，一直回 result:3「登录态已失效」。
  // 看源码，NapCat 的顺序是「先建启动会话和 session → 再起引擎 → 再登录」。
  // 这三样是连在一起的，QQ 的登录明显依赖 session 的存在。
  let startupSession = null;
  let session = null;
  try {
    startupSession = ex.NodeIQQNTStartupSessionWrapper.create();
    log('启动会话已创建');
  } catch (e) {
    log('建启动会话失败: ' + (e && e.message));
  }
  try {
    session = ex.NodeIQQNTWrapperSession.getNTWrapperSession('nt_1');
    log(`拿 session(nt_1): ${session ? '有' : '空'}`);
  } catch (e) {
    log('getNTWrapperSession 抛: ' + (e && e.message));
  }
  if (!session) {
    try {
      session = ex.NodeIQQNTWrapperSession.create();
      log('自己创建了 session');
    } catch (e) {
      log('创建 session 失败: ' + (e && e.message));
    }
  }

  // 再起引擎（网络）
  try {
    initEngine(ex, version, appidInfo, dataPathGlobal, engineBasePrefix);
    log('引擎已初始化');
  } catch (e) {
    log('引擎初始化失败: ' + (e && e.stack ? e.stack.split('\n')[0] : e));
  }

  // 2026-11-21：引擎起来之后再问一次数据目录。
  //
  // 独立进程里，initEngine 之前问永远是空（QQ 那层配置还没初始化），只能兜底。
  // 而兜底只对「QQ 装默认位置」的机器有效 —— 装在自定义目录（比如 D:\QQ）的，
  // 数据跟着安装目录走，兜底指着 %APPDATA% 那个空壳，session 就永远起不来、
  // getLoginList 恒 0。2026-11-21 两台机器折腾了一整晚就是这个。
  //
  // 现在引擎起来了，再问一次。问到了、而且跟之前不一样，就用真的那个重来。
  try {
    const util = ex.NodeQQNTWrapperUtil && ex.NodeQQNTWrapperUtil.get
      ? ex.NodeQQNTWrapperUtil.get() : null;
    let real = util && typeof util.getNTUserDataInfoConfig === 'function'
      ? String(util.getNTUserDataInfoConfig() || '').trim() : '';
    // 2026-11-21：还有第二个入口 —— `NodeIKernelNodeMiscService::getUserDataDir`
    // （0 个参数，挂在 session 上）。它跟 wrapper util 那个不是一回事：
    // 一个在工具层、一个在内核服务层，后者可能根本不需要那套初始化。
    // 第一个问不到的时候，问它。
    if (!real) {
      try {
        const nm = (typeof session.getNodeMiscService === 'function') ? session.getNodeMiscService() : null;
        if (nm && typeof nm.getUserDataDir === 'function') {
          let r2 = nm.getUserDataDir();
          if (r2 && typeof r2.then === 'function') r2 = await r2;
          const v = String(r2 || '').trim();
          log('  session.getNodeMiscService().getUserDataDir() → ' + (v || '(空)'));
          if (v) real = v;
        } else {
          log('  session 上没有 getNodeMiscService / getUserDataDir');
        }
      } catch (e) {
        log('  getUserDataDir 抛了：' + (e && e.message));
      }
    }
    if (real && !cfgPinned) {
      log('引擎起来之后问到数据目录了：' + real);
      if (path.resolve(real).toLowerCase() !== path.resolve(dataPath).toLowerCase()) {
        log('  跟之前那个不一样（' + dataPath + '），改用这个');
        dataPath = normalizeDataPath(real);
        dataPathGlobal = path.join(dataPath, 'global');
        // 引擎刚才是用兜底路径初始化的，这里用真路径再来一次。
        // 二次 initEngine 有风险，所以包在 try 里 —— 崩了也只崩这一台（反正它本来也起不来），
        // 成了就把「装自定义目录」这一整类机器救回来。
        try {
          initEngine(ex, version, appidInfo, dataPathGlobal, dataPath);
          log('  引擎用真路径重新初始化了一次（base_path_prefix 也设上了）');
        } catch (e) {
          log('  用真路径重开引擎失败：' + (e && e.message));
        }
      } else {
        log('  跟之前那个一样，不动');
      }
    } else if (cfgPinned) {
      log('钉死模式：引擎报的是 ' + (real || '(空)') + '，config 写的是 ' + dataPath + '，听 config 的，不推 appDir');
    } else {
      log('引擎起来之后还是问不到数据目录（空）—— 试试从 appDir 往上推');
      const nearApp = guessDataDirNearApp();
      if (nearApp) {
        log('从 appDir 推到一个候选：' + nearApp + '，用它重开一次引擎');
        dataPath = normalizeDataPath(nearApp);
        if (dataPath !== nearApp) log('数据目录归一化（appDir 分支）：' + nearApp + ' → ' + dataPath);
        dataPathGlobal = path.join(dataPath, 'global');
        log('  commonPath = ' + dataPathGlobal);
        try {
          // 2026-11-21（2.5.16）：原来这里给 base_path_prefix 传的是 nearApp（没归一化的那层），
          // 而 commonPath 给的是归一化之后的 —— 两个参数口径不一致。现在统一。
          initEngine(ex, version, appidInfo, dataPathGlobal, dataPath);
          log('  重开完成（base_path_prefix = ' + dataPath + '）');
        } catch (e2) {
          log('  重开失败：' + (e2 && e2.message));
        }
      } else {
        log('  也推不到 Tencent Files —— 只能继续用兜底那个：' + dataPath);
      }
    }
  } catch (e) {
    log('引擎起来之后再问数据目录，抛了：' + (e && e.message));
  }

  await sleep(1500);

  const login = ex.NodeIKernelLoginService.get();

  const machineId = await askMachineId(login);
  login.initConfig({
    machineId,
    appid: String(appidInfo.appid),
    platVer: os.release(),
    commonPath: dataPathGlobal,
    clientVer: version,
    hostName: os.hostname(),
    externalVersion: false,
  });

  const ref = { value: null };
  login.addKernelLoginListener(buildLoginListener(ref));
  login.connect();
  // 等「服务已连接」，最多 10 秒。等不到也往下走，但心里有数
  loginReady.at = 0;
  const ready = await waitLoginReady(10000);
  if (!ready) log('[login] 10 秒没等到「服务已连接」，照样往下试');
  else log('[login] 服务就绪，用了 ' + ((Date.now() - loginReady.at) / 1000).toFixed(1) + ' 秒');

  // 先查一遍历史登录记录 —— 这一步是必须的，不是可有可无的礼貌。
  // 不查，quickLoginWithUin 会直接回 result=3「登录态已失效」，哪怕库里的
  // 登录态好好的。NapCat 也是先 getLoginList 再快登的。
  let hasRecord = false;
  let quickOk = false;
  let lastQuick = null;   // 最后一次快登结果 —— 判断「该不该出码」要用
  if (uin && !directQr) {
    try {
      const list = await login.getLoginList();
      const accounts = (list && list.LocalLoginInfoList) || [];
      log(
        `历史账号 ${accounts.length} 个` +
        (accounts.length
          ? '：' + accounts.map((a) => `${a.uin}${a.isQuickLogin ? '(可快登)' : ''}`).join(' ')
          : ''),
      );
      hasRecord = accounts.some((a) => String(a.uin) === String(uin));
    } catch (e) {
      log('getLoginList 出错: ' + (e && e.message));
    }

    log(`快速登录 ${uin} …${hasRecord ? '' : '（没有这个号的历史记录，多半得走密码）'}`);
    const MAX_TRY = 6;
    for (let i = 1; i <= MAX_TRY; i++) {
      try {
        // 「重复登录」时这个 Promise 永远不 resolve（回调只发 onUserLoggedIn），
        // 所以必须自己套一层超时，否则上层拿不到失败信号，连重试都进不去
        const r = await Promise.race([
          Promise.resolve(login.quickLoginWithUin(String(uin))),
          new Promise((res) => setTimeout(() => res({ result: 'timeout' }), 15000)),
        ]);
        quickOk = !!(r && r.result === '0' && !(r.loginErrorInfo && r.loginErrorInfo.errMsg));
        lastQuick = r;
        log(`快速登录 第 ${i} 次 → ${JSON.stringify(r).slice(0, 200)}`);
        // 2026-11-21：140022016 说「你的用户身份已失效」，听着像账号出事、被风控，
        // 实际上多半是「只复制了 *.db 没带 login.db-wal」—— SQLite 的 WAL 里还有没 checkpoint 的凭据。
        // 顺手看一眼柜子，把这个吓人的码翻译成人话。
        // 2026-11-21：result:3「登录态已失效」也翻译一下。
        // 实测里它出现三次，全是「-wal 已经被 checkpoint 过」或者「QQ 正在写它」。
        if (r && String(r.result) === '3') {
          const _wal3 = path.join(dataPathGlobal, 'nt_db', 'login.db-wal');
          try {
            const _sz = fs.existsSync(_wal3) ? fs.statSync(_wal3).size : 0;
            if (_sz === 0) {
              log('[柜子] ★ login.db-wal 是 0 B —— 这个柜子的 WAL 已经被 checkpoint 过了，登录凭据不在里面。');
              log('[柜子] ★ 常见两种情况：QQ 退出之后才复制的库；或者锚指向 QQ 真库但 QQ 已经关掉了。');
              log('[柜子] ★ 想快登：趁 QQ 还开着复制一份 nt_db（-wal 非 0 才带凭据）。');
              log('[柜子] ★ 更省事的办法：直接扫码。锚自己写一份库，以后就不用再管这个了。');
            } else {
              log(`[柜子] login.db-wal 是 ${_sz}B —— 有东西，但登录态还是失效。`);
              // 2026-11-21：这里原来写「多半是 QQ 正在写它（两边抢同一个库）」—— 判错了。
              // 实测：QQ 客户端登录的号和锚登录的号不是同一个，各有各的目录，物理隔离，不存在抢。
              // -wal 里凭据失效的真正原因没查明（最可能是锚自己连上后回写过），如实说。
              log('[柜子] ★ 这份库里的凭据可能已经被改坏了（锚自己或别的进程回写过它）。');
              log('[柜子] ★ 最稳的办法：把 nt_db 清空，重新扫码，让锚自己建一份。');;
            }
          } catch (_) {}
        }
        if (r && String(r.result) === '140022016') {
          const _wal = path.join(dataPathGlobal, 'nt_db', 'login.db-wal');
          try {
            if (!fs.existsSync(_wal)) {
              log('[柜子] ★ 没有 login.db-wal —— 这个柜子看起来只复制了 *.db 文件。');
              log('[柜子] ★ 登录凭据在 -wal 里。整个 nt_db 目录一起复制，别挑文件。');
              log('[柜子] ★ 140022016「用户身份已失效」多半就是这个，不是账号的问题。');
            } else {
              log(`[柜子] login.db-wal 在（${fs.statSync(_wal).size}B）—— 那就不是这个原因，往别处看`);
            }
          } catch (_) {}
        }
        if (quickOk) break;
        if (!isTransientLoginFail(r)) { log('这回是硬失败（登录态真没了），不再重试'); break; }
      } catch (e) {
        quickOk = false;
        log(`快速登录 第 ${i} 次抛了: ` + ((e && e.message) || e));
      }
      if (i < MAX_TRY) {
        const wait = Math.min(1500 * i, 8000);
        log(`等 ${wait}ms 再试一次`);
        await sleep(wait);
      }
    }
  } else {
    log('跳过快速登录（不知道要登哪个号）');
  }

  // 快速登录不行就上密码 —— NapCat 一直就是靠这条在登，token 早就失效了
  let pauseWait = false; // 密码那边已经明确要验证了，就别再等它
  if (!quickOk && !directQr) {
    const md5 = passwordFor(uin);
    if (!md5) {
      log(`没读到 ${uin} 自己的密码，密码这条路走不了`);
    } else {
      log('快速登录没成，改密码登录（密码已读到，md5 长度 ' + md5.length + '）');
      try {
        const r2 = await login.passwordLogin({
          uin: String(uin),
          passwordMd5: md5,
          step: 0,
          newDeviceLoginSig: new Uint8Array(),
          proofWaterSig: new Uint8Array(),
          proofWaterRand: new Uint8Array(),
          proofWaterSid: new Uint8Array(),
          unusualDeviceCheckSig: new Uint8Array(),
        });
        log('passwordLogin 返回 ' + JSON.stringify(r2).slice(0, 500));
        const res = r2 && r2.result;
        const info = (r2 && r2.loginErrorInfo) || {};
        // 这三种码的意思是「密码没错，但得先验证」。再试也是白试，
        // 立刻转扫码，别让用户干等四十秒。
        if (res === '140022008') {
          pauseWait = true;
          qrState.reason = '密码要短信验证：' + (info.proofWaterUrl || '（没给链接）');
          log('[login] ' + qrState.reason);
        } else if (res === '140022010' || res === '140022011') {
          pauseWait = true;
          qrState.reason = '新设备/异常设备要验证：' + (info.jumpUrl || '（没给链接）');
          log('[login] ' + qrState.reason);
        } else if (res === '150022030') {
          pauseWait = true;
          qrState.reason = '这个号被风控了（150022030），密码这条路暂时别走';
          log('[login] ' + qrState.reason);
        }
      } catch (e) {
        log('密码登录抛了: ' + (e && e.stack ? e.stack.split('\n')[0] : e));
      }
    }
  }

  // 只有「快登返回成功、但回调还没来」这种情况才值得等。
  // 快登失败了、密码那边又明确要验证，再等就纯属浪费时间——直接去出码。
  if (quickOk) {
    for (let i = 0; i < 20 && !ref.value; i++) await sleep(1000);
  }

  // ── 慢速等号 ──
  //
  // 号在别处在线（重复登录）或者登录服务卡住（超时）的时候：
  // 不抢、不杀进程、不弹码 —— 就每 30 秒试一次，最多 30 分钟。
  // 用户把桌面那个 QQ 一关，这边下一轮自己就上了。
  // （明确一条：锚不该去杀 QQ 进程，那是用户的东西。）
  const lastRes = String((lastQuick && lastQuick.result) || '');
  const dupOrTimeout = !quickOk && !ref.value &&
    (lastRes === 'timeout' || /重复登录/.test(String(((lastQuick || {}).loginErrorInfo || {}).errMsg || '')));

  if (dupOrTimeout) {
    log('号好像在别处登着（或登录服务卡住了）。不抢、不扫码，每 30 秒等一次，最多 30 分钟');
    const waitDeadline = Date.now() + 30 * 60 * 1000;
    let waitRound = 0;
    while (!ref.value && Date.now() < waitDeadline) {
      await sleep(30000);
      waitRound++;
      try {
        const r2 = await Promise.race([
          Promise.resolve(login.quickLoginWithUin(String(uin))),
          new Promise((res) => setTimeout(() => res({ result: 'timeout' }), 15000)),
        ]);
        if (r2 && r2.result === '0' && !(r2.loginErrorInfo && r2.loginErrorInfo.errMsg)) {
          quickOk = true;
          lastQuick = r2;
          log(`等号：第 ${waitRound} 轮登上了`);
          break;
        }
        log(`等号：第 ${waitRound} 轮还没有（${(r2 && r2.result) || '?'}）`);
      } catch (e) {
        log(`等号：第 ${waitRound} 轮抛了 ${(e && e.message) || e}`);
      }
    }
    if (!quickOk) log('等号：30 分钟没等到，这次启动先这样');
  }

  // ── 出不出二维码 ──
  //
  //   login.qr 不写（默认）→ 只有硬失败才出码（登录态真没了、要验证设备）
  //   login.qr = true       → 任何失败都出码
  //   login.qr = false      → 永不出码，失败就退出这次启动
  //
  // 为什么不默认出码：常用号固定的人，绝大多数重启都能快登成功；
  // 偶尔失败时弹个码，没人扫，还让人以为坏了 —— 更糟的是有人真去扫，
  // 把自己桌面那个 QQ 顶掉了。
  const HARD_FAIL_CODES = new Set(['3', '140022008', '140022010', '140022011']);
  const hardFail = HARD_FAIL_CODES.has(lastRes);
  let cfgForQr = {};
  try { cfgForQr = JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8')) || {}; } catch (_) {}
  const qrOpt = cfgForQr && cfgForQr.login && cfgForQr.login.qr;
  const allowQr = directQr || (qrOpt === true ? true : (qrOpt === false ? false : hardFail));

  if (!ref.value && !allowQr) {
    log(`不出二维码（login.qr=${qrOpt === false ? 'false' : '没设，而这次不是硬失败'}）—— 这次启动就到这儿，下次再试`);
    return { attempted: true, ok: false, info: null };
  }

  // 还没登进去 → 出二维码，一直等人扫。
  // 二维码大概两分钟过期，过期就换一张。锚没有「放弃」这个选项，
  // 因为「放弃」在这个场景里就等于偷偷退回 NapCat —— 那等于没甩掉。
  let round = 0;
  while (!ref.value && round < 20) {
    round++;
    qrState.phase = 'waiting';
    qrState.reason = '';
    try {
      const asked = login.getQRCodePicture();
      log(`[login] 第 ${round} 轮请求二维码 → ${asked}`);
    } catch (e) {
      qrState.phase = 'failed';
      qrState.reason = '请求二维码失败：' + (e && e.message);
      log('[login] ' + qrState.reason);
    }
    // 等：有人扫了 / 码废了 / 等满 100 秒，哪个先来算哪个
    for (let i = 0; i < 50 && !ref.value && qrState.phase !== 'failed'; i++) await sleep(2000);

    // ★ 扫了但还没在手机上点确认 —— 这时候千万不能换码。
    //
    // 以前这块是漏的：qrState.phase 明明有 'scanned' 这个状态，但循环里没人看它。
    // 结果就是「扫完 100 秒一到，码照换」，用户在手机上慢一步点确认，
    // 扫码那张码就已经作废了 —— 2026-11-14 就这么白扫了两次。
    if (!ref.value && qrState.phase === 'scanned') {
      log('[login] 已经扫了，正在等手机确认 —— 不换码，再给你 40 秒');
      for (let i = 0; i < 20 && !ref.value && qrState.phase === 'scanned'; i++) await sleep(2000);
      if (!ref.value) log('[login] 等了 40 秒还没确认，这轮作废');
    }

    if (!ref.value) {
      log(`[login] 第 ${round} 轮的码没用了（${qrState.reason || '没人扫'}），换一张`);
    }
  }
  if (ref.value) {
    if (uin && ref.value.uin && String(ref.value.uin) !== uin) {
      log('[login] 扫码账号不匹配，取消接入');
      return { attempted: true, ok: false };
    }
    qrState.phase = 'ok';
    qrState.reason = '';
    log(`==== 登录成功 uin=${ref.value.uin} uid=${ref.value.uid} ====`);

    // 独立进程跟「跑在 QQ 进程里」的最大区别：QQ 主进程会把 a2/d2 这些票据
    // 填进 session 的配置里，独立进程没人填，cfg 里只能给空串。
    // 先看看登录服务手上到底有没有这些东西 —— 有的话就该塞进 cfg。
    try {
      log('[票据] 登录服务上有这些方法：' + methodNames(login).join(','));
      const _ll = await Promise.resolve(login.getLoginList()).catch((e) => ({ err: String(e && e.message) }));
      try {
        const items = (_ll && _ll.LocalLoginInfoList) || [];
        log('[票据] getLoginList 回来 ' + items.length + ' 条');
        if (items.length) {
          const one = items[0];
          log('[票据] 第一条的字段：' + Object.keys(one).join(','));
          const pick = {};
          for (const k of Object.keys(one)) {
            const v = one[k];
            if (typeof v === 'string' && v.length > 0) pick[k] = v.length > 40 ? v.slice(0, 40) + `…(${v.length})` : v;
          }
          log('[票据] 非空字符串字段：' + JSON.stringify(pick));
        }
      } catch (_) {}
    } catch (e) {
      log('[票据] 探失败：' + (e && e.message));
    }

    // 原始发包的 hook 得等登录过了再挂 —— 早挂的话那两个函数还没进内存，
    // 按偏移找不到，会回 "Failed to initialize send hook"。
    hookPacket(version);

    // 留着给退出用 —— 走的时候要把会话关干净，否则登录态可能没落盘
    globalThis.__anchorSession = session;
    globalThis.__anchorLogin = login;

    // 登录之后：把会话初始化起来
    const ready = await initSession(ex, session, startupSession, ref.value, appidInfo, version, dataPath);

    if (ready) {
      // 会话起来了 —— 把 OneBot 那层套上，让 bridge 能接
      log('启动 OneBot 接口 …');
      try {
        const ob = require(path.join(__dirname, 'onebot.cjs'));
        await ob.startOneBot({
          session,
          login: {
            user_id: Number(ref.value.uin) || 0,
            nickname: ref.value.nickName || '',
          },
          httpPort: Number(readConfig().httpPort) || 3000,
          wsPort: Number(readConfig().wsPort) || 3001,
          // 监听地址。默认只听本机；Docker / 别的机器要接就得写 0.0.0.0
          host: String(readConfig().host || process.env.ANCHOR_HOST || '127.0.0.1'),
          log: (...a) => log('[onebot] ' + a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')),
        });
        const hp = Number(readConfig().httpPort) || 3000;
        const wp = Number(readConfig().wsPort) || 3001;
        // 横幅里带作者和版本 —— 这是指纹的一部分：
        // 想把它改个名字当自己的东西发，这行不改就露馅，改了就是踩「不许删署名」那条。
        log(`==== 锚已经接管：HTTP ${hp} / WS ${wp} ====`);
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(DIR, 'version.json'), 'utf8'));   // 认 ANCHOR_HOME
          if (meta && (meta.author || meta.version)) {
            log(`     ${meta.name || '锚'} · ${meta.release || ''}${meta.version || ''} · ${meta.author || ''}`
              + (meta.mark ? `  [${meta.mark}]` : ''));
          }
        } catch (_) {}
        log('进程不退出，保持在线。');
      } catch (e) {
        log('OneBot 起不来: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
      }

      // 顺带装个耳朵留日志（OneBot 那层自己也挂了监听，这里只是让我们看得见）
      startRecv(session);

      // 掉线看护：断了能自己登回来；撞到验证就停手，写文件等人
      startWatch(login, ref, uin, session);
    }
  } else {
    log('==== 40 秒内没等到登录成功 ====');
  }
  return { attempted: true, ok: !!ref.value, info: ref.value };
}

// ---------------------------------------------------------------- 挂载模式
//
// 给「有界面的平台」（Windows / macOS）用。
//
// 跟 doLogin 的根本区别：**不自己登录**。让 QQ 走一遍它自己的正常启动
// （界面出来、扫码/密码、连服务器全都它自己来），我们只在旁边等它登完，
// 然后把 OneBot 挂上去。
//
// 为什么非得这样：Windows 用户双击 QQ 是要看界面的。我们如果把 Electron 主进程
// 接管了、又不创建窗口，QQ 就是「起来了但什么都没有」—— 看起来就是坏了。
// 2026-11-13 朋友那边实测就是这样（改完 main，QQ 直接起不来）。
//
// Linux 上可以继续走 doLogin 那条无头路，两者不冲突。

/** 试着从 session 问出「现在登的是谁」。同一个信息在几个服务里都有，挨个试。 */
async function trySelfInfo(session) {
  let p = null;
  try { p = session.getProfileService(); } catch (_) {}
  if (!p) return null;

  for (const name of ['getCoreInfo', 'asyncGetCoreInfo', 'getCoreAndBaseInfo']) {
    try {
      if (typeof p[name] !== 'function') continue;
      let r = p[name]();
      if (r && typeof r.then === 'function') r = await r;
      if (r && (r.uin || r.uid)) {
        return {
          uin: Number(r.uin) || 0,
          uid: String(r.uid || ''),
          nickName: r.nickName || r.nick || r.name || '',
        };
      }
    } catch (_) {}
  }
  return null;
}

/** 带超时的「你还活着吗」。
 *
 * 为什么需要它：proot 里 login.getMsfStatus() 会撒谎 —— 报 1（断线），
 * 可 get_status、收发消息全是通的。2026-11-13 就因为这个连着重登了四次小号，
 * 风控大概率就是这么招来的。
 *
 * 所以「看护要动手之前，先问它一句你是谁」。答上来就是活着，答不上来才算真断。
 */
async function aliveByProfile(session, ms) {
  if (!session) return null;
  const wait = ms || 6000;
  try {
    return await Promise.race([
      trySelfInfo(session),
      new Promise((r) => setTimeout(() => r(null), wait)),
    ]);
  } catch (_) {
    return null;
  }
}

async function mountOneBot(session, info) {
  try {
    const ob = require(path.join(__dirname, 'onebot.cjs'));
    await ob.startOneBot({
      session,
      login: { user_id: Number(info.uin) || 0, nickname: info.nickName || 'QQ' },
      httpPort: Number(readConfig().httpPort) || 3000,
      wsPort: Number(readConfig().wsPort) || 3001,
      host: String(readConfig().host || process.env.ANCHOR_HOST || '127.0.0.1'),
      log: (...a) => log('[onebot] ' + a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')),
    });
    log(`==== 锚已经挂上：HTTP ${Number(readConfig().httpPort) || 3000} / WS ${Number(readConfig().wsPort) || 3001}（QQ 界面照常，不接管登录）====`);
  } catch (e) {
    log('OneBot 挂不上: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
    return { attempted: true, ok: false };
  }
  return { attempted: true, ok: true };
}

/**
 * 等 QQ 自己登完，然后挂 OneBot。
 * 最多等 15 分钟 —— 超过就不等了，别把人卡在那儿。
 */
async function attachMode() {
  let ex = null;
  try {
    ex = loadWrapper();
  } catch (e) {
    log('挂载模式：wrapper.node 加载失败（' + (e && e.message) + '）');
    return { attempted: true, ok: false };
  }

  log('==== 挂载模式：QQ 自己登录，我们只等接口 ====');

  for (let i = 0; i < 180; i++) {
    let session = null;
    try {
      session = ex.NodeIQQNTWrapperSession.getNTWrapperSession('nt_1');
    } catch (_) {}

    if (session) {
      const info = await trySelfInfo(session);
      if (info && info.uin) {
        log(`QQ 自己登好了：${info.uin}${info.nickName ? `（${info.nickName}）` : ''}`);
        return await mountOneBot(session, info);
      }
    }
    if (i > 0 && i % 12 === 0) {
      log(`[attach] 还在等 QQ 登录 …（已经 ${Math.round((i * 5) / 60)} 分钟）`);
    }
    await sleep(5000);
  }

  log('[attach] 等了 15 分钟没等到登录。OneBot 不挂了 —— QQ 本身应该还能正常用');
  return { attempted: true, ok: false };
}

// ---------------------------------------------------------------- 掉线看护
//
// 目标：QQ 掉线了，锚能自己登回来，不用人盯。
// 底线：撞到验证码/新设备验证就**立刻停手**，写个文件等人来。
//      连着重试就是撞风控，2026-11-13 凌晨我自己吃过这个亏。
//
// MSF 状态（NapCat 的枚举）：0 未知 / 1 断线 / 2 已连接

const BACKOFF_MS = [60 * 1000, 5 * 60 * 1000, 30 * 60 * 1000];
const RELOGIN_GRACE_MS = 20 * 1000; // 断了先给 QQ 自己恢复的时间，别抢它
const FAIL_TICKS = 10;              // 连续 10 次（约 5 分钟）都报断，才当真

const watch = {
  login: null,
  ref: null,
  uin: '',
  timer: null,
  attempt: 0,
  lastTryAt: 0,
  lastStatus: 0,
  disconnectedAt: 0,
  needHuman: false,
  // 真的还在不在线。以前外面问「状态如何」，答的是内存里那次登录留下的号，
  // 掉了也照答「正常」—— 用户看到的就是「明明收不到消息，页面还说好好的」。
  online: false,
  // 2026-11-23 加：SSO 票据失效的记号。
  // 为什么需要它：msf 状态只说明「传输层连着」，不说明「票还有效」。
  // 今晚对面那台就是暗死 —— SSO 一直报 -10003，msf 照报 2，
  // 看护每 30 秒看一眼就直接 return，六分钟里 get_status 全是 online:true。
  ssoErrAt: 0,
  ssoErrCode: 0,
  ssoErrCount: 0,
};

/** 要人处理的时候，落个文件——DSH 也好、人也好，打开就能看见 */
function humanHelp(why, link) {
  watch.needHuman = true;
  log(`[watch] 停止自动重试，需要人工：${why}`);
  if (link) log(`[watch] 处理链接：${link}`);
  try {
    fs.writeFileSync(
      path.join(__dirname, '需要人工.txt'),
      `时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}\n` +
      `原因：${why}\n` +
      (link ? `处理链接：${link}\n` : '') +
      `\n处理完：把 anchor.step 清空（交回 NapCat）或重新写 login，然后重启 QQ。\n`,
    );
  } catch (_) {}
}

const ATTEMPT_FILE = path.join(__dirname, 'watch-attempt.json');
function saveAttempt(n) {
  try { fs.writeFileSync(ATTEMPT_FILE, JSON.stringify({ attempt: Number(n) || 0, at: Date.now() })); } catch (_) {}
}
function loadAttempt() {
  try {
    const d = JSON.parse(fs.readFileSync(ATTEMPT_FILE, 'utf8'));
    if (d && Number.isFinite(Number(d.attempt)) && Date.now() - Number(d.at || 0) < 60 * 60 * 1000) return Number(d.attempt);
  } catch (_) {}
  return 0;
}

async function tryRelogin(reason) {
  const { login, uin } = watch;
  if (!login || !uin) return false;
  watch.attempt++;
  saveAttempt(watch.attempt);
  log(`[watch] ${reason}，重登 ${uin}（第 ${watch.attempt} 次）`);
  try {
    login.connect();
    await sleep(1500);

    // 老规矩：先查历史登录记录，再快登
    let accounts = [];
    try {
      const list = await login.getLoginList();
      accounts = (list && list.LocalLoginInfoList) || [];
    } catch (_) {}
    const has = accounts.some((a) => String(a.uin) === String(uin));

    if (has) {
      let r = null;
      try { r = await login.quickLoginWithUin(String(uin)); } catch (_) {}
      if (r && r.result === '0' && !(r.loginErrorInfo && r.loginErrorInfo.errMsg)) {
        log('[watch] 快登回来了');
        watch.attempt = 0;
        saveAttempt(0);
        watch.disconnectedAt = 0;
        watch.ssoErrAt = 0;
        watch.ssoErrCount = 0;
        watch.dupLogins = 0;
        watch.online = true;
        return true;
      }
      log('[watch] 快登没成：' + JSON.stringify(r && r.loginErrorInfo ? r.loginErrorInfo.errMsg : r && r.result).slice(0, 200));
    } else {
      log('[watch] 没有这个号的历史登录记录，直接走密码');
    }

    const md5 = passwordFor(uin);
    if (!md5) {
      log('[watch] 没这个号自己的密码，只能等人');
      return false;
    }
    let r2 = null;
    try {
      r2 = await login.passwordLogin({
        uin: String(uin),
        passwordMd5: md5,
        step: 0,
        newDeviceLoginSig: new Uint8Array(),
        proofWaterSig: new Uint8Array(),
        proofWaterRand: new Uint8Array(),
        proofWaterSid: new Uint8Array(),
        unusualDeviceCheckSig: new Uint8Array(),
      });
    } catch (e) {
      log('[watch] 密码登录抛了：' + (e && e.message));
      return false;
    }
    const res = r2 && r2.result;
    const info = (r2 && r2.loginErrorInfo) || {};
    log('[watch] 密码登录返回 ' + JSON.stringify(r2).slice(0, 400));

    if (res === '0') {
      log('[watch] 密码登回来了');
      watch.attempt = 0;
      watch.disconnectedAt = 0;
      watch.ssoErrAt = 0;
      watch.ssoErrCount = 0;
      return true;
    }
    if (res === '140022008') {
      humanHelp('密码登录要短信验证', info.proofWaterUrl || '');
    } else if (res === '140022010') {
      humanHelp('新设备需要扫码验证', info.jumpUrl || '');
    } else if (res === '140022011') {
      humanHelp('异常设备需要验证', info.jumpUrl || '');
    }
    return false;
  } catch (e) {
    log('[watch] 重登出错：' + (e && e.message));
    return false;
  }
}

/** 挂上看护。每 30 秒看一眼 MSF 状态，断了就按退避重登 */
function startWatch(login, ref, uin, session) {
  if (!login || !uin) return;
  watch.login = login;
  watch.ref = ref;
  watch.uin = String(uin);
  watch.attempt = loadAttempt();
  watch.session = session || null;
  if (watch.timer) clearInterval(watch.timer);
  watch.timer = setInterval(async () => {
    let st = 0;
    try { st = login.getMsfStatus(); } catch (_) { return; }

    // 2026-11-23：SSO 票据刚失效过，msf 那个「2」就不能当活着的证据。
    // 传输层连着不等于票还有效 —— 暗死（被服务器悄悄作废、没有下线通知）
    // 就是这个形态：SSO 每 15 秒报一次 -10003，msf 一直报 2，
    // 以前这里直接 return，于是六分钟里状态全是「在线」，上层白等。
    // 窗口取 60 秒：真失效时 SSO 每 15 秒报一次，一分钟内必有新错；
    // 偶发一次的话，一分钟后就当它好了，不至于把状态卡太久。
    const ssoFresh = !!(watch.ssoErrAt && Date.now() - watch.ssoErrAt < 60 * 1000);

    // 2 = 连上了
    //
    // 这一段必须放在「要人工就 return」前面 —— 以前是反的，
    // 结果牌子一挂就再也摘不下来（下面那个摘牌分支永远进不去）。
    if (st === 2 && !ssoFresh) {
      if (watch.lastStatus === 1) log('[watch] 网络自己回来了');
      watch.lastStatus = 2;
      watch.attempt = 0;
      saveAttempt(0);
      watch.dupLogins = 0;
      watch.disconnectedAt = 0;
      watch.failTicks = 0;
      watch.ssoErrAt = 0;
      watch.ssoErrCount = 0;
      // 之前要人工的，现在自己好了，就把那块牌子摘了
      if (watch.needHuman) {
        watch.needHuman = false;
        log('[watch] 之前要人工的，现在恢复了，牌子摘掉');
        try { fs.unlinkSync(path.join(__dirname, '需要人工.txt')); } catch (_) {}
      }
      return;
    }

    // 到这儿说明不是「连上了」。要人工的牌子挂着的时候，什么都不做。
    if (watch.needHuman) return;

    // 只认 1（断线），外加「msf 说 2、但票据刚失效过」这一种。
    // 0（未知）不动手，免得开机那会儿瞎折腾。
    const ssoOnly = (st === 2 && ssoFresh);
    if (st !== 1 && !ssoOnly) {
      watch.failTicks = 0;
      watch.disconnectedAt = 0;
      return;
    }
    if (ssoOnly) log('[watch] msf 说连着，但 SSO 票据刚失效 —— 不当她是活的');

    // ★ 报「断线」的时候先别信它。
    //
    // proot 里 getMsfStatus() 报 1 是常事，而那一刻收发消息全都通。
    // 2026-11-13 就因为这个连着重登了四次，每次间隔 30~300 秒 ——
    // 「一个人反复登录」，风控就是这么招来的。
    //
    // 所以动手之前先问它一句「你是谁」。能答上来就是活着。
    //
    // 2026-11-23：但票据刚失效的时候这两道豁免不能走 —— 反问会拿到缓存，
    // 「五分钟内收过消息」是失效之前的旧消息。那时候两道都会把真事故挡回去。
    if (!ssoFresh) {
      const alive = await aliveByProfile(watch.session, 6000);
      if (alive && (alive.uin || alive.uid)) {
        if (watch.failTicks > 0 || watch.disconnectedAt) {
          log('[watch] msf 报断线，但一问它自己还在（' + (alive.uin || alive.uid) + '）—— 当它没断');
        }
        watch.failTicks = 0;
        watch.disconnectedAt = 0;
        watch.online = true;
        return;
      }

      // 刚收到过消息，那就还活着 —— 问不出「你是谁」不代表断了。
      // proot 里 aliveByProfile 偶尔问不出来，但消息照收；这时候重登纯属帮倒忙。
      if (watch.lastRecvAt && Date.now() - watch.lastRecvAt < 30 * 60 * 1000) {
        if (watch.failTicks > 0 || watch.disconnectedAt) {
          log('[watch] msf 报断线，但五分钟内收过消息 —— 当它没断');
        }
        watch.failTicks = 0;
        watch.disconnectedAt = 0;
        watch.online = true;
        return;
      }
    }

    watch.failTicks = (watch.failTicks || 0) + 1;
    // 2026-11-23：票据失效是判决性的，不用等 10 次（约 5 分钟）。
    // 两次（约 60 秒）就动手 —— 暗死的时候每一分钟都是哑的。
    const needTicks = ssoFresh ? 2 : FAIL_TICKS;
    if (!watch.disconnectedAt) {
      watch.disconnectedAt = Date.now();
      watch.lastStatus = 1;
      log(`[watch] MSF 报断线，先观察（要连续 ${needTicks} 次才动手）`);
      return;
    }
    const howLong = Date.now() - watch.disconnectedAt;
    if (watch.failTicks >= needTicks) watch.online = false;   // 这时候才是真的掉了
    if (watch.failTicks < needTicks) return;
    if (howLong < RELOGIN_GRACE_MS) return;
    // 2026-11-25：连续两次「重复登录」说明重登无效，别再撞风控，交人。
    if ((watch.dupLogins || 0) >= 2) {
      humanHelp('连续 ' + watch.dupLogins + ' 次重复登录，MSF 仍报断线，自动重登无效', null);
      return;
    }
    const gap = BACKOFF_MS[Math.min(watch.attempt, BACKOFF_MS.length - 1)];
    if (Date.now() - watch.lastTryAt < gap) return;
    watch.lastTryAt = Date.now();
    await tryRelogin(`断了 ${Math.round(howLong / 1000)} 秒`);
  }, 30 * 1000);
  watch.online = true;
  log('[watch] 掉线看护挂上了（每 30 秒看一眼，撞验证就停手）');
}

function readStep() {
  try { return fs.readFileSync(STEP_FILE, 'utf8').trim(); } catch (_) { return ''; }
}

/**
 * 入口。q 参数决定做到哪一步：
 *   undefined → 什么都不做（平时就是这个，她毫无感觉）
 *   'probe'   → 探底，然后照常交回 NapCat
 *   'login'   → 真的登录（这一版会让她掉线，只在明确要试的时候用）
 */
async function run(q) {
  if (!q) return null;
  if (q === 'probe') return await probe();
  if (q === 'login') {
    const step = readStep();
    if (step !== 'login') {
      log('anchor.step 里没写 login，跳过真登录');
      return null;
    }
    const c = readConfig();
    return await doLogin(String(process.env.ANCHOR_UIN || c.uin || '').trim());
  }
  log('不认识的步骤: ' + q);
  return null;
}

// 挂到全局：onebot.cjs 是 lib 反过来 require 的，互相 require 会拿到半截导出。
// 一个全局对象最省事，也不会有人忘了传。
globalThis.__anchorWatch = {
  getOnline: () => !!watch.online,
  getInfo: () => ({
    online: !!watch.online, failTicks: watch.failTicks || 0, attempt: watch.attempt || 0,
    needHuman: !!watch.needHuman, disconnectedAt: watch.disconnectedAt || 0,
    ssoErrAt: watch.ssoErrAt || 0, ssoErrCode: watch.ssoErrCode || 0, ssoErrCount: watch.ssoErrCount || 0,
  }),
  /**
   * 票据被服务器作废（2026-11-23）。
   *
   * 由 onMSFSsoError 在 -10003 / -10004 时调进来。以前这两个码只写一行日志，
   * msf 层照报「已连接」，看护就永远以为她还活着 —— 上面那句「在线」是假的。
   * 现在第一次就把 online 翻掉：宁可早报一分钟，也不报假好消息。
   */
  markSsoDead: (code, desc) => {
    const now = Date.now();
    // 同一个「失效事件」里 QQ 会连报十几次，5 分钟窗口内累计，过期重新数
    if (!watch.ssoErrAt || now - watch.ssoErrAt > 5 * 60 * 1000) watch.ssoErrCount = 0;
    watch.ssoErrCount = (watch.ssoErrCount || 0) + 1;
    watch.ssoErrAt = now;
    watch.ssoErrCode = Number(code) || 0;
    if (!watch.disconnectedAt) watch.disconnectedAt = now;
    if (watch.online) {
      watch.online = false;
      log(`[watch] SSO 票据失效（${code}）${desc ? '：' + desc : ''} —— 状态翻成离线`);
    }
  },
  /**
   * 被踢的时候当场记一笔。
   * 以前只能靠 msf 状态慢慢猜（连续 10 次、5 分钟），这中间页面一直说「在线」，
   * 用户就是「明明没动静，它说好好的」。QQ 主动告诉我们，就别等猜。
   */
  markOffline: (why) => {
    if (!watch.online) return;
    watch.online = false;
    if (!watch.disconnectedAt) watch.disconnectedAt = Date.now();
    watch.failTicks = Math.max(watch.failTicks || 0, FAIL_TICKS);
    log('[watch] 标记离线：' + (why || '被踢'));
  },
};

function getOnline() { return !!watch.online; }
function getWatchInfo() { return { online: !!watch.online, failTicks: watch.failTicks || 0, attempt: watch.attempt || 0, needHuman: !!watch.needHuman, disconnectedAt: watch.disconnectedAt || 0, ssoErrAt: watch.ssoErrAt || 0, ssoErrCode: watch.ssoErrCode || 0, ssoErrCount: watch.ssoErrCount || 0 }; }

module.exports = { run, probe, doLogin, attachMode, log, loadWrapper, readQQVersion, resolveAppid, resolveDataPath, setAppDir, readConfig, readPasswordMd5, passwordFor, PROBE_FLAG, getOnline, getWatchInfo };
// fp:234aef55d5 · shore-under-moon
