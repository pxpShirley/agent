/**
 * Skill 注册表 · P3（2026-12-11）
 *
 * 全项目**唯一**一份 Skill 清单：能力清单、触发判定、做法展开都从这里派生。
 * 与 `server/tools/registry.ts` 的关系：
 *   · tools/registry 决定「有哪些能力可调、能不能调」（enabled(ctx) 唯一真相源）；
 *   · skills/registry 决定「某类任务的做法是什么、何时展开」。
 * 两者不互相持有清单——Skill 里没有 tools 字段（见 types.ts 的 D7 说明）。
 *
 * 纯函数、零 import（连 types 都用 type-only）：探针与引擎共用同一份判据。
 */
import type { Skill, SkillMatch } from './types.js';

/**
 * 首批能力包。
 *
 * 纪律：instructions 里提到的工具名必须真实存在于 tools/registry.ts，
 * 否则模型会照着一份「其实没有的工具」行动——这正是当年能力清单漂移的根因。
 * 现有 12 个工具：recall_memory/save_memory/checkin_mood/set_reminder/
 * check_reminder_step/get_schedule/ask_user/web_lookup/open_artifact/
 * create_artifact/update_artifact/play_music/control_music。
 */
const SKILLS: Skill[] = [
  {
    name: 'sleep-routine',
    description: '用户聊作息、早睡早起、失眠、想调整睡眠时，给出可执行的作息做法',
    triggers: [
      // ⚠️ 只放「明确指向要调整睡眠」的词；泛词（如「困」「休息」）会误触发，
      //    跟「松一点被当成 1 点」同源——启发式词表宁可窄，不可宽。
      { keywords: ['早睡', '早点睡', '想早睡', '熬夜', '失眠', '睡不好', '睡不着', '作息', '睡眠', '几点睡', '起床', '赖床', '午睡'] },
    ],
    instructions: [
      '先共情，再给一个**今晚就能做**的最小一步（例如固定上床时间、睡前 30 分钟放手机）。',
      '用户说了具体时间就直接用 set_reminder 落一个提醒；没说时间就给「今晚 22:30 / 明早 7:00」两个具体选项让用户挑，不要空泛反问。',
      '用户此前透露过作息偏好时用 recall_memory 取回，别问第二遍。',
      '连续几天抱怨睡不好时，建议记录情绪（checkin_mood）用于回看，但不要给医疗建议。',
    ].join('\n'),
  },
  {
    name: 'trip-planning',
    description: '用户要规划出行、行程、路线、景点安排时，给出带真实资料的行程做法',
    triggers: [
      { keywords: ['旅行', '出游', '行程', '路线', '攻略', '景点', '去哪玩', '出游', '出差', '自驾', '高铁', '机票', '酒店'] },
    ],
    instructions: [
      '涉及外部实时信息（天气 / 营业时间 / 票价 / 节假日安排）必须先 web_lookup 取真实资料，不要凭记忆编。',
      '查不到就如实说，并给出可自行核对的方向，不要编造具体数字。',
      '行程成型后用 create_artifact 存成产物，标题带目的地与日期；同名会自动覆盖更新，不必先声明再创建。',
      '需要按时出发/订票的，用 set_reminder 落提醒，时间用具体时刻而不是「到时候」。',
    ].join('\n'),
  },
  {
    name: 'artifact-tidy',
    description: '用户要整理、归档、回看或重命名已有产物（行程、清单、草稿）时的做法',
    triggers: [
      { keywords: ['整理产物', '归档', '我的产物', '所有产物', '之前的产物', '重命名', '改个名', '产物列表', '那份行程', '那个清单'] },
    ],
    instructions: [
      '「打开 / 看一下《某产物》」是查看动作：直接展示内容，不要重新 create_artifact。',
      '需要改内容时用 update_artifact（版本历史会自动保留），不要用同名新建来「曲线修改」。',
      '产物不存在就如实说没有，不要凭对话记忆复述内容——复述会编造。',
    ].join('\n'),
  },
  {
    name: 'memory-care',
    description: '用户说「记住」「别忘了」、透露偏好习惯，或想回看之前聊过的事时的做法',
    triggers: [
      { keywords: ['记住', '记着', '别忘了', '别忘', '提醒我记', '我之前说过', '上次聊', '你还记得', '我有个习惯', '我喜欢', '我讨厌'] },
    ],
    instructions: [
      '用户透露偏好 / 习惯 / 计划 / 明确说「记住」时，先调 save_memory 存下再回应——不要等下次再存。',
      '用户叙述一段经历（「上次」「那次」「今天发生…」）用 kind:experience 存，key 写话题；表达愿望用 kind:plan、key 以「理想状态」开头。',
      '用户问「我之前说过什么」时调 recall_memory 取真实记录，凭对话记忆复述会编造。',
      '已经注入的记忆不要再调 recall_memory 确认；查不到就直接说没记过，不要假装记得。',
    ].join('\n'),
  },
  {
    name: 'emotion-support',
    description: '用户倾诉、低落、焦虑、疲惫时，先接住情绪再给具体做法',
    triggers: [
      { keywords: ['好累', '很累', '心累', '烦', '焦虑', '难过', '不开心', '压力大', '崩溃', '撑不住', '委屈', 'emo'] },
    ],
    instructions: [
      '先共情再给方案；一句「听起来确实不容易」比立刻列清单更得体。',
      '情绪强烈时调 checkin_mood 记录，便于之后回看情绪曲线，但不要向用户汇报「我记了一条情绪」。',
      '用户没明确要求就不要马上推音乐或待办——倾诉时被塞任务会让人更累。',
      '涉及自我伤害、严重心理危机时，如实说明星澜不能替代专业帮助，建议联系身边人或专业机构，不要假装能处理。',
    ].join('\n'),
  },
  {
    name: 'music-companion',
    description: '用户要点歌、放背景音乐、控制播放时，给出音乐能力的做法',
    triggers: [
      // ⚠️ 不放「音量」「播放」这类泛词：「音量没问题，谢谢」会被误判成要点歌。
      //    只放明确指向音乐动作的词组，宁可漏触发也不乱触发。
      { keywords: ['放歌', '点歌', '听歌', '背景音乐', '来点音乐', '放点音乐', '下一首', '切歌', '暂停音乐', '音乐暂停'] },
    ],
    instructions: [
      '播放 / 暂停 / 切歌 / 音量走 play_music 与 control_music，动作会经 SSE 下发到播放器。',
      '曲库为空或没配置音乐目录时如实说，不要假装已经播放。',
      '用户在倾诉或专注时，先看情绪再决定要不要主动提议音乐，不要每次都以音乐收尾。',
    ].join('\n'),
  },
];

