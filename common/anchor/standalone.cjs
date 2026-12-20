// [anchor:岸(An)] —— 这行别删，删了会被当成改版
// standalone.mjs —— 锚 · 独立进程入口（Linux / 自行提供 node 的场合）
//
// 跟 anchor.js 的区别：
//   anchor.js 是「被 QQ 当成 main 加载」，得改 QQ 的 package.json。
//   这个是**自己的 Node 进程**，只借用 QQ 的 wrapper.node —— QQ 一个字节都不用动。
//
// 前提：进程启动前得先 LD_PRELOAD 一个 shim，补上 wrapper.node 要的两个符号。
//       （qq_magic_napi_register、libbugly 缺的 gnutls）
//       用同目录的 standalone.sh 起，它会把这两样都设好。
//
// 环境变量：
//   ANCHOR_APP_DIR   QQ 的 resources/app 在哪（必填，或从 config.json 的 appDir 读）
//   ANCHOR_MODE      protocol（默认）
'use strict';

// 最先做的一件小事：把 SIGPIPE 的处置权抢回来。
//
// 2026-11-14 反复崩了几次，信号 13。背景是：QQ 的 native 代码（消息推送、bugly）
// 会在某些时刻把 SIGPIPE 的处理改回默认 —— 那时候只要往一个已经关掉的 socket
// 写一次数据，整个进程就没了。shim 那边挡了注册入口，但挡不住直接发系统调用的。
//
// Node 自己给 SIGPIPE 装了处理（默认忽略）。在这里再挂一个空的 JS 监听，
// 等于把处置权重新拿回来：动作变成「捕获」，不是「终止」。
// 代价是几乎为零 —— 它本来就不该杀进程。
try { process.on('SIGPIPE', () => {}); } catch (_) {}

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { spawnSync } = require('node:child_process');

// ── 署名检查 ──────────────────────────────────────────────────────────────
//
// 不是防破解（JS 全是明文，防不住），是防冒名：有人把作者名换成自己的再发出去。
// 标记散在十几个文件里，删一两个不影响，删干净得花点功夫。
// 只警告，不拦 —— MIT 允许改代码，别人自己用着改，是合法的。
(function checkAuthorship() {
  const MARK = '[anchor:岸(An)]';
  const files = [
    'lib.cjs', 'appid.cjs', 'onebot.cjs', 'forward.cjs', 'pb.cjs', 'ws-server.mjs', 'reverse-ws.cjs',
    'standalone.cjs', 'boot.cjs', 'anchor-host.cjs', 'anchor.js', 'serve.mjs',
    'regress.mjs', 'self-test.mjs', 'anchor-doctor.mjs', 'guard-model.mjs',
  ];
  let found = 0;
  for (const f of files) {
    try { if (fs.readFileSync(path.join(__dirname, f), 'utf8').includes(MARK)) found += 1; } catch {}
  }
  if (found < 8) {
    console.error('[anchor] 这个副本的署名标记被删掉了（' + found + '/' + files.length + ' 处还在）');
    console.error('[anchor] 官方版只从作者手上发出去。这不是官方版的话，出了问题别找原作者');
  } else {
    console.error('[anchor] 岸（An）· 标记 ' + found + '/' + files.length);
  }
})();

const ANCHOR_DIR = process.env.ANCHOR_HOME
  ? path.resolve(String(process.env.ANCHOR_HOME).replace(/^~(?=$|[\\/])/, os.homedir()))
  : path.join(os.homedir(), '.anchor');

// ── 兜底：别让一个 native 侧的偶发异常把整个进程带走 ──────────────────────────
//
// 2026-11-17 一位 arm64 用户报告：登录成功后 2~9 秒收到一次**无栈**异常
// （`<anonymous_script>:0` + `[Error: Invalid argument]`）。他拿 --trace-uncaught 看过，
// 「Thrown at:」后面是空的 —— 没有 promise 链、没有 async 栈，异常对象由 napi 创建，
// 不是 JS 代码 throw 的。他给 session 上 60 个 get*Service() 全部套了 Proxy 追踪，
// 一行 trace 都没有，说明是 native 线程直接抛进 V8 的。
//
// 没有兜底的话，这一个异常就把进程带走 → Docker 重启 → 快登 → 再崩，
// 成了崩溃循环（他实测连崩 6 次，StartedAt 每 9~10 秒跳一次）。
//
// 他加了兜底之后连跑一个多小时，restarts=0，群消息、发送全部正常 ——
// 说明这个异常不影响后续功能，只是会杀进程。所以默认吃掉它。
//
// **但一定落盘**：crash-js.log。吃掉不等于当没发生，真出别的问题还得靠这个查。
// 不想要就在 config.json 里写 "crashGuard": false。
(function installCrashGuard() {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'config.json'), 'utf8')); } catch (_) {}
  if (raw && raw.crashGuard === false) return;

  const LOG = path.join(ANCHOR_DIR, 'crash-js.log');
  let count = 0;

  for (const ev of ['uncaughtException', 'unhandledRejection']) {
    process.on(ev, (e) => {
      count += 1;
      const msg = (e && (e.stack || e.message)) || String(e);
      // 只在前 20 条落盘。一个坏循环能把日志撑到几 GB，那比崩还难受
      try { if (count <= 20) fs.appendFileSync(LOG, new Date().toISOString() + ' [' + ev + '] ' + msg + '\n'); } catch (_) {}
      const brief = String((e && e.message) || e).slice(0, 120);
      console.error('[anchor][兜底] ' + ev + '：' + brief + '（第 ' + count + ' 次，进程继续）');
      if (count === 20) console.error('[anchor][兜底] 同类错误已经 20 次，往后的不再写文件');
    });
  }
})();

function readConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'config.json'), 'utf8')) || {}; } catch (_) { return {}; }
}

const cfg = readConfig();
const APP = process.env.ANCHOR_APP_DIR || cfg.appDir || '';

function die(msg) {
  console.error('[standalone] ' + msg);
  process.exit(1);
}

if (!APP) die('没告诉我在哪找 QQ 的 resources/app —— 设 ANCHOR_APP_DIR，或写进 config.json 的 appDir');
if (!fs.existsSync(path.join(APP, 'wrapper.node'))) die(APP + ' 下面没有 wrapper.node，路径不对吧');

// 这个文件的存在与否，就是「独立进程能不能跑」的判断依据
const preload = process.env.LD_PRELOAD || '';
if (!preload.includes('qqshim')) {
  console.error('[standalone] 警告：LD_PRELOAD 里没有 qqshim，多半会在 dlopen 那一步挂。');
  console.error('[standalone]        用 standalone.sh 起，别直接 node standalone.mjs');
}

const lib = require(path.join(ANCHOR_DIR, 'lib.cjs'));
lib.setAppDir(APP);
lib.log('==== 独立进程模式启动 ====');
lib.log(`独立进程：APP_DIR = ${APP}`);
lib.log(`独立进程：node = ${process.version}，pid = ${process.pid}`);

// ---------------- 二维码提醒 ----------------
//
// 没人会没事去翻 ~/.anchor 找一张 png。所以二维码一出来就得在终端里大声说，
// 而且要连着链接一起给 —— 手机上打不开文件，但链接是能点的。
const QR_FILE = path.join(ANCHOR_DIR, '扫码.png');
const LOG_FILE = path.join(ANCHOR_DIR, 'anchor.log');
const TTY = process.stdout.isTTY;
const C = (n, s) => (TTY ? `\x1b[${n}m${s}\x1b[0m` : s);

function lastQrLink() {
  try {
    const txt = fs.readFileSync(LOG_FILE, 'utf8');
    const m = [...txt.matchAll(/二维码链接：(\S+)/g)];
    return m.length ? m[m.length - 1][1] : '';
  } catch (_) { return ''; }
}

// 二维码一出来就自动弹图 —— 让人别再自己去翻 ~/.anchor 找 png
//
// 2026-11-17 加的：有人装完说「没给我码，只给了一个 png 让我自己找文件夹」。
// 终端里写再多「去哪找」也不如直接把图弹到脸上。
//
// 三种平台的开门方式不一样；开不出来就算了，终端里那行字还在，不耽误事。
let qrOpenedOnce = false;

function openQrFile() {
  if (qrOpenedOnce) return false;          // 只弹第一次，换码不烦人
  // 2026-11-26：控制台已经能把二维码内嵌显示，不再弹系统图片查看器。
  // ANCHOR_NO_OPEN_QR=1 由 Python 启动锚时注入；daemon 模式没有 TTY，也直接跳过。
  const noOpen = String(process.env.ANCHOR_NO_OPEN_QR || '').toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(noOpen)) return false;
  if (!process.stdout || !process.stdout.isTTY) return false;
  try {
    if (process.platform === 'win32') {
      // start 是 cmd 内建命令，必须经 cmd /c；第一个空串是「窗口标题」
      execFile(process.env.ComSpec || 'cmd', ['/c', 'start', '', QR_FILE], { windowsHide: true }, () => {});
    } else if (process.platform === 'darwin') {
      execFile('open', [QR_FILE], () => {});
    } else {
      execFile('xdg-open', [QR_FILE], () => {});
    }
    qrOpenedOnce = true;
    return true;
  } catch (_) {
    return false;
  }
}

function shoutQr() {
  const link = lastQrLink();
  const bar = C('36', '='.repeat(58));
  const out = [];
  out.push('');
  out.push(bar);
  out.push(C('1;33', '   要扫码了 —— 就等你这一下'));
  out.push(bar);
  out.push('');
  out.push('   二维码图：' + C('32', QR_FILE));
  out.push('');
  const opened = openQrFile();
  if (opened) {
    out.push('   已经替你打开了 —— 没弹出来的话，自己双击它');
  } else {
    out.push('   电脑上打开它：');
    out.push('     ' + C('1', 'open "' + QR_FILE + '"'));
    out.push('   （Linux 用 xdg-open，Windows 直接双击那个 png）');
  }
  out.push('');
  out.push('   手机 QQ 扫屏幕上的这张图，或者用下面这个链接：');
  if (link) {
    out.push('     ' + C('4;34', link));
  } else {
    out.push('     ' + C('33', '（日志里还没抓到链接，看图就行）'));
  }
  out.push('');
  out.push('   扫完不用管我，我自己接着登录');
  out.push(bar);
  out.push('');
  console.log(out.join('\n'));
  lib.log('[提醒] 二维码出来了，等人扫');
}

