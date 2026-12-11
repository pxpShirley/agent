/**
 * 上下文 Token 预算分配器（P1 · 2026-11-13）
 *
 * 为什么要它：改之前上下文是**三份互不知情的截断**——
 *   · 记忆   MEMORY_CHAR_BUDGET=1800 字符（server/memory.ts 自己算）
 *   · 历史   buildHistory(maxTurns=12, maxChars=6000)（bailian.ts 里写死）
 *   · 系统提示词 / 工具 schema / 本轮消息 / 输出预留：完全没算
 * 于是「上下文受控」只是错觉：真正下发多少，取决于这四处各自的常数，
 * 换模型、加工具、加一段产物兜底内容都不能自适应。
 *
 * 设计纪律（别把它写成另一组魔法数）：
 *  ① **只有总预算是可配置量**（capTokens），其余各段用**实测字符数**扣减，
 *     剩余全给历史。不拍「system 该占 1200 token」这类脑袋数。
 *  ② 能力上限（模型窗口）与成本上限（每轮 cap）分开，取 min。
 *     上下文窗口 64K 是「塞得下」，不是「该塞满」——每轮都付费（记忆 §四）。
 *  ③ 历史的**条数**由预算推导，不再有独立的 12。字符预算才是硬约束；
 *     maxTurns 只是「消息条数护栏」，防历史里全是 1 字符的「嗯」时拼出几百条消息。
 *  ④ 换算保守：默认 1 token 只承载 1.5 个字符（中文实际常更省），宁可少给不多给。
 *
 * 纯函数、零服务端依赖：env 可注入，探针能完全离线测。
 * 红线：这里只做装配计算，输出绝不回灌成「给模型的指令」（trace 文本同理）。
 */
/** 可注入的环境变量视图：探针无需改 process.env 就能测配置分支 */
export type EnvLike = Record<string, string | undefined>;

export interface TokenBudget {
  model: string;
  /** 模型上下文窗口（能力上限） */
  windowTokens: number;
  /** 每轮主动预算（成本上限）；与 window 取 min 后生效 */
  capTokens: number;
  /** 给模型回复预留的 token */
  reserveOutputTokens: number;
  /** 保守换算：1 token 承载多少字符 */
  charsPerToken: number;
  /** 推导消息条数护栏用的「典型一轮」字符数 */
  avgTurnChars: number;
}

/** 固定段的**实测**字符数。全都是装配器真正要下发的内容，不是估算。 */
export interface ContextUsage {
  systemChars: number;
  memoryChars: number;
  toolsChars: number;
  currentChars: number;
}

export interface Allocation {
  windowTokens: number;
  capTokens: number;
  /** min(window, cap)，且有安全下限，防配置写错把预算压成负数 */
  effectiveTokens: number;
  reserveOutputTokens: number;
  charsPerToken: number;
  /** 固定段实测总字符 */
  fixedChars: number;
  /** 固定段折算 token（向上取整，保守） */
  usedTokens: number;
  historyTokens: number;
  /** 历史可占字符数：由预算算出，替代写死的 6000 */
  historyChars: number;
  /** 历史条数护栏：由预算推导，替代写死的 12 */
  maxTurns: number;
  /** 固定段已吃满预算，历史被压到 0 */
  tight: boolean;
  /** 固定段 + 输出预留已经超过总预算：配置过紧，装配器仍会工作但需告警 */
  overBudget: boolean;
}

export const CHARS_PER_TOKEN = 1.5;
export const AVG_TURN_CHARS = 500;
export const DEFAULT_CAP_TOKENS = 12_000;
export const DEFAULT_RESERVE_OUTPUT_TOKENS = 1_500;
/** 未知模型走保守窗口：宁可少给，也不要按 64K 把一轮成本打爆 */
export const UNKNOWN_MODEL_WINDOW = 8_192;
/** 生效预算的安全下限（仅防非法配置） */
export const MIN_EFFECTIVE_TOKENS = 1_024;

/** 只列项目真实会用到的供应商；命中不到的走 UNKNOWN_MODEL_WINDOW */
const MODEL_WINDOWS: Array<[RegExp, number]> = [
  [/deepseek-(chat|reasoner)/i, 65_536],
  [/qwen/i, 32_768],
];

