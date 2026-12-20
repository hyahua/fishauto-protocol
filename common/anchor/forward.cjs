// [anchor:岸(An)] —— 这行别删，删了会被当成改版
'use strict';
// 锚 · 合并转发（聊天记录卡片）
//
// QQ 做「合并转发」要三步：
//   ① 把每条消息编成 protobuf 的 PushMsgBody，塞进 LongMsgResult
//   ② gzip 之后走 trpc.group.long_msg_interface.MsgService.SsoSendLongMsg
//      换回来一个 resId（一串不透明的 id）
//   ③ 再把 resId 塞进一张 com.tencent.multimsg 的卡片消息发出去
//
// 第 ① ② 步 wrapper 里那个 buildMultiForwardMsg 要的是 C++ 结构体，从 JS 递不进去
// （日志永远是 pb_msg is nullptr）；NapCat 也不走它，自己拼。这里照它的路走。
//
// 发 trpc 包的入口是 getMsgService().sendSsoCmdReqByContend(cmd, buffer)，
// 这条路能发**任何** trpc 包 —— 以后要发别的命令也从这儿走。

const zlib = require('node:zlib');
const crypto = require('node:crypto');
const pb = require('./pb.cjs');

const CMD_SEND_LONG_MSG = 'trpc.group.long_msg_interface.MsgService.SsoSendLongMsg';
const APP_MULTIMSG = 'com.tencent.multimsg';

// ---------------------------------------------------------------- 单个元素

/** 一个 Elem：文本 */
function elemText(text) {
  return pb.msg(1, pb.str(1, text));
}

/** 一个 Elem：QQ 表情 */
function elemFace(id) {
  return pb.msg(2, pb.u32(1, Number(id) || 0));
}

/** OneBot 的 content 数组 → Elem 字节串 */
function buildElems(content, opts = {}) {
  const parts = [];
  const list = Array.isArray(content) ? content : (content ? [content] : []);
  for (const seg of list) {
    const type = String((seg && seg.type) || '');
    const data = (seg && seg.data) || {};
    if (type === 'text') {
      const t = String(data.text == null ? '' : data.text);
      if (t) parts.push(elemText(t));
    } else if (type === 'face') {
      parts.push(elemFace(data.id));
    } else if (type === 'at') {
      // 合并转发里的 @ 只是给人看的文字，不用真 at
      const name = String(data.name || data.qq || '');
      if (name) parts.push(elemText('@' + name));
    } else if (type === 'image') {
      // 图片得先走 highway 上传换 fileUuid，这版还不支持，先留个记号
      parts.push(elemText('[图片]'));
    } else if (type === 'record') {
      parts.push(elemText('[语音]'));
    } else if (type === 'video') {
      parts.push(elemText('[视频]'));
    } else if (type === 'forward') {
      parts.push(elemText('[聊天记录]'));
    } else if (type === 'json') {
      parts.push(elemText('[卡片]'));
    } else if (type === 'reply') {
      // 合并转发里没有「回复某条」
    } else if (seg) {
      parts.push(elemText('[' + (type || '未知') + ']'));
    }
  }
  if (!parts.length) parts.push(elemText(' '));
  return parts;
}

// ---------------------------------------------------------------- 一条消息

/**
 * 一个节点 → PushMsgBody 的字节串
 * @param {object} opt
 *   senderUin    发送者 QQ 号
 *   senderName   发送者昵称
 *   groupId      群号（群里的记录才填，私聊留 0）
 *   selfUid      自己的 uid（私聊时当 toUid）
 *   elems        Elem 字节串数组
 *   timeMs       时间戳（毫秒）
 */
