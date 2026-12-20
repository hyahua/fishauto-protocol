#!/usr/bin/env node
// [anchor:岸(An)] —— 这行别删，删了会被当成改版
// 锚 · 守护
//
//   node serve.mjs                  前台跑，崩了自动重启
//   node serve.mjs --daemon         丢到后台（Linux/Windows 都行）
//   node serve.mjs --stop           停掉后台那个
//   node serve.mjs --status         后台那个还活着吗
//
// 为什么要有这个：`standalone.sh` 崩了就崩了，没人拉。手机、断网、
// QQ 风控，随便哪个都能让它退出，而人不会一直盯着屏幕。
//
// 它做三件事：
//   ① 子进程退出就重拉，带退避（连续崩就是 1s→2s→4s…最多 60s）
//   ② 日志写到 ~/.anchor/anchor.log，超过 8MB 自动轮转，留 3 份
//   ③ 记一个 pid 文件，--stop / --status 认它

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ANCHOR_DIR = process.env.ANCHOR_HOME
  ? path.resolve(String(process.env.ANCHOR_HOME).replace(/^~(?=$|[\\/])/, os.homedir()))
  : path.join(os.homedir(), '.anchor');
const LOG = path.join(ANCHOR_DIR, 'anchor.log');
const PIDFILE = path.join(ANCHOR_DIR, 'serve.pid');
const MAX_LOG = 8 * 1024 * 1024;
const KEEP = 3;

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const C = (n, s) => (process.stdout.isTTY ? `\x1b[${n}m${s}\x1b[0m` : s);

// serve 自己的话：双写，屏幕一份、anchor.log 一份。
//
// 只写 stdout 是个坑。`--daemon` 起的时候 stdout 是 /dev/null，systemd 下面也一样，
// 于是「锚退出了（…），N 秒后重拉（第 N 次）」「崩了三次 —— 让破冰验个伤」这些
// 一个都不落地，anchor.log 里只剩子进程的输出。
// 2026-11-16 复测就是这么卡住的：事情明明发生了，人却找不到任何地方能看见它。
const say = (m) => {
  const line = `[serve ${new Date().toISOString().slice(11, 19)}] ${m}`;
  try { process.stdout.write(line + '\n'); } catch {}
  try { fs.appendFileSync(LOG, line + '\n'); } catch {}
};

// ── 日志轮转 ──────────────────────────────────────────────────────────────
function rotateIfNeeded() {
  try {
    if (!fs.existsSync(LOG)) return;
    if (fs.statSync(LOG).size < MAX_LOG) return;
    // anchor.log.3 删掉，2→3，1→2，当前→1
    const old = `${LOG}.${KEEP}`;
    if (fs.existsSync(old)) fs.rmSync(old, { force: true });
    for (let i = KEEP - 1; i >= 1; i--) {
      const a = `${LOG}.${i}`;
      if (fs.existsSync(a)) fs.renameSync(a, `${LOG}.${i + 1}`);
    }
    fs.renameSync(LOG, `${LOG}.1`);
    say('日志超过 8MB，换了一份');
  } catch (_) {}
}

function logChunk(chunk) {
  rotateIfNeeded();
  try { fs.appendFileSync(LOG, chunk); } catch (_) {}
  // 终端上也露一手，别让人以为卡住了
  try { process.stdout.write(chunk); } catch (_) {}
}

// ── 后台控制 ──────────────────────────────────────────────────────────────
function readPid() {
  try { return Number(fs.readFileSync(PIDFILE, 'utf8').trim()) || 0; } catch { return 0; }
}
function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function stop() {
  const pid = readPid();
  if (!alive(pid)) {
    say('后台没在跑');
    try { fs.rmSync(PIDFILE, { force: true }); } catch {}
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
    say(`停掉了（pid ${pid}）`);
  } catch (e) {
    say(`停不下来：${e.message}`);
  }
  try { fs.rmSync(PIDFILE, { force: true }); } catch {}
}

