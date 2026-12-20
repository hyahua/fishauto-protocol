#!/usr/bin/env node
// [anchor:岸(An)] —— 这行别删，删了会被当成改版
// 锚 · 自检器
//
// 一句话：QQ 升级之后锚用不了了，先跑这个，看是哪一步坏的。
//
//   node anchor-doctor.mjs          人看的
//   node anchor-doctor.mjs --json   AI 看的
//
// 它只读，不改任何东西。退出码：0 全过 / 1 有错 / 2 有警告。
//
// 为什么不干脆让 AI 自己读日志：
//   日志只告诉你"哪儿错了"，不告诉你"什么算对"。
//   这个把"什么算对"写死成清单，坏在哪一项一眼能看出来。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// appid 只认这一处解析 —— 自己再写一份就会出现「setup 说能装、doctor 说不能」
let appidCore = null;
try { appidCore = require('./appid.cjs'); } catch { /* 老版本没有这个文件 */ }

const ARGS = process.argv.slice(2);
const AS_JSON = ARGS.includes('--json');
const QQ_ARG = (() => {
  const i = ARGS.indexOf('--qq');
  return i >= 0 ? ARGS[i + 1] : '';
})();

const HOME = os.homedir();
// 认 ANCHOR_HOME：隔离安装（一台机跑两个号）时零件装在别处，
// 不认它就会报「装了但没拷全」——2026-11-15 踩过
const ANCHOR_DIR = process.env.ANCHOR_HOME
  ? path.resolve(String(process.env.ANCHOR_HOME).replace(/^~(?=$|[\\/])/, HOME))
  : path.join(HOME, '.anchor');
const APPID_FILE = path.join(ANCHOR_DIR, 'appid.json');
const ONE_LINE = { ok: [], warn: [], bad: [], info: [] };
const details = {};

const ok = (title, note) => ONE_LINE.ok.push({ title, note });
const warn = (title, note) => ONE_LINE.warn.push({ title, note });
const bad = (title, note) => ONE_LINE.bad.push({ title, note });
// 「这不是问题，只是让你知道」的那一类，不参与成败统计
const info = (title, note) => ONE_LINE.info.push({ title, note });

// ------------------------------------------------------------------ QQ 在哪

function looksLikeQQ(dir) {
  try {
    return fs.existsSync(path.join(dir, 'resources', 'app', 'package.json'));
  } catch { return false; }
}

function findQQ() {
  if (QQ_ARG) {
    if (looksLikeQQ(QQ_ARG)) return QQ_ARG;
    const up = path.dirname(path.dirname(QQ_ARG));
    if (looksLikeQQ(up)) return up;
    return null;
  }
  // 安装清单里记着上次装在哪，这是最准的
  try {
    const mf = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'installed.json'), 'utf8'));
    for (const it of (mf.installs || [])) {
      if (it && it.appDir && looksLikeQQ(it.appDir)) return it.appDir;
    }
  } catch { /* 没清单就往下走 */ }

  // 再看正在跑的 QQ 在哪
  try {
    const ps = execSync(
      process.platform === 'win32'
        ? `powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='QQ.exe'\\" | Where-Object { $_.CommandLine -notlike '*--type=*' } | Select-Object -ExpandProperty ExecutablePath"`
        : `ps -eo args | grep -E '(^|/)qq( |$)' | grep -v -- '--type=' | head -1`,
      { timeout: 8000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    if (ps) {
      const exe = ps.split(/\s+/)[0];
      const dir = path.dirname(exe);
      if (looksLikeQQ(dir)) return dir;
      if (looksLikeQQ(path.dirname(dir))) return path.dirname(dir);
    }
  } catch { /* 没有就算了 */ }

  // 常见的几个位置猜一遍
  const cands = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    cands.push(path.join(pf, 'Tencent', 'QQNT'), path.join(pf86, 'Tencent', 'QQNT'));
  } else if (process.platform === 'darwin') {
    cands.push('/Applications/QQ.app/Contents/Resources');
  } else {
    cands.push('/opt/QQ', '/usr/share/QQ', path.join(HOME, 'QQ'));
  }
  for (const d of cands) if (looksLikeQQ(d)) return d;
  return null;
}