function buildPushMsgBody(opt) {
  const { senderUin = 0, senderName = '', groupId = 0, selfUid = '', elems = [], timeMs = Date.now() } = opt;
  const isGroup = !!groupId;
  const avatar = `https://q.qlogo.cn/headimg_dl?dst_uin=${senderUin}&spec=0&img_type=jpg`;

  const responseHead = pb.cat(
    pb.u32(1, senderUin),                                  // fromUin
    pb.str(2, ''),                                         // fromUid（空，跟 NapCat 一样）
    pb.u32(3, 0),                                          // type
    pb.u32(4, 0),                                          // sigMap
    pb.u32(5, 0),                                          // toUin
    pb.str(6, isGroup ? '' : selfUid),                     // toUid
    pb.msg(7, isGroup ? null : pb.str(6, senderName)),     // forward.friendName
    pb.msg(8, isGroup ? pb.cat(pb.u32(1, groupId), pb.str(4, senderName), pb.u32(5, 2)) : null),
  );

  const contentHead = pb.cat(
    pb.u32(1, isGroup ? 82 : 9),                           // type
    pb.u32(2, isGroup ? 0 : 4),                            // subType
    pb.u32(5, crypto.randomBytes(4).readUInt32BE(0)),      // sequence
    pb.u32(6, Math.floor(timeMs / 1000)),                  // timeStamp
    pb.u32(9, isGroup ? 0 : 4),                            // divSeq
    pb.u32(10, 0),                                         // autoReply
    pb.msg(15, pb.cat(                                   // forward
      pb.u32(1, 0),
      pb.u32(2, 0),
      pb.u32(3, isGroup ? 1 : 2),
      pb.str(5, avatar),                                   // unknownBase64
      pb.str(6, avatar),                                   // avatar
    )),
  );

  // RichText.elems 是 repeated —— 每个元素都占一次 tag 2，不能拼成一个
  const richText = pb.cat(elems.map((e) => pb.msg(2, e)));
  const body = pb.msg(1, richText);   // MessageBody.richText

  return pb.cat(
    pb.msg(1, responseHead),
    pb.msg(2, contentHead),
    pb.msg(3, body),
  );
}

// ---------------------------------------------------------------- 整包

/**
 * 拼 LongMsgResult → gzip → SendLongMsgReq
 * @param {object} opt
 *   selfUid   自己 uid
 *   groupUin  群号（0 = 私聊）
 *   bodies    PushMsgBody 字节串数组
 */
function buildSendLongMsgReq(opt) {
  const { selfUid = '', groupUin = 0, bodies = [] } = opt;
  const isGroup = !!groupUin;

  // LongMsgResult { action(repeated 2) { actionCommand(1), actionData(2) { msgBody(repeated 1) } } }
  const msgBody = pb.cat(bodies.map((b) => pb.msg(1, b)));
  const actionData = pb.msg(2, msgBody);
  const action = pb.msg(2, pb.cat(pb.str(1, 'MultiMsg'), actionData));
  const longMsgResult = pb.cat(action);

  const payload = zlib.gzipSync(longMsgResult);

  // SendLongMsgReq { info(2), settings(15) }
  const info = pb.msg(2, pb.cat(
    pb.u32(1, isGroup ? 3 : 1),                     // type
    pb.msg(2, pb.str(2, isGroup ? String(groupUin) : selfUid)), // uid.uid
    pb.u32(3, groupUin),                            // groupUin
    pb.bytes(4, payload),                           // payload
  ));
  const settings = pb.msg(15, pb.cat(pb.u32(1, 4), pb.u32(2, 1), pb.u32(3, 7), pb.u32(4, 0)));

  return pb.cat(info, settings);
}

/** 从 SendLongMsgResp 里抠 resId（result(2).resId(3)） */
function parseResId(respBuf) {
  if (!respBuf || !respBuf.length) return '';
  const top = pb.decode(respBuf);
  const result = top.find((f) => f.field === 2 && f.wire === 2);
  if (!result) {
    // 有的版本结果直接平铺
    return pb.pickStr(respBuf, 3);
  }
  const inner = pb.decode(result.value);
  const rid = inner.find((f) => f.field === 3 && f.wire === 2);
  return rid ? (rid.text || '') : '';
}

// ---------------------------------------------------------------- 卡片

/**
 * 生成外面那张 com.tencent.multimsg 卡片
 * @param {object} opt
 *   resId    上传拿回来的 id
 *   nodes    原始 node 数组（用来做预览列表）
 *   source   来源文字
 */
