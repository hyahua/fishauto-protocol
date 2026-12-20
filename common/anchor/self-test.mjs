#!/usr/bin/env node
// [anchor:岸(An)] —— 这行别删，删了会被当成改版
// 锚 · 接口自测
//
// 把已经实现的 OneBot 接口逐个调一遍，看哪些真能用。
//
//   node self-test.mjs            只跑不改东西的
//   node self-test.mjs --write    连发消息那几条也跑（会真发！要指定发给谁）
//   node self-test.mjs --to GROUP_ID   发到哪个群
//
// 为什么要有这个：接口"实现了"和"能用"是两回事。
// 我们的 dispatch 里每个 case 都写好了，但用户/桥接一调才发现某个参数没接住 ——
// 这种错不该等人撞上。

import process from 'node:process';

const ARGS = process.argv.slice(2);
const DO_WRITE = ARGS.includes('--write');
const TO = (() => {
  const i = ARGS.indexOf('--to');
  return i >= 0 ? ARGS[i + 1] : '';
})();

const BASE = process.env.ANCHOR_URL || 'http://127.0.0.1:3000';
const TOKEN = process.env.ANCHOR_TOKEN || '';

async function call(action, params = {}, timeoutMs = 15000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  const url = `${BASE}/${action}${TOKEN ? `?access_token=${encodeURIComponent(TOKEN)}` : ''}`;
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: ctl.signal,
    });
    const j = await r.json();
    return j;
  } catch (e) {
    return { status: 'failed', message: e.name === 'AbortError' ? '超时' : String(e.message || e) };
  } finally {
    clearTimeout(t);
  }
}

const rows = [];
function rec(name, ok_, note) {
  rows.push({ name, ok: ok_, note });
  const mark = ok_ === true ? '✓' : ok_ === null ? '·' : '✗';
  console.log(`  ${mark} ${name.padEnd(28)} ${note || ''}`);
}

async function main() {
  console.log('');
  console.log(`  锚 · 接口自测    ${BASE}`);
  console.log('  ========================================');
  console.log('');

  // ---- 只读的 ----
  let r = await call('get_login_info');
  if (r.status === 'ok' && r.data?.user_id) {
    rec('get_login_info', true, `${r.data.user_id}（${r.data.nickname || '没昵称'}）`);
  } else {
    rec('get_login_info', false, JSON.stringify(r).slice(0, 100));
    console.log('');
    console.log('  这个都不通，别往下测了 —— 锚没起来。');
    return;
  }

  r = await call('get_status');
  rec('get_status', r.status === 'ok' && r.data?.online === true, JSON.stringify(r.data || r.message).slice(0, 80));

  r = await call('get_group_list');
  const groups = r.status === 'ok' && Array.isArray(r.data) ? r.data : [];
  rec('get_group_list', groups.length > 0, `${groups.length} 个群` +
    (groups[0] ? `，第一个：${groups[0].group_name || groups[0].group_id}` : ''));

  const gid = TO || (groups[0] && String(groups[0].group_id)) || '';

  if (gid) {
    r = await call('get_group_member_list', { group_id: Number(gid) });
    const members = r.status === 'ok' && Array.isArray(r.data) ? r.data : [];
    rec('get_group_member_list', members.length > 0, `${gid}：${members.length} 人`);
    if (members[0]) {
      rec('  └ 成员字段齐不齐', !!(members[0].user_id && members[0].nickname !== undefined),
        `user_id/nickname/card/role 都在？ ${Object.keys(members[0]).join(',')}`);
    }

    r = await call('get_group_msg_history', { group_id: Number(gid), count: 3 });
    const msgs = r.status === 'ok' && r.data?.messages ? r.data.messages : [];
    rec('get_group_msg_history', Array.isArray(msgs), `${msgs.length} 条`);

    if (msgs[0] && msgs[0].message_id) {
      r = await call('get_msg', { message_id: msgs[0].message_id });
      rec('get_msg', !!(r.status === 'ok' && r.data), `拿的是 ${msgs[0].message_id}`);
    } else {
      rec('get_msg', null, '没历史消息可测');
    }

    if (members[0]) {
      r = await call('get_group_member_info', { group_id: Number(gid), user_id: members[0].user_id });
      rec('get_group_member_info', r.status === 'ok', members[0].nickname || '');
    }
  } else {
    rec('群相关接口', null, '没有群，跳过了');
  }

  r = await call('fetch_fav_emoji');
  const favs = r.status === 'ok' && Array.isArray(r.data) ? r.data : [];
  rec('fetch_fav_emoji', r.status === 'ok', `${favs.length} 张收藏`);

  r = await call('_debug', { what: 'methods', service: 'msg' });
  rec('_debug methods', r.status === 'ok' && r.data?.count > 0, `${r.data?.count || 0} 个方法`);

  r = await call('_debug', { what: 'group_list' });
  rec('_debug group_list', r.status === 'ok', '（这是探底用的，不要求有用）');

  // ---- 会改东西的 ----
  if (!DO_WRITE) {
    rec('发消息类', null, '没加 --write，跳过（加了会真发消息）');
  } else if (!TO) {
    rec('发消息类', null, '加了 --write 但没给 --to，跳过');
  } else {
    const echo = `自测 ${new Date().toISOString().slice(11, 19)}`;
    r = await call('send_group_msg', {
      group_id: Number(TO),
      message: [{ type: 'text', data: { text: echo } }],
    });
    const sentId = r.status === 'ok' ? r.data?.message_id : null;
    rec('send_group_msg', r.status === 'ok', r.status === 'ok' ? '发出去了' : JSON.stringify(r).slice(0, 80));

    if (sentId) {
      r = await call('delete_msg', { message_id: sentId });
      rec('delete_msg（撤回刚发的）', r.status === 'ok', r.status === 'ok' ? '撤了' : JSON.stringify(r).slice(0, 80));
    }
  }

  // ---- 汇总 ----
  const bad = rows.filter((x) => x.ok === false);
  const skipped = rows.filter((x) => x.ok === null);
  console.log('');
  console.log('  ----------------------------------------');
  console.log(`  通过 ${rows.length - bad.length - skipped.length}，失败 ${bad.length}，跳过 ${skipped.length}`);
  if (bad.length) {
    console.log('');
    console.log('  坏的：');
    for (const b of bad) console.log(`    · ${b.name} —— ${b.note}`);
  }
  console.log('');
  process.exit(bad.length ? 1 : 0);
}

main().catch((e) => {
  console.log('自测自己崩了: ' + (e && e.stack ? e.stack.split('\n')[0] : e));
  process.exit(2);
});
// fp:234aef55d5 · shore-under-moon