// ------------------------------------------------------------------ 主流程

const qqDir = findQQ();

if (AS_JSON) {
  // 静默跑，最后一次性吐 JSON
} else {
  console.log('');
  console.log('  锚 · 自检');
  console.log('  ========================');
  console.log('');
}

// 一、环境
details.platform = process.platform;
details.arch = process.arch;
details.node = process.version;
ok('环境', `${process.platform} ${process.arch} / node ${process.version}`);

// 二、QQ
let qqVersion = '';
let mainNow = '';
if (!qqDir) {
  bad('找不到 QQ', '装在哪？可以用 --qq <目录> 直接指');
} else {
  details.qqDir = qqDir;
  const appSub = path.join(qqDir, 'resources', 'app');
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appSub, 'package.json'), 'utf8'));
    qqVersion = String(pkg.version || '');
    mainNow = String(pkg.main || '');
    details.qqVersion = qqVersion;
    details.main = mainNow;
    ok('QQ', `${qqDir}（版本 ${qqVersion || '不知道'}）`);
  } catch (e) {
    bad('QQ 的 package.json 读不出来', e.message);
  }
  if (mainNow) {
    if (mainNow === './anchor.js') {
      ok('启动入口', 'main = ./anchor.js（锚在接管）');
    } else if (fs.existsSync(path.join(ANCHOR_DIR, 'standalone.cjs'))) {
      // 独立模式：锚跑在自己的 node 进程里，根本不进 QQ 进程，所以 QQ 的入口是什么都不重要。
      ok('启动入口', `${mainNow}（独立模式 —— 锚不进 QQ 进程，这个值不用管）`);
    } else if (/application\.asar/.test(mainNow)) {
      // 以前这里写「改了不一定生效」—— 自己吓自己。锚的 originalMain() 认得这种入口，
      // 手机上（同是 Linux 版 QQ）就长这样，装完一样能接管。
      ok('启动入口', `${mainNow}（QQ 自己的入口，正常。装上之后这里会变成 ./anchor.js）`);
    } else {
      warn('启动入口', `main = ${mainNow} —— 不是锚。装了吗，或者被别的东西顶了？`);
    }
  }
}

// 三、appid —— 先问 QQ 自己（2026-11-13 发现 QQ 的 package.json 里就写着 appid）
// 表只是兜底，老版本 QQ 没这个字段才用得上。
let appidSelf = null;
if (qqDir && qqVersion) {
  try {
    const pkgSelf = JSON.parse(fs.readFileSync(path.join(qqDir, 'resources', 'app', 'package.json'), 'utf8'));
    const m = pkgSelf && pkgSelf.appid;
    const plat = process.platform === 'win32' ? 'win32'
      : process.platform === 'darwin' ? 'darwin'
      : process.platform === 'openharmony' ? 'ohos' : 'linux';
    if (m && typeof m === 'object' && m[plat]) {
      appidSelf = { plat, appid: Number(m[plat]) };
    }
  } catch { /* 读不出来就走表 */ }
}

let appidTable = null;
try {
  appidTable = JSON.parse(fs.readFileSync(APPID_FILE, 'utf8'));
  details.appidTable = Object.keys(appidTable).length;
} catch (e) {
  // 还没装的时候这里必然读不出来 —— 那不是毛病。
  // 「没装」这件事由下面「四、锚自己的文件」那条统一说一遍，这里不重复吵。
  if (fs.existsSync(ANCHOR_DIR)) {
    bad('appid 表', `读不出来：${APPID_FILE} —— ${e.message}`);
  }
}

