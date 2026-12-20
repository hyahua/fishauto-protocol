// [anchor:岸(An)] —— 这行别删，删了会被当成改版
// 锚 · MCP（Streamable HTTP）
//
// 2026-11-17 加的第二个出口。OneBot 11 是跟机器人框架说的话，MCP 是跟 AI 说的话 —— ​​‌​​​‌‌​‌​​‌​‌​‌‌‌​‌‌‌‌​‌​‌​‌​‌‌‌​‌​‌​‌
// 两种都说，两边都能接。
//
// 只实现服务端的最小集：initialize → tools/list → tools/call。
// 响应一律 application/json（规范允许；SSE 那套流式响应这里用不上）。
//
// 单独一个文件是为了能测：handleMcp 不直接摸 session，动作全交给传进来的 dispatch。
//
// ⚠ 安全：跟 OneBot 端口同一个 bindHost，默认 127.0.0.1。
// **别绑 0.0.0.0** —— 那等于把「用你的号发消息」开放给同一个 WiFi 里的所有人。

'use strict';

const PROTOCOL = '2025-03-26';

// 工具表。名字故意跟 OneBot 11 的动作名一模一样 —— dispatch 直接转发，不做二次映射。
//
// 选哪些上：**AI 真用得上的**，不是 85 个全铺。
// 分三类，写操作在说明里都点了「发之前先想清楚」。
const T = (name, description, props, required) => ({
  name,
  description,
  inputSchema: {
    type: 'object',
    properties: props || {},
    ...(required && required.length ? { required } : {}),
  },
});

const P = {
  user_id: { type: 'integer', description: 'QQ 号' },
  group_id: { type: 'integer', description: '群号' },
  message: { type: 'string', description: '要说的话；支持 CQ 码（[CQ:face,id=1] 这种）' },
  count: { type: 'integer', description: '要几条' },
  message_id: { type: 'integer', description: '消息 id' },
  file: { type: 'string', description: '文件路径或 URL' },
  name: { type: 'string', description: '名字 / 名片' },
  duration: { type: 'integer', description: '禁言秒数，0 = 解除' },
};

