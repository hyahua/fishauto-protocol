// [anchor:岸(An)] —— 这行别删，删了会被当成改版
// 锚 · Anchor —— QQ 的启动入口
//
// 这个文件很短，任务是三件：
//   1. 找到 <用户目录>/.anchor，把位置告诉 lib.cjs
//   2. 决定这一步走谁：NapCat 还是锚
//   3. 该交回去就交回去，该自己干就自己干
//
// 真正的逻辑都在 .anchor/lib.cjs —— 跟 QQ 装在哪、什么版本都没关系。
//
// 装法：把 QQ 的 resources/app/package.json 里的 "main" 改成 "./anchor.js"，
// 然后把这个文件放进 resources/app/。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const APP_DIR = __dirname; // 就是 resources/app
const DIR = path.join(os.homedir(), '.anchor');
const LIB = path.join(DIR, 'lib.cjs');
const LOG = path.join(DIR, 'anchor.log');
const STEP_FILE = path.join(DIR, 'anchor.step');
const CFG_FILE = path.join(DIR, 'config.json');

try { fs.mkdirSync(DIR, { recursive: true }); } catch (_) {}

function log(msg) {
  const line = `[${new Date().toISOString()}] [anchor] ${msg}`;
  try { fs.appendFileSync(LOG, line + '\n'); } catch (_) {}
  try { console.log(line); } catch (_) {}
}

function readStep() {
  try { return fs.readFileSync(STEP_FILE, 'utf8').trim(); } catch (_) { return ''; }
}

function readCfg() {
  try { return JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) || {}; } catch (_) { return {}; }
}

// NapCat 的入口。装了就交回去，没装就一路走锚。
const napcatEntry = path.join(APP_DIR, 'app_launcher', 'napcat', 'napcat.mjs');
const hasNapCat = fs.existsSync(napcatEntry);

/**
 * QQ 自己的真入口是哪。
 *
 * 注意别直接信备份里的 main —— 备份是「装锚之前」的样子，那台机器上可能装着
 * NapCat（main = ./loadNapCat.js）。照着它 import 等于把 NapCat 拉起来，
 * 不是 QQ。2026-11-13 就踩过这个：自己机器上备份是 ./loadNapCat.js。
 *
 * 所以顺序是：先找 QQ 的真入口文件，再拿备份兜底，而且必须排除 anchor / napcat。
 */
function originalMain() {
  // ① QQ 自己的入口。Windows 新版在 asar 里，Linux/macOS 是真实目录。
  const looksReal = [
    './app_launcher/index.js',
    './application.asar/app_launcher/index.js',
  ];
  for (const c of looksReal) {
    try {
      if (fs.existsSync(path.join(APP_DIR, c.replace(/^\.\//, '')))) return c;
    } catch (_) {}
  }

  // ② 备份里记的（但要排除锚自己和 NapCat —— 那都不是 QQ）
  try {
    const bak = JSON.parse(fs.readFileSync(path.join(DIR, 'qq-package.json.orig'), 'utf8'));
    const m = bak && bak.main;
    if (typeof m === 'string' && m && !/anchor|napcat|loadnapcat/i.test(m)) return m;
  } catch (_) {}

  // ③ 认命，按平台猜
  if (process.platform === 'win32') return './application.asar/app_launcher/index.js';
  return './app_launcher/index.js';
}

async function handOverToNapCat() {
  try {
    if (!fs.existsSync(napcatEntry)) {
      log('这台机器上没有 NapCat，没法交回去 —— 锚要么接管，要么就什么都不做');
      return false;
    }
    await import(pathToFileURL(napcatEntry).href);
    log('NapCat 已从我们的壳里启动，正常');
    return true;
  } catch (e) {
    log('NapCat 启动失败：' + (e && e.stack ? e.stack : e));
    return false;
  }
}

(async () => {
  const step = readStep();
  const cfg = readCfg();

  log(`壳进来了 pid=${process.pid} node=${process.version} step=${step || '(空)'} napcat=${hasNapCat ? '有' : '没有'}`);

  // 该走谁：
  //   step=login              → 锚接管
  //   step=napcat             → 强制交回 NapCat
  //   空 + 有 NapCat          → 交回 NapCat（平时就是这状态，她毫无感觉）
  //   空 + 没有 NapCat        → 锚接管（朋友的机器属于这种）
  const wantAnchor = step === 'login' || (step !== 'napcat' && !hasNapCat);

  if (!wantAnchor) {
    return await handOverToNapCat();
  }

  // ---- 走锚 ----
  let lib;
  try {
    lib = require(LIB);
  } catch (e) {
    log('载入锚失败（' + LIB + '）: ' + (e && e.message));
    if (hasNapCat) {
      log('退回 NapCat 兜底');
      return await handOverToNapCat();
    }
    return;
  }

  try {
    lib.setAppDir(APP_DIR);
  } catch (_) {}

  if (step === 'probe') {
    try {
      await lib.run('probe');
    } catch (e) {
      log('探底出错（不影响运行）: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
    }
    return await handOverToNapCat();
  }

  // ---- 有界面的平台（Windows / macOS）走另一条路 ----
  //
  // 这两个平台上，用户双击 QQ 是要看界面的。我们如果把 Electron 主进程接管了、
  // 又不创建窗口，QQ 就是「起来了但什么都没有」—— 看起来就是坏了。
  // 所以：先把 QQ 自己的入口跑起来（界面、登录全它自己来），
  // 登完之后我们再从旁边把 OneBot 挂上去，不碰它的启动流程。
  // ANCHOR_GUI=1 可以在非 Windows 上强制走这条分支 —— 用来在 Linux 上验逻辑，
  // 不然这条路过一遍就得等一台 Windows。
  const GUI_PLATFORM = process.env.ANCHOR_GUI === '1'
    || process.platform === 'win32' || process.platform === 'darwin';
  if (GUI_PLATFORM) {
    const om = originalMain();
    const origPath = path.join(APP_DIR, om.replace(/^\.\//, ''));
    log(`有界面的平台：先跑 QQ 自己的入口 ${om}`);
    // 注意：这里**故意不 await**。
    // QQ 的入口最后调到 major.node 的原生 load()，那个调用可能是同步阻塞的 ——
    // 一旦 await 住，下面的 attachMode 就永远轮不到执行。
    // 所以把它扔出去自己跑，我们这边同时开始等 session。
    import(pathToFileURL(origPath).href)
      .then(() => log('QQ 原入口跑完了（界面应该已经出来了）'))
      .catch((e) => log('跑 QQ 原入口失败（' + om + '）: ' + (e && e.message)));

    try {
      await lib.attachMode();
    } catch (e) {
      log('挂载模式崩了: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
    }
    return;
  }

  // ---- Linux：无头，自己登录 ----
  // 真接管
  let r = null;
  try {
    r = await lib.run('login');
  } catch (e) {
    log('锚启动过程崩了: ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e));
  }

  if (r && r.attempted && r.ok) {
    log('锚已上线并常驻，不退出');
    return;
  }

  // 走锚就是走锚。登不上也不交回 NapCat —— 交回去等于没甩掉。
  // 进程留着，二维码已经吐出来了（~/.anchor/扫码.png），等人来扫。
  log('锚还没登进去 —— 进程留着等人扫码，不回退 NapCat');
  log('看 ~/.anchor/扫码.png，或者查 http://127.0.0.1:3000/login_state');
  log('要放弃就走 install 的 -Restore，把 main 改回去');
})();
// fp:234aef55d5 · shore-under-moon
