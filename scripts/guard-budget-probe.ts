/**
 * 回归探针：L0+③ 轮内预算守卫 guardBudget()（2026-12-11）
 *
 * 背景：allocate() 是 turn 级，只在主循环开始时算一次；但工具结果会在
 * 6 轮循环里不断追加，messages 越滚越大——装配得再准也会被撑破。
 * guardBudget() 是 iteration 级，每轮 streamCompat 之前做纯减法。
 *
 * 验证点：
 *   1) 不变量：不改入参、system 恒在首位、最近 K 轮原文不变
 *   2) ★ tool_call_id 配对完整（DeepSeek 对孤立 tool_calls 严格报错）
 *   3) 裁剪顺序：最旧 tool 结果 → 最旧工具调用对 → 更早原文轮
 *   4) 占位符而非删除 tool 消息；overBudget / truncated / usedChars 诚实
 *   5) 纯函数：零 import db、零网络、零副作用
 *
 * 零成本：静态 import 纯模块。
 * 运行：npx tsx scripts/guard-budget-probe.ts   （已串入 `npm test`）
 */
import fs from 'fs';
import path from 'path';

const b = await import('../server/context/budget.js');
const budgetSrc = fs.readFileSync(path.join(process.cwd(), 'server/context/budget.ts'), 'utf-8');

