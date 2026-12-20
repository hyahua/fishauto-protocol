// [anchor:岸(An)]
'use strict';
// 锚的状态页 —— 打开浏览器就能看见，不用去翻日志。
//
// 为什么要有：锚没有界面，出问题只能看日志。用户第一句永远是「它在跑吗」。
// 这里把最能回答这个问题的几样东西摆在一页上：登没登、登的哪个号、活多久、
// 谁连上来了。刷新就行，不用装任何东西。
//
// 安全：这页跟着锚的绑定地址走。绑 127.0.0.1 就只有本机能看；绑 0.0.0.0
// 就等于同一个网络的都能看（QQ 号、昵称会露出去）。页面上也写了这句提醒。

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** 秒数 → 「3 天 4 小时」 */
function humanUptime(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d} 天 ${h} 小时`;
  if (h) return `${h} 小时 ${m} 分`;
  if (m) return `${m} 分 ${s % 60} 秒`;
  return `${s} 秒`;
}

/**
 * @param {object} ctx
 * @param {string} ctx.anchorVersion 锚本体版本（v8.50 那种）
 * @param {string} ctx.packageVersion 包版本（2.3.2 那种）
 * @param {{user_id:number,nickname:string}} ctx.login
 * @param {number} ctx.startedAt 毫秒时间戳
 * @param {number} ctx.httpPort
 * @param {number} ctx.wsPort
 * @param {string} ctx.bindHost
 * @param {number} ctx.clients WS 当前连接数
 * @param {number} ctx.groups 群缓存条数
 * @param {boolean} ctx.mcpOn
 * @returns {string} HTML
 */
function renderStatus(ctx) {
  const c = ctx || {};
  const online = !!(c.login && c.login.user_id);
  const uptime = humanUptime((Date.now() - (c.startedAt || Date.now())) / 1000);
  const addr = c.bindHost === '0.0.0.0' ? '所有网卡（0.0.0.0）' : c.bindHost || '127.0.0.1';

  const row = (k, v, cls) =>
    `<div class="row"><span class="k">${esc(k)}</span><span class="v ${cls || ''}">${v}</span></div>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="5">
<title>锚 · 状态</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 20px; background: #0f1420; color: #dfe6f3;
         font: 15px/1.55 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
  h1 { font-size: 18px; font-weight: 600; margin: 0 0 4px; }
  .sub { color: #6b7a94; font-size: 12px; margin-bottom: 18px; }
  .card { background: #161d2e; border: 1px solid #243049; border-radius: 12px;
          padding: 6px 16px; margin-bottom: 14px; }
  .row { display: flex; justify-content: space-between; gap: 12px;
         padding: 10px 0; border-bottom: 1px solid #1d273c; }
  .row:last-child { border-bottom: 0; }
  .k { color: #8b9ab5; }
  .v { color: #e8eef9; text-align: right; word-break: break-all; }
  .on  { color: #4ade80; }
  .off { color: #f87171; }
  .warn { color: #fbbf24; }
  .foot { color: #55647d; font-size: 12px; line-height: 1.7; margin-top: 18px; }
  code { background: #1d273c; padding: 1px 5px; border-radius: 4px; font-size: 12px; }
</style>
</head>
<body>
  <h1>锚 · 状态</h1>
  <div class="sub">每 5 秒自己刷一次 · ${esc(new Date().toLocaleString('zh-CN', { hour12: false }))}</div>

  <div class="card">
    ${row('状态', online ? '<span class="on">● 在线</span>' : '<span class="off">● 没登录</span>')}
    ${row('QQ 号', online ? esc(c.login.user_id) : '—')}
    ${row('昵称', online ? esc(c.login.nickname || '—') : '—')}
    ${row('跑了多久', esc(uptime))}
  </div>

  <div class="card">
    ${row('OneBot 地址', `<code>${esc(addr)}:${esc(c.httpPort)}</code>`)}
    ${row('WS 端口', `<code>${esc(c.wsPort)}</code>`)}
    ${row('连上来的桥', `${esc(c.clients)} 个` + (c.clients ? '' : ' <span class="warn">（没桥连着，消息发了也没人收）</span>'))}
    ${row('已知群', `${esc(c.groups)} 个`)}
    ${row('待补发', c.backlog ? `${esc(c.backlog)} 条 <span class="warn">（桥一断就在这儿攒着）</span>` : '0 条')}
    ${row('MCP', c.mcpOn ? '开着' : '关掉了')}
  </div>

  <div class="card">
    ${row('锚本体', esc(c.anchorVersion || '—'))}
    ${row('包版本', esc(c.packageVersion || '—'))}
  </div>

  <div class="foot">
    ${c.bindHost === '0.0.0.0'
      ? '⚠ 现在绑的是 <code>0.0.0.0</code>，同一个网络里谁都能打开这一页，也能调锚的接口。<br>只给自己用的话，config.json 里把 <code>host</code> 改回 <code>127.0.0.1</code>。'
      : '这一页只有本机能看。'}
    <br>JSON 版：<code>/status.json</code>
  </div>
</body>
</html>`;
}

module.exports = { renderStatus, humanUptime };
// fp:234aef55d5 · shore-under-moon
