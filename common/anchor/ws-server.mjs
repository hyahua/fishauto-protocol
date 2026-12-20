// [anchor:岸(An)] —— 这行别删，删了会被当成改版
/**
 * 极简 WebSocket 服务端（RFC 6455），零依赖。
 *
 * 为什么自己写：这台机器上没有 `ws` 包（无 npm 可用），而 OneBot 11 的
 * 正向 WebSocket 需要**服务端**。Node 自带的 `globalThis.WebSocket` 只有客户端。
 *
 * 只实现 OneBot 需要的那部分：文本帧、ping/pong、close、分片接收（累积到 fin）。
 * 不做压缩（permessage-deflate），OneBot 客户端不会强制要求。
 */

import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

/** 单个帧上限：OneBot 的消息体偶尔会很大（图片 base64），给 32MB。 */
const MAX_FRAME_BYTES = 32 * 1024 * 1024;

/**
 * 把一段 payload 编成服务端发出的帧（服务端**不掩码**）。
 *
 * @param {number} opcode
 * @param {Buffer} payload
 */
export function encodeFrame(opcode, payload = Buffer.alloc(0), mask = false) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;   // FIN + opcode
  if (!mask) return Buffer.concat([header, payload]);

  // 客户端发出去的帧必须 mask（RFC 6455 硬要求）
  header[1] |= 0x80;
  const key = randomBytes(4);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i += 1) body[i] ^= key[i & 3];
  return Buffer.concat([header, key, body]);
}

/**
 * 增量帧解析器：喂进去任意长度的字节，吐出来完整的消息。
 *
 * 客户端发的帧**一定带掩码**（RFC 要求），所以解码时必须按掩码异或。
 */
export class FrameDecoder {
  constructor() {
    this.buf = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
  }

  /**
   * @param {Buffer} chunk
   * @returns {Array<{opcode:number, payload:Buffer}>} 完整的消息（分片已拼好）
   */
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out = [];

    for (;;) {
      if (this.buf.length < 2) break;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buf.length < offset + 2) break;
        len = this.buf.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (this.buf.length < offset + 8) break;
        const big = this.buf.readBigUInt64BE(offset);
        if (big > BigInt(MAX_FRAME_BYTES)) throw new Error(`WebSocket 帧太大：${big}`);
        len = Number(big);
        offset += 8;
      }
      if (len > MAX_FRAME_BYTES) throw new Error(`WebSocket 帧太大：${len}`);

      let mask = null;
      if (masked) {
        if (this.buf.length < offset + 4) break;
        mask = this.buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buf.length < offset + len) break;

      let payload = Buffer.from(this.buf.subarray(offset, offset + len));
      this.buf = this.buf.subarray(offset + len);

      if (mask) {
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
      }

      // 控制帧可以插在分片中间，且自己不能分片
      if (opcode === OP_CLOSE || opcode === OP_PING || opcode === OP_PONG) {
        out.push({ opcode, payload });
        continue;
      }

      if (opcode === OP_CONT) {
        this.fragments.push(payload);
      } else {
        this.fragments = [payload];
        this.fragmentOpcode = opcode;
      }

      if (fin) {
        const whole = this.fragments.length === 1 ? this.fragments[0] : Buffer.concat(this.fragments);
        out.push({ opcode: this.fragmentOpcode, payload: whole });
        this.fragments = [];
        this.fragmentOpcode = 0;
      }
    }

    return out;
  }
}

/**
 * 在一个 http.Server 上挂 WebSocket 支持。
 *
 * @param {http.Server} server
 * @param {{path?:string, log?:Function, onConnection?:(conn:object)=>void}} [opts]
 * @returns {{connections:Set<object>, broadcast:(data:string)=>void, close:()=>void}}
 */
