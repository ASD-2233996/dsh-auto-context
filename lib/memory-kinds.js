/**
 * context-manager — 临时信息库（当前状态之外，按会话拥有）的条目种类。
 *
 * 临时条目与长期事实共用信息库 facts 存储，但生命周期显式记录在
 * `temporary / ownerSessionId / lastSeenTurn` 字段上；kind 只决定它属于
 * 「当前状态」分节，不再用 kind 推断生命周期。待办由每会话独立的状态卡
 * (`kg.current`) 管理；`pending` 仅为兼容旧数据保留，新抽取不再产出。
 * @module context-manager/memory-kinds
 */

/** 新抽取允许的临时观察条目（`pending` 收归状态卡）。 */
export const TEMPORARY_KINDS = Object.freeze(['active', 'error', 'tool'])

/** 兼容旧数据的临时条目 kind（读取/清理仍识别，但不再新产出）。 */
export const LEGACY_TEMPORARY_KINDS = Object.freeze(['pending'])

/** 信息库「当前状态」分节收纳的全部 kind（只来自 long-term facts 中的临时条目）。 */
export const ACTIVE_SECTION_KINDS = Object.freeze(['active', 'pending', 'error', 'tool'])

/** 是否是会被生命周期清理的临时条目（含旧 pending）。 */
export function isTemporaryKind(kind) {
  return typeof kind === 'string' && (TEMPORARY_KINDS.includes(kind) || LEGACY_TEMPORARY_KINDS.includes(kind))
}