if (appidSelf) {
  // 最省事的情况：QQ 自己带着，什么都不用补
  ok('appid', `${appidSelf.plat} → ${appidSelf.appid}（QQ 自己的 package.json 里写着，不用外部表）`);
  details.appid = appidSelf.appid;
  details.appidSource = 'qq-package.json';
} else if (appidTable && qqVersion) {
  const exact = appidTable[`${qqVersion}-${process.arch}`];
  const bare = appidTable[qqVersion];
  const hit = exact || bare;
  if (hit) {
    ok('appid', `${qqVersion}-${process.arch} → ${hit.appid}`);
    details.appid = hit.appid;
  } else {
    // 2026-11-16：表里没有别急着判 ✗ —— 先用 appid.cjs 那套（含内置兜底）试一遍。
    // 不然会出现「setup 第六步说能装、doctor 这里说不能」两个口径打架。
    const fb = (() => {
      try {
        return appidCore ? appidCore.resolveAppid({ appDir: qqDir, version: qqVersion, arch: process.arch }) : null;
      } catch { return null; }
    })();
    if (fb && fb.appid) {
      const builtin = String(fb.from).startsWith('builtin');
      if (builtin) {
        warn('appid', `${fb.appid}（${fb.from}）—— 能出码不代表对，扫码之后能进才算`);
      } else {
        ok('appid', `${fb.appid}（${fb.from}）`);
      }
      details.appid = fb.appid;
      details.appidSource = fb.from;
      if (fb.warn) warn('appid 冲突', fb.warn);
    } else {
    // 找最接近的旧版本：同平台、主版本相同，挑数字最大的那个
    const nums = Object.keys(appidTable)
      .filter((k) => !process.arch || k.endsWith('-' + process.arch) || !/-arm64$|-x64$/.test(k))
      .map((k) => {
        const m = /^(\d+)\.(\d+)\.(\d+)/.exec(k);
        return m ? { key: k, v: [Number(m[1]), Number(m[2]), Number(m[3])] } : null;
      })
      .filter(Boolean)
      .filter((x) => {
        const cur = qqVersion.split('.').map(Number);
        return x.v[0] === cur[0] && (x.v[1] < cur[1] || (x.v[1] === cur[1] && x.v[2] <= cur[2]));
      })
      .sort((a, b) => (b.v[1] - a.v[1]) || (b.v[2] - a.v[2]));

    const near = nums[0];
    // 这一步是自愈的关键：光说"没有"没用，得说清楚怎么办。
    const lines = [];
    lines.push(`表里没有 ${qqVersion}。`);
    lines.push(near
      ? `最接近的是 ${near.key}（appid ${appidTable[near.key].appid}）—— 先从它开始试。`
      : '表是空的，或者连相近的版本都没有。');
    lines.push('');
    lines.push('怎么补（按顺序试，能登上就留用）：');
    lines.push('');
    lines.push('  第一步 · 照规律猜');
    lines.push('    appid 有规律：同一大版本的相邻 beta 常常一样，跨小版本差几百到几千，');
    lines.push('    arm64 比 x64 大 1。把最接近那条抄过来，版本号换成新的，写进 appid.json：');
    lines.push('');
    lines.push(`      "${qqVersion}-${process.arch}": {`);
    lines.push(`        "appid": ${near ? appidTable[near.key].appid : 0},`);
    lines.push(`        "qua": "V1_${process.platform === 'win32' ? 'WIN' : 'LNX'}_NQ_${qqVersion.replace(/-.*$/, '')}_${(qqVersion.split('-')[1] || '构建号')}_GW_B"`);
    lines.push('      }');
    lines.push('');
    lines.push('  第二步 · 去别人的表里翻');
    lines.push('    NapCat 仓库里有一份同样用途的表（https://github.com/NapNeko/NapCatQQ）。');
    lines.push('    找到你这个版本的，抄过来。注意它的许可：自己用可以，别再公开分发。');
    lines.push('');
    lines.push('  第三步 · 认命，慢慢试');
    lines.push('    从最接近的 appid 开始，上下试几十个值。登录能过就说明对了。');
    lines.push('');
    lines.push('改完要重启 QQ 才生效。登录之前先确认号是对的（见「给AI修.md」症状五）。');
    bad('appid', lines.join('\n      '));
    details.appidMissing = qqVersion;
    if (near) details.appidGuess = { key: near.key, appid: appidTable[near.key].appid };
    }   // ← 内层 else（走教程的那一支）
  }     // ← 外层 else（表里没有）
}

