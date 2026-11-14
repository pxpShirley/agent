/**
 * 回归探针：P2 滚动摘要（2026-11-14）
 *
 * 背景：P1 把上下文收成预算装配，但 buildHistory 一旦 break，更早的消息
 * 连「被丢下」都没记录、直接蒸发 —— 长会话里用户第 3 轮说过的约定，到第 40
 * 轮就再也接不住。P2 把这些 dropped 消息压成一段摘要，作为 system 固定段注入。
 *
 * 关键取舍（与设计文档 §3.2 不同，以实现为准）：**不调模型生成摘要**。
 * 摘要会长期留在上下文里，模型一旦编造就污染之后每一轮。改为确定性原文摘录。
 * 所以本探针最重要的一组断言是「摘要里没有一个字不是用户/模型说过的」。
 *
 * 验证点：
 *   1) splitSentences / factScore：切句保留标点、寒暄与空泛反问 0 分、事实句加权
 *   2) extractFacts：按分数取、按原序输出、去重、cap 约束、整句跳过不截断、绝不编造
 *   3) 数据层：单条覆盖、幂等、删除、读失败兜底
 *   4) buildHistory：dropped 是全量更早消息，与 history 不重叠且覆盖全部有效消息
 *   5) compactOldTurns：异步、in-flight 去重、幂等键、无事实句不写、异常静默
 *   6) assembleContext：摘要计入固定段实测、预算守恒、不伪造对话轮、systemOverride 不注入
 *   7) 红线：摘要不调模型、不碰 trace；装配器不写库；主循环 void 不阻塞
 *   8) 不退化：P1 预算不变量、无摘要时 system 与旧版一致
 *
 * 零成本：不调任何真实 API；临时库，跑完即删。
 * 运行：npx tsx scripts/context-summary-probe.ts   （已串入 `npm test`）
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = path.join(os.tmpdir(), `context-summary-probe-${Date.now()}.db`);
process.env.CHAT_DB_PATH = tmp;

// ⚠️ 必须在 import 数据层之前设 CHAT_DB_PATH（静态不 import 任何 server 模块）
const s = await import('../server/context/summarize.js');
const { buildHistory, assembleContext, toOpenAiTools } = await import('../server/context/assemble.js');
const b = await import('../server/context/budget.js');
const db = await import('../server/db.js');
const { buildSystemPrompt, buildMemoryContext } = await import('../server/agent.js');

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

const SRC_SUMMARIZE = fs.readFileSync(
  path.join(process.cwd(), 'server/context/summarize.ts'),
  'utf-8'
);
const SRC_ASSEMBLE = fs.readFileSync(
  path.join(process.cwd(), 'server/context/assemble.ts'),
  'utf-8'
);
const SRC_BAILIAN = fs.readFileSync(
  path.join(process.cwd(), 'server/llm/bailian.ts'),
  'utf-8'
);

// ============================================================
console.log('\n[1] 切句与事实句打分（确定性）');
// ============================================================
{
  const parts = s.splitSentences('我想今晚 22:30 读书。已设好提醒！明早再跑步？');
  ok('按句末标点切分且保留标点', parts.length === 3 && parts[0].endsWith('。') && parts[1].endsWith('！'));
  ok('空文本 → 空数组', s.splitSentences('').length === 0);
  ok('寒暄 0 分', s.factScore('好的。') === 0 && s.factScore('谢谢！') === 0);
  ok('空泛反问 0 分（护栏同款词面）', s.factScore('提醒什么事？') === 0);
  ok('无具体信息的反问 0 分', s.factScore('什么时候？') === 0);
  ok('带具体时间的反问仍算事实', s.factScore('今晚 22:30 可以吗？') > 0);
  ok('用户愿望句加权', s.factScore('我想养成每天读书的习惯。') > 0);
  ok('结论/已办句加权', s.factScore('已经设好今晚 22:30 的提醒了。') > 0);
  ok('专名加权', s.factScore('帮我打开《周末行程》。') > 0);
  ok('语气词单独出现不构成事实（防跨句假阳性翻版）', s.factScore('节奏可以松一点。') === 0);
  ok('★「一点」不是时间：松一点 / 有一点 / 差一点 都不算事实（汉字数词+点 歧义）',
    s.factScore('节奏可以松一点。') === 0 &&
    s.factScore('感觉有一点累，想歇会儿。') === 0 &&
    s.factScore('差一点就赶上了。') === 0);
  ok('★ 但具体时刻仍算事实（收紧不能误伤）', s.factScore('今晚 9 点提醒我喝水。') > 0);
  ok('过短句 0 分', s.factScore('嗯') === 0);
  ok('超长句 0 分（防止整段倒进摘要）', s.factScore('我想' + '啊'.repeat(300)) === 0);
}

// ============================================================
console.log('\n[2] extractFacts：按分数取、按原序出、绝不编造');
// ============================================================
{
  ok('无事实句 → 空串（宁可没有摘要）',
    s.extractFacts(['好的。', '谢谢！', '嗯。'], 500) === '');
  ok('cap=0 → 空串', s.extractFacts(['我想今晚 22:30 读书。'], 0) === '');
  ok('非法 cap 不抛', s.extractFacts(['我想今晚 22:30 读书。'], NaN as any) === '');

  const input = [
    '节奏可以松一点。',                       // 0 分
    '我想养成每天读书的习惯。',               // 3 分
    '已经设好今晚 22:30 的提醒了。',           // 3+2+2 分
    '我想养成每天读书的习惯。',               // 重复
  ];
  const out = s.extractFacts(input, 500);
  const lines = out ? out.split('\n') : [];
  ok('0 分句被剔除', !out.includes('节奏可以松一点'));
  ok('重复句只留一条', lines.filter((x) => x === '我想养成每天读书的习惯。').length === 1);
  ok('输出按原文时序而非分数排序',
    lines[0] === '我想养成每天读书的习惯。' && lines[1] === '已经设好今晚 22:30 的提醒了。');
  ok('★ 输出的每一行都是输入中的原句（没有一个字是编的）',
    lines.every((l) => input.includes(l)));
  ok('输出受 cap 约束', out.length <= 500);

  const tight = s.extractFacts(input, 20);
  ok('★ cap 装不下时整句跳过，不截断改写', tight === '' || input.includes(tight));
  const longOnly = s.extractFacts(['我想养成每天读书的习惯。'], 8);
  ok('★ 单句超过 cap 时整句跳过、不产生半句', longOnly === '');

  const hi = s.extractFacts(
    ['我想今晚读书。', '已经设好今晚 22:30 的提醒了。'],
    16
  );
  ok('超长句被跳过时仍保留能装下的事实句', hi === '我想今晚读书。');
}

// ============================================================
console.log('\n[3] 数据层：单条覆盖 / 幂等');
// ============================================================
{
  ok('初始无摘要 → null', db.getSessionSummary('brand-new') === null);
  ok('写入摘要成功', db.upsertSessionSummary({
    session_id: 'brand-new', content: '我想今晚 22:30 读书。',
    up_to_message_id: 'm1', source_chars: 30, turns: 2,
  }));
  const r1 = db.getSessionSummary('brand-new');
  ok('读回内容与 up_to_message_id', r1?.content === '我想今晚 22:30 读书。' && r1?.up_to_message_id === 'm1');
  db.upsertSessionSummary({
    session_id: 'brand-new', content: '已设好明早 9:00 的提醒。',
    up_to_message_id: 'm2', source_chars: 40, turns: 3,
  });
  const count = (db.default.prepare('SELECT COUNT(*) AS n FROM session_summaries WHERE session_id = ?').get('brand-new') as any).n;
  ok('★ 幂等覆盖：同 session 恒只有一条，不追加', count === 1);
  ok('覆盖后读到最新内容', db.getSessionSummary('brand-new')?.content === '已设好明早 9:00 的提醒。');
  ok('空内容等价于没有摘要', db.upsertSessionSummary({
    session_id: 'empty-one', content: '', up_to_message_id: null, source_chars: 0, turns: 0,
  }) && db.getSessionSummary('empty-one') === null);
  ok('删除生效', db.deleteSessionSummary('brand-new') && db.getSessionSummary('brand-new') === null);
}

// ============================================================
console.log('\n[4] buildHistory：dropped 是全量更早消息');
// ============================================================
const SID = 'sum-probe-main';
const CUR = '现在帮我看一下';
let dropped: any[] = [];
{
  db.createSession({ id: SID, title: '摘要探针', model: 'deepseek-chat' });
  const allIds: string[] = [];
  for (let i = 1; i <= 10; i++) {
    const role = i % 2 ? 'user' : 'assistant';
    const content = `第${i}条：我想把《读书计划》安排在今晚 22:3${i % 10}，已经存好了。`;
    const m = db.createMessage({ id: `m${i}`, session_id: SID, role, content });
    allIds.push(m.id);
  }
  db.createMessage({ id: 'cur', session_id: SID, role: 'user', content: CUR });

  const full = buildHistory(SID, CUR, 100000, 100);
  ok('大预算：不裁剪、dropped 为空', !full.trimmed && full.dropped.length === 0 && full.history.length === 10);
  ok('大预算：当前消息不重复下发', !full.history.some((m) => m.content === CUR));

  const cut = buildHistory(SID, CUR, 45, 100);
  dropped = cut.dropped;
  ok('小预算：trimmed=true 且真的有 dropped', cut.trimmed && dropped.length > 0);
  ok('★ dropped 与 history 不重叠',
    dropped.every((d: any) => !cut.history.some((h) => h.content === d.content)));
  const union = new Set([...dropped.map((d: any) => d.id)]);
  ok('★ dropped.id 全部来自真实消息且有序',
    union.size === dropped.length &&
    dropped.every((d: any) => allIds.includes(d.id)) &&
    dropped.every((d: any, i: number) => i === 0 || allIds.indexOf(dropped[i - 1].id) < allIds.indexOf(d.id)));
  ok('★ dropped 与 history 合起来覆盖全部更早消息（含刚好没装下那条）',
    dropped.length + cut.history.length === 10);
  ok('未知 session 不抛错', buildHistory('no-such', CUR, 10, 1).dropped.length === 0);
  ok('P1 兼容：buildHistory 仍返回 history / trimmed',
    Array.isArray(full.history) && typeof full.trimmed === 'boolean');
}

// ============================================================
console.log('\n[5] compactOldTurns：异步、幂等、失败静默');
// ============================================================
const CAP = 240;
{
  const emptyP = s.compactOldTurns('no-drops', [], CAP);
  ok('空 dropped 返回 Promise', emptyP instanceof Promise);
  await emptyP;
  ok('空 dropped 不写库', db.getSessionSummary('no-drops') === null);
  await s.compactOldTurns('zero-cap', dropped, 0);
  ok('cap=0 不写库', db.getSessionSummary('zero-cap') === null);

  const p1 = s.compactOldTurns('inflight', dropped, CAP);
  const p2 = s.compactOldTurns('inflight', dropped, CAP);
  ok('★ 同 session in-flight 去重返回同一个 Promise', p1 === p2);
  await p1;
  const p3 = s.compactOldTurns('inflight', dropped, CAP);
  ok('in-flight 完成后去重表清空', p3 !== p1);
  await p3;

  await s.compactOldTurns(SID, dropped, CAP);
  const rec = db.getSessionSummary(SID);
  ok('★ 压缩后落库', !!rec?.content);
  ok('★ up_to_message_id = 被丢下的最后一条', rec?.up_to_message_id === dropped.at(-1).id);
  ok('摘要长度受 cap 约束', (rec?.content.length ?? 0) <= CAP);
  ok('source_chars / turns 为只读观测值', (rec?.source_chars ?? 0) > 0 && rec?.turns === dropped.length);

  const corpus = new Set(dropped.flatMap((d: any) => s.splitSentences(d.content)));
  ok('★ 摘要每一行都是 messages 原文分句（没有一个字是生成的）',
    (rec?.content ?? '').split('\n').every((l: string) => corpus.has(l)));
  ok('★ 摘要 = 全量重算结果（与旧摘要无关，不累积漂移）',
    rec?.content === s.buildSummary(dropped, CAP));

  // 把 updated_at 改成远古时间，再压同一批：若没跳过写库，它会被刷成 now()
  db.default.prepare("UPDATE session_summaries SET updated_at = '2000-01-01T00:00:00.000Z' WHERE session_id = ?").run(SID);
  await s.compactOldTurns(SID, dropped, CAP);
  ok('★ 幂等：裁剪点未后移时不重复写库',
    db.getSessionSummary(SID)?.updated_at === '2000-01-01T00:00:00.000Z');

  // 裁剪点右移（新增更早消息进入 dropped）→ 应重算并更新 up_to_message_id
  const shifted = [...dropped, { id: 'm-new', role: 'user', content: '我想明早 9:00 去跑步，已经决定好了。' }];
  await s.compactOldTurns(SID, shifted, CAP);
  ok('裁剪点右移后重算并更新 up_to_message_id',
    db.getSessionSummary(SID)?.up_to_message_id === 'm-new');

  // 全量重算：旧摘要里伪造的内容不会滚进新摘要
  const SID3 = 'sum-probe-rebuild';
  db.upsertSessionSummary({
    session_id: SID3, content: '这是我编的旧摘要。', up_to_message_id: 'ancient',
    source_chars: 10, turns: 1,
  });
  await s.compactOldTurns(SID3, dropped, CAP);
  ok('★ 伪造的旧摘要不会滚进新摘要',
    !db.getSessionSummary(SID3)?.content.includes('这是我编的') &&
    db.getSessionSummary(SID3)?.content === s.buildSummary(dropped, CAP));

  // 无事实句：宁可没有摘要
  const chit = [
    { id: 'c1', role: 'user', content: '好的，谢谢！' },
    { id: 'c2', role: 'assistant', content: '嗯嗯，没问题。' },
    { id: 'c3', role: 'user', content: '收到。' },
  ];
  await s.compactOldTurns('chit-only', chit, 500);
  ok('★ 只有寒暄时不写摘要（不拿寒暄凑数）', db.getSessionSummary('chit-only') === null);

  // 异常输入静默：getter 抛错也不能冒泡
  const evil = [{ id: 'x', role: 'user', get content() { throw new Error('boom'); } }] as any;
  let threw = false;
  try { await s.compactOldTurns('evil-session', evil, CAP); } catch { threw = true; }
  ok('★ 异常输入不抛（摘要是增强，绝不影响对话）', !threw && db.getSessionSummary('evil-session') === null);
}

// ============================================================
console.log('\n[6] assembleContext：摘要计入固定段、预算守恒');
// ============================================================
const TOOL_DEFS = [{ name: 'recall_memory', description: '回看长期记忆', parameters: { type: 'object', properties: {} } }];
{
  const fresh = assembleContext({
    owner: 'probe', sessionId: 'no-summary-session', message: CUR,
    toolDefs: TOOL_DEFS, model: 'deepseek-chat',
  });
  const memory = buildMemoryContext('probe', CUR);
  ok('★ 无摘要时 system 与 P1 完全一致（不退化）',
    fresh.system === buildSystemPrompt(memory, ['recall_memory']));
  ok('无摘要时 stats.summaryChars=0 且 summary 为空', fresh.stats.summaryChars === 0 && fresh.summary === '');
  ok('P1 不变量：stats.systemChars === system.length', fresh.stats.systemChars === fresh.system.length);

  const withSum = assembleContext({
    owner: 'probe', sessionId: SID, message: CUR,
    toolDefs: TOOL_DEFS, model: 'deepseek-chat',
  });
  const saved = db.getSessionSummary(SID)!;
  ok('★ 已有摘要被注入 system', withSum.system.includes(s.SUMMARY_HEADER) && withSum.system.includes(saved.content));
  ok('★ 摘要字符计入固定段实测', withSum.stats.systemChars === withSum.system.length &&
    withSum.stats.summaryChars === saved.content.length);
  ok('★ 摘要变重 → 历史预算不增（预算守恒）',
    withSum.allocation.historyChars <= fresh.allocation.historyChars);
  ok('★ 不伪造对话轮：history 里没有摘要段',
    withSum.history.every((m) => !m.content.includes(s.SUMMARY_HEADER)));
  ok('dropped / stats.droppedCount 同源', withSum.dropped.length === withSum.stats.droppedCount);
  ok('summaryBudgetChars 由本轮历史预算推导',
    withSum.stats.summaryBudgetChars === Math.floor(withSum.allocation.historyChars / 2));

  const a = withSum.allocation;
  ok('★ P1 硬约束仍成立：used + history + reserve <= effective',
    a.usedTokens + a.historyTokens + a.reserveOutputTokens <= a.effectiveTokens);
  ok('工具 schema 适配与下发同源（P1 纪律未破坏）',
    JSON.stringify(withSum.tools) === JSON.stringify(toOpenAiTools(TOOL_DEFS)));

  const overridden = assembleContext({
    owner: 'probe', sessionId: SID, message: CUR,
    toolDefs: TOOL_DEFS, model: 'deepseek-chat', systemOverride: '你是晨报生成器',
  });
  ok('★ systemOverride（调度器晨报）不注入摘要也不注入记忆',
    overridden.system === '你是晨报生成器' && overridden.summary === '' && overridden.memory === '');

  // 极小预算：固定段吃满也不能崩，摘要上限收敛到 0
  const tiny = assembleContext({
    owner: 'probe', sessionId: SID, message: CUR,
    toolDefs: TOOL_DEFS, model: 'mystery-7b',
    budget: b.createBudget('mystery-7b', { AGENT_CONTEXT_CAP: '1024' }),
  });
  ok('极小预算不抛错且摘要上限非负', tiny.stats.summaryBudgetChars >= 0 && Array.isArray(tiny.dropped));
}

// ============================================================
console.log('\n[7] 红线与纪律（源码断言）');
// ============================================================
{
  const strip = (x: string) => x.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const code = strip(SRC_SUMMARIZE);
  ok('★ 摘要模块不调模型（无 fetch / streamCompat / llm import）',
    !/fetch\s*\(|streamCompat|from\s+['"][^'"]*llm\//.test(code));
  ok('★ 摘要模块不碰 trace / SpanCollector',
    !/SpanCollector|server\/trace|agent_spans/.test(code));
  ok('★ 装配器只组装不写库（无 upsert / compact 调用）',
    !/upsertSessionSummary\s*\(|compactOldTurns\s*\(/.test(strip(SRC_ASSEMBLE)));
  ok('★ 主循环用 void 异步触发，不 await、不阻塞本轮',
    /void\s+compactOldTurns\s*\(/.test(strip(SRC_BAILIAN)) &&
    !/await\s+compactOldTurns\s*\(/.test(strip(SRC_BAILIAN)));
  ok('★ 主循环跳过 systemOverride 场景',
    /!systemOverride\s*&&\s*assembled\.dropped\.length/.test(strip(SRC_BAILIAN)));
  ok('★ 摘要段落标题单一真相源（装配器从 summarize.ts 引入）',
    /import\s*\{\s*SUMMARY_HEADER\s*\}\s*from\s*['"]\.\/summarize\.js['"]/.test(SRC_ASSEMBLE));
}

// ============================================================
console.log('\n[8] 清理');
// ============================================================
try {
  db.default.close();
  fs.rmSync(tmp, { force: true });
  fs.rmSync(`${tmp}-wal`, { force: true });
  fs.rmSync(`${tmp}-shm`, { force: true });
} catch { /* ignore */ }

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
