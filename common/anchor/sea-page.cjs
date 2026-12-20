// [anchor:岸(An)]
'use strict';
// 锚的脸 —— 深海剖面的那个页面。
//
// 为什么长这样：锚没有界面，用户第一句永远是「它在跑吗」。
// 一页纸的表格式状态报告回答了那个问题，但回答得很难看。
// 这一页想说的是同一件事：**看它一眼就知道它活着没有。**
//
// 数据全走 /status.json（同一个 HTTP 端口），页面本身是死的 ——
// 不引框架、不连外网、不加任何构建步骤。锚的负载只多一点 JSON。
//
// 安全：跟着锚的绑定地址走。绑 127.0.0.1 只有本机能看；绑 0.0.0.0 同一个网络都能看。

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function humanUptime(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

/**
 * @param {object} ctx
 * @param {string} ctx.anchorVersion
 * @param {string} ctx.packageVersion
 * @param {{user_id:number,nickname:string}} ctx.login
 * @param {number} ctx.startedAt
 * @param {number} ctx.httpPort
 * @param {number} ctx.wsPort
 * @param {string} ctx.bindHost
 * @param {number} ctx.clients
 * @param {number} ctx.groups
 * @param {number} ctx.backlog
 * @param {boolean} ctx.mcpOn
 * @param {number} ctx.msgTotal
 * @param {number} ctx.msgRate
 * @returns {string} HTML
 */
function renderSea(ctx) {
  const c = ctx || {};
  const online = !!(c.login && c.login.user_id);
  const nickname = String((c.login && c.login.nickname) || '');
  const uin = String((c.login && c.login.user_id) || '');
  const uptime = humanUptime((Date.now() - (c.startedAt || Date.now())) / 1000);
  const addr = c.bindHost === '0.0.0.0' ? '0.0.0.0 · 整个网络都看得见' : (c.bindHost || '127.0.0.1');

  // 开场那几行字。先钉子在，再说人。
  const bootLines = [
    '钉子在',
    'wrapper 在手',
    online ? `登上了 ${uin}` : '还没登',
    `${c.clients || 0} 条线连着`,
  ];

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#04070d">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="/manifest.json">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/icon.svg">
<title>锚 · ${esc(online ? nickname : '未登录')}</title>
<style>
  :root{
    color-scheme:dark;
    --ink:#04070d;
    --deep:#071320;
    --blue:#38e8ff;
    --blue-dim:#12657a;
    --red:#ff2d55;
    --paper:#cfe9f2;
  }
  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
  html,body{height:100%}
  body{
    margin:0;background:var(--ink);
    font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
    color:var(--paper);overflow:hidden;
  }
  canvas#sea{position:fixed;inset:0;width:100%;height:100%;display:block}

  /* ── 开场：黑底，一条蓝线，字一个个砸出来 ───────────────────── */
  #boot{
    position:fixed;inset:0;z-index:40;background:#000;
    display:flex;flex-direction:column;justify-content:center;align-items:center;
    transition:opacity .9s ease, visibility .9s;
  }
  #boot.gone{opacity:0;visibility:hidden}
  #bootLine{
    position:absolute;left:0;right:0;top:50%;height:1px;
    background:linear-gradient(90deg,transparent,var(--blue),transparent);
    opacity:0;transform:scaleX(.2);transition:opacity .6s, transform 1.1s cubic-bezier(.2,.9,.2,1);
  }
  #bootLine.on{opacity:.9;transform:scaleX(1)}
  #bootText{position:relative;z-index:2;font-size:13px;line-height:2.1;letter-spacing:.14em;text-align:left;min-width:260px}
  #bootText .ln{color:#5ac8dd;opacity:0;transform:translateY(6px);transition:opacity .35s,transform .35s}
  #bootText .ln.on{opacity:1;transform:none}
  #bootText .ln b{color:var(--blue);font-weight:400}

  /* ── 平时那张脸：叠在水面上的字 ───────────────────────────── */
  #hud{position:fixed;inset:0;z-index:20;pointer-events:none;padding:22px 24px;display:flex;flex-direction:column;justify-content:space-between}
  .top{display:flex;justify-content:space-between;align-items:flex-start;gap:20px}
  .who{pointer-events:auto}
  .who .name{font-size:26px;letter-spacing:.06em;line-height:1.1}
  .who .uin{font-size:12px;color:#5c8c9e;margin-top:6px;letter-spacing:.16em}
  .dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--blue);margin-right:8px;vertical-align:2px;
       box-shadow:0 0 10px var(--blue);animation:breathe 3.4s ease-in-out infinite}
  .dot.off{background:var(--red);box-shadow:0 0 10px var(--red);animation:none}
  @keyframes breathe{0%,100%{opacity:.55;transform:scale(.86)}50%{opacity:1;transform:scale(1.15)}}

  .readout{text-align:right;font-size:12px;line-height:1.9;color:#6c9aab;letter-spacing:.08em}
  .readout b{color:var(--paper);font-weight:400;font-style:normal}
  .readout .warn{color:#ffb02e}

  .bottom{display:flex;justify-content:space-between;align-items:flex-end;gap:20px}
  .tag{font-size:11px;color:#3f6b7a;letter-spacing:.22em;text-transform:uppercase}
  #pulse{display:block;opacity:.9}

  /* 抽屉 */
  #drawerBtn{
    position:fixed;right:20px;bottom:20px;z-index:30;pointer-events:auto;
    width:44px;height:44px;border-radius:50%;
    border:1px solid rgba(56,232,255,.35);background:rgba(4,12,20,.72);color:var(--blue);
    font:400 16px/1 ui-monospace,monospace;cursor:pointer;backdrop-filter:blur(6px);
    transition:transform .25s,border-color .25s,box-shadow .25s;
  }
  #drawerBtn:hover{transform:scale(1.08);border-color:var(--blue);box-shadow:0 0 22px rgba(56,232,255,.3)}
  #bgmBtn{
    position:fixed;right:74px;bottom:20px;z-index:30;pointer-events:auto;
    width:44px;height:44px;border-radius:50%;
    border:1px solid rgba(56,232,255,.35);background:rgba(4,12,20,.72);color:#4f8496;
    font:400 15px/1 ui-monospace,monospace;cursor:pointer;backdrop-filter:blur(6px);
    transition:transform .25s,border-color .25s,box-shadow .25s,color .25s;
  }
  #bgmBtn:hover{transform:scale(1.08);border-color:var(--blue)}
  #bgmBtn.on{color:var(--blue);border-color:rgba(56,232,255,.6);box-shadow:0 0 18px rgba(56,232,255,.22)}
  #bgmBtn.gone{display:none}
  #drawer{
    position:fixed;top:0;right:0;bottom:0;width:min(420px,86vw);z-index:35;
    background:rgba(3,9,15,.94);border-left:1px solid rgba(56,232,255,.18);
    backdrop-filter:blur(14px);transform:translateX(102%);transition:transform .45s cubic-bezier(.16,1,.3,1);
    display:flex;flex-direction:column;padding:20px 20px 0;
  }
  #drawer.open{transform:none}
  #drawer h2{font-size:12px;letter-spacing:.24em;color:#4f8496;font-weight:400;margin:0 0 10px;text-transform:uppercase}
  #drawer section{margin-bottom:18px;min-height:0}
  #drawer section.grow{flex:1;display:flex;flex-direction:column;min-height:0;padding-bottom:16px}
  .kv{display:flex;justify-content:space-between;font-size:12px;line-height:2;color:#7fb2c3}
  .kv b{color:var(--paper);font-weight:400}
  .qqhint{margin-top:10px;padding:9px 11px;border-left:2px solid rgba(56,232,255,.45);
    background:rgba(56,232,255,.05);color:#7fb2c3;font-size:11px;line-height:1.7;letter-spacing:.04em}
  #groups{overflow:auto;font-size:12px;line-height:1.85;color:#7fb2c3;max-height:32vh}
  #groups div{border-bottom:1px solid rgba(56,232,255,.07);padding:3px 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #logs{flex:1;overflow:auto;font-size:11px;line-height:1.7;color:#4e7d8d;white-space:pre-wrap;word-break:break-all}
  #logs .e{color:var(--red)}
  .toboard{display:block;text-align:center;font-size:12px;color:#4f8496;letter-spacing:.1em;
    padding:10px;border:1px solid rgba(56,232,255,.18);border-radius:4px;text-decoration:none;
    transition:color .2s,border-color .2s}
  .toboard:hover{color:var(--blue);border-color:rgba(56,232,255,.5)}
  .close{position:absolute;top:16px;right:16px;width:30px;height:30px;border:0;background:none;color:#4f8496;font-size:20px;cursor:pointer}
  .close:hover{color:var(--blue)}

  /* 出事：整片海从中间裂开 */
  #crack{position:fixed;inset:0;z-index:25;pointer-events:none;opacity:0;transition:opacity .35s}
  #crack.on{opacity:1}
  #crack:before,#crack:after{
    content:"";position:absolute;left:0;right:0;height:46vh;
    background:radial-gradient(ellipse at 50% 100%,rgba(255,45,85,.42),transparent 68%);
  }
  #crack:before{top:0;transform:translateY(-6vh)}
  #crack:after{bottom:0;transform:translateY(6vh) scaleY(-1)}
  #crack.on:before{animation:shake 2.4s linear infinite}
  @keyframes shake{0%,100%{transform:translateY(-6vh) translateX(0)}25%{transform:translateY(-6.4vh) translateX(-3px)}75%{transform:translateY(-5.6vh) translateX(3px)}}

  @media (max-width:560px){
    #hud{padding:16px}
    .who .name{font-size:20px}
    .readout{font-size:11px}
  }
</style>
</head>
<body>

<canvas id="sea"></canvas>

<div id="hud">
  <div class="top">
    <div class="who">
      <div class="name"><span class="dot${online ? '' : ' off'}"></span>${esc(nickname || '锚')}</div>
      <div class="uin">${esc(uin || '还没登上')} · ${esc(addr)}</div>
    </div>
    <div class="readout">
      <div>连着 <b id="rClients">${c.clients || 0}</b> 条线</div>
      <div>群 <b>${c.groups || 0}</b> · 未送 <b id="rBacklog">${c.backlog || 0}</b></div>
      <div>活 <b id="rUptime">${uptime}</b></div>
      <div>收 <b id="rMsgs">${c.msgTotal || 0}</b> 条</div>
      <div>链 <b id="rChain">…</b></div>
      <div style="margin-top:6px;color:#3f6b7a">${esc(c.packageVersion || '')} · 锚 ${esc(c.anchorVersion || '')}</div>
    </div>
  </div>

  <div class="bottom">
    <div class="tag" id="tag">${online ? 'sea state · live' : 'sea state · dark'}</div>
    <canvas id="pulse" width="132" height="34"></canvas>
  </div>
</div>

<button id="bgmBtn" title="背景音乐" aria-pressed="false">♪</button>
<button id="drawerBtn" title="抽屉">≡</button>
<aside id="drawer">
  <button class="close" id="drawerClose">×</button>
  <section>
    <h2>谁在跑</h2>
    <div class="kv"><span>锚</span><b id="pAnchor">…</b></div>
    <div class="kv"><span>吃内存</span><b id="pRss">…</b></div>
    <div class="kv"><span>活了</span><b id="pUp">…</b></div>
    <div class="kv"><span>链</span><b id="pChain">…</b></div>
    <div class="qqhint" id="qqHint">QQ 进程没起。<br>不是装错了 —— 锚借了它的一个文件替它跑。</div>
  </section>
  <section>
    <h2>本体</h2>
    <div class="kv"><span>版本</span><b>${esc(c.packageVersion || '')}</b></div>
    <div class="kv"><span>锚</span><b>${esc(c.anchorVersion || '')}</b></div>
    <div class="kv"><span>HTTP</span><b>${esc(String(c.httpPort || ''))}</b></div>
    <div class="kv"><span>WS</span><b>${esc(String(c.wsPort || ''))}</b></div>
    <div class="kv"><span>MCP</span><b>${c.mcpOn ? '开' : '关'}</b></div>
    <div class="kv"><span>绑定</span><b>${esc(addr)}</b></div>
  </section>
  <section>
    <h2>链</h2>
    <div class="kv"><span>在不在</span><b id="dChainUp">…</b></div>
    <div class="kv"><span>版本</span><b id="dChainVer">…</b></div>
    <div class="kv"><span>连上锚</span><b id="dChainAnchor">…</b></div>
    <div class="kv"><span>连上 DSH</span><b id="dChainDsh">…</b></div>
    <div class="kv"><span>会话</span><b id="dChainSess">…</b></div>
    <div class="kv"><span>缺什么</span><b id="dChainMiss">…</b></div>
  </section>
  <section>
    <h2>群</h2>
    <div id="groups"><div style="color:#3f6b7a">读着呢…</div></div>
  </section>
  <section class="grow">
    <h2>尾巴</h2>
    <div id="logs">……</div>
  </section>
  <section style="padding-bottom:20px">
    <a class="toboard" href="/panel">打开控制面板 →</a>
  </section>
</aside>

<div id="crack"></div>

<div id="boot">
  <div id="bootLine"></div>
  <div id="bootText"></div>
</div>

<script>
(function(){
  'use strict';
  var BOOT_LINES = ${JSON.stringify(bootLines)};

  // ── 开场 ───────────────────────────────────────────────
  var bootEl = document.getElementById('boot');
  var bootText = document.getElementById('bootText');
  var bootLine = document.getElementById('bootLine');
  var shown = 0;
  function bootStep(){
    if (shown >= BOOT_LINES.length){
      setTimeout(function(){ bootEl.classList.add('gone'); start(); }, 420);
      return;
    }
    var d = document.createElement('div');
    d.className = 'ln';
    d.innerHTML = BOOT_LINES[shown].replace(/(\\d+)/g,'<b>$1</b>');
    bootText.appendChild(d);
    requestAnimationFrame(function(){ d.classList.add('on'); });
    shown++;
    setTimeout(bootStep, 260);
  }
  setTimeout(function(){ bootLine.classList.add('on'); }, 160);
  setTimeout(bootStep, 480);

  // ── 海 ─────────────────────────────────────────────────
  var cv = document.getElementById('sea');
  var cx = cv.getContext('2d');
  var W = 0, H = 0, DPR = 1;
  var drops = [];       // 每一条消息砸开的一朵
  var t0 = performance.now();
  var online = ${online ? 'true' : 'false'};
  var cracked = false;

  function resize(){
    DPR = Math.min(2, window.devicePixelRatio || 1);
    W = cv.clientWidth; H = cv.clientHeight;
    cv.width = Math.round(W * DPR);
    cv.height = Math.round(H * DPR);
    cx.setTransform(DPR, 0, 0, DPR, 0, 0);
  }
  window.addEventListener('resize', resize);

  function wave(x, t, amp, freq, speed, phase){
    return Math.sin(x * freq + t * speed + phase) * amp
         + Math.sin(x * freq * 2.1 + t * speed * 1.6 + phase * 1.7) * amp * 0.42;
  }

  function draw(now){
    var t = (now - t0) / 1000;
    var horizon = H * 0.42;

    // 天：从上到下越来越深
    var sky = cx.createLinearGradient(0, 0, 0, horizon);
    sky.addColorStop(0, '#000204');
    sky.addColorStop(1, '#020a12');
    cx.fillStyle = sky;
    cx.fillRect(0, 0, W, horizon);

    // 月光：一小片，落在水面上
    var moonX = W * 0.5, moonY = horizon - 26;
    var halo = cx.createRadialGradient(moonX, moonY, 0, moonX, moonY, W * 0.28);
    halo.addColorStop(0, online ? 'rgba(120,220,255,.20)' : 'rgba(255,45,85,.12)');
    halo.addColorStop(1, 'rgba(0,0,0,0)');
    cx.fillStyle = halo;
    cx.fillRect(0, horizon - H * 0.2, W, H * 0.4);

    // 海面：三层浪，越深越暗
    var layers = [
      {amp: 9,  freq: .011, speed: .7, y: horizon + 0,  c: online ? 'rgba(56,232,255,.20)' : 'rgba(255,45,85,.16)'},
      {amp: 14, freq: .0075, speed: .5, y: horizon + 16, c: online ? 'rgba(56,232,255,.12)' : 'rgba(255,45,85,.10)'},
      {amp: 20, freq: .005,  speed: .34, y: horizon + 40, c: online ? 'rgba(10,90,120,.5)' : 'rgba(90,10,30,.5)'}
    ];
    for (var li = 0; li < layers.length; li++){
      var L = layers[li];
      cx.beginPath();
      cx.moveTo(0, H);
      for (var x = 0; x <= W; x += 6){
        cx.lineTo(x, L.y + wave(x, t + li, L.amp, L.freq, L.speed, li * 2.2));
      }
      cx.lineTo(W, H);
      cx.closePath();
      cx.fillStyle = L.c;
      cx.fill();
    }

    // 海的深处：再压一层黑，让浪有「往下沉」的感觉
    var deep = cx.createLinearGradient(0, horizon + 40, 0, H);
    deep.addColorStop(0, 'rgba(0,0,0,0)');
    deep.addColorStop(.55, 'rgba(2,6,10,.82)');
    deep.addColorStop(1, '#04070d');
    cx.fillStyle = deep;
    cx.fillRect(0, horizon + 40, W, H - horizon - 40);

    // 一只小鲸鱼，在水面底下那条带子里来回游。
    // 它不报数据、不干活 —— 海里有只活的东西，这页才不像监控面板。
    drawWhale(t, horizon);

    // 每一条消息：一圈扩出去的涟漪
    for (var i = drops.length - 1; i >= 0; i--){
      var d = drops[i];
      var age = (now - d.at) / 1000;
      if (age > 2.4){ drops.splice(i, 1); continue; }
      var life = 1 - age / 2.4;
      var r = 6 + age * 90;
      cx.beginPath();
      cx.ellipse(d.x, d.y, r, r * .34, 0, 0, Math.PI * 2);
      cx.strokeStyle = online
        ? 'rgba(56,232,255,' + (life * .55).toFixed(3) + ')'
        : 'rgba(255,45,85,' + (life * .55).toFixed(3) + ')';
      cx.lineWidth = 1;
      cx.stroke();

      // 溅起来的那一小撮
      if (age < .5){
        cx.beginPath();
        cx.arc(d.x, d.y - age * 26, Math.max(1, 3 * (1 - age * 2)), 0, Math.PI * 2);
        cx.fillStyle = online ? 'rgba(180,245,255,' + (1 - age * 2).toFixed(3) + ')' : 'rgba(255,150,170,.8)';
        cx.fill();
      }
    }

    // 星星点点的浮游光——只在线时有
    if (online){
      cx.globalAlpha = .5;
      for (var k = 0; k < 34; k++){
        var px = ((k * 137.5 + t * 9) % (W + 40)) - 20;
        var py = horizon + 30 + ((k * 61.7 + Math.sin(t * .6 + k) * 12) % (H - horizon - 20));
        cx.fillStyle = 'rgba(56,232,255,' + (.10 + .13 * Math.sin(t + k)).toFixed(3) + ')';
        cx.fillRect(px, py, 1.4, 1.4);
      }
      cx.globalAlpha = 1;
    }

    requestAnimationFrame(draw);
  }

  // 小鲸鱼：一只圆滚滚的蓝鲸，在水面下面来回游。
  // 游得慢，尾巴一直在摆 —— 看一眼就知道这东西是活的。
  var whale = { x: 0, dir: 1, phase: 0, puff: 0 };
  function drawWhale(t, horizon){
    var span = Math.max(320, W);
    if (!whale.x) whale.x = W * 0.5;
    // 慢慢横着走，走到边上掉头
    whale.x += whale.dir * 0.35;
    if (whale.x > W - 70) { whale.dir = -1; }
    if (whale.x < 70) { whale.dir = 1; }

    var baseY = horizon + 78 + Math.sin(t * 0.6) * 10;
    var bodyW = 56, bodyH = 30;
    var sway = Math.sin(t * 1.5) * 0.09;

    cx.save();
    cx.translate(whale.x, baseY);
    cx.rotate(sway * whale.dir);
    cx.scale(whale.dir, 1);

    // 水下的身子：比水面暗一点，像隔着水看
    var grad = cx.createLinearGradient(0, -bodyH, 0, bodyH);
    grad.addColorStop(0, online ? 'rgba(120,225,255,.55)' : 'rgba(255,140,160,.45)');
    grad.addColorStop(1, online ? 'rgba(18,90,120,.34)' : 'rgba(90,25,45,.34)');

    // 尾巴（先画，压在身上）
    var tail = Math.sin(t * 2.2) * 7;
    cx.beginPath();
    cx.moveTo(-bodyW * 0.82, 0);
    cx.quadraticCurveTo(-bodyW * 1.05, -6 + tail, -bodyW * 1.3, -14 + tail);
    cx.quadraticCurveTo(-bodyW * 1.12, 0 + tail, -bodyW * 1.3, 14 + tail);
    cx.quadraticCurveTo(-bodyW * 1.05, 6 + tail, -bodyW * 0.82, 0);
    cx.closePath();
    cx.fillStyle = grad;
    cx.fill();

    // 身子
    cx.beginPath();
    cx.ellipse(0, 0, bodyW * 0.86, bodyH * 0.72, 0, 0, Math.PI * 2);
    cx.fillStyle = grad;
    cx.fill();

    // 肚子亮一点
    cx.beginPath();
    cx.ellipse(bodyW * 0.1, bodyH * 0.2, bodyW * 0.6, bodyH * 0.42, 0, 0, Math.PI * 2);
    cx.fillStyle = online ? 'rgba(200,250,255,.16)' : 'rgba(255,210,220,.12)';
    cx.fill();

    // 鳍
    cx.beginPath();
    cx.ellipse(bodyW * 0.12, bodyH * 0.34, 12, 6, 0.5, 0, Math.PI * 2);
    cx.fillStyle = online ? 'rgba(90,200,230,.4)' : 'rgba(200,90,110,.35)';
    cx.fill();

    // 眼睛
    cx.beginPath();
    cx.arc(bodyW * 0.48, -bodyH * 0.18, 2.6, 0, Math.PI * 2);
    cx.fillStyle = 'rgba(8,20,28,.9)';
    cx.fill();
    cx.beginPath();
    cx.arc(bodyW * 0.5, -bodyH * 0.24, 1, 0, Math.PI * 2);
    cx.fillStyle = 'rgba(220,250,255,.9)';
    cx.fill();

    cx.restore();

    // 偶尔喷一下水
    if (Math.random() < 0.004) whale.puff = 1;
    if (whale.puff > 0) {
      whale.puff -= 0.02;
      var ph = (1 - whale.puff) * 34;
      cx.globalAlpha = whale.puff * 0.7;
      for (var k = 0; k < 3; k++) {
        cx.beginPath();
        cx.arc(whale.x + whale.dir * (18 + k * 5), baseY - 26 - ph - k * 3, 1.6 + k * 0.7, 0, Math.PI * 2);
        cx.fillStyle = online ? 'rgba(180,245,255,.8)' : 'rgba(255,180,190,.7)';
        cx.fill();
      }
      cx.globalAlpha = 1;
    }
  }

  function splash(){
    drops.push({ x: W * (.1 + Math.random() * .8), y: H * (.5 + Math.random() * .34), at: performance.now() });
    if (drops.length > 40) drops.shift();
    pulse();
  }

  // ── 心跳线 ────────────────────────────────────────────
  var pcv = document.getElementById('pulse');
  var pcx = pcv.getContext('2d');
  var pulseBeat = 0;
  function pulse(){ pulseBeat = 1; }
  function drawPulse(){
    var w = pcv.width, h = pcv.height;
    pcx.clearRect(0, 0, w, h);
    pcx.beginPath();
    for (var x = 0; x <= w; x++){
      var v = Math.exp(-Math.pow((x - w * .72) / 9, 2)) * -14 * pulseBeat
            + Math.sin(x * .22) * 1.6;
      if (x === 0) pcx.moveTo(x, h / 2 + v); else pcx.lineTo(x, h / 2 + v);
    }
    pcx.strokeStyle = online ? 'rgba(56,232,255,.75)' : 'rgba(255,45,85,.6)';
    pcx.lineWidth = 1.2;
    pcx.stroke();
    pulseBeat *= .9;
    requestAnimationFrame(drawPulse);
  }

  // ── 数据 ───────────────────────────────────────────────
  var lastMsgs = ${c.msgTotal || 0};
  var fails = 0;
  var elClients = document.getElementById('rClients');
  var elBacklog = document.getElementById('rBacklog');
  var elMsgs = document.getElementById('rMsgs');
  var elUptime = document.getElementById('rUptime');
  var elTag = document.getElementById('tag');
  var crackEl = document.getElementById('crack');

  function human(s){
    s = Math.max(0, Math.floor(s));
    var d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d) return d + 'd ' + h + 'h';
    if (h) return h + 'h ' + m + 'm';
    if (m) return m + 'm ' + (s % 60) + 's';
    return s + 's';
  }

  function tick(){
    // 存成单个 html 文件看的时候没有后端，别每两秒空刷一次
    if (location.protocol === 'file:') return;
    fetch('/status.json', { cache: 'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        fails = 0;
        var wasOnline = online;
        online = !!(d.login && d.login.user_id);
        if (elClients) elClients.textContent = d.clients || 0;
        if (elBacklog) elBacklog.textContent = d.backlog || 0;
        if (elMsgs) elMsgs.textContent = d.msgTotal || 0;
        if (elUptime) elUptime.textContent = human((Date.now() - (d.startedAt || Date.now())) / 1000);
        if (elTag) elTag.textContent = online ? 'sea state · live' : 'sea state · dark';

        // 谁在跑
        var me = d.me || {};
        var chp = d.chain || {};
        var er = document.getElementById('pAnchor');
        if (er) er.textContent = me.pid ? ('在跑 · pid ' + me.pid) : '不知道 pid';
        var ers = document.getElementById('pRss');
        if (ers) ers.textContent = me.rss != null ? (me.rss + ' MB') : '—';
        var eu = document.getElementById('pUp');
        if (eu) eu.textContent = human(me.uptimeSec || 0);
        var ec = document.getElementById('pChain');
        if (ec) ec.textContent = chp.up ? ('在跑 · pid ' + chp.pid + (chp.rss ? ' · ' + chp.rss + ' MB' : '')) : '不在';

        var grew = (d.msgTotal || 0) - lastMsgs;
        lastMsgs = d.msgTotal || 0;
        if (grew > 0) { splash(); if (grew > 1) splash(); }

        // 断线：整片海裂开
        cracked = !online || (d.clients === 0 && d.wsPort);
        if (cracked !== wasOnline || (!online)) {
          crackEl.classList.toggle('on', !online);
        }
        if (!online) crackEl.classList.add('on'); else crackEl.classList.remove('on');

        // 链的状态跟锚分开拉 —— 链没跑的时候它自己会晚一点才回，别拖累主循环
        fetch('/chain.json', { cache: 'no-store' })
          .then(function(r){ return r.json(); })
          .then(function(ch){
            var up = !!ch && ch.up !== false && ch.ok !== false;
            var rCh = document.getElementById('rChain');
            if (rCh) rCh.textContent = up ? '在' : '不在';
            var dUp = document.getElementById('dChainUp');
            if (dUp) dUp.textContent = up ? '在' : '不在';
            var dVer = document.getElementById('dChainVer');
            if (dVer) dVer.textContent = (ch && ch.version) || '—';
            var dA = document.getElementById('dChainAnchor');
            if (dA) dA.textContent = ch && ch.anchor ? '是' : '否';
            var dD = document.getElementById('dChainDsh');
            if (dD) dD.textContent = ch && ch.dsh ? '是' : '否';
            var dS = document.getElementById('dChainSess');
            if (dS) dS.textContent = (ch && ch.sessions != null) ? String(ch.sessions) : '—';
            var dM = document.getElementById('dChainMiss');
            if (dM) dM.textContent = (ch && Array.isArray(ch.missing) && ch.missing.length) ? ch.missing.join(' / ') : '没有';
          })
          .catch(function(){ /* 链没跑，上面那行会停在「不在」 */ });

        // 抽屉里那两样，开了才拉
        if (drawerOpen && !groupsLoaded){ loadGroups(); loadLogs(); }
      })
      .catch(function(){
        // 偶尔一次拉不到不算肇事 —— 锚自己重启那两秒就是这样。
        // 连着三次都拉不到才认定它真的不在了，那时候再裂。
        // （也为了让这张页存成单个 html 文件时还能看：没了后端它会停在最后一帧，
        //   而不是一打开就是「出事了」。）
        fails++;
        if (fails >= 3) {
          online = false;
          crackEl.classList.add('on');
          if (elTag) elTag.textContent = 'sea state · dark';
        }
      });
  }

  // ── 背景音乐 ───────────────────────────────────────────
  // 浏览器不许自动出声，所以默认静音。点一次开，再点关，选择记在本地 ——
  // 下次进来还是你上次那个样子（但依然要过一次手，这是浏览器的规矩）。
  var bgmBtn = document.getElementById('bgmBtn');
  var bgm = null;
  var bgmOn = false;
  function setBgm(on){
    if (!bgm) return;
    bgmOn = on;
    if (on) {
      bgm.play().then(function(){ bgmBtn.classList.add('on'); }).catch(function(){ bgmBtn.classList.remove('on'); bgmOn = false; });
    } else {
      bgm.pause();
      bgmBtn.classList.remove('on');
    }
    bgmBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    try { localStorage.setItem('anchor-bgm', on ? '1' : '0'); } catch (_) {}
  }
  if (bgmBtn){
    fetch('/bgm.mp3', { method: 'HEAD' }).then(function(r){
      if (!r.ok) throw new Error('没有');
      bgm = new Audio('/bgm.mp3');
      bgm.loop = true;
      bgm.volume = 0.45;
      bgm.preload = 'none';
      bgmBtn.addEventListener('click', function(){ setBgm(!bgmOn); });
      var want = '0';
      try { want = localStorage.getItem('anchor-bgm') || '0'; } catch (_) {}
      if (want === '1') bgmBtn.title = '上次是开着的，点一下继续';
    }).catch(function(){ bgmBtn.classList.add('gone'); });
  }

  // ── 抽屉 ───────────────────────────────────────────────
  var drawer = document.getElementById('drawer');
  var drawerOpen = false, groupsLoaded = false;
  document.getElementById('drawerBtn').addEventListener('click', function(){
    drawerOpen = !drawerOpen;
    drawer.classList.toggle('open', drawerOpen);
    if (drawerOpen && !groupsLoaded){ loadGroups(); loadLogs(); }
  });
  document.getElementById('drawerClose').addEventListener('click', function(){
    drawerOpen = false; drawer.classList.remove('open');
  });

  function loadGroups(){
    groupsLoaded = true;
    fetch('/get_group_list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        var list = (d && d.data) || [];
        var box = document.getElementById('groups');
        if (!list.length){ box.innerHTML = '<div style="color:#3f6b7a">还没有群。等一条群消息进来，它自己会记。</div>'; return; }
        box.innerHTML = list.slice(0, 60).map(function(g){
          var name = String(g.group_name || g.group_id || '');
          return '<div>' + name.replace(/[<>&]/g, '') + ' · ' + String(g.group_id || '') + '</div>';
        }).join('');
      })
      .catch(function(){ document.getElementById('groups').innerHTML = '<div style="color:#7a3f4a">拉不到群列表</div>'; });
  }

  function loadLogs(){
    fetch('/logs?tail=60', { cache: 'no-store' })
      .then(function(r){ return r.text(); })
      .then(function(t){
        var box = document.getElementById('logs');
        box.textContent = t || '（空）';
        box.scrollTop = box.scrollHeight;
      })
      .catch(function(){ document.getElementById('logs').textContent = '拉不到日志'; });
  }

  function start(){
    resize();
    requestAnimationFrame(draw);
    drawPulse();
    tick();
    setInterval(tick, 2000);
    // 没人说话的时候，海也得动
    setInterval(function(){ if (Math.random() < .55) splash(); }, 4200);
  }
})();
</script>
</body>
</html>`;
}

/** 能「添加到主屏幕」的那个小文件。名字跟页面里保持一致。 */
function manifest() {
  return {
    name: '锚',
    short_name: '锚',
    description: '协议端。看它活着没有。',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: '#04070d',
    theme_color: '#04070d',
    lang: 'zh-CN',
    icons: [
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'maskable' },
    ],
  };
}

/** 图标：一个深海的方子，中间一条蓝线。不画鲸鱼 —— 那太具体了，这条线就够了。 */
function iconSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#041018"/><stop offset="1" stop-color="#02060a"/>
    </linearGradient>
    <linearGradient id="l" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#38e8ff" stop-opacity="0"/><stop offset=".5" stop-color="#38e8ff"/><stop offset="1" stop-color="#38e8ff" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="112" fill="url(#g)"/>
  <path d="M56 300 Q128 268 192 292 T320 288 T456 296" fill="none" stroke="#12657a" stroke-width="12" stroke-linecap="round" opacity=".85"/>
  <path d="M56 340 Q136 316 208 336 T344 334 T456 340" fill="none" stroke="#0b4557" stroke-width="10" stroke-linecap="round" opacity=".8"/>
  <rect x="72" y="246" width="368" height="6" rx="3" fill="url(#l)"/>
  <circle cx="256" cy="186" r="10" fill="#38e8ff" opacity=".9"/>
  <circle cx="256" cy="186" r="26" fill="#38e8ff" opacity=".16"/>
</svg>`;
}

module.exports = { renderSea, humanUptime, manifest, iconSvg };
// fp:234aef55d5 · shore-under-moon
