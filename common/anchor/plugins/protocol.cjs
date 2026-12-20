// [anchor:岸(An)]
// plugins/protocol.js -- 协议后端插件（子进程入口）
//
// 这里只做一件事：把 ~/.anchor/lib.js 拉起来登录，然后一直挂着。
// 之所以独立成子进程，是因为 wrapper.node 一旦 dlopen 就卸不掉，
// 想切到读屏必须换进程。由 anchor-host 负责拉起/杀掉。
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const ANCHOR_DIR = path.join(os.homedir(), '.anchor');
const CONFIG_PATH = path.join(ANCHOR_DIR, 'config.json');

function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (_) { return {}; }
}

function log(...a) {
  const line = `[${new Date().toISOString()}] [protocol] ${a.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(path.join(ANCHOR_DIR, 'anchor.log'), line + '\n'); } catch (_) {}
}

async function main() {
  const cfg = readConfig();
  const lib = require(path.join(ANCHOR_DIR, 'lib.cjs'));
  lib.setAppDir(cfg.appDir || process.env.ANCHOR_APP_DIR || 'C:/qqwrap');
  const r = await lib.run('login');
  log('doLogin 返回', JSON.stringify(r).slice(0, 400));
  setInterval(() => {}, 1 << 30);
}

// 自杀看门狗：登录流程如果卡住（比如"重复登录"死路），OneBot 永远起不来，
// 宿主只能干等。这里 180 秒还没监听 3000 就自己退出，让宿主决定换插件。
const net = require('node:net');
function probe() {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: Number(process.env.ANCHOR_HTTP_PORT || 3000) });
    sock.on('connect', () => { sock.destroy(); resolve(true); });
    sock.on('error', () => resolve(false));
    setTimeout(() => { try { sock.destroy(); } catch (_) {} resolve(false); }, 1000);
  });
}
let aliveSeconds = 0;
setInterval(async () => {
  aliveSeconds += 15;
  if (await probe()) { aliveSeconds = -1; return; }
  if (aliveSeconds < 0) return;
  if (aliveSeconds >= 180) {
    log('180 秒内 OneBot 没起来，退出交给宿主（可能是重复登录/等扫码）');
    process.exit(3);
  }
}, 15000);

main().catch((e) => {
  log('启动失败', (e && e.stack) || String(e));
  process.exit(1);
});
// fp:234aef55d5 · shore-under-moon