// 四、锚自己的文件
// appid.json 不列进去了 —— 新版 QQ 自带 appid，那份表只在老版本上兜底，
// 缺了不影响任何功能。
const parts = ['anchor.js', 'lib.cjs', 'appid.cjs', 'onebot.cjs', 'ws-server.mjs', 'pb.cjs', 'forward.cjs'];
const miss = parts.filter((f) => !fs.existsSync(path.join(ANCHOR_DIR, f)));
if (!fs.existsSync(ANCHOR_DIR)) {
  warn('还没装锚', `${ANCHOR_DIR} 不存在 —— 这次只是体检，一个字没动。`
    + '「语音编码器」那条 ! 也是没装的正常表现');
} else if (miss.length) {
  bad('锚的零件', `${ANCHOR_DIR} 里缺：${miss.join('、')} —— 装了但没拷全，重装一次`);
} else {
  ok('锚的零件', `${parts.length} 个都在 ${ANCHOR_DIR}`);
}

// 五、这版 QQ 的接口在不在（静态扫 wrapper.node，不加载、不跑 QQ）
//
// 为什么能这么判：QQ 桥接层的那些方法名（sendMsg / recallMsg ……）是以明文字符串
// 躺在 wrapper.node 里的，JS 侧按名字反射调用。所以——
//   找不到某个名字 = 这版肯定没这个入口，装了也白装  ← 这个方向是硬的
//   找到了         = 至少有这个坑位，能不能用还得真跑 ← 这只是必要条件
// 但「还没装、也不打算装」的时候，这是唯一能给出的正面答案，够用了。
// 流式扫 wrapper.node，别把 140MB 整个读进内存。
// 原来那份是 readFileSync + toString('latin1')，峰值 320MB —— 手机上会被直接 OOM 掉。
// 现在按 1MB 一块过，留 64 字节尾巴防止关键字跨块被切断。
function scanForNames(file, names) {
  return new Promise((resolve, reject) => {
    const found = new Set();
    const pending = new Set(names);
    let tail = '';
    let settled = false;
    const finish = (val) => { if (!settled) { settled = true; resolve(val); } };

    const stream = fs.createReadStream(file, { highWaterMark: 1 << 20 });
    stream.on('data', (chunk) => {
      if (settled) return;
      const buf = tail + chunk.toString('latin1');
      for (const n of [...pending]) {
        if (buf.includes(n)) { found.add(n); pending.delete(n); }
      }
      if (!pending.size) { stream.destroy(); finish(found); return; }
      tail = buf.slice(-64);
    });
    stream.on('end', () => finish(found));
    stream.on('error', (e) => { if (!settled) { settled = true; reject(e); } });
  });
}

// 两层：先看服务在不在（QQ 加了/删了哪个 service），再看方法在不在。
// 服务这一层是粗的，方法这一层是细的 —— 升级时先坏的一般是方法。
const KEY_SERVICES = [
  'NodeIQQNTWrapperSession', 'NodeIQQNTWrapperEngine', 'NodeIKernelLoginService',
  'NodeIKernelMsgService', 'NodeIKernelGroupService', 'NodeIKernelProfileService',
];
const KEY_METHODS = [
  'sendMsg', 'recallMsg', 'deleteMsg', 'getMsgsByMsgId', 'addKernelMsgListener',
  'getAllMemberList', 'getGroupList', 'getMemberInfo',
  'downloadRichMedia', 'getRichMediaFilePathForGuild',
  // 合并转发是「高级功能」，QQ 升级最容易先动这几个。缺了不影响基本收发，
  // 但转发会坏 —— 早期发现总比用户撞上强
  'multiForwardMsgWithComment', 'getMultiMsg', 'sendSsoCmdReqByContend',
  'getGroupFileList',
];
let wrapperPath = '';
if (qqDir) {
  const direct = path.join(qqDir, 'resources', 'app', 'wrapper.node');
  if (fs.existsSync(direct)) wrapperPath = direct;
  if (!wrapperPath) {
    // 兜底：在 app 目录下按名字找（有的版本带架构后缀）
    try {
      const sub = path.join(qqDir, 'resources', 'app');
      for (const f of fs.readdirSync(sub)) {
        if (/^wrapper.*\.node$/.test(f)) { wrapperPath = path.join(sub, f); break; }
      }
    } catch { /* 算了 */ }
  }
}

