// [anchor:岸(An)]
'use strict';
// 锚的控制面板 —— 老实一张表，能看能点。
//
// 跟 `/` 那片海分工：海是「看它活着没有」，这页是「我要动它」。
// 同一套配色，同一套数据源，只是把好看让位给好用。
//
// 安全：跟锚的绑定地址走。绑 127.0.0.1 只有本机能开。

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function renderPanel(ctx) {
  const c = ctx || {};
  const online = !!(c.login && c.login.user_id);
  const nickname = String((c.login && c.login.nickname) || '');
  const uin = String((c.login && c.login.user_id) || '');
  const addr = c.bindHost === '0.0.0.0' ? '0.0.0.0' : (c.bindHost || '127.0.0.1');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>锚 · 控制面板</title>
<style>
  :root{color-scheme:dark;--ink:#04070d;--panel:rgba(9,18,28,.9);--blue:#38e8ff;--paper:#cfe9f2;--dim:#6c9aab;--line:rgba(56,232,255,.14);--red:#ff2d55}
  *{box-sizing:border-box}
  body{margin:0;background:var(--ink);color:var(--paper);
    font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
    font-size:13px;line-height:1.8;padding:0 0 60px}
  a{color:var(--blue);text-decoration:none}
  header{position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:14px;
    padding:14px 20px;background:rgba(4,7,13,.94);border-bottom:1px solid var(--line);backdrop-filter:blur(8px)}
  header .dot{width:8px;height:8px;border-radius:50%;background:var(--blue);box-shadow:0 0 10px var(--blue)}
  header .dot.off{background:var(--red);box-shadow:0 0 10px var(--red)}
  header h1{margin:0;font-size:15px;font-weight:400;letter-spacing:.08em}
  header .sub{color:var(--dim);font-size:12px}
  header .back{margin-left:auto;font-size:12px;color:var(--dim);border:1px solid var(--line);padding:5px 11px;border-radius:4px}
  header .back:hover{color:var(--blue);border-color:var(--blue)}
  main{max-width:1020px;margin:0 auto;padding:20px}
  section{background:var(--panel);border:1px solid var(--line);border-radius:6px;margin-bottom:16px;overflow:hidden}
  section h2{margin:0;padding:10px 16px;font-size:11px;font-weight:400;letter-spacing:.22em;
    color:#4f8496;text-transform:uppercase;border-bottom:1px solid var(--line);background:rgba(56,232,255,.03)}
  .body{padding:6px 16px 12px}
  .row{display:flex;justify-content:space-between;gap:16px;padding:4px 0;border-bottom:1px solid rgba(56,232,255,.05)}
  .row:last-child{border-bottom:0}
  .row .k{color:var(--dim)}
  .row .v{color:var(--paper);text-align:right;word-break:break-all}
  .v.ok{color:var(--blue)}
  .v.bad{color:var(--red)}
  .v.dim{color:var(--dim)}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:0 22px}
  .in{font:inherit;font-size:12px;background:rgba(0,0,0,.3);border:1px solid rgba(56,232,255,.18);
    color:var(--paper);border-radius:3px;padding:4px 8px;width:170px;text-align:right}
  .in:focus{outline:none;border-color:var(--blue);background:rgba(56,232,255,.06)}
  .list{max-height:260px;overflow:auto;font-size:12px;color:var(--dim)}
  .list div{padding:3px 0;border-bottom:1px solid rgba(56,232,255,.05);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  pre{margin:0;padding:12px 16px;max-height:340px;overflow:auto;font-size:11px;line-height:1.65;
    color:#4e7d8d;white-space:pre-wrap;word-break:break-all;background:rgba(0,0,0,.25)}
  .btns{display:flex;flex-wrap:wrap;gap:8px;padding:10px 16px 16px}
  button{font:inherit;font-size:12px;padding:7px 14px;border-radius:4px;cursor:pointer;
    background:rgba(56,232,255,.06);border:1px solid rgba(56,232,255,.3);color:var(--blue);
    transition:background .2s,border-color .2s}
  button:hover{background:rgba(56,232,255,.14);border-color:var(--blue)}
  button.danger{color:#ff8899;border-color:rgba(255,45,85,.35);background:rgba(255,45,85,.06)}
  button.danger:hover{background:rgba(255,45,85,.14);border-color:var(--red)}
  button:disabled{opacity:.4;cursor:not-allowed}
  .hint{color:#3f6b7a;font-size:11px;padding:0 16px 12px}
  .qr{text-align:center;padding:14px}
  .qr img{width:180px;height:180px;image-rendering:pixelated;border-radius:6px;background:#fff;padding:6px}
</style>
</head>
<body>
<header>
  <span class="dot${online ? '' : ' off'}"></span>
  <h1>${esc(nickname || '锚')}</h1>
  <span class="sub">${esc(uin || '未登录')}</span>
  <a class="back" href="/">← 回海边</a>
</header>

<main>
  <section>
    <h2>登录</h2>
    <div class="body" id="loginBody">
      <div class="row"><span class="k">状态</span><span class="v ${online ? 'ok' : 'bad'}">${online ? '在线上' : '未登录'}</span></div>
      <div class="row"><span class="k">账号</span><span class="v">${esc(uin || '—')}</span></div>
      <div class="row"><span class="k">昵称</span><span class="v">${esc(nickname || '—')}</span></div>
    </div>
    <div class="qr" id="qrBox" style="display:none"></div>
    <div class="btns"><button id="btnQr">看一眼登录状态 / 扫码</button></div>
  </section>

  <section>
    <h2>谁在跑</h2>
    <div class="body grid">
      <div>
        <div class="row"><span class="k">锚</span><span class="v" id="pAnchor">…</span></div>
        <div class="row"><span class="k">吃内存</span><span class="v" id="pRss">…</span></div>
        <div class="row"><span class="k">活了</span><span class="v" id="pUp">…</span></div>
      </div>
      <div>
        <div class="row"><span class="k">链</span><span class="v" id="pChain">…</span></div>
        <div class="row"><span class="k">链连上锚</span><span class="v" id="pChainA">…</span></div>
        <div class="row"><span class="k">链连上 DSH</span><span class="v" id="pChainD">…</span></div>
      </div>
    </div>
    <div class="hint">QQ 进程没起是正常的 —— 锚借了它的一个文件替它跑。</div>
  </section>

  <section>
    <h2>连接</h2>
    <div class="body grid">
      <div>
        <div class="row"><span class="k">HTTP</span><span class="v" id="cHttp">${esc(String(c.httpPort || ''))}</span></div>
        <div class="row"><span class="k">WS</span><span class="v" id="cWs">${esc(String(c.wsPort || ''))}</span></div>
        <div class="row"><span class="k">绑定</span><span class="v" id="cBind">${esc(addr)}</span></div>
      </div>
      <div>
        <div class="row"><span class="k">连着的桥</span><span class="v" id="cClients">${c.clients || 0}</span></div>
        <div class="row"><span class="k">未送</span><span class="v" id="cBacklog">${c.backlog || 0}</span></div>
        <div class="row"><span class="k">收消息</span><span class="v" id="cMsgs">${c.msgTotal || 0}</span></div>
      </div>
    </div>
  </section>

  <section>
    <h2>设置</h2>
    <div class="body" id="cfgBody">
      <div class="row"><span class="k">QQ 号</span><span class="v"><input id="f-uin" class="in" type="text" inputmode="numeric" placeholder="10001"></span></div>
      <div class="row"><span class="k">HTTP 端口</span><span class="v"><input id="f-httpPort" class="in" type="number" min="1024" max="65535"></span></div>
      <div class="row"><span class="k">WS 端口</span><span class="v"><input id="f-wsPort" class="in" type="number" min="1024" max="65535"></span></div>
      <div class="row"><span class="k">绑定地址</span><span class="v"><input id="f-bindHost" class="in" type="text" placeholder="127.0.0.1"></span></div>
      <div class="row"><span class="k">图片上限 MB</span><span class="v"><input id="f-mediaMaxMB" class="in" type="number" min="1" max="500"></span></div>
      <div class="row"><span class="k">MCP</span><span class="v"><select id="f-mcp" class="in"><option value="true">开</option><option value="false">关</option></select></span></div>
      <div class="row"><span class="k">内容审核</span><span class="v"><select id="f-guard" class="in"><option value="off">off</option><option value="warn">warn</option><option value="block">block</option></select></span></div>
      <div class="row"><span class="k">反向上报</span><span class="v"><select id="f-revws" class="in"><option value="false">关</option><option value="true">开</option></select></span></div>
      <div class="row"><span class="k">限速</span><span class="v"><select id="f-ratelimit" class="in"><option value="true">开</option><option value="false">关</option></select></span></div>
    </div>
    <div class="hint" id="cfgHint">改完点保存。改端口和号要重启锚才生效。</div>
    <div class="btns"><button id="btnSaveCfg">保存</button><button id="btnReloadCfg">重新读一遍</button></div>
  </section>

  <section>
    <h2>群</h2>
    <div class="list" id="groups"><div>点下面的按钮拉一次</div></div>
    <div class="btns"><button id="btnGroups">拉群列表</button></div>
  </section>

  <section>
    <h2>好友</h2>
    <div class="list" id="friends"><div>点下面的按钮拉一次</div></div>
    <div class="btns"><button id="btnFriends">拉好友列表</button></div>
  </section>

  <section>
    <h2>操作</h2>
    <div class="body">
      <div class="row"><span class="k">守护</span><span class="v" id="supState">…</span></div>
    </div>
    <div class="hint" id="supHint">有守护的时候，重启才安全 —— 退出去它会把新的拉起来。</div>
    <div class="btns"><button id="btnRestart" class="danger">重启锚</button></div>
  </section>

  <section>
    <h2>日志尾巴</h2>
    <pre id="logs">…</pre>
    <div class="btns"><button id="btnLogs">刷新</button><button id="btnFollow">跟着滚</button></div>
  </section>
</main>

<script>
(function(){
  'use strict';
  var follow = true;
  function human(s){
    s = Math.max(0, Math.floor(s));
    var d = Math.floor(s/86400), h = Math.floor((s%86400)/3600), m = Math.floor((s%3600)/60);
    if (d) return d+'d '+h+'h';
    if (h) return h+'h '+m+'m';
    if (m) return m+'m '+(s%60)+'s';
    return s+'s';
  }
  function set(id, text, cls){
    var el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    el.className = 'v' + (cls ? ' ' + cls : '');
  }

  function tick(){
    fetch('/status.json', { cache: 'no-store' }).then(function(r){ return r.json(); }).then(function(d){
      var me = d.me || {}, ch = d.chain || {};
      set('pAnchor', me.pid ? ('在跑 · pid ' + me.pid) : '—', me.pid ? 'ok' : 'bad');
      set('pRss', me.rss != null ? me.rss + ' MB' : '—');
      set('pUp', human(me.uptimeSec || 0));
      set('pChain', ch.up ? ('在跑 · pid ' + ch.pid) : '不在', ch.up ? 'ok' : 'dim');
      set('cClients', String(d.clients || 0));
      set('cBacklog', String(d.backlog || 0));
      set('cMsgs', String(d.msgTotal || 0));
      set('cHttp', String(d.httpPort || ''));
      set('cWs', String(d.wsPort || ''));
      set('cBind', String(d.bindHost || ''));
    }).catch(function(){});

    var supEl = document.getElementById('supState');
    var supBtn = document.getElementById('btnRestart');
    fetch('/status.json', { cache: 'no-store' }).then(function(r){ return r.json(); }).then(function(d){
      var sup = d.supervisor || {};
      if (supEl) supEl.textContent = sup.up ? ('在 · pid ' + sup.pid) : '不在';
      if (supEl) supEl.className = 'v ' + (sup.up ? 'ok' : 'bad');
      if (supBtn) {
        supBtn.disabled = !sup.up;
        supBtn.title = sup.up ? '退出去，守护会把它拉回来' : '没有守护，点了就回不来了';
      }
    }).catch(function(){});

    fetch('/chain.json', { cache: 'no-store' }).then(function(r){ return r.json(); }).then(function(c){
      set('pChainA', c && c.anchor ? '是' : '否', c && c.anchor ? 'ok' : 'bad');
      set('pChainD', c && c.dsh ? '是' : '否', c && c.dsh ? 'ok' : 'bad');
    }).catch(function(){});

    if (follow) loadLogs();
  }

  function loadLogs(){
    fetch('/logs?tail=80', { cache: 'no-store' }).then(function(r){ return r.text(); }).then(function(t){
      var box = document.getElementById('logs');
      box.textContent = t || '（空）';
      if (follow) box.scrollTop = box.scrollHeight;
    }).catch(function(){});
  }

  document.getElementById('btnLogs').addEventListener('click', loadLogs);
  document.getElementById('btnFollow').addEventListener('click', function(){
    follow = !follow;
    this.textContent = follow ? '跟着滚' : '不跟了';
  });

  document.getElementById('btnGroups').addEventListener('click', function(){
    var box = document.getElementById('groups');
    box.innerHTML = '<div>拉呢…</div>';
    fetch('/get_group_list', { method:'POST', headers:{'content-type':'application/json'}, body:'{}' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        var list = (d && d.data) || [];
        if (!list.length) { box.innerHTML = '<div>还没有群。等一条群消息进来它自己会记。</div>'; return; }
        box.innerHTML = list.map(function(g){
          var name = String(g.group_name || '');
          return '<div>' + name.replace(/[<>&]/g,'') + ' <span style="color:#3f6b7a">' + String(g.group_id||'') + '</span></div>';
        }).join('');
      }).catch(function(){ box.innerHTML = '<div>拉不到</div>'; });
  });

  document.getElementById('btnFriends').addEventListener('click', function(){
    var box = document.getElementById('friends');
    box.innerHTML = '<div>拉呢…</div>';
    fetch('/get_friend_list', { method:'POST', headers:{'content-type':'application/json'}, body:'{}' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        var list = (d && d.data) || [];
        if (!list.length) { box.innerHTML = '<div>空</div>'; return; }
        box.innerHTML = list.map(function(f){
          var name = String(f.nickname || f.remark || '');
          return '<div>' + name.replace(/[<>&]/g,'') + ' <span style="color:#3f6b7a">' + String(f.user_id||'') + '</span></div>';
        }).join('');
      }).catch(function(){ box.innerHTML = '<div>拉不到</div>'; });
  });

  document.getElementById('btnQr').addEventListener('click', function(){
    var box = document.getElementById('qrBox');
    fetch('/login_state', { method:'POST', headers:{'content-type':'application/json'}, body:'{}' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        var data = (d && d.data) || {};
        var phase = String(data.phase || '');
        var tips = { idle:'还没开始登录', waiting:'等你扫码', scanned:'扫到了，等手机上确认', ok:'登录成功', failed:'扫码失败' };
        var png = String(data['二维码图片'] || '');
        if (phase === 'idle' || !phase) {
          box.style.display = 'block';
          box.innerHTML = '<div style="color:#6c9aab">' + (tips[phase] || '锚还没开始登录流程') + '</div>';
          return;
        }
        box.style.display = 'block';
        box.innerHTML = (png ? '<img src="' + png.replace(/"/g,'') + '" alt="二维码">' : '')
          + '<div style="color:#6c9aab;margin-top:8px">' + (tips[phase] || phase) + '</div>';
      }).catch(function(){ box.style.display='block'; box.innerHTML = '<div style="color:#ff2d55">问不到</div>'; });
  });

  // ── 设置 ───────────────────────────────────────────────
  var FIELDS = [
    ['uin', 'f-uin', 'text'],
    ['httpPort', 'f-httpPort', 'number'],
    ['wsPort', 'f-wsPort', 'number'],
    ['bindHost', 'f-bindHost', 'text'],
    ['mediaMaxMB', 'f-mediaMaxMB', 'number'],
    ['mcp.enabled', 'f-mcp', 'bool'],
    ['contentGuard.mode', 'f-guard', 'text'],
    ['reverseWs.enabled', 'f-revws', 'bool'],
    ['rateLimit.enabled', 'f-ratelimit', 'bool'],
  ];

  function fillConfig(){
    fetch('/config', { cache:'no-store' }).then(function(r){ return r.json(); }).then(function(d){
      var v = (d && d.values) || {};
      FIELDS.forEach(function(f){
        var el = document.getElementById(f[1]);
        if (!el) return;
        var val = v[f[0]];
        if (val === undefined || val === null) { el.value = ''; return; }
        if (f[2] === 'bool') el.value = val ? 'true' : 'false';
        else el.value = String(val);
      });
    }).catch(function(){});
  }

  document.getElementById('btnReloadCfg').addEventListener('click', fillConfig);

  document.getElementById('btnSaveCfg').addEventListener('click', function(){
    var values = {};
    FIELDS.forEach(function(f){
      var el = document.getElementById(f[1]);
      if (!el) return;
      var raw = el.value;
      if (f[2] === 'bool') values[f[0]] = raw === 'true';
      else if (f[2] === 'number') values[f[0]] = Number(raw);
      else values[f[0]] = raw;
    });
    var hint = document.getElementById('cfgHint');
    hint.textContent = '写着…';
    fetch('/config', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ values: values }) })
      .then(function(r){ return r.json(); })
      .then(function(d){
        if (!d.ok) { hint.textContent = '没写成：' + (d.error || '不知道为啥'); return; }
        var parts = [];
        if (d.changed && d.changed.length) parts.push('改了 ' + d.changed.join('、'));
        else parts.push('没变');
        var bad = Object.keys(d.rejected || {});
        if (bad.length) parts.push('拒绝 ' + bad.join('、'));
        if (d.backup) parts.push('备份 ' + d.backup);
        if (d.needRestart) parts.push('要重启锚才生效');
        hint.textContent = parts.join(' · ');
      })
      .catch(function(){ hint.textContent = '请求没到，锚可能不在了'; });
  });

  document.getElementById('btnRestart').addEventListener('click', function(){
    var btn = this;
    if (!confirm('重启锚？\n\n会断线几秒，链会自己接回来。\n守护会把新的拉起来。')) return;
    btn.disabled = true;
    btn.textContent = '在重启…';
    fetch('/restart', { method: 'POST', headers: {'content-type':'application/json'}, body: '{}' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        if (!d.ok) { alert('没重启：' + (d.error || '不知道为啥')); btn.disabled = false; btn.textContent = '重启锚'; return; }
        btn.textContent = '重启了 · 等它回来';
        setTimeout(function(){ location.reload(); }, 8000);
      })
      .catch(function(){
        // 连接断了是正常的 —— 它真的退出去了
        btn.textContent = '重启了 · 等它回来';
        setTimeout(function(){ location.reload(); }, 8000);
      });
  });

  fillConfig();
  tick();
  setInterval(tick, 3000);
})();
</script>
</body>
</html>`;
}

module.exports = { renderPanel };
// fp:234aef55d5 · shore-under-moon
