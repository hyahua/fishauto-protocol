// [anchor:岸(An)] —— 这行别删，删了会被当成改版
// boot.cjs -- anchor 的统一入口：按 ~/.anchor/config.json 的 mode 选后端
//
//   mode = "protocol"（默认）→ 走原来的路：dlopen wrapper.node，自己登录，起 OneBot
//   mode = "reader"          → 走读屏：QQ 客户端自己登录，本进程读界面 + 点按钮
//
// 两种模式互斥（同一账号只能一个在线），共用 3000/3001 的 OneBot 接口，
// 上层（qq-bridge）完全不用改。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ANCHOR_DIR = path.join(os.homedir(), '.anchor');
const CONFIG_PATH = path.join(ANCHOR_DIR, 'config.json');

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (_) {
    return {};
  }
}

function log(...a) {
  const line = `[${new Date().toISOString()}] [boot] ${a.join(' ')}`;
  console.log(line);
  try {
    fs.appendFileSync(path.join(ANCHOR_DIR, 'anchor.log'), line + '\n');
  } catch (_) {}
}

async function main() {
  const cfg = readConfig();
  const mode = String(cfg.mode || 'protocol').toLowerCase();
  log('mode =', mode);

  // 三个部件各自的版本 —— 一个包里装的是锚、链、定三样，
  // 只报一个数说不清「里面那两样是哪版」。读不到就算了，不影响启动。
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'versions.json'), 'utf8'));
    const parts = (meta.components || []).map((c) => `${c.name || c.key} ${c.version || '?'}`);
    log('锚', String(meta.version || '?'), '·', parts.join(' / '));
  } catch (_) {}

  if (mode === 'auto') {
    // [anchorfork] 现在交给插件宿主：两个后端都当插件跑，宿主统一管生命周期
    const host = require(path.join(__dirname, 'anchor-host.cjs'));
    await host.main();
    return;
  }

  if (mode === 'reader') {
    // 读屏后端是 ESM，动态 import
    const candidates = [
      path.join(__dirname, 'reader', 'reader.mjs'),
      path.join(__dirname, 'reader.mjs'),
      path.join(ANCHOR_DIR, 'reader', 'reader.mjs'),
    ];
    const p = candidates.find((x) => fs.existsSync(x));
    if (!p) {
      log('找不到读屏后端，找过：', candidates.join(' | '));
      process.exit(2);
    }
    log('启动读屏后端', p);
    await import(require('node:url').pathToFileURL(p).href);
    return; // reader.mjs 自己管生命周期
  }

  // protocol：交回原来的 lib.cjs
  const lib = require(path.join(ANCHOR_DIR, 'lib.cjs'));
  lib.setAppDir(cfg.appDir || process.env.ANCHOR_APP_DIR || 'C:/qqwrap');
  const r = await lib.run('login');
  log('doLogin 返回', JSON.stringify(r));
  setInterval(() => {}, 1 << 30);
}

main().catch((e) => {
  log('启动失败', (e && e.stack) || String(e));
  process.exit(1);
});
// fp:234aef55d5 · shore-under-moon