if (!qqDir) {
  // 上面已经报过找不到 QQ 了，这里不重复吵
} else if (!wrapperPath) {
  warn('接口（静态扫）', 'resources/app 下没找到 wrapper.node —— 这版 QQ 的结构变了，得人工看');
} else {
  try {
    const size = fs.statSync(wrapperPath).size;
    const left = await scanForNames(wrapperPath, [...KEY_SERVICES, ...KEY_METHODS]);
    const goneSvc = KEY_SERVICES.filter((m) => !left.has(m));
    const gone = KEY_METHODS.filter((m) => !left.has(m));
    details.wrapperNode = wrapperPath;
    const mb = size / 1048576;
    details.wrapperMB = Math.round(mb * 10) / 10;
    details.wrapperSize = mb >= 1
      ? `${Math.round(mb)}MB`
      : (size >= 1024 ? `${Math.round(size / 1024)}KB` : `${size}B`);
    if (goneSvc.length || gone.length) {
      const bits = [];
      if (goneSvc.length) bits.push(`服务少了 ${goneSvc.join('、')}`);
      if (gone.length) bits.push(`方法少了 ${gone.join('、')}`);
      bad('接口（静态扫）', `${bits.join('；')}`
        + `\n      → 这版 QQ 真没这些入口，装了也用不了。别折腾了，换个版本的 QQ。`);
      details.missingStatic = { services: goneSvc, methods: gone };
    } else {
      ok('接口（静态扫）', `${KEY_SERVICES.length} 个服务 + ${KEY_METHODS.length} 个关键方法名都在`
        + `（wrapper.node ${details.wrapperSize}，未加载）`);
    }
  } catch (e) {
    warn('接口（静态扫）', `wrapper.node 读不出来：${e.message}`);
  }
}

// 六、语音编码器
const silkJs = path.join(ANCHOR_DIR, 'vendor', 'silk', 'index.cjs');
const silkWasm = path.join(ANCHOR_DIR, 'vendor', 'silk', 'silk.wasm');
if (fs.existsSync(silkJs) && fs.existsSync(silkWasm)) {
  ok('语音编码器', 'silk.wasm 在（发语音要用）');
} else {
  warn('语音编码器', 'vendor/silk 不全 —— 别的都能用，就是发不了语音');
}