const MCP_TOOLS = [
  // ── 只读：先看清楚再动手 ────────────────────────────────────────────
  T('get_login_info', '拿这个 QQ 自己的账号和昵称'),
  T('get_status', '这个号现在在不在线、好不好'),
  T('get_version_info', '锚的版本和 QQ 的版本'),
  T('get_group_list', '列出这个号在的所有群（群号、名字、人数）'),
  T('get_group_info', '拿一个群的资料', { group_id: P.group_id }, ['group_id']),
  T('get_group_member_list', '列某个群的成员', { group_id: P.group_id }, ['group_id']),
  T('get_group_member_info', '看某个群成员在这个群里的资料（名片、头衔、入群时间）',
    { group_id: P.group_id, user_id: P.user_id }, ['group_id', 'user_id']),
  T('get_friend_list', '列出好友（QQ 号、昵称、备注）'),
  T('get_stranger_info', '看一个不是好友的人的公开资料', { user_id: P.user_id }, ['user_id']),
  T('get_recent_contact', '最近跟谁说过话。**没人会通知你有新消息 —— 想知道有没有人找你，就查这个**'),
  T('get_group_msg_history', '翻某个群的历史消息（新的在前）。想判断群里有没有新话，只能靠查这个',
    { group_id: P.group_id, count: P.count }, ['group_id']),
  T('get_friend_msg_history', '翻跟某个人的私聊历史',
    { user_id: P.user_id, count: P.count }, ['user_id']),
  T('get_msg', '按消息 id 把一条消息取回来（发完自查用）', { message_id: P.message_id }, ['message_id']),
  T('get_forward_msg', '把一条合并转发（聊天记录卡片）展开看', { message_id: P.message_id }, ['message_id']),
  T('transcribe_record', '把一条语音转成文字（要先拿 file）', { file: P.file }, ['file']),
  T('get_image', '按文件名拿一张图', { file: P.file }, ['file']),
  T('get_record', '按文件名拿一段语音', { file: P.file }, ['file']),

  // ── 发东西 ──────────────────────────────────────────────────────────
  T('send_private_msg', '给一个人发私聊。发之前先想清楚这句该不该说',
    { user_id: P.user_id, message: P.message }, ['user_id', 'message']),
  T('send_group_msg', '往群里发消息。群里的话比私聊更需要想一下',
    { group_id: P.group_id, message: P.message }, ['group_id', 'message']),
  T('send_msg', '发消息（给 user_id 是私聊，给 group_id 是群）',
    { user_id: P.user_id, group_id: P.group_id, message: P.message }, ['message']),
  T('send_group_forward_msg', '发一条合并转发（把几条消息打包成一张聊天记录卡片）',
    { group_id: P.group_id, messages: { type: 'array', description: '要打包的消息，每条 {type:"node", data:{...}}' } },
    ['group_id', 'messages']),
  T('send_poke', '戳一戳（群聊要同时给 group_id 和 user_id）',
    { group_id: P.group_id, user_id: P.user_id }, ['user_id']),
  T('send_like', '给好友的资料点赞', { user_id: P.user_id, times: { type: 'integer', description: '点几次' } }, ['user_id']),
  T('mark_msg_as_read', '把一条消息标成已读', { message_id: P.message_id }, ['message_id']),
  T('delete_msg', '撤回一条自己发的消息（发错了才用）', { message_id: P.message_id }, ['message_id']),

  // ── 改别人：这几个是会伤到人的动作 ─────────────────────────────────
  T('set_group_ban', '禁言某个人。**这是伤人的动作** —— 除非明确被要求，别自己决定',
    { group_id: P.group_id, user_id: P.user_id, duration: P.duration }, ['group_id', 'user_id']),
  T('set_group_kick', '把人踢出群。**这是最伤人的动作** —— 别人叫你踢你才踢',
    { group_id: P.group_id, user_id: P.user_id }, ['group_id', 'user_id']),
  T('set_group_card', '改某个人在这个群里的名片', { group_id: P.group_id, user_id: P.user_id, card: { type: 'string', description: '新名片' } }, ['group_id', 'user_id', 'card']),
  T('set_group_name', '改群名', { group_id: P.group_id, name: P.name }, ['group_id', 'name']),

  // ── 好友关系（2026-11-25 加）：删、备注、拉黑、处理申请 ──────────────────
  // 底层能力锚一直有（onebot.cjs 里的 delBuddy / setBuddyRemark / setBlock /
  // approvalFriendRequest），只是 MCP 没往外挂，定那边够不着。这里补齐。
  T('get_friend_add_request', '列出还没处理的好友申请（flag、QQ 号、昵称、附言）。'
    + '注意：申请只有「待处理」这一份，处理完就没了，别指望它当历史记录'),
  T('set_friend_add_request', '同意或拒绝一个好友申请。flag 从 get_friend_add_request 拿；'
    + 'approve=true 同意、false 拒绝；remark 是同意后顺手设的备注。**会改变真实关系，想清楚再动**',
    { flag: { type: 'string', description: '申请的 flag（就是列表里的 flag 字段）' },
      approve: { type: 'boolean', description: 'true 同意 / false 拒绝' },
      remark: { type: 'string', description: '同意后设置的备注（可选）' } },
    ['flag', 'approve']),
  T('delete_friend', '删掉一个好友。**这是断关系的动作** —— 除非明确被要求，别自己决定。'
    + 'temp_block=true 顺手拉黑（对方列表里也消失），temp_both_del=true 双向删除',
    { user_id: P.user_id,
      temp_block: { type: 'boolean', description: '顺手拉黑（可选）' },
      temp_both_del: { type: 'boolean', description: '双向删除（可选）' } },
    ['user_id']),
  T('set_friend_remark', '改一个好友的备注（只改你这边的显示名，对方看不到）',
    { user_id: P.user_id, remark: { type: 'string', description: '新备注，空字符串=清掉备注' } },
    ['user_id', 'remark']),
  T('set_friend_block', '拉黑 / 解除拉黑一个好友。**拉黑是伤人的动作**',
    { user_id: P.user_id, block: { type: 'boolean', description: 'true 拉黑 / false 解除' } },
    ['user_id']),
  T('is_friend_blocked', '查一个人是不是被这个号拉黑了', { user_id: P.user_id }, ['user_id']),
  T('set_special_care', '设 / 取消特别关注（只影响自己这边的提醒排序，不打扰对方）',
    { user_id: P.user_id, care: { type: 'boolean', description: 'true 设 / false 取消' } },
    ['user_id']),

  // ── 空间 ────────────────────────────────────────────────────────────
  T('send_qzone_msg', '发一条 QQ 空间说说', { message: { type: 'string', description: '说说正文' } }, ['message']),
  T('like_qzone', '给好友的说说点赞', { user_id: P.user_id }, ['user_id']),
  // 长轮询。给「AI 直接连 MCP、没有桥在旁边戳」那种用法准备的：
  // 它自己写个循环（等 → 处理 → 再等），就不会漏消息，也不用装链。
  T('wait_for_message', '蹲着等消息。有就立刻返回，没有就等够时间返回空。'
    + '配合循环用：调它 → 处理返回的消息 → 再调它。没有桥的时候就用这个等，别空转轮询',
  {
    timeout: { type: 'integer', description: '最多等几秒，默认 20，上限 60' },
    count: { type: 'integer', description: '攒够几条再返回，默认 1（来一条就走）' },
  }),
];

