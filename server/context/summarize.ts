/**
 * 滚动摘要（P2 · 2026-11-14）
 *
 * 设计文档 §3.2 原本建议「异步调便宜模型生成摘要」。这里**刻意不这么做**：
 * 摘要会长期留在上下文里，模型一旦编造，污染的是**之后每一轮**；而且它
 * 本身就是「让模型记住」的产物，用模型写等于把判定交给被判定方。
 *
 * 改为确定性抽取：只保留含时间 / 数字 / 用户意图 / 结论 / 专名的**原文分句**，
 * 按分数选、按原序输出，无任何改写。没有事实句就返回空串 —— 宁可没有摘要，
 * 也不拿寒暄凑数，更不编。
 *
 * 纪律：
 *  · 摘要是 messages 原文的摘录，**不是 trace 文本**；Trace 红线依然适用。
 *  · 全量重算：摘要 = f(全部被丢下的老消息)，不把「旧摘要」当输入，
 *    因此不会累积漂移，重复调用天然幂等。
 *  · compactOldTurns 只写库、不发请求；异步不阻塞本轮；失败静默不抛。
 */
import * as db from '../db.js';

/** 注入 system 的段落标题；装配器与探针共用，避免两处各写一份文案 */
export const SUMMARY_HEADER = '【早期对话摘要 · 以下均为原文摘录，未作改写】';

export interface SummaryTurn {
  id: string;
  role: string;
  content: string;
}

/**
 * 按中文/英文句末标点切分，**保留句末标点**（忠实原文）。
 * 不做任何补写、合并或改写。
 */
export function splitSentences(text: string): string[] {
  const chunks = String(text || '').match(/[^。！？!?；;\n\r]+[。！？!?；;]?/gu) ?? [];
  return chunks.map((s) => s.trim()).filter(Boolean);
}

/** 纯寒暄 / 附和：没有可保留的事实，绝不进摘要 */
const SMALL_TALK = /^(好的|好呀|好嘞|谢谢|谢谢啦|嗯|嗯嗯|收到|没问题|哈哈|行|可以|对的|是的|ok|OK|好)[，。！？!?~～\s]*$/;

/** 事实句加权规则：命中越多分越高；0 分表示「无可保留事实」 */
const FACT_PATTERNS: Array<[RegExp, number]> = [
  // 用户意图 / 偏好 / 约定：最该被长期记住
  [/我想|我希望|我打算|我计划|我的目标|我的愿望|我习惯|我喜欢|我不喜欢|我讨厌|记住|以后|每次|我一般|我通常|记得我|理想状态|我准备|我不要/, 3],
  // 结论 / 已办：一旦被丢下，下一轮就接不住「上次那个」
  [/已经|已设|已建|已完成|决定|定了|就按|确认|改成了|设为|安排好|存好了|设好了|订了|买好|改到|下次/, 3],
  // 具体时间
  [/\d{1,2}[:：]\d{2}|\d{1,2}\s*点|\d{1,2}月\d{1,2}[日号]|今天|明天|今晚|明早|昨晚|下周|这周|周末|周[一二三四五六日]|\d{4}-\d{2}-\d{2}/, 2],
  // 数字 / 量词（可执行一步、数值事实）
  // ⚠️ 汉字数词后缀**不含「点」**：「松一点」「有一点」「差一点」里的「一点」
  //    不是时间，早先把它算成「1 点」直接让语气句混进事实句（跨句假阳性翻版）。
  //    具体时刻由上面的 `\d{1,2}\s*点` / `HH:mm` 负责，不会漏。
  [/\d+|[一二三四五六七八九十百千两]+\s*(分钟|小时|次|公里|页|步|个|件|天|周|月|号|遍)/, 2],
  // 专名 / 产物名
  [/[「《]/, 1],
];

/**
 * 事实句打分。只做加分与硬排除，不引入任何随机性或模型。
 */