// 六、ffmpeg（只有发语音要）
try {
  const v = execSync('ffmpeg -version', { timeout: 8000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    .split('\n')[0];
  ok('ffmpeg', v.slice(0, 60));
} catch {
  warn('ffmpeg', '没有。发语音时只能吃 16bit WAV 和现成 SILK（纯 JS 兜底会自己重采样）；'
    + 'mp3/amr 这类先装 ffmpeg（winget install Gyan.FFmpeg），别的功能不受影响');
}

// 七、原始发包（可选组件，只服务「群文件下载链接」一个接口）
//
// 这块跟 QQ 版本绑得最死：先要一份 napi2native 的二进制，再要那张表里有你这个
// 版本的收发偏移。它不自适应 —— 表里没有就是没有，不报的话人会以为是接口坏了。
{
  const hookNode = path.join(ANCHOR_DIR, 'napi2native.linux.arm64.node');
  const hookNodeAlt = [
    path.join(ANCHOR_DIR, `napi2native.${process.platform}.${process.arch}.node`),
    hookNode,
  ].find((p) => fs.existsSync(p));
  const tablePath = path.join(ANCHOR_DIR, 'napi2native.json');
  if (!hookNodeAlt) {
    info('原始发包', '没装（可选）—— 只影响群文件下载链接一个接口，别的照用');
  } else if (!fs.existsSync(tablePath)) {
    warn('原始发包', '有 .node 但没有偏移表 napi2native.json —— 挂不上，群文件链接用不了');
  } else {
    let table = {};
    try { table = JSON.parse(fs.readFileSync(tablePath, 'utf8')); } catch {}
    const key = `${qqVersion}-${process.arch}`;
    const bare = String(qqVersion);
    if (table[key] || table[bare]) {
      ok('原始发包', `表里有 ${key} 的偏移，挂得上`);
    } else {
      warn('原始发包', `表里没有 ${key} 的偏移 —— 这个版本的群文件下载链接用不了，`
        + '别的功能不受影响。QQ 一更新就这样，等有人测出偏移补进去');
    }
  }
}

// 八、这台机器上有没有 DSH —— 决定桥要不要开
//
// 桥是可选组件：接 AstrBot 的人用不上它，只有「要让 AI 住在 DSH 里、
// 同时能在 QQ 上说话」才需要。所以这里不报警、不吓人，只把情况说清楚。
{
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const cred = path.join(dshHome, '.credentials.yaml');
  if (!fs.existsSync(dshHome)) {
    info('DSH', '这台机器上没有 —— 你接的应该是 AstrBot 这类框架，锚本身够用了，不用开桥');
  } else if (!fs.existsSync(cred)) {
    info('DSH', `有 ${dshHome}，但还没凭据 —— DSH 正常起过一次才会生成桥要用的签名密钥`);
  } else {
    let hasKey = false;
    try { hasKey = /client-connection\/browser-session/.test(fs.readFileSync(cred, 'utf8')); } catch {}
    if (hasKey) ok('DSH', `${dshHome} 在，桥要的密钥也有 —— 想让它接 QQ 就把桥开起来`);
    else info('DSH', 'DSH 在，但缺桥要的签名密钥（DSH 正常跑过一次就会生成）');
  }
}

// 八点五、这台机器上是不是还跑着老桥（qq-bridge / SnowLuma / NapCat）
//
// 桥只有一根。老桥和链都连 3001 的话，同一句话会被两边各回一次。
// 所以这里只做一件事：告诉人「你那边还有个老的」以及「要换的话看哪份」。
{
  let oldBridge = false;
  try {
    const o = { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] };
    const ps = process.platform === 'win32'
      ? execSync('tasklist /fo csv /nh', o)
      : execSync('ps -eo args', o);
    // 逐行看，跳过 MCP 子进程（mcp-snowluma-safe.js 这种是 DSH 拉起来的，
    // 不是桥本体在跑）—— 不然老桥停了它还会说「在跑」
    // /opt/QQ/ 那种是 QQ 本体（锚自己也会拉起它），不算「桥在跑」；mcp-* 是 MCP 子进程
    const rows = String(ps).split('\n').filter((l) => !/mcp-|grep|preflight|[/\\]opt[/\\]QQ[/\\]/i.test(l));
    oldBridge = rows.some((l) => /qq-bridge|snowluma|napcat/i.test(l));
  } catch {}
  if (oldBridge) {
    const hasChain = fs.existsSync(path.join(ANCHOR_DIR, 'chain', 'chain.mjs'));
    if (hasChain) {
      info('桥', '老桥和链的东西都在。只能开一个 —— 两个都连 3001，一句话会回两遍');
      info('桥', '想彻底换过来、把老桥的人设和记忆搬过来，看：docs/迁移-从老桥搬到链-给AI的手册.md');
    } else {
      info('桥', '这台机器上有老桥在跑（qq-bridge / SnowLuma / NapCat），锚会跟它撞一个口子');
      info('桥', '要换成链：先停老桥，再 setup --with-chain；搬东西看 docs/迁移-从老桥搬到链-给AI的手册.md');
    }
  }
}

// 九、如果锚正跑着，问它两句
details.running = false;
async function probeRunning() {
  const port = 3000;
  async function post(action, body) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 5000);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
        signal: ctl.signal,
      });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch (_) {}
      return { code: r.status, json, text };
    } catch {
      return null;
    } finally {
      clearTimeout(t);
    }
  }
  const st = await post('get_login_info');
  if (!st) {
    warn('运行中的锚', `127.0.0.1:${port} 没回应 —— 没在跑，或者没登上`);
    return;
  }
  if (!st.json || st.json.status !== 'ok') {
    // 端口有人应，但要鉴权 —— SnowLuma / NapCat 这类带 token 的 OneBot 就是这样。
    // 这个区分很有用：它说明「占着口的不是你」，装锚之前得先把它挪开。
    const authy = st.code === 401 || st.code === 403
      || /unauthor|forbidden|token/i.test(st.text || '');
    if (authy) {
      warn('运行中的锚',
        `127.0.0.1:${port} 上有东西在应，但要鉴权（HTTP ${st.code}）—— 那是 SnowLuma / NapCat `
        + '这类带 token 的 OneBot，不是锚。锚没在跑，装之前先把它挪开，不然两个抢端口');
    } else {
      warn('运行中的锚', `127.0.0.1:${port} 有回应但不对（HTTP ${st.code}）—— 不像是锚`);
    }
    return;
  }

  // 光凭 get_login_info 认不出是谁：NapCat / SnowLuma 这些也认 OneBot 11，
  // 一样会应这一句。得用一个只有锚才有的口子确认。
  //
  // 2026-11-16 修：原来只认 _debug 回 status:ok —— 但 _debug 默认是关的
  // （要 ANCHOR_DEBUG=1），于是正常部署下 doctor 永远认不出锚，
  // 天天报「有东西在应但不是锚」。那不是安全判断，是误报。
  //
  // 正确的判据：**会回「_debug 没开」的那个东西，就是锚** ——
  // 别的 OneBot 实现根本没有 /_debug 这条路由，不会回这句话。
  const fingerprint = await post('_debug', { what: 'methods', service: 'msg' });
  const fpJson = (fingerprint && fingerprint.json) || null;
  const fpText = String((fpJson && (fpJson.message || '')) || '') + String((fpJson && (fpJson.wording || '')) || '');
  const isAnchor = !!(fpJson && (
    fpJson.status === 'ok'
    || /_debug/i.test(fpText)          // 「_debug 没开（要调试先设 ANCHOR_DEBUG=1）」
    || 'wording' in fpJson             // 锚的返回结构里多这一个字段
  ));
  if (!isAnchor) {
    warn('运行中的锚',
      `127.0.0.1:${port} 上有东西在应，但不是锚 —— 那是别的 OneBot 实现（NapCat、SnowLuma 之类也认这套）。`
      + '锚没在跑。装之前先把它挪开，不然两个抢端口');
    return;
  }

  details.running = true;
  details.login = st.json.data;
  ok('运行中的锚', `登的是 ${st.json.data?.user_id}（${st.json.data?.nickname || '没昵称'}）`);

  // 关键接口在不在 —— QQ 升级最容易动这里
  const need = {
    msg: [
      'sendMsg', 'recallMsg', 'downloadRichMedia', 'getRichMediaFilePathForGuild',
      'getMsgsByMsgId', 'addKernelMsgListener',
    ],
    group: ['getAllMemberList', 'getGroupList', 'getMemberInfo'],
  };
  // 缺了不影响基本收发、只影响高级功能的，单独一档 —— 只 warn，别吓人
  const nice = {
    msg: ['multiForwardMsgWithComment', 'getMultiMsg', 'sendSsoCmdReqByContend'],
    group: ['publishGroupBulletin'],
    richmedia: ['getGroupFileList'],
  };
  for (const svc of new Set([...Object.keys(need), ...Object.keys(nice)])) {
    const must = need[svc] || [];
    const r = await post('_debug', { what: 'methods', service: svc });
    // `_debug` 默认是关的（ANCHOR_DEBUG 没设），这时候问它只会被顶回来。
    // 以前这种情况算 warn —— 于是每次自检都挂着一条「可能是这个服务名变了」，
    // 明明什么都没坏。探不了就说探不了，别吓得人以为接口丢了。
    // （2026-11-16 朋友两台机器都报了这个）
    const replyText = r && r.json ? JSON.stringify(r.json) : '';
    if (!r || !r.json || /_debug\s*没开|ANCHOR_DEBUG/i.test(replyText)) {
      if (must.length) info(`接口（${svc}）`, '未验证（_debug 关着）—— 想看就 ANCHOR_DEBUG=1 再跑一次');
      continue;
    }
    if (r.json.status !== 'ok' || (r.json.data && r.json.data.error)) {
      // 高级服务查不出来不算事，可能只是这版锚还没开这个口子
      if (must.length) warn(`接口（${svc}）`, '查不出来，可能是这个服务名变了');
      continue;
    }
    const have = new Set(r.json.data.methods || []);
    const gone = must.filter((m) => !have.has(m));
    if (gone.length) {
      bad(`接口（${svc}）`, `这些方法没了：${gone.join('、')} —— QQ 改接口了，对应功能会坏`);
      details.missingMethods = details.missingMethods || {};
      details.missingMethods[svc] = gone;
    } else if (must.length) {
      ok(`接口（${svc}）`, `${must.length} 个关键方法都在（总共 ${have.size} 个）`);
    }
    const niceGone = (nice[svc] || []).filter((m) => !have.has(m));
    if (niceGone.length) {
      warn(`接口（${svc}·高级）`, `这些没了：${niceGone.join('、')} —— 基本收发不受影响，`
        + '但合并转发/群公告/群文件链接这类功能会坏');
      details.missingNice = details.missingNice || {};
      details.missingNice[svc] = niceGone;
    } else if ((nice[svc] || []).length) {
      ok(`接口（${svc}·高级）`, `${nice[svc].length} 个高级方法都在`);
    }
  }
}

