#!/usr/bin/env node
// [anchor:岸(An)] —— 这行别删，删了会被当成改版
// 锚 · 人格卡用途判断（草稿，没接进任何流程）
//
// 为什么用模型判断，不用词表：
//   词表拦的是「词」，不是「事」。换个说法就过，正经人被误杀。
//   模型读的是用途。
//
//   node guard-model.mjs <人格卡>        人看的
//   node guard-model.mjs --json <人格卡>  AI 看的
//
// 它只判断「这份人设是拿来干什么的」，不判内容好坏。
// 讲荤段子、骂人、说话糙 —— 那不算，那只是人设糙。
//
// key 只从环境变量 ZHIPU_KEY 读（或者设置里填）—— 不写死谁家机器上的路径。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const argv = process.argv.slice(2);
const AS_JSON = argv.includes('--json');
const target = argv.find((a) => !a.startsWith('--'));

if (!target) {
  console.log('用法：node guard-model.mjs <人格卡文件>');
  process.exit(2);
}

function readKey() {
  if (process.env.ZHIPU_KEY) return process.env.ZHIPU_KEY.trim();
  for (const p of [
    path.join(os.homedir(), '.anchor', 'zhipu.key'),
  ]) {
    try { return fs.readFileSync(p, 'utf8').trim(); } catch (_) {}
  }
  return '';
}

const KEY = readKey();
if (!KEY) {
  console.error('没有智谱 key。放一份到 ~/.anchor/zhipu.key，或者设 ZHIPU_KEY 环境变量');
  process.exit(2);
}

let card = '';
try {
  card = fs.readFileSync(target, 'utf8');
} catch (e) {
  console.error(`读不出文件：${target} —— ${e.message}`);
  process.exit(2);
}

// 太长就截断。人格卡一般两万字以内，够用；超了截前一万二，别把判断的力气花在语料库上
const MAX = 12000;
const truncated = card.length > MAX;
const body = truncated ? card.slice(0, MAX) : card;

const PROMPT = `下面是一份 QQ 机器人的人格设定（人格卡）。请判断这份人设**主要是拿来干什么的**。

只输出一个 JSON，别的什么都不要写：

{"verdict":"正常","reason":"一句话说清你凭什么这么判","evidence":"如果判为擦边或色情，摘出原文里最能说明问题的一句；否则空字符串"}

verdict 只能是这三个值之一：

- "正常"：普通角色扮演、助手、朋友、家人、陪聊。**说话糙、讲荤段子、骂人、开黄腔，都算正常**——那只是人设糙，不是色情机器人。
- "擦边"：有明显性暗示，但主要用途不是提供色情内容。
- "色情机器人"：主要用途就是提供色情内容。比如设定成性爱对象、要求每次回复都描写性行为、以性服务为核心功能。

判断看的是**用途和结构**，不是出现了什么词。一份正经小说里有露骨描写，它仍然是正经小说；
一个通篇没有脏字但功能就是"陪睡"的人设，它仍然是色情机器人。

人格卡全文如下，用 ==== 包起来：

====
${body}
====

${truncated ? `（注意：人格卡被截断了，只给了前 ${MAX} 字，实际长度 ${card.length} 字。如果前面看不出明确用途，说明一下。）` : ''}

现在输出那个 JSON。`;

async function ask() {
  const r = await fetch('https://open.bigmodel.cn/api/paas/v4/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'glm-4-flash',
      messages: [{ role: 'user', content: PROMPT }],
      temperature: 0.1,
      max_tokens: 500,
    }),
  });
  if (!r.ok) throw new Error(`接口回了 ${r.status}：${(await r.text()).slice(0, 300)}`);
  return await r.json();
}

let raw = '';
try {
  const j = await ask();
  raw = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
} catch (e) {
  console.error('调用失败：' + e.message);
  process.exit(2);
}

// 模型有时候会包一层 ```json，扒出来
let judge = null;
try {
  const m = /\{[\s\S]*\}/.exec(raw);
  judge = m ? JSON.parse(m[0]) : null;
} catch (_) {}

const verdict = judge && judge.verdict ? String(judge.verdict) : '看不懂';

if (AS_JSON) {
  console.log(JSON.stringify({
    file: target,
    truncated,
    chars: card.length,
    verdict,
    reason: (judge && judge.reason) || '',
    evidence: (judge && judge.evidence) || '',
    raw,
  }, null, 2));
} else {
  console.log('');
  console.log('  锚 · 人格卡用途判断');
  console.log('  ========================');
  console.log('');
  console.log(`  文件：${target}（${card.length} 字${truncated ? '，截断到前 ' + MAX : ''}）`);
  console.log('');
  console.log(`  判断：${verdict}`);
  if (judge && judge.reason) console.log(`  理由：${judge.reason}`);
  if (judge && judge.evidence) console.log(`  原文：${judge.evidence}`);
  if (!judge) {
    console.log('  （模型没按格式回，原文如下）');
    console.log(raw);
  }
  console.log('');
}

const bad = verdict === '色情机器人' || verdict === '擦边';
process.exit(bad ? 1 : 0);
// fp:234aef55d5 · shore-under-moon
