/**
 * context-manager — 步骤单元 → 分组阶段卡（粗粒度卡片）。
 *
 * 用户反馈：按“每一步一张卡”太碎（长会话几百张）。产品口径改为：
 * **每一轮对话（一次提问 + 完整实现/回复）切成 3~6 张“阶段卡”**。切分规则是
 * 确定性、可复现的（不依赖 AI）：
 *
 * 1. 轮次开头的连续 user 单元（用户请求、系统提醒、注入上下文、时间戳等）→ 1 张
 *    “用户请求/上下文”卡；
 * 2. 轮次结尾若是纯文本 assistant 单元（最终答复）→ 单独 1 张“最终答复”卡；
 * 3. 中间的工具/步骤单元按 token 预算均分成若干段（默认 8K tokens 一段），
 *    并把过小（<400 tokens）的碎段合并进相邻段；
 * 4. 每轮最多 `maxGroupsPerTurn`（默认 6）张，超出时合并最小的相邻中间段。
 *
 * 分组只负责“边界 + 元数据”；AI 标题/简介/建议、固定（重要信息）状态在
 * lib/actions.js 里叠加到卡片上。
 * @module context-manager/groups
 */

import { createHash } from 'node:crypto'
import { truncateChars } from './util.js'

/** 分组配置默认值（可在插件 Config 覆盖）。 */
export const DEFAULT_GROUP_CONFIG = {
  /** 每轮最多几张阶段卡（用户口径：一次提问+完整实现 ≈ 5~6 张）。 */
  maxGroupsPerTurn: 6,
  /** 中间步骤段的 token 预算（越大越粗）。 */
  groupTokenBudget: 8000,
  /** 小于该 token 的中间碎段向相邻段合并。 */
  minGroupTokens: 400,
  /** 分组卡预览字符数。 */
  previewChars: 480,
}

/**
 * 读取分组配置（非法值回落默认）。
 * @param {object} [raw] - 插件 config 的 group 段。
 * @returns {typeof DEFAULT_GROUP_CONFIG} 解析后的配置。
 */
export function resolveGroupConfig(raw) {
  const config = { ...DEFAULT_GROUP_CONFIG }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return config
  for (const key of Object.keys(DEFAULT_GROUP_CONFIG)) {
    const value = raw[key]
    if (Number.isFinite(value) && value > 0) config[key] = Math.trunc(value)
  }
  // leading user + final answer 各占 1 张，中间至少 1 张：少于 3 的配置无法实现。
  if (config.maxGroupsPerTurn < 3) config.maxGroupsPerTurn = 3
  return config
}

/** 一组的 token 合计。 */
function sumTokens(units) {
  let total = 0
  for (const unit of units) total += Number.isFinite(unit.tokens) ? unit.tokens : 0
  return total
}

/** 把一组单元合成一个“阶段分组”（保留单元对象引用）。 */
function makeGroup(turn, units) {
  return { turn, units }
}

/**
 * 把一轮的单元切成阶段分组。
 * @param {readonly object[]} units - 该轮的全部活动单元（按 startSeq 升序）。
 * @param {typeof DEFAULT_GROUP_CONFIG} [config] - 分组配置。
 * @returns {Array<{turn:number, units:object[]}>} 该轮的阶段分组。
 */
