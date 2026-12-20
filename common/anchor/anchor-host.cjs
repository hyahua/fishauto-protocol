// [anchor:岸(An)] —— 这行别删，删了会被当成改版
// anchor-host.cjs -- 插件宿主（真正的"锚"进程）
//
// 结构：
//   anchor-host（常驻，不碰 wrapper）
//     ├─ 子进程 plugins/protocol.cjs   （协议后端，自己登录，OneBot 3000）
//     └─ 子进程 reader/reader.mjs     （读屏后端，驱动 QQ.exe，OneBot 3000）
//
// 同一时刻只跑一个插件（同一账号只能一个在线）。宿主负责：
//   · 健康检查（GET /get_status）
//   · 崩了就重启同一个插件（有上限）
//   · 连续失败才切换插件
//   · 控制口 3002：GET /status、POST /switch
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');

const ANCHOR_DIR = path.join(os.homedir(), '.anchor');
const CONFIG_PATH = path.join(ANCHOR_DIR, 'config.json');
const STATE_PATH = path.join(ANCHOR_DIR, 'host-state.json');
const CONTROL_PORT = Number(process.env.ANCHOR_CONTROL_PORT || 3002);

function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (_) { return {}; }
}

function log(...a) {
  const line = `[${new Date().toISOString()}] [host] ${a.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(path.join(ANCHOR_DIR, 'anchor.log'), line + '\n'); } catch (_) {}
}

const state = {
  active: null,          // 'protocol' | 'reader'
  child: null,
  startedAt: 0,
  restarts: 0,
  consecutiveFailures: 0,
  lastError: '',
  lastSwitchAt: 0,
};

function saveState() {
  try {
    fs.writeFileSync(STATE_PATH, JSON.stringify({
      active: state.active,
      startedAt: state.startedAt,
      restarts: state.restarts,
      lastError: state.lastError,
      lastSwitchAt: state.lastSwitchAt,
    }, null, 2));
  } catch (_) {}
}

// ---------------------------------------------------------------- 插件定义

const PLUGINS = {
  protocol: {
    name: 'protocol',
    entry: () => path.join(__dirname, 'plugins', 'protocol.cjs'),
    args: () => [],
    cwd: () => __dirname,
  },
  reader: {
    name: 'reader',
    entry: () => {
      const candidates = [
        path.join(__dirname, 'reader', 'reader.mjs'),
        path.join(__dirname, 'reader.mjs'),
        path.join(ANCHOR_DIR, 'reader', 'reader.mjs'),
      ];
      const hit = candidates.find((x) => fs.existsSync(x));
      return hit || candidates[0];
    },
    args: () => [],
    cwd: () => __dirname,
  },
};

// ---------------------------------------------------------------- 子进程

function stopChild() {
  const c = state.child;
  if (!c) return Promise.resolve();
  state.child = null;
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    try {
      c.once('exit', finish);
      c.kill('SIGTERM');
    } catch (_) { finish(); }
    setTimeout(() => {
      try { if (c.exitCode === null) c.kill('SIGKILL'); } catch (_) {}
      finish();
    }, 5000);
  });
}

function startChild(name) {
  const p = PLUGINS[name];
  if (!p) throw new Error('未知插件: ' + name);
  const nodeExe = process.execPath;
  const entry = p.entry();
  const args = [entry, ...p.args()];
  log('启动插件', name, '→', entry);
  const child = spawn(nodeExe, args, {
    cwd: p.cwd(),
    env: { ...process.env, ANCHOR_PLUGIN: name },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (b) => {
    const s = String(b).trimEnd();
    if (s) console.log(`[${name}] ${s}`);
  });
  child.stderr.on('data', (b) => {
    const s = String(b).trimEnd();
    if (s) console.error(`[${name}] ${s}`);
  });
  child.on('exit', (code, sig) => {
    log(`插件 ${name} 退出 code=${code} sig=${sig}`);
    if (state.child === child) {
      state.child = null;
      state.lastError = `退出 code=${code}`;
      saveState();
      scheduleRecovery();
    }
  });
  state.child = child;
  state.startedAt = Date.now();
  state.active = name;
  state.consecutiveFailures = 0;
  saveState();
  return child;
}

// ---------------------------------------------------------------- 健康检查

function httpGetStatus(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port: 3000, path: '/get_status', method: 'GET', timeout: timeoutMs,
    }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          resolve({ ok: !!(j && (j.online || j.data && j.data.online || j.status === 'ok')), body });
        } catch (_) { resolve({ ok: false, body }); }
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.end();
  });
}

let healthTimer = null;

function startHealthLoop(cfg) {
  const interval = Number(cfg.healthIntervalMs || 5000);
  const failLimit = Number(cfg.failLimit || 3);
  // 冷启动宽限：协议插件扫码登录时 3000 本来就不在听，不能当成挂了
  const graceMs = Number(cfg.startGraceMs || 240000);
  if (healthTimer) clearInterval(healthTimer);
  healthTimer = setInterval(async () => {
    if (!state.child) return;
    const age = Date.now() - state.startedAt;
    if (age < graceMs) return; // 还在宽限期内（比如等人扫码），不判死
    const r = await httpGetStatus();
    if (r.ok) {
      state.consecutiveFailures = 0;
      return;
    }
    state.consecutiveFailures++;
    state.lastError = r.error || 'health failed';
    saveState();
    if (state.consecutiveFailures >= failLimit) {
      log(`健康检查连续失败 ${state.consecutiveFailures} 次，准备重启当前插件`);
      state.consecutiveFailures = 0;
      await stopChild();
      await new Promise((r) => setTimeout(r, 2000));
      try { startChild(state.active); } catch (e) { log('重启失败', e.message); }
    }
  }, interval);
}

// ---------------------------------------------------------------- 切换/恢复

let switching = false;

async function switchTo(name, reason) {
  if (switching) return { ok: false, err: '正在切换中' };
  if (!PLUGINS[name]) return { ok: false, err: '未知插件 ' + name };
  switching = true;
  try {
    log('切换 →', name, '原因:', reason || '');
    await stopChild();
    await new Promise((r) => setTimeout(r, 1500));
    state.lastSwitchAt = Date.now();
    try {
      startChild(name);
      return { ok: true, active: name };
    } catch (e) {
      state.lastError = e.message;
      saveState();
      return { ok: false, err: e.message };
    }
  } finally {
    switching = false;
  }
}

async function scheduleRecovery() {
  const cfg = readConfig();
  const maxRestarts = Number(cfg.maxRestarts || 2);
  if (state.restarts < maxRestarts) {
    state.restarts++;
    saveState();
    log(`自动重启（第 ${state.restarts}/${maxRestarts} 次）`);
    await new Promise((r) => setTimeout(r, 3000));
    try { startChild(state.active); } catch (e) { log('重启失败', e.message); }
    return;
  }
  if (cfg.allowSwitch === false) {
    log('已达重启上限，且配置禁止切换，停止恢复');
    return;
  }
  const other = state.active === 'protocol' ? 'reader' : 'protocol';
  log('已达重启上限，切换插件 →', other);
  state.restarts = 0;
  await switchTo(other, '连续失败后的自动切换');
}

// ---------------------------------------------------------------- 控制口

function controlServer() {
  const srv = http.createServer((req, res) => {
    const url = req.url || '/';
    const send = (code, obj) => {
      const b = JSON.stringify(obj);
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(b);
    };
    if (url.startsWith('/status')) {
      return send(200, {
        ok: true,
        active: state.active,
        running: !!state.child,
        startedAt: state.startedAt,
        restarts: state.restarts,
        lastError: state.lastError,
        lastSwitchAt: state.lastSwitchAt,
        plugins: Object.keys(PLUGINS),
      });
    }
    if (url.startsWith('/switch')) {
      const m = url.match(/[?&]to=([a-z]+)/i);
      const to = m ? m[1].toLowerCase() : '';
      switchTo(to, '控制口手动切换').then((r) => send(r.ok ? 200 : 500, r));
      return;
    }
    send(404, { ok: false, err: 'use /status or /switch?to=protocol|reader' });
  });
  srv.on('error', (e) => log('控制口起不来（端口被占？）:', e.message));
  srv.listen(CONTROL_PORT, '127.0.0.1', () => log('控制口 http://127.0.0.1:' + CONTROL_PORT));
}

// ---------------------------------------------------------------- 入口

async function main() {
  const cfg = readConfig();
  const startWith = String(cfg.plugin || cfg.mode || 'protocol').toLowerCase();
  log('宿主启动，插件 =', startWith);
  controlServer();
  startChild(PLUGINS[startWith] ? startWith : 'protocol');
  startHealthLoop(cfg);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      log('收到', sig, '准备退出');
      await stopChild();
      process.exit(0);
    });
  }
}

if (require.main === module) {
  main().catch((e) => {
    log('宿主启动失败', (e && e.stack) || String(e));
    process.exit(1);
  });
}

module.exports = { main, switchTo, state };
// fp:234aef55d5 · shore-under-moon