let pass = 0;
let fail = 0;
const ok = (name: string, cond: boolean, extra = '') => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name} ${extra}`);
  }
};
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

const BUDGET = b.createBudget('deepseek-chat', {});
const call = (id: string, name = 'recall_memory', args = '{}') => ({
  id,
  type: 'function',
  function: { name, arguments: args },
});

/** 构造一条完整「assistant.tool_calls + 多条 tool 结果」 */
function toolRound(n: number, resultLen = 400, argsLen = 2): Array<Record<string, any>> {
  return [
    { role: 'assistant', content: '', tool_calls: [call(`c${n}`, 'recall_memory', 'A'.repeat(argsLen))] },
    { role: 'tool', tool_call_id: `c${n}`, content: 'R'.repeat(resultLen) },
  ];
}

// ============================================================
console.log('\n[1] 不裁剪时原样返回');
// ============================================================
{
  const messages = [
    { role: 'system', content: '你是星澜' },
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '你好呀' },
  ];
  const r = b.guardBudget(messages, { budget: BUDGET, allowedChars: 10000 });
  ok('truncated=0 且 overBudget=false', r.truncated === 0 && !r.overBudget);
  ok('返回内容不变', JSON.stringify(r.messages) === JSON.stringify(messages));
  ok('返回的是新数组（不改入参）', r.messages !== messages);
  ok('usedChars 实测正确', r.usedChars === r.messages.reduce((n: number, m: any) => n + String(m.content || '').length, 0));
  ok('estimatedTokens 按 charsPerToken 向上取整',
    r.estimatedTokens === Math.ceil(r.usedChars / BUDGET.charsPerToken));
}

// ============================================================
console.log('\n[2] ★ 配对不变量：tool_call_id 不能落单');
// ============================================================
{
  const messages: Array<Record<string, any>> = [
    { role: 'system', content: '你是星澜' },
    ...toolRound(1, 600),
    ...toolRound(2, 600),
    { role: 'user', content: '最近怎么样' },
    { role: 'assistant', content: '挺好的' },
  ];
  const r = b.guardBudget(messages, { budget: BUDGET, allowedChars: 1200, keepRecentTurns: 1 });
  const assistantIds = new Set<string>();
  const toolIds = new Set<string>();
  for (const m of r.messages) {
    if (Array.isArray(m.tool_calls)) for (const c of m.tool_calls) assistantIds.add(c.id);
    if (m.role === 'tool') toolIds.add(m.tool_call_id);
  }
  ok('★ 每个 assistant.tool_calls 都有对应 tool 消息',
    [...assistantIds].every((id) => toolIds.has(id)),
    `assistant=${[...assistantIds]} tool=${[...toolIds]}`);
  ok('★ 没有孤立的 tool 消息',
    [...toolIds].every((id) => assistantIds.has(id)));
  ok('system 恒在首位', r.messages[0]?.role === 'system' && r.messages[0]?.content === '你是星澜');
}

// ============================================================
console.log('\n[3] 裁剪顺序：先最旧 tool 结果（占位而非删除）');
// ============================================================
{
  const messages: Array<Record<string, any>> = [
    { role: 'system', content: 'S' },
    ...toolRound(1, 300),
    ...toolRound(2, 300),
    { role: 'user', content: '最近怎么样' },
    { role: 'assistant', content: '好的' },
  ];
  // 总长约 608c：900 放得下，420 才需要裁最旧那条 tool 结果
  const r = b.guardBudget(messages, { budget: BUDGET, allowedChars: 420, keepRecentTurns: 1 });
  const oldTool = r.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'c1');
  ok('★ 最旧 tool 结果被替换为占位符（未删除）',
    oldTool && oldTool.content === b.TOOL_RESULT_PLACEHOLDER,
    JSON.stringify(oldTool));
  ok('占位符比原文短', b.TOOL_RESULT_PLACEHOLDER.length < 300);
  ok('较新的 tool 结果保留原文',
    r.messages.find((m: any) => m.tool_call_id === 'c2')?.content === 'R'.repeat(300));
  ok('truncated 计数包含占位替换', r.truncated >= 1);
  ok('最近一轮原文不变',
    r.messages.some((m: any) => m.content === '最近怎么样') &&
    r.messages.some((m: any) => m.content === '好的'));
}

// ============================================================
console.log('\n[4] 再裁整组工具调用对');
// ============================================================
{
  // arguments 各 600c：即使 tool 结果被占位符替换，光两份 arguments 就 1200c，
  // 420c 的额度救不回来 → 必须走到「删整组」这一步
  const messages: Array<Record<string, any>> = [
    { role: 'system', content: 'S' },
    ...toolRound(1, 900, 600),
    ...toolRound(2, 900, 600),
    { role: 'user', content: '问题' },
    { role: 'assistant', content: '回答' },
  ];
  const r = b.guardBudget(messages, { budget: BUDGET, allowedChars: 420, keepRecentTurns: 1 });
  ok('★ 占位符救不回来时整组删工具调用对', !r.messages.some((m: any) => m.tool_call_id === 'c1'));
  ok('删掉 assistant 侧调用（不留孤儿）',
    !r.messages.some((m: any) => Array.isArray(m.tool_calls) && m.tool_calls.some((c: any) => c.id === 'c1')));
  ok('最近一轮还在', r.messages.some((m: any) => m.content === '问题'));
  const ids = new Set(r.messages.flatMap((m: any) => Array.isArray(m.tool_calls) ? m.tool_calls.map((c: any) => c.id) : []));
  const tids = new Set(r.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.tool_call_id));
  ok('★ 删组后配对仍完整', [...ids].every((id) => tids.has(id)) && [...tids].every((id) => ids.has(id)));
}

// ============================================================
console.log('\n[5] 最后裁更早原文轮；system 与近 K 轮绝不动');
// ============================================================
{
  const messages: Array<Record<string, any>> = [
    { role: 'system', content: 'SYSTEM-NEVER-TOUCH' },
    { role: 'user', content: '很早的问题' },
    { role: 'assistant', content: '很早的回答' },
    { role: 'user', content: '稍早的问题' },
    { role: 'assistant', content: '稍早的回答' },
    { role: 'user', content: '最近的问题' },
    { role: 'assistant', content: '最近的回答' },
  ];
  const r = b.guardBudget(messages, { budget: BUDGET, allowedChars: 40, keepRecentTurns: 1 });
  ok('system 原文不变', r.messages[0]?.content === 'SYSTEM-NEVER-TOUCH');
  ok('近 1 轮原文保留',
    r.messages.some((m: any) => m.content === '最近的问题') &&
    r.messages.some((m: any) => m.content === '最近的回答'));
  ok('更早轮被裁掉', !r.messages.some((m: any) => m.content === '很早的问题'));
  ok('overBudget 诚实标记（近轮也放不下时）', typeof r.overBudget === 'boolean');
  ok('keepRecentTurns=0 时允许裁掉全部对话',
    b.guardBudget(messages, { budget: BUDGET, allowedChars: 0, keepRecentTurns: 0 }).truncated > 0);
}

// ============================================================
console.log('\n[6] 诚实性与纯函数纪律');
// ============================================================
{
  const messages: Array<Record<string, any>> = [
    { role: 'system', content: 'S' },
    { role: 'user', content: 'X'.repeat(500) },
    { role: 'assistant', content: 'Y'.repeat(500) },
  ];
  const snapshot = JSON.stringify(messages);
  const r = b.guardBudget(messages, { budget: BUDGET, allowedChars: 100, keepRecentTurns: 1 });
  ok('★ 入参完全不变（纯函数）', JSON.stringify(messages) === snapshot);
  ok('裁到放不下时 overBudget=true', r.overBudget === true);
  ok('usedChars 与返回消息实测一致',
    r.usedChars === r.messages.reduce((n: number, m: any) => n + String(m.content || '').length, 0));

  const code = strip(budgetSrc);
  ok('★ 守卫零网络调用', !/fetch\s*\(|https?\.request/.test(code));
  ok('★ 守卫零数据库依赖', !/from\s+['"][^'"]*db(\.js)?['"]/.test(budgetSrc));
  ok('allocate 与 guardBudget 两个 API 并存（架构增补 A9）',
    /export function allocate\b/.test(code) && /export function guardBudget\b/.test(code));
  ok('非法输入不抛', (() => {
    try {
      b.guardBudget(null as any, { budget: BUDGET, allowedChars: NaN });
      b.guardBudget([], { budget: BUDGET, allowedChars: -1 });
      return true;
    } catch { return false; }
  })());
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
