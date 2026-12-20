// [anchor:岸(An)] —— 这行别删，删了会被当成改版
// 锚 · appid / qua 的唯一解析处
//
// 为什么单独立一个文件（2026-11-15）：
//   同一件事曾经在 lib.cjs、setup.mjs、tools/selfcheck.mjs 各写了一份，
//   三个数据源、三种显示口径 —— 结果同一次安装里报出两个不同的 appid，
//   用户不知道该信谁。抄三份就会这样。
//
// 规则（改这里，别的地方不要再抄）：
//   ① config.json 里显式写的 appid —— 救急用，优先级最高
//   ② QQ 自己的 resources/app/package.json —— Linux / macOS 版带着
//   ③ ~/.anchor/appid.json 的版本表 —— Windows 版最准的就是这个（按版本变）
//   ④ 内置平台常量 —— 只作兜底，不保证能登录
//
// 关于「Windows 的 appid 到底按不按平台固定」： ​​‌​​​‌‌​‌​​‌​‌​‌‌‌​‌‌‌‌​‌​‌​‌​‌‌‌​‌​‌​‌
//   **按版本变。** 实测过的历史值：
//     9.9.33-52230 → 537379411
//     9.9.35-52892 → 537382819
//     9.9.36-53489 → 537391475
//     9.9.36-53644 → 537391628
//     9.9.37-54276 → 537403570
//     9.9.37-54395 → 537403570
//   同一个大版本内都在跳（53489 与 53644 差 153）。
//   所以下面 FALLBACK 里那个 win32 值只是「总比没有强」，不许当成首选。
//
// 还有一个必须记住的坑：
//   **appid 不精确时，登录服务不会立刻拒绝** —— 它照样能连上、照样能出二维码。
//   所以「能出二维码」不能当成「appid 对了」的证据，真正的验证是扫码之后能不能进。

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const PLAT = process.platform === 'win32' ? 'win32'
  : process.platform === 'darwin' ? 'darwin'
  : process.platform === 'openharmony' ? 'ohos' : 'linux';

// 平台级快照值。只在「表里没有、package.json 里也没有」时兜底。
// win32 这个数来自 Linux 版 QQ 3.2.34 的 package.json（它声明了四个平台的 appid），
// 但 Windows 的实际值是按版本变的，所以不保证能登录。
const FALLBACK = { win32: 537391474, darwin: 537391499, linux: 537391511, ohos: 5373141859 };

// 实测过的「版本 → appid」。
//
// 这不是「别人的值」—— 是 QQ 每个构建自己带的那个数，只是 **Windows 版的
// resources/app/package.json 里读不到它**，所以只能记下来。
//
// 为什么非要这一张表：appid 不对的时候，登录服务**不会拒绝** —— 照样能连上、
// 照样能出二维码、照样能扫。等到扫完才进不去，人会以为是网络或者 QQ 的问题。
// 2026-11-16 有个朋友就是这么栽的：他装 2.0.2、QQ 9.9.36-53644，
// 表里没有这一条 → 走了兜底 537391474 → 扫码后卡在状态 0，一次都没登上。
//
// 加新版本：装完看日志里那行 `appid=...（来自 ...）`，登上了就把这组记进来。
const KNOWN = {
  win32: {
    '9.9.33-52230': 537379411,
    '9.9.35-52892': 537382819,
    '9.9.36-53489': 537391475,
    '9.9.36-53644': 537391628,
    '9.9.37-54276': 537403570,
    '9.9.37-54395': 537403570,
  },
};

const QUA_PREFIX = { win32: 'V1_WIN_NQ', darwin: 'V1_MAC_NQ', linux: 'V1_LNX_NQ', ohos: 'V1_OHOS_NQ' };

/** 装在哪 —— 全项目只有这一处算 .anchor 的路径 */
function anchorHome() {
  const raw = process.env.ANCHOR_HOME;
  if (raw) return path.resolve(String(raw).replace(/^~(?=$|[\\/])/, os.homedir()));
  return path.join(os.homedir(), '.anchor');
}