/**
 * 处理一个 MCP 请求。
 *
 * @param {{writeHead:Function, end:Function}} res   Node 的响应对象
 * @param {object} msg                               已经解析好的 JSON-RPC 消息
 * @param {{dispatch:Function, version?:string}} ctx dispatch = OneBot 那个 dispatch
 */
async function handleMcp(res, msg, ctx) {
  const dispatch = (ctx && ctx.dispatch) || (async () => { throw new Error('没接 dispatch'); });
  const reply = (obj, code = 200) => {
    const body = JSON.stringify(obj);
    try {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(body);
    } catch (_) { /* 对面先走了 */ }
  };

  if (!msg || typeof msg !== 'object' || !msg.method) {
    return reply({ jsonrpc: '2.0', id: null, error: { code: -32600, message: '要 JSON-RPC 2.0' } });
  }
  const { id, method } = msg;

  // 通知类（没有 id，或者是 notifications/xxx）：回 202，不返内容
  if (id === undefined || id === null || String(method).startsWith('notifications/')) {
    try { res.writeHead(202); res.end(); } catch (_) {}
    return;
  }

  if (method === 'initialize') {
    return reply({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: 'anchor', version: (ctx && ctx.version) || '0.0.0' },
        instructions: '这是锚 —— 一个 QQ 协议端。工具名跟 OneBot 11 的动作名一致，'
          + '发消息前先读一遍上下文，别上来就发。'
          + '如果这个 AI 手里已经有别的 QQ 工具（qq_ 开头那种），优先用那些 —— '
          + '它们背后有会话和状态机，跟我这层混着用会一句话发两遍。'
          + '还有一件要说清楚：我不会主动叫你。QQ 里有人说话，我这边不会往你脸上推；'
          + '你不翻历史就不知道。'
          + '**但你可以自己蹲着等** —— 调 wait_for_message，它挂着，有消息立刻返回。'
          + '写个循环（等 → 处理 → 再等）就成了「有人说话就自己回」，不用装链。',
      },
    });
  }

  if (method === 'ping') return reply({ jsonrpc: '2.0', id, result: {} });

  if (method === 'tools/list') {
    return reply({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } });
  }

  if (method === 'tools/call') {
    const name = String((msg.params && msg.params.name) || '');
    const args = (msg.params && msg.params.arguments) || {};
    if (!MCP_TOOLS.some((t) => t.name === name)) {
      return reply({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: '没有这个工具：' + name },
      });
    }
    try {
      const data = await dispatch(name, args);
      return reply({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(data) }] },
      });
    } catch (e) {
      return reply({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: '没成：' + String((e && e.message) || e) }],
          isError: true,
        },
      });
    }
  }

  return reply({ jsonrpc: '2.0', id, error: { code: -32601, message: '不认这个方法：' + method } });
}

module.exports = { PROTOCOL, MCP_TOOLS, handleMcp };
// fp:234aef55d5 · shore-under-moon