function status() {
  // 先报版本 —— 用户拿到一个包，第一件事就是问「我手上这个是什么」。
  // 三个部件在一张表里（锚 / 链 / 定），省得一个个去翻。
  const readJson = (f) => { try { return JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, f), 'utf8')) || {}; } catch { return {}; } };
  const old = readJson('version.json');
  const meta = readJson('versions.json');
  const pkgVer = String(meta.version || old.version || '?');
  say(`${old.name || '锚'} · ${old.release || '正式版'} ${pkgVer}`);
  const comps = Array.isArray(meta.components) ? meta.components : [];
  if (comps.length) {
    // 一行写完。中文宽度不齐，硬排版只会更难对 —— 「名字 版本」用间隔号连起来最稳
    say('  ' + comps.map((c) => `${String(c.name || c.key || '?')} ${String(c.version || '?')}`).join(' · '));
  }

  const pid = readPid();
  if (alive(pid)) {
    say(`在跑（pid ${pid}）`);
    try {
      const st = fs.statSync(LOG);
      say(`日志 ${(st.size / 1048576).toFixed(1)}MB  ${LOG}`);
    } catch {}
    process.exit(0);
  }
  say('没在跑');
  process.exit(1);
}

if (has('--stop')) { stop(); process.exit(0); }
if (has('--status')) status();

if (has('--daemon')) {
  const pid = readPid();
  if (alive(pid)) {
    say(`已经有一个在跑（pid ${pid}），先 --stop`);
    process.exit(1);
  }
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    detached: true,
    stdio: 'ignore',
    cwd: ANCHOR_DIR,
    env: process.env,
    windowsHide: true,   // Windows 上不加会弹个黑窗口出来
  });
  child.unref();
  say(`丢到后台了（pid ${child.pid}）`);
  say(`看日志：tail -f ${LOG}`);
  say(`要停：node serve.mjs --stop`);
  process.exit(0);
}

// ── 主循环 ────────────────────────────────────────────────────────────────
// Linux 上不能直接跑 standalone.cjs —— 它要 LD_PRELOAD 把 shim 和 libgnutls
// 带进去，那套在 standalone.sh 里。所以非 Windows 一律跑那个脚本。
const IS_WIN = process.platform === 'win32';
const ENTRY = path.join(ANCHOR_DIR, IS_WIN ? 'standalone.cjs' : 'standalone.sh');
if (!fs.existsSync(ENTRY)) {
  console.error(`找不到 ${ENTRY} —— 先 node setup.mjs 装一下`);
  process.exit(1);
}

try { fs.writeFileSync(PIDFILE, String(process.pid)); } catch {}
say(`守护起来了（pid ${process.pid}）`);
say(`日志：${LOG}`);
// 前台模式本来就该一直挂着 —— 上面那个 KEEPALIVE 就是干这个的。
// 但人如果在别的工具里（DSH、CI、任何等命令返回的地方）跑它，工具只会看到
// 「一条永不结束的命令」，到点判超时，然后报「启动超时」，看着像锚坏了。
// 2026-11-20 一个用户每次都撞这个。所以在这儿直接说清楚怎么放后台。
if (!has('--daemon')) {
  say('');
  say('注意：这是前台模式，这个窗口要一直开着，命令也不会自己返回。');
  say('      如果是在别的工具里跑（会等命令结束的那种），它会一直等下去、最后判超时。');
  say('      要丢到后台：node serve.mjs --daemon');
  say('');
}

let child = null;
let stopping = false;
let backoff = 1000;
let crashes = 0;

// 心跳。`1 << 30` 毫秒 ≈ 12 天才响一次，它的作用不在「做点什么」，
// 在于**把事件循环顶住**：只要这一根 ref 住的句柄还在，子进程怎么死 serve 都退不了。
// 守护进程的职责本来就是活着把锚拉起来 —— 它比谁都需要「不许自己走」。
// shutdown 时会清掉，所以 --stop 照常能停。
const KEEPALIVE = setInterval(() => {}, 1 << 30);

// 连崩三次，多半不是偶发 —— 让破冰看一眼。
// 这一步是「自己修」的最后一环：崩了不只是一遍遍重拉，还知道叫人来验伤。
function tryHeal() {
  // 别用 __dirname —— 这是 ES module，那个名字在这儿根本不存在，
  // 一碰就 ReferenceError，被外面的 catch 吞掉，等于这一步从来没跑过。
  // （2026-11-16 两台真机都报「crashes === 3 那段一次都没看到」，查下来是这个）
  const cands = [
    path.join(HERE, 'tools', 'ice.mjs'),
    path.join(HERE, '..', 'tools', 'ice.mjs'),
    path.join(os.homedir(), '.ice', 'ice.mjs'),
  ];
  const found = cands.find((p) => fs.existsSync(p));
  if (!found) {
    say('破冰不在本机（没装就算了）—— 崩了三次，先看 anchor.log 里最后那段错');
    return;
  }
  say('');
  say('崩了三次 —— 让破冰验个伤：');
  try {
    // 这里不能 stdio:'inherit'。后台跑（--daemon / systemd）时 inherit 到的是 /dev/null，
    // 破冰说的话一个字都不会落地，人只看见「破冰跑完了」，等于白跑一趟。
    // 接管道，原样抄进 anchor.log。顺带关掉颜色码，日志里不吃那个。
    const out = execFileSync(process.execPath, [found, 'check'], {
      timeout: 180000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
    });
    logChunk(String(out || '') + '\n');
    say('破冰跑完了。它说「认回来了」就重启一下试试；说「撞不回来」就把上面那段发出去');
  } catch (e) {
    const txt = `${(e && e.stdout) || ''}${(e && e.stderr) || ''}`;
    if (txt) logChunk(txt + '\n');
    say('破冰看完说：还没好。上面那段已经写进 anchor.log，原样发出去，别自己猜名字');
  }
  say('');
}