await probeRunning();

// ------------------------------------------------------------------ 结论

// 体检跑完，得有一句话直接回答「这台能不能用」。
// 之前只报一堆 ✓✗，让人自己拼 —— 那不是人话。
function makeVerdict() {
  const hard = ONE_LINE.bad.filter((x) => !/^appid/.test(x.title));
  const appidBad = ONE_LINE.bad.some((x) => /^appid/.test(x.title));

  if (hard.length) {
    return `这台机器的条件不够：${hard.map((x) => x.title).join('、')}。先把这几条解决，别急着装`;
  }
  if (appidBad) {
    return '能装。只差一个 appid 数，补上就行（上面 ✗ 那一段写了怎么补）';
  }
  if (details.running) {
    // 隔离安装（ANCHOR_HOME 指到别处）本来就该允许：旧的在跑、新的装在旁边。
    // 只有装回默认目录时才劝退 —— 否则「用隔离目录测新版」这套流程被自己堵死。
    // （2026-11-16 朋友实测撞上：装了隔离目录，被一句「不用装第二遍」堵回来）
    const defaultHome = path.join(HOME, '.anchor');
    const isolated = path.resolve(ANCHOR_DIR) !== path.resolve(defaultHome);
    if (isolated) {
      return `那一套已经在跑，登的是 ${details.login?.user_id}。`
        + '这边是另一个目录，照装不冲突 —— 端口和 ANCHOR_HOME 错开就行';
    }
    return `已经在用了，登的是 ${details.login?.user_id}。不用装第二遍`;
  }
  if (details.wrapperNode && !details.missingStatic) {
    return '这台机器能装 —— 版本、接口、环境都够。'
      + `独立模式装法：node setup.mjs --qq ${details.qqDir || '<QQ目录>'}`;
  }
  return '环境够，但接口没法静态确认（没找到 wrapper.node）。要判准只能真装一次试';
}