export function groupTurnUnits(units, config = DEFAULT_GROUP_CONFIG) {
  const list = Array.isArray(units) ? units.filter(unit => unit !== null && typeof unit === 'object') : []
  if (list.length === 0) return []
  const turn = Number.isFinite(list[0].turn) ? list[0].turn : 0
  if (list.length === 1) return [makeGroup(turn, [...list])]

  let start = 0
  let end = list.length
  const leading = []
  while (start < end && list[start].kind === 'user') {
    leading.push(list[start])
    start += 1
  }
  const trailing = []
  if (end - 1 >= start && list[end - 1].isFinalAnswer === true) {
    trailing.push(list[end - 1])
    end -= 1
  }
  const middle = list.slice(start, end)

  const groups = []
  if (leading.length > 0) groups.push(makeGroup(turn, leading))

  if (middle.length > 0) {
    const reserved = (leading.length > 0 ? 1 : 0) + (trailing.length > 0 ? 1 : 0)
    const maxMiddleGroups = Math.max(1, config.maxGroupsPerTurn - reserved)
    const middleTokens = sumTokens(middle)
    const targetCount = Math.max(
      1,
      Math.min(
        maxMiddleGroups,
        middle.length,
        Math.ceil(middleTokens / config.groupTokenBudget) || 1,
      ),
    )

    // 贪心按 token 均衡切段：每个单元的“中点”落在哪个目标区间就归哪段。
    const chunks = []
    let cursor = 0
    let accumulated = 0
    for (let index = 0; index < targetCount; index += 1) {
      const boundary = middleTokens * ((index + 1) / targetCount)
      const chunk = []
      while (cursor < middle.length) {
        const unit = middle[cursor]
        const unitMiddle = accumulated + (Number.isFinite(unit.tokens) ? unit.tokens : 0) / 2
        const lastChunk = index === targetCount - 1
        if (!lastChunk && chunk.length > 0 && unitMiddle > boundary) break
        chunk.push(unit)
        accumulated += Number.isFinite(unit.tokens) ? unit.tokens : 0
        cursor += 1
      }
      if (chunk.length > 0) chunks.push(chunk)
    }
    // 兜底：理论上前面的循环会覆盖所有单元。
    if (cursor < middle.length) {
      if (chunks.length === 0) chunks.push([])
      for (; cursor < middle.length; cursor += 1) chunks[chunks.length - 1].push(middle[cursor])
    }

    // 小碎段合并进相邻段（优先前一段，其次后一段）。
    const merged = []
    for (const chunk of chunks) {
      const previous = merged[merged.length - 1]
      if (previous !== undefined && sumTokens(chunk) < config.minGroupTokens) {
        previous.push(...chunk)
      } else {
        merged.push([...chunk])
      }
    }
    if (merged.length > 1 && sumTokens(merged[0]) < config.minGroupTokens) {
      const [first, ...rest] = merged
      rest[0] = [...first, ...rest[0]]
      merged.splice(0, merged.length, ...rest)
    }

    // 超过 maxGroupsPerTurn 时，反复合并“最小的相邻中间段”。
    while (merged.length + (leading.length > 0 ? 1 : 0) + (trailing.length > 0 ? 1 : 0) > config.maxGroupsPerTurn
      && merged.length > 1) {
      let best = 0
      let bestTokens = Number.POSITIVE_INFINITY
      for (let index = 0; index < merged.length - 1; index += 1) {
        const tokens = sumTokens(merged[index]) + sumTokens(merged[index + 1])
        if (tokens < bestTokens) {
          bestTokens = tokens
          best = index
        }
      }
      merged.splice(best, 2, [...merged[best], ...merged[best + 1]])
    }

    for (const chunk of merged) if (chunk.length > 0) groups.push(makeGroup(turn, chunk))
  }

  if (trailing.length > 0) groups.push(makeGroup(turn, trailing))
  return groups
}

/**
 * 把全部单元按轮次切成阶段分组。
 * @param {readonly object[]} units - 活动单元（会按 turn/startSeq 排序）。
 * @param {object} [config] - 分组配置。
 * @returns {Array<{turn:number, units:object[]}>} 阶段分组。
 */
export function groupUnits(units, config = DEFAULT_GROUP_CONFIG) {
  // 重要：**保持传入顺序**（= surface 顺序），绝不按 startSeq 数值排序。
  // 恢复/占位替换事件的 seq 在日志末尾，但 surface 位置在原处；按 seq 排序会把
  // 恢复出来的片段错误地挪到轮末，进而产出非法的丢弃范围。
  const list = (Array.isArray(units) ? units : []).filter(unit => unit !== null && typeof unit === 'object')
  const buckets = new Map()
  for (const unit of list) {
    const turn = Number.isFinite(unit.turn) ? unit.turn : 0
    const segment = Number.isFinite(unit.segment) ? unit.segment : 0
    const key = `${turn}\u0000${segment}`
    if (!buckets.has(key)) buckets.set(key, { turn, segment, units: [] })
    buckets.get(key).units.push(unit)
  }
  const ordered = [...buckets.values()].sort((left, right) => {
    if (left.turn !== right.turn) return left.turn - right.turn
    return left.segment - right.segment
  })
  const groups = []
  for (const bucket of ordered) {
    for (const group of groupTurnUnits(bucket.units, config)) groups.push(group)
  }
  return groups
}

/** 分组 id：`g-<首个单元的血统根>`（稳定、可从占位标记重建）。 */
export function groupIdOf(group) {
  const first = group.units[0]
  const anchor = typeof first.lineage === 'string' && first.lineage.length > 0 ? first.lineage : first.id
  // 恢复片段沿用原 group id 作为血统；避免再套一层前缀变成 g-g-g-…。
  return String(anchor).startsWith('g-') ? String(anchor) : `g-${anchor}`
}