function start() {
  const env = { ...process.env };
  if (!env.ANCHOR_UIN) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(ANCHOR_DIR, 'config.json'), 'utf8'));
      if (cfg && cfg.uin) env.ANCHOR_UIN = String(cfg.uin);
    } catch {}
  }
  say(`拉起锚${env.ANCHOR_UIN ? `（uin ${env.ANCHOR_UIN}）` : '（没给 uin，会问）'}`);
  child = spawn(IS_WIN ? process.execPath : ENTRY, IS_WIN ? [ENTRY] : [], {
    cwd: ANCHOR_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,   // 每次重拉都不弹窗
  });
  child.stdout.on('data', logChunk);
  child.stderr.on('data', logChunk);
  child.on('exit', (code, sig) => {
    if (stopping) return;
    crashes += 1;
    const why = sig ? `信号 ${sig}` : `退出码 ${code}`;
    say(`锚退出了（${why}），${Math.round(backoff / 1000)}s 后重拉（第 ${crashes} 次）`);
    logChunk(`\n[serve] 子进程退出：${why}\n`);
    if (crashes === 3) { try { tryHeal(); } catch (_) {} }
    // 撑过 5 分钟就算稳了，退避重置
    //
    // ⚠ 这个定时器**不能 unref**。
    // 2026-11-16 两台真机实测（Windows 11 x64 + Ubuntu 24.04 x64）都栽在这：
    // 子进程一死，它那两根 stdio 管道跟着关掉，此时 serve 手里再没有被 ref 住的句柄，
    // Node 就判定「没事可做」直接退出 —— 重拉那一步根本轮不到执行。
    // 前台开着终端跑看不出来（stdin/stdout 是 ref 的），一进 --daemon 或 systemd，
    // 第一条命就是最后一条。主循环开头还挂了一根心跳做双保险。
    setTimeout(start, backoff);
    backoff = Math.min(backoff * 2, 60000);
  });
  // 起来了就重置退避和连崩计数。
  //
  // 「撑住」的标准是 60 秒 —— 跟退避最长那一档对齐：
  //   · 比这短就崩 → 它压根没站住，连崩三次该叫破冰
  //   · 活过一分钟再崩 → 那是「跑一阵崩一次」，另算，不打扰
  // 原来这里写的是 5 秒（注释还写着「5 分钟」，两头都不对）：
  // 退避爬到 8s、16s 的时候锚活着的时间早就超过 5 秒，计数每次都被清零，
  // 「连崩三次」永远到不了 —— 2026-11-16 演练时才看出来的。
  setTimeout(() => {
    if (child && child.exitCode === null) { backoff = 1000; crashes = 0; }
  }, 60000).unref?.();
}

function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  say(`收到 ${sig}，收工`);
  try { clearInterval(KEEPALIVE); } catch {}
  try { if (child) child.kill('SIGTERM'); } catch {}
  try { fs.rmSync(PIDFILE, { force: true }); } catch {}
  // 子进程里有 wrapper.node（native），它不一定理 SIGTERM。
  // 以前只等 800ms 就走，结果留下孤儿：孤儿一直占着 anchor.lock，
  // 下次启动的锚看到「锁还在、pid 还活着」就不登录，
  // 人看到的是「一直没登上 / 像被踢了」—— 2026-11-20 我自己撞了一次。
  const hardKill = setTimeout(() => {
    try {
      if (child && child.exitCode === null) {
        say('子进程没理 SIGTERM，硬杀');
        child.kill('SIGKILL');
      }
    } catch (_) {}
  }, 2000);
  hardKill.unref?.();
  setTimeout(() => process.exit(0), 4000).unref?.();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

start();
// fp:234aef55d5 · shore-under-moon
