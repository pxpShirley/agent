/**
 * Skill（能力包）的类型契约 · P3 · 2026-12-11
 *
 * 一个 Skill 描述「某一类任务的做法」，不是一组工具。
 *
 * ⚠️ 关键纪律（架构增补 v3.2 · D7）：**故意没有 tools 字段**。
 * 早期设计写过 `Skill.tools: string[]`，那会引入「第二份工具清单」——
 * 与 `server/tools/registry.ts` 作为唯一真相源的原则直接冲突：
 * 提示词说能用、实际没下发（或反过来）的漂移正是靠单一真相源修掉的。
 * 能力裁剪继续走 `activeToolDefs()` / `Tool.enabled(ctx)`，Skill 只管做法。
 *
 * 另外两条约束：
 *  · 零 import：evals / 探针 / 引擎共用同一份判据，不把数据库初始化拖进来。
 *  · instructions 是**按需展开**的：system 里只放 name + description，
 *    命中后才把 instructions 注入。省 token，也避免无关做法干扰当前任务。
 */

/** 触发词分组：任一组命中即算命中，组内词是「或」关系 */
export interface SkillTrigger {
  /** 关键词 / 短语；匹配用「用户原话包含」与字符 bigram 结合，见 registry.matchSkills */
  keywords: string[];
  /** 该组的额外权重，默认 1；多组命中权重累加 */
  weight?: number;
}

export interface Skill {
  /** 稳定 id，进 trace 用 */
  name: string;
  /** 一句话说明「何时用」——这句会进 system 的能力清单，务必短且可判别 */
  description: string;
  /** 触发判据。确定性，不调模型 */
  triggers: SkillTrigger[];
  /**
   * 命中后展开的详细做法。必须是**可执行**的步骤，不写「为用户提供帮助」这类空话。
   * 只能引用当前 registry 里真实存在的工具名，不得虚构能力。
   */
  instructions: string;
}

/** 命中结果（trace 只读可见，不回灌 prompt） */
export interface SkillMatch {
  skill: Skill;
  /** 命中强度；>0 才算命中 */
  score: number;
  /** 命中的原词，便于人工复核启发式是否抓对 */
  hits: string[];
}