// 二维码一换（快过期时 QQ 会换新的）就重新喊一次
let lastQr = 0;
setInterval(() => {
  try {
    const st = fs.statSync(QR_FILE);
    if (st.mtimeMs !== lastQr) {
      lastQr = st.mtimeMs;
      shoutQr();
    }
  } catch (_) { /* 还没有二维码 */ }
}, 2000);

// 桌面那只 QQ 开着的时候，同一个号是登不进去的 —— 一个号只能一个在线，
// 而且它俩还要抢同一份数据目录（resolveDataPath 拿到的就是 QQ 自己的那份）。
//
// 2026-11-16 一个朋友就是这么卡了一晚上：他装锚的时候自己的 QQ 一直开着，
// 扫码之后日志出「状态 [0]」然后失败，看着像 appid 或者网络的问题。
// 这个提示不拦人 —— 有人就是要两个都开 —— 但他至少该知道为什么登不上。
function warnIfQQClientRunning() {
  if (process.platform !== 'win32') return;
  try {
    const r = spawnSync('tasklist', ['/fi', 'IMAGENAME eq QQ.exe', '/nh', '/fo', 'csv'],
      { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (/QQ\.exe/i.test(String(r.stdout || ''))) {
      lib.log('[提醒] 桌面上的 QQ 正开着 —— 同一个号不能两边同时在线');
      lib.log('[提醒] 扫了码却登不上的，十有八九是这个原因：先把它退了再扫');
    }
  } catch (_) { /* 查不到就算了，不拦 */ }
}

(async () => {
  warnIfQQClientRunning();
  let r;
  try {
    // 独立模式直接走 doLogin —— 不看 anchor.step。那是「让 QQ 进程内的锚接管」的开关，
    // 跟这个进程没关系。走 run('login') 的话，step 空着就会「跳过真登录」。
    // 要登哪个号：环境变量 > config.json 的 uin
    // 不这么兜，每台机器每次重启都得人扫一次码 —— Windows 上尤其坑（那边没有启动脚本）
    const wantUin = process.env.ANCHOR_UIN || cfg.uin || '';
    r = await lib.doLogin(wantUin);
  } catch (e) {
    lib.log('独立进程：登录流程崩了 —— ' + (e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : e));
    process.exit(1);
  }
  lib.log('独立进程：doLogin 返回 ' + JSON.stringify(r));
  if (r && r.ok) {
    lib.log('独立进程：锚已上线，进程留着');
    setInterval(() => {}, 1 << 30);
    return;
  }
  lib.log('独立进程：没登上 —— 二维码应该在 ~/.anchor/扫码.png，扫完它会自己继续');
  setInterval(() => {}, 1 << 30);
})().catch((e) => {
  lib.log('独立进程：顶层崩了 —— ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});

// ---------------------------------------------------------------- 退出
//
// 直接 kill 的话，QQ 的引擎是从半路被掐断的，登录态有可能没落盘 ——
// 下次起来就又要扫码。所以收到 TERM/INT 时，先让 QQ 自己收尾再走。
//
// 顺带说一句：**登录态能不能留下来，主要看这个号有没有被风控盯着**，
// 不是这段代码能决定的。老号（比如一直跑着的那个）票能留很久，
// 新号扫完没多久票就被收走了。这段只是尽量不雪上加霜。

let exiting = false;

function goodbye(sig) {
  if (exiting) return;
  exiting = true;
  lib.log(`收到 ${sig}，正在关 QQ 的会话…`);

  const done = () => {
    lib.log('关完了，退出');
    process.exit(0);
  };

  try {
    const s = globalThis.__anchorSession;
    if (s && typeof s.destroy === 'function') {
      const pr = s.destroy();
      if (pr && typeof pr.then === 'function') pr.then(done).catch(done);
      else setTimeout(done, 300);
    } else {
      setTimeout(done, 300);
    }
  } catch (e) {
    lib.log('关 session 出错: ' + (e && e.message));
    setTimeout(done, 300);
  }

  // 兜底：1.5 秒还没关完就硬走，别把杀进程的人卡住
  const hardTimer = setTimeout(() => {
    lib.log('关 session 等太久了，强制退出');
    process.exit(0);
  }, 1500);
  if (hardTimer && typeof hardTimer.unref === 'function') hardTimer.unref();
}

process.on('SIGTERM', () => goodbye('SIGTERM'));
process.on('SIGINT', () => goodbye('SIGINT'));
// fp:234aef55d5 · shore-under-moon