export function factScore(sentence: string): number {
  const s = String(sentence || '').trim();
  if (s.length < 6 || s.length > 200) return 0;
  if (SMALL_TALK.test(s)) return 0;
  // 空泛反问（把球踢回给用户、且不含任何具体信息）不是事实
  if (/[？?]$/.test(s) && !/\d|今天|明天|今晚|明早|下周|这周|上次/.test(s)) return 0;
  let score = 0;
  for (const [re, weight] of FACT_PATTERNS) if (re.test(s)) score += weight;
  return score;
}

/**
 * 确定性抽取：去重 → 按分数取 → **按原文时序输出** → 受 maxChars 约束。
 * 返回 '' 表示这批材料没有值得保留的事实句。
 *
 * 单句超过 cap 时整句跳过而不是截断 —— 截断会造出一句并非用户/模型说过的话。
 */
export function extractFacts(sentences: string[], maxChars: number): string {
  const cap = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (!cap) return '';
  const seen = new Set<string>();
  const pool: Array<{ i: number; s: string; score: number }> = [];
  sentences.forEach((raw, i) => {
    const s = String(raw || '').trim();
    if (!s || seen.has(s)) return;
    seen.add(s);
    const score = factScore(s);
    if (score > 0 && s.length <= cap) pool.push({ i, s, score });
  });
  // 高分优先；同分保持原序（更早的事实先留）
  pool.sort((a, b) => b.score - a.score || a.i - b.i);
  const chosen: Array<{ i: number; s: string }> = [];
  let chars = 0;
  for (const item of pool) {
    const extra = item.s.length + (chosen.length ? 1 : 0); // 换行分隔
    if (chars + extra > cap) continue;
    chosen.push(item);
    chars += extra;
  }
  if (!chosen.length) return '';
  chosen.sort((a, b) => a.i - b.i); // 输出按原文时序，不按分数
  return chosen.map((x) => x.s).join('\n');
}

/** 从被丢下的消息里合成摘要文本（全量重算，不读旧摘要） */
export function buildSummary(turns: SummaryTurn[], maxChars: number): string {
  const lines: string[] = [];
  for (const t of turns) {
    if (t.role !== 'user' && t.role !== 'assistant') continue;
    for (const s of splitSentences(t.content)) lines.push(s);
  }
  return extractFacts(lines, maxChars);
}

/** 同一 session 的 in-flight 去重：一轮内重复触发只算一次 */
const inFlight = new Map<string, Promise<void>>();

/**
 * 异步压缩被预算丢下的早期消息。主循环 `void` 调用即可，绝不 await。
 *
 * 幂等键 = 被丢下的最后一条消息 id：裁剪点没后移、且现有摘要仍在预算内，
 * 就不重复写库。裁剪点只随新消息右移，所以 id 不变 ⟹ 输入完全相同。
 *
 * 全链路 try/catch：摘要是增强能力，任何异常都不能影响用户这一轮。
 */
export function compactOldTurns(
  sessionId: string,
  dropped: SummaryTurn[],
  maxChars: number
): Promise<void> {
  if (!sessionId || !dropped.length || maxChars <= 0) return Promise.resolve();
  const pending = inFlight.get(sessionId);
  if (pending) return pending;

  const task = Promise.resolve().then(() => {
    try {
      const lastId = dropped[dropped.length - 1]?.id ?? null;
      const existing = db.getSessionSummary(sessionId);
      if (
        existing &&
        existing.up_to_message_id === lastId &&
        existing.content.length <= maxChars
      ) {
        return;
      }
      const content = buildSummary(dropped, maxChars);
      if (!content) return; // 没有事实句 → 宁可没有摘要，不拿寒暄凑数
      db.upsertSessionSummary({
        session_id: sessionId,
        content,
        up_to_message_id: lastId,
        source_chars: dropped.reduce((n, t) => n + String(t.content || '').length, 0),
        turns: dropped.length,
      });
    } catch {
      /* 摘要失败绝不冒泡到对话主循环 */
    } finally {
      inFlight.delete(sessionId);
    }
  });
  inFlight.set(sessionId, task);
  return task;
}