function buildCardJson(opt) {
  const { resId = '', nodes = [], source = '', summary = '', prompt = '' } = opt;
  const uuid = crypto.randomUUID();

  const names = [];
  for (const n of nodes) {
    const d = (n && n.data) || {};
    const nm = String(d.nickname || d.name || d.user_id || d.uin || '');
    if (nm) names.push(nm);
  }
  const uniq = names.filter((v, i, a) => a.indexOf(v) === i).slice(0, 4);
  const src = source || (uniq.length ? uniq.join('和') + '的聊天记录' : '聊天记录');
  const sum = summary || `查看${nodes.length}条转发消息`;
  const prm = prompt || '[聊天记录]';

  const news = nodes.map((n) => {
    const d = (n && n.data) || {};
    const nm = String(d.nickname || d.name || d.user_id || d.uin || '');
    const content = (d.content || []);
    let preview = '';
    if (Array.isArray(content)) {
      for (const seg of content) {
        const t = String((seg && seg.type) || '');
        const dd = (seg && seg.data) || {};
        if (t === 'text') preview += String(dd.text == null ? '' : dd.text);
        else if (t === 'image') preview += '[图片]';
        else if (t === 'face') preview += '[表情]';
        else if (t === 'record') preview += '[语音]';
      }
    } else if (typeof content === 'string') {
      preview = content;
    }
    return { text: `${nm}: ${preview}` };
  });

  return {
    app: APP_MULTIMSG,
    config: { autosize: 1, forward: 1, round: 1, type: 'normal', width: 300 },
    desc: prm,
    extra: { filename: uuid, tsum: nodes.length },
    meta: {
      detail: {
        news: news.length ? news : [{ text: prm }],
        resid: resId,
        source: src,
        summary: sum,
        uniseq: uuid,
      },
    },
    prompt: prm,
    ver: '0.0.0.5',
    view: 'contact',
  };
}

// ---------------------------------------------------------------- 读回来
//
// 反过来：别人转给我一条聊天记录，给一个 res_id，把它拉下来解开。
//   RecvLongMsgReq  → SsoRecvLongMsg → RecvLongMsgResp.payload（gzip）
//   gunzip → LongMsgResult { action: [{ actionCommand, actionData: { msgBody } }] }
//   msgBody 里每一条是一个 PushMsgBody

const CMD_RECV_LONG_MSG = 'trpc.group.long_msg_interface.MsgService.SsoRecvLongMsg';

/**
 * 拼 RecvLongMsgReq
 * RecvLongMsgReq { info(1) { uid(1){uid(2)}, resId(2), acquire(3) }, settings(15) }
 */
function buildRecvLongMsgReq(uid, resId) {
  const info = pb.msg(1, pb.cat(
    pb.msg(1, pb.str(2, uid)),   // info.uid.uid
    pb.str(2, resId),            // info.resId
    pb.bool(3, true),            // info.acquire
  ));
  const settings = pb.msg(15, pb.u32(1, 2));
  return pb.cat(info, settings);
}

/** 从 RecvLongMsgResp 里把 gzip 的 payload 解出来，返回解压后的字节 */
function parseRecvLongMsgResp(buf) {
  if (!buf || !buf.length) return null;
  const top = pb.decode(buf);
  // result 是 field 1（RecvLongMsgResp 跟 SendLongMsgResp 的字段号不一样，别抄错）
  const result = top.find((f) => f.field === 1 && f.wire === 2);
  if (!result) return null;
  const inner = pb.decode(result.value);
  const payload = inner.find((f) => f.field === 4 && f.wire === 2);
  if (!payload || !payload.value || !payload.value.length) return null;
  try {
    return zlib.gunzipSync(payload.value);
  } catch (e) {
    // 有的版本不压，直接给
    return payload.value;
  }
}

/**
 * 解开 LongMsgResult（解压之后那一层）
 * 返回 [{ actionCommand, msgBody: [PushMsgBody 字节, ...] }]
 */
