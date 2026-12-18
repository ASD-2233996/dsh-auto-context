/**
 * context-manager — 临时信息库生命周期（纯函数）。
 *
 * 临时条目按**会话**拥有（ownerSessionId），与项目级长期事实区分：
 * - AI 判定过期/被取代的条目按 id 删除（只接受本会话候选）；
 * - 超过保留轮数未再观察的条目按最近观察轮次（lastSeenTurn）兜底删除；
 * - 删除产生墓碑，由调用方写入 kg.lifecycle（原文仍在会话日志，证据可回指）；
 * - 删除后同步清理 turns[*].factIds 悬挂引用。
 *
 * 原始会话日志不受影响。
 * @module context-manager/temp-memory
 */
import { isTemporaryKind } from './memory-kinds.js'

function factsRecord(facts) {
  if (facts === null || typeof facts !== 'object') return {}
  if (Array.isArray(facts)) {
    const out = {}
    for (const item of facts) if (item !== null && typeof item === 'object' && typeof item.id === 'string') out[item.id] = item
    return out
  }
  return facts
}

/** 临时条目归属的会话（显式字段优先，旧数据回退 source.sessionId）。 */
export function ownerSessionOf(fact) {
  if (fact === null || typeof fact !== 'object') return ''
  if (typeof fact.ownerSessionId === 'string' && fact.ownerSessionId !== '') return fact.ownerSessionId
  return typeof fact.source?.sessionId === 'string' ? fact.source.sessionId : ''
}

/** 临时条目的最近观察轮次（显式字段优先，旧数据回退 source.turn）。 */
export function lastSeenTurnOf(fact) {
  if (Number.isFinite(fact?.lastSeenTurn)) return fact.lastSeenTurn
  return Number.isFinite(fact?.source?.turn) ? fact.source.turn : null
}

/**
 * 列出某会话当前临时条目摘要（喂给抽取器判断是否过期/被取代）。
 * @param {object} facts - 信息库 facts。
 * @param {{ sessionId?: string, limit?: number }} [opts]
 * @returns {Array<{id:string,kind:string,statement:string,turn:number|null}>}
 */
export function summarizeTempEntries(facts, opts = {}) {
  const map = factsRecord(facts)
  const sessionId = typeof opts.sessionId === 'string' ? opts.sessionId : ''
  const limit = Number.isFinite(opts.limit) ? Math.max(1, Math.min(100, Math.trunc(opts.limit))) : 40
  const list = []
  for (const fact of Object.values(map)) {
    if (fact === null || typeof fact !== 'object') continue
    if (!isTemporaryKind(fact.kind)) continue
    if (sessionId !== '' && ownerSessionOf(fact) !== sessionId) continue
    if (typeof fact.id !== 'string' || typeof fact.statement !== 'string') continue
    list.push({
      id: fact.id,
      kind: fact.kind,
      statement: fact.statement,
      turn: lastSeenTurnOf(fact),
      updatedAt: Number.isFinite(fact.updatedAt) ? fact.updatedAt : 0,
    })
  }
  list.sort((a, b) => b.updatedAt - a.updatedAt)
  return list.slice(0, limit).map(entry => ({ id: entry.id, kind: entry.kind, statement: entry.statement, turn: entry.turn }))
}

/**
 * 应用临时条目生命周期，返回删除后的新 facts（不修改入参）。
 *
 * @param {object} facts - 当前 facts（map）。
 * @param {{ removedIds?: string[], currentTurn?: number|null, keepTurns?: number, sessionId?: string }} [options]
 * @returns {{ facts: object, removed: string[], removedFacts: object[] }}
 */
export function applyTempLifecycle(facts, options = {}) {
  const map = factsRecord(facts)
  const removed = []
  const removedFacts = []
  const keepTurns = Number.isFinite(options.keepTurns) ? Math.max(1, Math.trunc(options.keepTurns)) : 8
  const currentTurn = Number.isFinite(options.currentTurn) ? Math.trunc(options.currentTurn) : null
  const removedIds = new Set(
    (Array.isArray(options.removedIds) ? options.removedIds : [])
      .filter(id => typeof id === 'string' && id !== ''),
  )
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId : ''

  const out = {}
  for (const [id, fact] of Object.entries(map)) {
    if (fact === null || typeof fact !== 'object') continue
    const owner = ownerSessionOf(fact)
    const owned = sessionId === '' || owner === sessionId
    // 旧 v17 的 kind=state 事实已迁移到独立 kg.current，顺带从 facts 清除。
    if (fact.kind === 'state' && owned) {
      removed.push(id)
      removedFacts.push(fact)
      continue
    }
    if (isTemporaryKind(fact.kind) && owned) {
      if (removedIds.has(id)) {
        removed.push(id)
        removedFacts.push(fact)
        continue
      }
      if (currentTurn !== null) {
        const seen = lastSeenTurnOf(fact)
        if (seen !== null && seen < currentTurn - keepTurns) {
          removed.push(id)
          removedFacts.push(fact)
          continue
        }
      }
    }
    out[id] = fact
  }
  return { facts: out, removed, removedFacts }
}

/** 从 turns[*].factIds 中剔除已删除的临时条目引用（不修改入参）。 */
export function pruneTurnFactRefs(turns, removedIds) {
  const ids = new Set(Array.isArray(removedIds) ? removedIds : [])
  if (!turns || typeof turns !== 'object' || ids.size === 0) return turns ?? {}
  const out = {}
  for (const [turn, record] of Object.entries(turns)) {
    if (record === null || typeof record !== 'object') {
      out[turn] = record
      continue
    }
    const factIds = Array.isArray(record.factIds) ? record.factIds.filter(id => !ids.has(id)) : record.factIds
    out[turn] = factIds === record.factIds ? record : { ...record, factIds }
  }
  return out
}