// ------------------------------------------------------------------ 输出

if (AS_JSON) {
  console.log(JSON.stringify({
    ok: ONE_LINE.ok, warn: ONE_LINE.warn, bad: ONE_LINE.bad, info: ONE_LINE.info, details,
    verdict: makeVerdict(),
  }, null, 2));
} else {
  for (const x of ONE_LINE.ok) console.log(`  ✓ ${x.title}${x.note ? '：' + x.note : ''}`);
  for (const x of ONE_LINE.info) console.log(`  · ${x.title}${x.note ? '：' + x.note : ''}`);
  console.log('');
  for (const x of ONE_LINE.warn) console.log(`  ! ${x.title}${x.note ? '：' + x.note : ''}`);
  for (const x of ONE_LINE.bad) console.log(`  ✗ ${x.title}${x.note ? '：' + x.note : ''}`);
  console.log('');
  const n = ONE_LINE.bad.length;
  const w = ONE_LINE.warn.length;
  if (n) console.log(`  有 ${n} 项不对${w ? `，${w} 项警告` : ''}。`);
  else if (w) console.log(`  能跑，但有 ${w} 项要留意。`);
  else console.log('  全过。');
  console.log('');
  console.log(`  → ${makeVerdict()}`);
  console.log('');
}

process.exit(ONE_LINE.bad.length ? 1 : ONE_LINE.warn.length ? 2 : 0);
// fp:234aef55d5 · shore-under-moon