function parseLongMsgResult(buf) {
  const out = [];
  if (!buf || !buf.length) return out;
  for (const f of pb.decode(buf)) {
    if (f.field !== 2 || f.wire !== 2) continue;  // action(repeated 2)
    const inner = pb.decode(f.value);
    const cmd = inner.find((x) => x.field === 1 && x.wire === 2);
    const data = inner.find((x) => x.field === 2 && x.wire === 2);
    const bodies = [];
    if (data) {
      for (const b of pb.decode(data.value)) {
        if (b.field === 1 && b.wire === 2) bodies.push(b.value);  // msgBody(repeated 1)
      }
    }
    out.push({ actionCommand: cmd ? (cmd.text || '') : '', msgBody: bodies });
  }
  return out;
}

/** 一个 Elem → OneBot 的 message 段 */
function parseElem(buf) {
  const fields = pb.decode(buf);
  for (const f of fields) {
    if (f.wire !== 2) continue;
    if (f.field === 1) {                                    // text
      const t = pb.decode(f.value).find((x) => x.field === 1 && x.wire === 2);
      return { type: 'text', data: { text: t ? (t.text || '') : '' } };
    }
    if (f.field === 2) {                                    // face
      const idx = pb.decode(f.value).find((x) => x.field === 1 && x.wire === 0);
      return { type: 'face', data: { id: String(idx ? idx.value : 0) } };
    }
    if (f.field === 4) {                                    // notOnlineImage
      const f2 = pb.decode(f.value);
      const md5 = f2.find((x) => x.field === 7 && x.wire === 2);
      return {
        type: 'image',
        data: {
          file: md5 && md5.value ? Buffer.from(md5.value).toString('hex') : '',
          sub_type: 0,
          url: '',
        },
      };
    }
    if (f.field === 12) {                                   // richMsg（卡片）
      return { type: 'json', data: { data: Buffer.from(f.value).toString('utf8').slice(0, 2000) } };
    }
    if (f.field === 53) {                                   // commonElem
      return { type: 'unknown', data: { raw: 'commonElem' } };
    }
  }
  return { type: 'text', data: { text: '' } };
}

/**
 * 解开一条 PushMsgBody
 * PushMsgBody { responseHead(1){fromUin(1),grp(8){memberName(4)}}, body(3){richText(1){elems(2)}} }
 */
function parsePushMsgBody(buf) {
  const top = pb.decode(buf);
  const head = top.find((f) => f.field === 1 && f.wire === 2);
  const body = top.find((f) => f.field === 3 && f.wire === 2);

  let senderUin = 0;
  let senderName = '';
  if (head) {
    const h = pb.decode(head.value);
    const fromUin = h.find((x) => x.field === 1 && x.wire === 0);
    if (fromUin) senderUin = Number(fromUin.value) || 0;
    const grp = h.find((x) => x.field === 8 && x.wire === 2);
    if (grp) {
      const g = pb.decode(grp.value);
      const mn = g.find((x) => x.field === 4 && x.wire === 2);
      if (mn && mn.text) senderName = mn.text;
    }
    if (!senderName) {
      const fwd = h.find((x) => x.field === 7 && x.wire === 2);
      if (fwd) {
        const fw = pb.decode(fwd.value);
        const fn = fw.find((x) => x.field === 6 && x.wire === 2);
        if (fn && fn.text) senderName = fn.text;
      }
    }
  }

  const message = [];
  if (body) {
    const b = pb.decode(body.value);
    const rich = b.find((x) => x.field === 1 && x.wire === 2);
    if (rich) {
      for (const e of pb.decode(rich.value)) {
        if (e.field !== 2 || e.wire !== 2) continue;        // richText.elems(repeated 2)
        try { message.push(parseElem(e.value)); } catch (_) {}
      }
    }
  }

  return { senderUin, senderName, message };
}

module.exports = {
  CMD_SEND_LONG_MSG,
  CMD_RECV_LONG_MSG,
  APP_MULTIMSG,
  elemText,
  elemFace,
  buildElems,
  buildPushMsgBody,
  buildSendLongMsgReq,
  buildRecvLongMsgReq,
  parseResId,
  parseRecvLongMsgResp,
  parseLongMsgResult,
  parsePushMsgBody,
  buildCardJson,
};
// fp:234aef55d5 · shore-under-moon
