/**
 * 回归探针：AI 范式升级 · token usage 采集闭环（2026-12-11）
 *
 * 背景（架构增补 D3/A7）：预算器用 charsPerToken=1.5 估算，但从未采过真实 usage——
 * 那等于把「6000 字符」换成「1.5」这个新魔法数。本轮先做**采集**：
 * stream_options.include_usage → 解析末帧 usage → 落 agent_runs。
 *
 * 验证点：
 *   1) ★ 末帧 choices:[] 无 delta 也能抽到 usage（最常见的采集失败原因）
 *   2) 字段命名兼容：prompt_tokens / promptTokens 两种写法
 *   3) 诚实性：缺任一值 / 全 0 / 负数一律 null，绝不用估算值补
 *   4) 数据层往返：addAgentRun 写入实测值，未采到时为 null
 *   5) 主循环接线：请求带 include_usage、usage 累加、只在全采到时落库
 *
 * 零成本：extractUsage 是纯函数，静态 import 即可；数据层用临时库。
 * 运行：npx tsx scripts/token-usage-probe.ts   （已串入 `npm test`）
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpDb = path.join(os.tmpdir(), `token-usage-probe-${Date.now()}.db`);
process.env.CHAT_DB_PATH = tmpDb;

const { extractUsage } = await import('../server/llm/bailian.js');
const src = fs.readFileSync(path.join(process.cwd(), 'server/llm/bailian.ts'), 'utf-8');
const opsSrc = fs.readFileSync(path.join(process.cwd(), 'server/db/ops.ts'), 'utf-8');
const coreSrc = fs.readFileSync(path.join(process.cwd(), 'server/db/core.ts'), 'utf-8');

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

// ============================================================
console.log('\n[1] ★ 末帧无 delta 的 usage 解析');
// ============================================================
{
  const lastFrame = { choices: [], usage: { prompt_tokens: 1234, completion_tokens: 567 } };
  const u = extractUsage(lastFrame);
  ok('★ choices:[] 无 delta 也能抽到（必须早于 delta 判断）',
    u?.promptTokens === 1234 && u?.completionTokens === 567, JSON.stringify(u));

  const camel = { choices: [], usage: { promptTokens: 100, completionTokens: 20 } };
  ok('字段命名兼容 camelCase（部分代理）',
    extractUsage(camel)?.promptTokens === 100 && extractUsage(camel)?.completionTokens === 20);
  ok('带 delta 的普通帧也能抽到',
    extractUsage({ choices: [{ delta: { content: 'hi' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } }) !== null);
}

// ============================================================
console.log('\n[2] 诚实性：缺数据绝不伪造');
// ============================================================
{
  ok('无 usage 字段 → null', extractUsage({ choices: [] }) === null);
  ok('缺 completion → null（半个成本没意义）',
    extractUsage({ usage: { prompt_tokens: 100 } }) === null);
  ok('缺 prompt → null', extractUsage({ usage: { completion_tokens: 5 } }) === null);
  ok('双 0 → null（供应商没真返回）',
    extractUsage({ usage: { prompt_tokens: 0, completion_tokens: 0 } }) === null);
  ok('负数 → null', extractUsage({ usage: { prompt_tokens: -1, completion_tokens: 5 } }) === null);
  ok('非数字 → null', extractUsage({ usage: { prompt_tokens: 'x', completion_tokens: 5 } }) === null);
  ok('null 输入不抛', extractUsage(null) === null && extractUsage(undefined) === null);
  ok('合法 0 completion 保留（模型可能真的没输出）',
    extractUsage({ usage: { prompt_tokens: 88, completion_tokens: 0 } })?.promptTokens === 88);
}

// ============================================================
console.log('\n[3] 数据层往返');
// ============================================================
{
  const db = await import('../server/db.js');
  const rec = db.addAgentRun({
    id: 'usage-run-1', session_id: 's', prompt: 'p', intent: 'other',
    source: 'user', prompt_tokens: 1234, completion_tokens: 567,
  });
  ok('addAgentRun 写入 prompt_tokens', rec.prompt_tokens === 1234);
  ok('addAgentRun 写入 completion_tokens', rec.completion_tokens === 567);
  const fetched = db.getAgentRunById('usage-run-1');
  ok('getAgentRunById 读回实测值',
    fetched?.prompt_tokens === 1234 && fetched?.completion_tokens === 567);
  const noUsage = db.addAgentRun({ id: 'usage-run-2', session_id: 's' });
  ok('★ 未采到时落 null 而非估算值（不被冒充）',
    noUsage.prompt_tokens === null && noUsage.completion_tokens === null);
  ok('DDL 有迁移逻辑（旧库兼容）', /ensureColumn\('agent_runs', 'prompt_tokens'/.test(coreSrc));
  ok('ops 类型声明了实测字段', /prompt_tokens:\s*number\s*\|\s*null/.test(opsSrc));
}

// ============================================================
console.log('\n[4] 主循环接线');
// ============================================================
{
  const code = strip(src);
  ok('★ 请求带 stream_options.include_usage', /stream_options\s*:\s*\{\s*include_usage\s*:\s*true\s*\}/.test(code));
  ok('★ usage 解析早于 delta 判断（顺序断言）',
    code.indexOf('extractUsage(json)') < code.indexOf('json?.choices?.[0]?.delta'));
  ok('usage 在 end 帧传出', /kind:\s*'end'[^\n]*usage/.test(code));
  ok('usage 在 end 帧传出（无 tool 分支）', /kind:\s*'end',\s*toolCalls:\s*\[\],\s*usage/.test(code));
  ok('★ 累加而非覆盖（多 iteration 成本核算）', /usagePrompt\s*\+=\s*chunk\.usage\.promptTokens/.test(code));
  ok('★ 缺失标记使整轮留 null', /usageMissing\s*=\s*true/.test(code));
  ok('落库条件：全采到且调用数>0',
    /!usageMissing\s*&&\s*usageCalls\s*>\s*0\s*\?\s*usagePrompt\s*:\s*null/.test(code));
  ok('实测 usage 只进只读 trace，不进 prompt',
    /token usage · 实测/.test(src) && !/token usage[^\n]*messages\.push/.test(code));
  ok('Skill 命中进 trace', /skills=\$\{assembled\.stats\.skills/.test(src));
}

try {
  const db = await import('../server/db.js');
  db.default.close();
  fs.rmSync(tmpDb, { force: true });
  fs.rmSync(`${tmpDb}-wal`, { force: true });
  fs.rmSync(`${tmpDb}-shm`, { force: true });
} catch { /* ignore */ }

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