function positive(raw: unknown, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 按模型读窗口上限；AGENT_CONTEXT_WINDOW 可覆盖（私有化/代理/新模型） */
export function resolveWindow(model: string, env: EnvLike = process.env): number {
  const override = positive(env.AGENT_CONTEXT_WINDOW, 0);
  if (override) return Math.floor(override);
  const name = String(model || '');
  for (const [re, w] of MODEL_WINDOWS) if (re.test(name)) return w;
  return UNKNOWN_MODEL_WINDOW;
}

/** 生成本轮预算配置。所有项都有默认值，缺环境变量时行为确定。 */
export function createBudget(model: string, env: EnvLike = process.env): TokenBudget {
  return {
    model: String(model || ''),
    windowTokens: resolveWindow(model, env),
    capTokens: Math.floor(positive(env.AGENT_CONTEXT_CAP, DEFAULT_CAP_TOKENS)),
    reserveOutputTokens: Math.floor(positive(env.AGENT_RESERVE_OUTPUT, DEFAULT_RESERVE_OUTPUT_TOKENS)),
    charsPerToken: positive(env.AGENT_CHARS_PER_TOKEN, CHARS_PER_TOKEN),
    avgTurnChars: Math.floor(positive(env.AGENT_AVG_TURN_CHARS, AVG_TURN_CHARS)),
  };
}

/**
 * 预算分配：固定段实测扣减，剩余全给历史。
 * 不变量：usedTokens + historyTokens <= effectiveTokens - reserveOutputTokens（未超预算时）。
 */
export function allocate(budget: TokenBudget, usage: ContextUsage): Allocation {
  const effectiveTokens = Math.max(
    MIN_EFFECTIVE_TOKENS,
    Math.min(budget.windowTokens, budget.capTokens)
  );
  const charsPerToken = positive(budget.charsPerToken, CHARS_PER_TOKEN);
  // 逐项夹取：单个负数/NaN 不能抵消别的正数，否则预算会被「算小」而超发
  const nz = (v: number) => (Number.isFinite(v) && v > 0 ? v : 0);
  const fixedChars =
    nz(Number(usage.systemChars)) +
    nz(Number(usage.memoryChars)) +
    nz(Number(usage.toolsChars)) +
    nz(Number(usage.currentChars));
  const usedTokens = Math.ceil(fixedChars / charsPerToken);
  const reserve = Math.max(0, budget.reserveOutputTokens);
  const available = effectiveTokens - reserve - usedTokens;
  const historyTokens = Math.max(0, available);
  const historyChars = Math.floor(historyTokens * charsPerToken);
  const maxTurns = Math.max(1, Math.floor(historyChars / Math.max(1, budget.avgTurnChars)));
  return {
    windowTokens: budget.windowTokens,
    capTokens: budget.capTokens,
    effectiveTokens,
    reserveOutputTokens: reserve,
    charsPerToken,
    fixedChars,
    usedTokens,
    historyTokens,
    historyChars,
    maxTurns,
    tight: historyChars === 0,
    overBudget: usedTokens + reserve > effectiveTokens,
  };
}

// ============================================================
// L0+ ③ · 轮内预算守卫（2026-12-11）
// ============================================================
//
// 与 allocate() 的分工（架构增补 v3.1 A9 / v3.2 D2 要求拆成两个 API）：
//   · allocate()   是 **turn 级**：主循环开始时算一次，决定历史能带多少；
//   · guardBudget() 是 **iteration 级**：每轮 streamCompat() 之前调用，
//     因为工具结果会在循环里不断追加，messages 会膨胀——装配时算得再准，
//     也被后续 6 轮的工具返回撑破。
//
// 它只做**减法**，不做加法：不重新装配、不碰 system、不注入新内容。
// 「唯一出口一次调用」的纪律因此不被破坏。

/** 对话助手消息里的 tool_calls（与 OpenAI 兼容协议同形） */
interface GuardToolCall {
  id: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

export interface GuardOptions {
  /** 本轮的预算配置（来自 createBudget） */
  budget: TokenBudget;
  /**
   * 允许消息区占多少字符。默认由 budget 推导：
   * min(window,cap) - reserve - 固定段估算。装配器会把 allocation.historyChars 传进来，
   * 让「装配时给的历史额度」与「轮内能膨胀到的上限」是同一个数。
   */
  allowedChars?: number;
  /** 不可裁剪的最近对话轮数（一轮=user+assistant）；默认 2 */
  keepRecentTurns?: number;
}

export interface GuardResult {
  messages: Array<Record<string, any>>;
  /** 被裁剪的消息条数（占位替换也算 1 条） */
  truncated: number;
  /** 裁剪后仍超过可用额度 */
  overBudget: boolean;
  /** 裁剪后消息区的实测字符数 */
  usedChars: number;
  /** 裁剪后估算 token（字符数 / charsPerToken 向上取整） */
  estimatedTokens: number;
}

/** 工具结果被裁剪后留下的占位符：保留 tool_call_id 配对，DeepSeek 才不会拒绝下一条消息 */
export const TOOL_RESULT_PLACEHOLDER = '[已裁剪：工具结果超出轮内预算]';

const countChars = (messages: Array<Record<string, any>>): number =>
  messages.reduce((n, m) => {
    // 估算按实际下发的内容：文本 + tool_calls 的 arguments
    const text = typeof m.content === 'string' ? m.content.length : 0;
    const calls = Array.isArray(m.tool_calls)
      ? m.tool_calls.reduce(
          (k: number, c: GuardToolCall) => k + String(c?.function?.arguments || '').length,
          0
        )
      : 0;
    return n + text + calls;
  }, 0);

/**
 * 轮内预算守卫。纯函数：不改入参、不读库、不发请求。
 *
 * 裁剪顺序（不可颠倒——越靠前的信息密度越低）：
 *   ① 最旧的 **tool 结果** → 用占位符替换（**不删除**：tool_call_id 必须有对应消息，
 *      DeepSeek / 百炼对孤立的 assistant.tool_calls 严格报错）；
 *   ② 最旧的 **工具调用对**（assistant 带 tool_calls + 它的 tool 消息）→ 整组删除；
 *   ③ 更早的 **普通对话轮** → 整条删除，但 system 与最近 keepRecentTurns 轮绝不碰。
 *
 * 不变量：
 *  · 入参数组不被修改（返回新数组）；
 *  · system 消息恒在首位且内容不变；
 *  · 最近 keepRecentTurns 轮的 user/assistant 原文不变；
 *  · 每个保留的 assistant.tool_calls 都能在后续找到同 id 的 tool 消息。
 */
export function guardBudget(
  messages: Array<Record<string, any>>,
  opts: GuardOptions
): GuardResult {
  const input = Array.isArray(messages) ? messages : [];
  const charsPerToken = positive(opts.budget.charsPerToken, CHARS_PER_TOKEN);
  const allowed =
    Number.isFinite(opts.allowedChars) && (opts.allowedChars as number) >= 0
      ? Math.floor(opts.allowedChars as number)
      : Math.max(
          0,
          Math.floor(
            Math.max(MIN_EFFECTIVE_TOKENS, Math.min(opts.budget.windowTokens, opts.budget.capTokens)) *
              charsPerToken -
              opts.budget.reserveOutputTokens * charsPerToken
          )
        );
  const keepTurns = Math.max(0, Math.floor(opts.keepRecentTurns ?? 2));

  // 按引用复制，元素对象也浅复制（占位替换时不能改到入参的元素）
  const work = input.map((m) => ({ ...m }));
  let truncated = 0;

  // 保护窗口：从后往前数最近 keepTurns 轮用户消息的索引，这些轮及其后的消息不动
  const protectedFrom = (() => {
    if (keepTurns <= 0) return work.length;
    let seen = 0;
    for (let i = work.length - 1; i >= 0; i--) {
      if (work[i]?.role === 'user' && ++seen >= keepTurns) return i;
    }
    return 0;
  })();

  const fits = () => countChars(work) <= allowed;

  // ① 最旧的 tool 结果 → 占位符（按 id 配对，只缩不删）
  if (!fits()) {
    for (let i = 0; i < protectedFrom && !fits(); i++) {
      const m = work[i];
      if (m?.role !== 'tool' || typeof m.content !== 'string') continue;
      if (m.content.length <= TOOL_RESULT_PLACEHOLDER.length) continue;
      m.content = TOOL_RESULT_PLACEHOLDER;
      truncated++;
    }
  }

  // ② 最旧的工具调用对 → 整组删（assistant + 其后紧跟的同批 tool 消息）
  if (!fits()) {
    for (let i = 0; i < protectedFrom && !fits(); ) {
      const m = work[i];
      if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls) || !m.tool_calls.length) {
        i++;
        continue;
      }
      const ids = new Set((m.tool_calls as GuardToolCall[]).map((c) => c.id));
      let j = i + 1;
      while (j < work.length && work[j]?.role === 'tool' && ids.has(work[j]?.tool_call_id)) j++;
      work.splice(i, j - i);
      truncated++;
      // i 不变：下一条消息现在挪到了这里
    }
  }

  // ③ 更早的普通对话轮 → 从最旧的非 system 消息开始删
  if (!fits()) {
    for (let i = 1; i < protectedFrom && !fits(); ) {
      const role = work[i]?.role;
      if (role !== 'user' && role !== 'assistant') {
        i++;
        continue;
      }
      // 孤儿 tool 消息（其 assistant 已被删）一并清掉，避免残留配对错误
      work.splice(i, 1);
      truncated++;
      while (i < work.length && work[i]?.role === 'tool') {
        work.splice(i, 1);
        truncated++;
      }
    }
  }

  const usedChars = countChars(work);
  return {
    messages: work,
    truncated,
    overBudget: usedChars > allowed,
    usedChars,
    estimatedTokens: Math.ceil(usedChars / charsPerToken),
  };
}
