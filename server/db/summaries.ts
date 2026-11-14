/**
 * 会话滚动摘要的读写层（P2 · 2026-11-14）
 *
 * 一个 session 只保留**一条**最新摘要，重复压缩覆盖而不是追加 —— 否则
 * 摘要自己会变成新的上下文膨胀源。`up_to_message_id` 记录已经压到哪条消息，
 * 让 compactOldTurns 能识别「这批老消息我压过了」而跳过（幂等）。
 *
 * ⚠️ 读失败一律返回 null：摘要是**增强**，绝不能因为摘要表异常让整轮对话失败。
 */
import { db, now } from './core.js';

export interface SessionSummary {
  session_id: string;
  content: string;
  up_to_message_id: string | null;
  source_chars: number;
  turns: number;
  created_at: string;
  updated_at: string;
}

/** 原始行查询（不过滤空 content）—— upsert 要靠它判断 INSERT 还是 UPDATE */
function rawRow(sessionId: string): SessionSummary | undefined {
  return db
    .prepare('SELECT * FROM session_summaries WHERE session_id = ?')
    .get(sessionId) as SessionSummary | undefined;
}

/** 对外只暴露非空摘要；空串等价于「还没有摘要」 */
export function getSessionSummary(sessionId: string): SessionSummary | null {
  try {
    const row = rawRow(sessionId);
    return row && row.content ? row : null;
  } catch {
    return null;
  }
}

export interface UpsertSummaryInput {
  session_id: string;
  /** 事实句摘录（原文，非生成文本） */
  content: string;
  up_to_message_id: string | null;
  /** 本轮被压缩的原文字符数，只读观测用 */
  source_chars: number;
  /** 本轮被压缩的消息条数，只读观测用 */
  turns: number;
}

/** 幂等覆盖：同一 session 恒只有一条；失败返回 false，不抛。 */
export function upsertSessionSummary(input: UpsertSummaryInput): boolean {
  try {
    const ts = now();
    if (rawRow(input.session_id)) {
      db.prepare(
        `UPDATE session_summaries
         SET content = ?, up_to_message_id = ?, source_chars = ?, turns = ?, updated_at = ?
         WHERE session_id = ?`
      ).run(
        input.content,
        input.up_to_message_id,
        input.source_chars,
        input.turns,
        ts,
        input.session_id
      );
    } else {
      db.prepare(
        `INSERT INTO session_summaries
         (session_id, content, up_to_message_id, source_chars, turns, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        input.session_id,
        input.content,
        input.up_to_message_id,
        input.source_chars,
        input.turns,
        ts,
        ts
      );
    }
    return true;
  } catch {
    return false;
  }
}

export function deleteSessionSummary(sessionId: string): boolean {
  try {
    return db.prepare('DELETE FROM session_summaries WHERE session_id = ?').run(sessionId).changes > 0;
  } catch {
    return false;
  }
}