/** 分组的统计信息（tokens/seqs/预览/工具名等）。 */
export function groupStats(group, config = DEFAULT_GROUP_CONFIG) {
  const units = group.units
  const first = units[0]
  const last = units[units.length - 1]
  let tokens = 0
  let chars = 0
  let time = Number.isFinite(first.time) ? first.time : Date.now()
  const seqs = []
  const toolNames = []
  let hasImage = false
  let hasFile = false
  const previews = []
  for (const unit of units) {
    tokens += Number.isFinite(unit.tokens) ? unit.tokens : 0
    chars += Number.isFinite(unit.chars) ? unit.chars : 0
    if (Array.isArray(unit.seqs)) for (const seq of unit.seqs) seqs.push(seq)
    for (const name of unit.toolNames ?? []) if (!toolNames.includes(name)) toolNames.push(name)
    hasImage = hasImage || unit.hasImage === true
    hasFile = hasFile || unit.hasFile === true
    if (typeof unit.preview === 'string' && unit.preview.length > 0) previews.push(unit.preview)
  }
  return {
    tokens,
    chars,
    unitCount: units.length,
    startSeq: first.startSeq,
    endSeq: last.endSeq,
    seqs,
    time,
    toolNames,
    hasImage,
    hasFile,
    preview: truncateChars(previews.join('\n'), config.previewChars),
  }
}

/**
 * 供 AI 扫描用的分组摘要：**采样多个单元的首行**，避免超大的阶段卡只让模型看到
 * 第一段内容（否则分类/标题/重要性容易失真）。人类可读的行摘要用 groupStats().preview。
 * @param {{units: object[]}} group - 阶段分组。
 * @param {number} [maxChars] - 字符上限。
 * @returns {string} 采样预览。
 */
export function scanPreviewOfGroup(group, maxChars = 700) {
  const units = Array.isArray(group.units) ? group.units : []
  if (units.length === 0) return ''
  const lineOf = (unit, limit) => {
    const text = String(unit.preview ?? '').replace(/\s+/gu, ' ').trim()
    return text.length > limit ? `${text.slice(0, limit)}…` : text
  }
  const headCount = Math.min(units.length, 10)
  const marker = units.length > headCount ? `…（中间还有 ${units.length - headCount} 段）` : ''
  const lastLine = units.length > 1
    ? `[last:${units[units.length - 1].kind ?? 'unit'}] ${lineOf(units[units.length - 1], 120)}`
    : ''
  // 先给“末段 + 中间还有 N 段”预留预算，剩下的再均分给 head 行——
  // 否则默认 700 字符时 head 行会吃满预算，把最有信息量的 tail 截掉。
  const reserved = marker.length + lastLine.length + (marker.length > 0 ? 1 : 0) + (lastLine.length > 0 ? 1 : 0)
  const availableForHead = Math.max(0, maxChars - reserved)
  const perHead = headCount > 0 ? Math.max(8, Math.floor(availableForHead / headCount) - 3) : 0
  const headLines = []
  for (let index = 0; index < headCount; index += 1) {
    const unit = units[index]
    headLines.push(`[${unit.kind ?? 'unit'}] ${lineOf(unit, perHead)}`)
  }
  const lines = [...headLines]
  if (marker.length > 0) lines.push(marker)
  if (lastLine.length > 0) lines.push(lastLine)
  let text = lines.join('\n')
  if (text.length > maxChars) {
    // 极端预算下仍优先保留 tail/marker 的语义：从 head 尾部删。
    text = text.slice(0, Math.max(0, maxChars - 1))
    if (!text.includes('…')) text += '…'
  }
  return text
}

/** 一个分组的稳定内容指纹（诊断/状态用；扫描缓存的指纹以 scan.js 的 cardHash 为准）。 */
export function groupHash(group) {
  const hash = createHash('sha1')
  hash.update('context-manager/group/v1\u0000')
  for (const unit of group.units) {
    const id = String(unit.lineage ?? unit.id)
    hash.update(String(id.length))
    hash.update(':')
    hash.update(id)
    hash.update('\u0000')
  }
  return hash.digest('hex').slice(0, 16)
}

/** 一个分组的单元血统根列表（固定/恢复时用）。 */
export function groupAnchors(group) {
  return group.units.map(unit => String(unit.lineage ?? unit.id))
}

/** 分组是否被固定（所有单元血统都在 pin 集合里才视为固定）。 */
export function isGroupPinned(group, pinSet) {
  if (!(pinSet instanceof Set) || pinSet.size === 0) return false
  return group.units.every(unit => pinSet.has(String(unit.lineage ?? unit.id)))
}