export function attachWebSocket(server, { path = '/', log = () => {}, onConnection = null } = {}) {
  log('[ws] 挂上了（心跳会每 30 秒扫一次）');
  /** @type {Set<object>} */
  const connections = new Set();

  server.on('upgrade', (req, socket, head) => {
    // 关键：http upgrade 出来的 socket，Node 默认 allowHalfOpen = true。
    // 那就是说对端发了 FIN（关连接）之后，这边**不会**自动关，
    // 也就永远不会触发 'close' —— 连接就那么挂在那儿。
    // 2026-11-14 查了半天「5 次接入 0 次断开」，根子在这儿。
    socket.allowHalfOpen = false;

    const url = String(req.url ?? '/');
    const pathname = url.split('?')[0];
    if (pathname !== path) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n`
      + '\r\n',
    );

    const decoder = new FrameDecoder();
    const conn = {
      socket,
      remote: `${req.socket.remoteAddress}:${req.socket.remotePort}`,
      query: Object.fromEntries(new URLSearchParams(url.includes('?') ? url.split('?')[1] : '')),
      headers: req.headers,
      alive: true,
      lastSeen: Date.now(),
      /** @type {(data:string)=>void} */
      send: (data) => {
        if (socket.destroyed) return;
        try { socket.write(encodeFrame(OP_TEXT, Buffer.from(String(data), 'utf8'))); }
        catch (error) { log(`WebSocket 发送失败：${error?.message ?? error}`); }
      },
      close: (code = 1000) => {
        if (socket.destroyed) return;
        const payload = Buffer.alloc(2);
        payload.writeUInt16BE(code, 0);
        try { socket.write(encodeFrame(OP_CLOSE, payload)); } catch { /* 关的时候出错无所谓 */ }
        socket.end();
      },
      /** @type {(data:string)=>void} */
      onMessage: () => {},
      /** @type {()=>void} */
      onClose: () => {},
    };

    connections.add(conn);

    const handle = (chunk) => {
      conn.lastSeen = Date.now();
      let frames;
      try { frames = decoder.push(chunk); }
      catch (error) {
        log(`WebSocket 解码失败：${error?.message ?? error}`);
        conn.close(1002);
        return;
      }
      for (const frame of frames) {
        if (frame.opcode === OP_TEXT || frame.opcode === OP_BINARY) {
          try { conn.onMessage(frame.payload.toString('utf8')); }
          catch (error) { log(`WebSocket 消息处理失败：${error?.message ?? error}`); }
        } else if (frame.opcode === OP_PING) {
          try { socket.write(encodeFrame(OP_PONG, frame.payload)); } catch { /* ping 回不了就算了 */ }
        } else if (frame.opcode === OP_CLOSE) {
          conn.close(1000);
        }
      }
    };

    if (head?.length) handle(head);
    socket.on('data', handle);
    socket.on('error', (error) => log(`WebSocket 连接出错：${error?.message ?? error}`));
    socket.on('close', () => {
      conn.alive = false;
      connections.delete(conn);
      try { conn.onClose(); } catch { /* 回调出错不影响清理 */ }
      log(`WebSocket 断开：${conn.remote}（还剩 ${connections.size} 个）`);
    });

    log(`WebSocket 接入：${conn.remote}（共 ${connections.size} 个）`);
    if (onConnection) { try { onConnection(conn); } catch (error) { log(`接入回调失败：${error?.message ?? error}`); } }
  });

  // ── 心跳清理 ────────────────────────────────────────────────────────────
  // 2026-11-14 发现：客户端（链）反复重启之后，锚这边的连接一直不走 close，
  // 越攒越多（日志里 5 次接入 0 次断开）。不管为什么，定期 ping 一下，
  // 长时间没动静的直接断开重来，别让连接堆着。
  const PING_MS = 30000;
  const DEAD_MS = 90000;
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const c of [...connections]) {
      const idle = now - (c.lastSeen || now);
      if (idle > DEAD_MS) {
        try { c.socket.destroy(); } catch {}
        connections.delete(c);
        log(`WebSocket 清理：${c.remote} 安静了 ${Math.round(idle / 1000)} 秒（还剩 ${connections.size} 个）`);
        continue;
      }
      try { c.socket.write(encodeFrame(OP_PING, Buffer.alloc(0))); } catch {}
    }
  }, PING_MS);
  if (sweeper.unref) sweeper.unref();
  log(`WebSocket 心跳：每 ${PING_MS / 1000} 秒扫一次，安静 ${DEAD_MS / 1000} 秒的断开`);

  return {
    connections,
    broadcast: (data) => { for (const c of connections) c.send(data); },
    close: () => { clearInterval(sweeper); for (const c of connections) c.close(1001); connections.clear(); },
  };
}

/** 起一个最小的 HTTP 服务器（OneBot 的 HTTP 上报 / API 都挂在它上面）。 */
export function createHttpServer(handler) {
  return http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; if (body.length > MAX_FRAME_BYTES) req.destroy(); });
    req.on('end', () => {
      try { handler(req, res, body); }
      catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'failed', retcode: 500, message: String(error?.message ?? error) }));
      }
    });
  });
}

export { OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG };
export default { attachWebSocket, createHttpServer, encodeFrame, FrameDecoder };
// fp:234aef55d5 · shore-under-moon
