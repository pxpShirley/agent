/**
 * 回归探针：P3 Skills 包化底座（2026-12-11）
 *
 * 验证点：
 *   1) 类型纪律：Skill 没有 tools 字段（架构增补 D7——不引入第二份工具清单）
 *   2) 单一真相源：清单/目录/匹配/展开全部从一处派生，且 instructions 引用的工具真实存在
 *   3) 匹配判据：确定性、可复核、不靠模糊子串制造假阳性；同组加权、跨组累加、排序稳定
 *   4) 按需展开：system 只放 name+description，命中才展开 instructions；展开数有上限
 *   5) 不退化：纯函数零 import、无副作用、无网络/数据库调用
 *
 * 零成本：不调任何真实 API，静态 import 纯模块即可。
 * 运行：npx tsx scripts/skills-probe.ts   （已串入 `npm test`）
 */
import fs from 'fs';
import path from 'path';

const reg = await import('../server/skills/registry.js');
const typesSrc = fs.readFileSync(path.join(process.cwd(), 'server/skills/types.ts'), 'utf-8');
const regSrc = fs.readFileSync(path.join(process.cwd(), 'server/skills/registry.ts'), 'utf-8');
const toolsSrc = fs.readFileSync(path.join(process.cwd(), 'server/tools/registry.ts'), 'utf-8');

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
console.log('\n[1] 类型纪律：Skill 不持有工具清单（D7）');
// ============================================================
{
  const typesCode = strip(typesSrc);
  ok('★ Skill 接口无 tools 字段', !/\btools\s*[?]?\s*:/.test(typesCode));
  ok('类型文件注释写明 D7 来源', /D7/.test(typesSrc));
  ok('Skill 有 name / description / triggers / instructions 四要素',
    /\bname\s*:/.test(typesCode) && /\bdescription\s*:/.test(typesCode) &&
    /\btriggers\s*:/.test(typesCode) && /\binstructions\s*:/.test(typesCode));
  ok('类型层零 import（不拖数据库初始化）', !/^\s*import\s/m.test(typesCode));
}

