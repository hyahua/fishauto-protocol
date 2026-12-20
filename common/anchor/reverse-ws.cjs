// [anchor:岸(An)] —— 这行别删，删了会被当成改版
'use strict';
// 锚 · 反向 WebSocket 客户端
//
// 方向跟正向 WS 相反：这次**锚是客户端**，去连框架（AstrBot / NoneBot / koishi 之类）
// 的 WS 服务端。那几家都只认这个方向，正向 WS 接不上。
//
// 零依赖：握手用 http.request 的 upgrade 事件手写，帧用 ws-server.mjs 里那套编解码
// （客户端发出去的帧必须 mask，服务端的不）。
//
// 协议（OneBot 11 反向 WS）：
//   连上 → 发一条 lifecycle/connect
//   之后 → 直接推事件 JSON（post_type=message / notice / meta_event）
//   收   → {"action":"send_group_msg","params":{...},"echo":"xxx"}
//        回 {"status":"ok","retcode":0,"data":...,"echo":"xxx"}

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP_TEXT = 0x1;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xA;

/**
 * 起一个反向 WS 客户端
 * @param {object} opt
 *   url          ws://host:port/path（也可以用 wss://）
 *   log          日志函数
 *   onEvent     可选：(json) => void，每次收到事件时调（一般不用）
 *   onAction    (action, params) => Promise<any>，收到指令时调
 *   onOpen      () => void，连上之后调（用来推 lifecycle）
 *   reconnectMs 断线重连间隔，默认 5000
 *   headers     额外请求头（有的框架要 Authorization / X-Self-ID）
 */
async function startReverseWs(opt) {
  const url = String(opt.url || '').trim();
  if (!url) throw new Error('反向 WS 没给地址');
  const log = opt.log || ((...a) => console.error('[anchor-rws]', ...a));
  const onAction = opt.onAction;
  const onOpen = opt.onOpen;
  const reconnectMs = Math.max(1000, Number(opt.reconnectMs) || 5000);
  const extraHeaders = opt.headers && typeof opt.headers === 'object' ? opt.headers : {};

  const mod = await import('./ws-server.mjs');
  const { encodeFrame, FrameDecoder } = mod;

  const state = {
    socket: null,
    open: false,
    stopped: false,
    tries: 0,
    nextAt: 0,
  };

  function sendRaw(obj) {
    if (!state.open || !state.socket) return false;
    try {
      const text = JSON.stringify(obj);
      state.socket.write(encodeFrame(OP_TEXT, Buffer.from(text, 'utf8'), true));
      return true;
    } catch (e) {
      log('反向WS 发送失败: ' + (e && e.message));
      return false;
    }
  }

  async function handleText(text) {
    let msg = null;
    try { msg = JSON.parse(text); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;

    // 框架发的是指令：{action, params, echo}
    if (msg.action) {
      const echo = msg.echo != null ? msg.echo : '';
      let out;
      try {
        if (!onAction) throw new Error('锚没给 onAction');
        const data = await onAction(String(msg.action), msg.params || {});
        out = { status: 'ok', retcode: 0, data: data == null ? null : data, echo };
      } catch (e) {
        out = {
          status: 'failed',
          retcode: 200,
          data: null,
          message: (e && e.message) || String(e),
          wording: '',
          echo,
        };
      }
      sendRaw(out);
      return;
    }

    // 框架偶尔也推东西过来，交给调用方
    if (typeof opt.onEvent === 'function') {
      try { opt.onEvent(msg); } catch (_) {}
    }
  }

  function scheduleReconnect() {
    if (state.stopped) return;
    state.tries += 1;
    const wait = Math.min(reconnectMs * Math.min(state.tries, 6), 30000);
    state.nextAt = Date.now() + wait;
    log(`反向WS ${Math.round(wait / 1000)} 秒后重连（第 ${state.tries} 次）`);
    setTimeout(() => {
      if (!state.stopped) connect();
    }, wait).unref?.();
  }

  function connect() {
    if (state.stopped) return;
    let u;
    try { u = new URL(url); } catch (e) {
      log('反向WS 地址不对: ' + url);
      return;
    }
    const isTls = u.protocol === 'wss:';
    const lib = isTls ? https : http;
    const key = crypto.randomBytes(16).toString('base64');

    const headers = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13',
      ...extraHeaders,
    };

    const req = lib.request({
      hostname: u.hostname,
      port: u.port || (isTls ? 443 : 80),
      path: (u.pathname || '/') + (u.search || ''),
      method: 'GET',
      headers,
    });

    req.on('upgrade', (res, socket) => {
      const accept = String(res.headers['sec-websocket-accept'] || '');
      const want = crypto.createHash('sha1').update(key + GUID).digest('base64');
      if (accept !== want) {
        log('反向WS 握手校验不过（对端可能不是 WS 服务端）');
        try { socket.destroy(); } catch (_) {}
        scheduleReconnect();
        return;
      }

      state.socket = socket;
      state.open = true;
      state.tries = 0;
      log(`反向WS 连上了 ${url}`);

      const decoder = new FrameDecoder();

      socket.on('data', (chunk) => {
        let frames = [];
        try { frames = decoder.push(chunk); } catch (e) {
          log('反向WS 解帧出错: ' + (e && e.message));
          try { socket.destroy(); } catch (_) {}
          return;
        }
        for (const f of frames) {
          if (f.opcode === OP_TEXT) {
            handleText(f.payload.toString('utf8'));
          } else if (f.opcode === OP_PING) {
            try { socket.write(encodeFrame(OP_PONG, f.payload, true)); } catch (_) {}
          } else if (f.opcode === OP_CLOSE) {
            try { socket.write(encodeFrame(OP_CLOSE, Buffer.alloc(0), true)); } catch (_) {}
            try { socket.destroy(); } catch (_) {}
          }
        }
      });

      socket.on('close', () => {
        if (state.open) log('反向WS 断开了');
        state.open = false;
        state.socket = null;
        scheduleReconnect();
      });
      socket.on('error', (e) => {
        log('反向WS socket 出错: ' + (e && e.message));
      });

      if (typeof onOpen === 'function') {
        try { onOpen(); } catch (e) { log('反向WS onOpen 出错: ' + (e && e.message)); }
      }
    });

    req.on('error', (e) => {
      if (state.open) return;
      log('反向WS 连不上（' + (e && e.message) + '）');
      scheduleReconnect();
    });

    req.end();
  }

  connect();

  return {
    send: sendRaw,
    get open() { return state.open; },
    get url() { return url; },
    stop() {
      state.stopped = true;
      state.open = false;
      try { if (state.socket) state.socket.destroy(); } catch (_) {}
      state.socket = null;
    },
  };
}

module.exports = { startReverseWs };
// fp:234aef55d5 · shore-under-moon