/** 唯一清单出口：只读副本，调用方改不动注册表本体 */
export function listSkills(): ReadonlyArray<Skill> {
  return SKILLS;
}

/**
 * system 里的技能清单：只要 name + description。
 * 与能力清单（activeToolDefs）一样，先给模型「有哪些、何时用」，命中才展开细节。
 */
export function skillCatalog(): string {
  return SKILLS.map((s) => `- ${s.name}：${s.description}`).join('\n');
}

/**
 * 按用户原话匹配 Skill。纯确定性、可复核。
 *
 * 判据纪律（与 F2/护栏同源的原则一致）：
 *  · 只做「整词包含」，不做模糊子串——避免「音乐」命中「音量没问题」这类假阳性；
 *  · 同组命中多个词只算一次并给加权分，不同组命中累加；
 *  · 返回 hits 原文，人工可直接核对启发式抓得对不对；
 *  · 分数小于 1 的组不进结果，避免噪音 Skill 挤占上下文。
 */
export function matchSkills(query: string): SkillMatch[] {
  const text = String(query || '').trim();
  if (!text) return [];
  const out: SkillMatch[] = [];
  for (const skill of SKILLS) {
    let score = 0;
    const hits: string[] = [];
    for (const trigger of skill.triggers) {
      const groupHits = trigger.keywords.filter((k) => text.includes(k));
      if (!groupHits.length) continue;
      hits.push(...groupHits);
      // 同组命中多个词：给一点加权（说明更明确），但只算一个 trigger 的基础分
      score += (trigger.weight ?? 1) + Math.min(2, groupHits.length - 1) * 0.5;
    }
    if (score > 0) out.push({ skill, score, hits: Array.from(new Set(hits)) });
  }
  return out.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
}

/** 取单个 Skill 的详细做法；找不到返回空串（不抛，装配器可安全调用） */
export function getSkillInstructions(name: string): string {
  return SKILLS.find((s) => s.name === name)?.instructions ?? '';
}

/**
 * 命中后拼成 system 的一段。
 * 一次最多展开 max 个——避免用户一句话跨多域时把四个做法全塞进上下文。
 * 段落标题固定，装配器据此实测字符数扣预算。
 */
export function buildSkillSection(query: string, max = 2): {
  text: string;
  matched: Array<{ name: string; score: number; hits: string[]; expanded: boolean }>;
} {
  const matches = matchSkills(query);
  const expanded = matches.slice(0, Math.max(0, max));
  const text = expanded
    .map((m, i) => `[技能 ${i + 1} · ${m.skill.name}]\n${m.skill.instructions}`)
    .join('\n\n');
  return {
    text,
    matched: matches.map((m) => ({
      name: m.skill.name,
      score: m.score,
      hits: m.hits,
      expanded: expanded.includes(m),
    })),
  };
}