// ============================================================
console.log('\n[2] 单一真相源：清单派生与工具名真实性');
// ============================================================
{
  const skills = reg.listSkills();
  ok('清单非空且 name 唯一', skills.length >= 4 && new Set(skills.map((s) => s.name)).size === skills.length);
  ok('每个 Skill 都有 description / triggers / instructions',
    skills.every((s) => s.description && s.triggers.length && s.instructions));
  const catalog = reg.skillCatalog();
  ok('★ 目录只由 listSkills 派生（name + description）',
    catalog.split('\n').length === skills.length &&
    skills.every((s) => catalog.includes(`- ${s.name}：${s.description}`)));
  ok('目录不含 instructions 全文（省 token）',
    !catalog.includes(skills[0].instructions.slice(0, 20)));

  // instructions 里提到的工具名必须真实存在——防止「照着不存在的工具行动」
  const realTools = new Set(
    [...toolsSrc.matchAll(/\bname:\s*'([a-z_]+)'/g)].map((m) => m[1])
  );
  const toolMentions = new Set<string>();
  for (const s of skills) {
    for (const m of s.instructions.matchAll(/\b([a-z][a-z_]{3,})\s*\(/g)) toolMentions.add(m[1]);
  }
  const fabricated = [...toolMentions].filter((n) => !realTools.has(n));
  ok('★ instructions 引用的工具名都在 registry 中真实存在',
    fabricated.length === 0, `虚构工具=${fabricated.join(',')}`);
}

// ============================================================
console.log('\n[3] 匹配判据：确定性、可复核、无假阳性');
// ============================================================
{
  const trip = reg.matchSkills('帮我规划国庆去北京的行程');
  ok('行程规划被命中', trip.some((m) => m.skill.name === 'trip-planning'), JSON.stringify(trip.map((m) => m.skill.name)));
  ok('返回命中的原词供人工复核', trip.find((m) => m.skill.name === 'trip-planning')?.hits.includes('行程'));
  ok('不相关提问不命中行程包', !reg.matchSkills('今天天气怎么样').some((m) => m.skill.name === 'trip-planning'));

  const sleep = reg.matchSkills('我最近总是熬夜，想早点睡');
  ok('睡眠作息被命中', sleep.some((m) => m.skill.name === 'sleep-routine'));
  ok('同组多词命中只记一次组基础分并加权（1 + 0.5）',
    (sleep.find((m) => m.skill.name === 'sleep-routine')?.score ?? 0) === 1.5);

  const music = reg.matchSkills('来点音乐');
  ok('音乐陪伴被命中', music.some((m) => m.skill.name === 'music-companion'));
  ok('★ 不做模糊子串：「音量没问题」不命中音乐包',
    !reg.matchSkills('音量没问题，谢谢').some((m) => m.skill.name === 'music-companion'));

  // 平台新技能落地：只接有真实工具支撑的两个包，不虚构 UI 生成 / 3D 生成能力
  const mem = reg.matchSkills('记住我喜欢喝茶的偏好');
  ok('记忆整理包被命中', mem.some((m) => m.skill.name === 'memory-care'));
  ok('★ 记忆包 instructions 只引用真实工具 save_memory / recall_memory',
    /save_memory/.test(reg.getSkillInstructions('memory-care')) &&
    /recall_memory/.test(reg.getSkillInstructions('memory-care')));
  const emo = reg.matchSkills('最近压力好大，有点崩溃');
  ok('情绪陪伴包被命中', emo.some((m) => m.skill.name === 'emotion-support'));
  ok('★ 情绪包不虚构危机干预能力（明确建议专业帮助）',
    /不能替代专业帮助/.test(reg.getSkillInstructions('emotion-support')));
  ok('★ 不虚构 UI/3D 生成 Skill（平台能力是开发期工具，非运行时能力）',
    !reg.listSkills().some((s) => /ui|3d|three|render/i.test(s.name)));

  ok('空输入不命中', reg.matchSkills('').length === 0 && reg.matchSkills('   ').length === 0);
  ok('★ 相同输入结果稳定（确定性，无随机无时间依赖）',
    JSON.stringify(reg.matchSkills('规划出行')) === JSON.stringify(reg.matchSkills('规划出行')));
  ok('排序按分数降序',
    (() => { const r = reg.matchSkills('行程 早睡 音乐'); return r.every((m, i) => i === 0 || r[i - 1].score >= m.score); })());
}

// ============================================================
console.log('\n[4] 按需展开与上限');
// ============================================================
{
  const catalogOnly = reg.buildSkillSection('今天吃了吗');
  ok('未命中时 system 段为空', catalogOnly.text === '' && catalogOnly.matched.length === 0);

  const hit = reg.buildSkillSection('我想早点睡，别熬夜了');
  ok('命中时展开 instructions', hit.text.includes('set_reminder') && hit.text.includes('技能 1'));
  ok('只在命中时展开：未命中 Skill 的做法不出现', !hit.text.includes('web_lookup'));
  ok('matched 记录每条的 expanded 状态', hit.matched.every((m) => typeof m.expanded === 'boolean'));

  // 一句话跨多域：默认只展开 2 个，避免上下文被做法撑爆
  const many = reg.buildSkillSection('行程 早睡 音乐 整理产物');
  ok('★ 跨多域时展开数有上限（默认 2）',
    (many.text.match(/\[技能 /g) ?? []).length === 2);
  const zero = reg.buildSkillSection('行程 早睡 音乐', 0);
  ok('max=0 时只记命中不展开', zero.text === '' && zero.matched.length > 0 && zero.matched.every((m) => !m.expanded));
  ok('未知 Skill 取 instructions 返回空串不抛', reg.getSkillInstructions('no-such-skill') === '');
}

// ============================================================
console.log('\n[5] 纪律红线');
// ============================================================
{
  const code = strip(regSrc);
  ok('★ 注册表零网络调用（无 fetch / http）', !/fetch\s*\(|https?\.request/.test(code));
  ok('★ 注册表零数据库依赖（无 import db）', !/from\s+['"][^'"]*db(\.js)?['"]/.test(regSrc));
  ok('注册表只有一个清单常量 SKILLS', (code.match(/const\s+SKILLS\s*:/g) ?? []).length === 1);
  ok('目录/匹配/展开都从 SKILLS 派生',
    /SKILLS\.map/.test(code) && /for\s*\(const\s+skill\s+of\s+SKILLS\)/.test(code) && /SKILLS\.find/.test(code));
}

// ============================================================
console.log('\n[6] 装配器接线：命中才展开、实测计入预算');
// ============================================================
{
  // 必须在 import 数据层前设临时库（装配器会读 session_summaries）
  // 本探针此时已 import 纯 registry，动态 import 装配器即可
  const os = await import('os');
  const tmpDb = path.join(os.tmpdir(), `skills-probe-${Date.now()}.db`);
  process.env.CHAT_DB_PATH = tmpDb;
  const { assembleContext } = await import('../server/context/assemble.js');
  const { buildSystemPrompt, buildMemoryContext } = await import('../server/agent.js');
  const db = await import('../server/db.js');

  const TOOLS = [{ name: 'set_reminder', description: '提醒', parameters: { type: 'object', properties: {} } }];
  const plain = assembleContext({
    owner: 'skill-probe', sessionId: 'skill-sid-1', message: '今天吃了吗',
    toolDefs: TOOLS, model: 'deepseek-chat',
  });
  const memory = buildMemoryContext('skill-probe', '今天吃了吗');
  ok('★ 未命中时 system 与无 Skill 版本字节级一致（P1 不退化）',
    plain.system === buildSystemPrompt(memory, ['set_reminder']));
  ok('未命中时 stats.skills 为空', plain.stats.skills.length === 0);

  const hit = assembleContext({
    owner: 'skill-probe', sessionId: 'skill-sid-2', message: '我最近总熬夜，想早点睡',
    toolDefs: TOOLS, model: 'deepseek-chat',
  });
  ok('★ 命中时做法注入 system', hit.system.includes('[技能 1 · sleep-routine]'));
  ok('stats.skills 记录命中与原词（可复核）',
    hit.stats.skills.some((s) => s.name === 'sleep-routine' && s.hits.includes('熬夜')));
  ok('★ 做法字符计入 systemChars 实测预算', hit.stats.systemChars === hit.system.length &&
    hit.stats.systemChars > plain.stats.systemChars);
  ok('预算守恒：命中 Skill 后历史额度不增',
    hit.allocation.historyChars <= plain.allocation.historyChars);

  const overridden = assembleContext({
    owner: 'skill-probe', sessionId: 'skill-sid-3', message: '想早点睡',
    toolDefs: TOOLS, model: 'deepseek-chat', systemOverride: '你是晨报生成器',
  });
  ok('★ systemOverride（调度器）不注入 Skill 做法',
    overridden.system === '你是晨报生成器' && overridden.stats.skills.length === 0);

  // 红线：Skill 命中信息只作只读观测，不得把 trace 文本回灌成指令
  const asmSrc = strip(fs.readFileSync(path.join(process.cwd(), 'server/context/assemble.ts'), 'utf-8'));
  ok('装配器不修改 Skill 注册表（只读消费）', !/SKILLS\.push|SKILLS\s*=/.test(asmSrc));

  try {
    db.default.close();
    fs.rmSync(tmpDb, { force: true });
    fs.rmSync(`${tmpDb}-wal`, { force: true });
    fs.rmSync(`${tmpDb}-shm`, { force: true });
  } catch { /* ignore */ }
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