function quaFromVersion(version) {
  const [ver, build] = String(version || '').split('-');
  if (!ver) return '';
  return `${QUA_PREFIX[PLAT] || 'V1_LNX_NQ'}_${ver}_${build || ''}_GW_B`;
}

function quaFromPkg(pkg) {
  const ver = String((pkg && pkg.version) || '').split('-')[0];
  const build = String((pkg && pkg.buildVersion) || '').trim()
    || (String((pkg && pkg.version) || '').split('-')[1] || '');
  if (!ver) return '';
  return `${QUA_PREFIX[PLAT] || 'V1_LNX_NQ'}_${ver}_${build}_GW_B`;
}

/** 把四档都读一遍，按优先级排好 —— 给自检用，能看清每个来源 */
function collectSources(opts) {
  const o = opts || {};
  const out = [];

  if (o.cfg && o.cfg.appid) {
    out.push({ appid: Number(o.cfg.appid), qua: o.cfg.qua || '', from: 'config.json（你写的）' });
  }

  if (o.appDir) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(o.appDir, 'package.json'), 'utf8'));
      const a = pkg && pkg.appid && pkg.appid[PLAT];
      if (a) out.push({ appid: Number(a), qua: quaFromPkg(pkg), from: 'QQ 的 package.json' });
    } catch (_) { /* 没有就没有 */ }
  }

  if (o.version) {
    try {
      const t = JSON.parse(fs.readFileSync(path.join(anchorHome(), 'appid.json'), 'utf8'));
      const hit = t[`${o.version}-${o.arch || process.arch}`] || t[o.version];
      if (hit && hit.appid) {
        out.push({ appid: Number(hit.appid), qua: hit.qua || '', from: `appid.json（${o.version}）` });
      }
    } catch (_) { /* 没有就没有 */ }
  }

  // 装在包里那张实测表 —— 用户什么都不用写，装上就是对的
  if (o.version) {
    const t = KNOWN[PLAT] || {};
    let hit = t[o.version];
    if (!hit) {
      // 只给了 9.9.36 这种（没 build 号）：取同版本第一条，比兜底强，但不保证
      const want = String(o.version).split('-')[0];
      const k = Object.keys(t).find((x) => x.split('-')[0] === want);
      if (k) hit = t[k];
    }
    if (hit) out.push({ appid: hit, qua: quaFromVersion(o.version), from: `实测表（${o.version}）` });
  }

  if (FALLBACK[PLAT]) {
    out.push({
      appid: FALLBACK[PLAT],
      qua: quaFromVersion(o.version),
      from: 'builtin（兜底，不保证能登录）',
      fallback: true,
    });
  }

  return out;
}

/**
 * 拿 appid / qua。
 * 返回 { appid, qua, from, warn, all }，一个都没有就 null。
 * warn 非空时调用方应该把它说出来 —— 两个来源打架这种事，不能静默选一个。
 */
function resolveAppid(opts) {
  const all = collectSources(opts);
  if (!all.length) return null;

  const best = all[0];
  const real = all.filter((x) => !x.fallback);
  const fb = all.find((x) => x.fallback);

  // 打架就说出来，别静默选一个 —— 「同一次安装报两个 appid」这坑踩过一次够了
  let warn = '';
  const values = [...new Set(real.map((x) => x.appid))];
  if (values.length > 1) {
    warn = 'appid 有几个来源给了不同的值：'
      + real.map((x) => `${x.from}=${x.appid}`).join('，')
      + ` —— 先用 ${best.from} 的 ${best.appid}，登不上再换`;
  } else if (fb && real.length && best.appid !== fb.appid) {
    warn = `appid 有两个来源不一样：${best.from} 是 ${best.appid}，内置兜底是 ${fb.appid}`
      + ' —— 先用前者，登不上再换后者';
  }

  return {
    appid: best.appid,
    qua: best.qua || quaFromVersion(opts && opts.version),
    from: best.from,
    warn,
    all,
  };
}

module.exports = { PLAT, FALLBACK, KNOWN, anchorHome, quaFromVersion, quaFromPkg, collectSources, resolveAppid };
// fp:234aef55d5 · shore-under-moon
