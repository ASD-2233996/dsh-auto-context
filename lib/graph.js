/**
 * context-manager — 信息库数据核心（facts 存储/合并/序列化）。
 *
 * 数据形状：
 *     { version, facts: { [id]: Fact }, meta: { createdAt, updatedAt, revision } }
 *
 * 说明：原「信息库」的 edges（关系边）与 scopes（层级索引）已删除——
 * 信息库（lib/kb.js）只按 fact.scopePath 的层级路径组织页面，不消费边/scope 索引。
 *
 * 分层：
 *   归一化      normalizeFact / normalizeFactWithConfig
 *   事实操作    mergeFacts / pruneFacts（容量淘汰）
 *   序列化      serializeGraph / deserializeGraph（旧数据里的 edges/scopes 字段被忽略）
 */

import { CONFIDENCES, FACT_KINDS, FACT_STATUSES, factId } from './extract.js'

/* -------------------------------------------------------------------------- */
/* 常量                                                                        */
/* -------------------------------------------------------------------------- */

/** 图状态结构版本（结构不兼容变更时递增；serialize/deserialize 据此校验）。 */
export const GRAPH_VERSION = 1

/** 图边类型（按 type 优先级从高到低排列；same-turn 最低）。 */

/** 默认图配置（宿主可只覆盖其中几项；非法值自动回退默认）。 */
/** 默认信息库配置（宿主可只覆盖其中几项；非法值自动回退默认）。 */
export const DEFAULT_GRAPH_CONFIG = Object.freeze({
  // ── 容量上限 ──
  maxFacts: 2000, // 事实条目上限（merge 超限时按重要度淘汰）
  maxScopeDepth: 8, // scopePath 最多保留层数
  maxStatementChars: 80, // statement 最多 code point 数
  maxScopeSegmentChars: 48, // scopePath 单段字符上限
  maxEntities: 8, // entities 最多个数
  maxEntityChars: 48, // 单个 entity 字符上限
  maxIdChars: 128, // 事实 id 字符上限
  maxProjectIdChars: 120, // projectId 字符上限
  maxLineageKeyChars: 120, // source.lineageKey 字符上限
  maxSeqs: 500, // source.seqs 最多保留序号数
  maxAliases: 4, // 近似合并保留的别名上限
  maxSources: 8, // 合并保留的来源上限
  maxSupersedeRefs: 8, // supersededBy 引用上限
  maxConflictRefs: 4, // conflictsWith 引用上限

  // ── 近似去重（merge）──
  mergeDiceThreshold: 0.8, // 同 scope 内 statement 归一化 Dice 阈值
  mergeEntityThreshold: 0.75, // 同 scope 内 entity Jaccard 阈值
  mergeEntityDiceFloor: 0.5, // 走实体通道时 statement Dice 的下限
  conflictDiceMin: 0.35, // 链接冲突关系时的最低 Dice
  approxScanLimit: 200, // 同 scope 近似去重最多扫描的最近事实数
})

/* -------------------------------------------------------------------------- */
/* 内部词表                                                                     */
/* -------------------------------------------------------------------------- */

/** 合法事实种类集合。 */
const FACT_KIND_SET = new Set(FACT_KINDS.map(kind => kind.id))

/** kind → 中文标签。 */
const FACT_KIND_LABEL = new Map(FACT_KINDS.map(kind => [kind.id, kind.label]))

/** 合法置信度集合。 */
const CONFIDENCE_SET = new Set(CONFIDENCES.map(confidence => confidence.id))

/** 置信度权重（排序用）。 */
const CONFIDENCE_RANK = new Map([
  ['high', 3],
  ['medium', 2],
  ['low', 1],
])

/** 合法状态集合（active / superseded / archived，以及 kg-store 的 rejected）。 */
const STATUS_SET = new Set([...FACT_STATUSES, 'rejected'])

/** 状态别名 → id。 */
const STATUS_ALIASES = new Map([
  ['当前', 'active'],
  ['有效', 'active'],
  ['过时', 'superseded'],
  ['已过时', 'superseded'],
  ['已取代', 'superseded'],
  ['被取代', 'superseded'],
  ['deprecated', 'superseded'],
  ['obsolete', 'superseded'],
  ['replaced', 'superseded'],
  ['archive', 'archived'],
  ['archived', 'archived'],
  ['归档', 'archived'],
  ['已归档', 'archived'],
  ['reject', 'rejected'],
  ['rejected', 'rejected'],
  ['否决', 'rejected'],
  ['已否决', 'rejected'],
])

/** kind 中文/同义写法 → id。 */
const KIND_ALIASES = new Map([
  ['goal', 'requirement'],
  ['需求', 'requirement'],
  ['目标', 'requirement'],
  ['要求', 'requirement'],
  ['rule', 'constraint'],
  ['约束', 'constraint'],
  ['规则', 'constraint'],
  ['限制', 'constraint'],
  ['architecture', 'structure'],
  ['结构', 'structure'],
  ['架构', 'structure'],
  ['选择', 'decision'],
  ['决定', 'decision'],
  ['方案', 'decision'],
  ['决策', 'decision'],
  ['deliverable', 'result'],
  ['交付', 'result'],
  ['结果', 'result'],
  ['结论', 'result'],
  ['outcome', 'result'],
  ['api', 'interface'],
  ['接口', 'interface'],
  ['契约', 'interface'],
  ['contract', 'interface'],
  ['约定', 'convention'],
  ['规范', 'convention'],
  ['惯例', 'convention'],
])

/** confidence 中文/同义写法 → id。 */
const CONFIDENCE_ALIASES = new Map([
  ['高', 'high'],
  ['中', 'medium'],
  ['低', 'low'],
  ['mid', 'medium'],
  ['normal', 'medium'],
  ['strong', 'high'],
  ['weak', 'low'],
])

/* -------------------------------------------------------------------------- */
/* 字段别名（大小写/下划线/连字符不敏感）                                        */
/* -------------------------------------------------------------------------- */

const STATEMENT_KEYS = ['statement', 'text', 'fact', 'content', 'claim', '事实', '陈述']
const KIND_KEYS = ['kind', 'factKind', 'factType', 'type', 'category', '种类', '类型']
const SCOPE_KEYS = ['scopePath', 'scope', 'path', 'hierarchy', '层级', '作用域', '路径']
const ENTITY_KEYS = ['entities', 'entity', 'keywords', 'tags', '实体', '关键实体']
const CONFIDENCE_KEYS = ['confidence', 'certainty', 'level', '置信度', '可信度']
const STATUS_KEYS = ['status', 'state', '状态']
const SOURCE_KEYS = ['source', '来源卡片']
const ID_KEYS = ['id', 'factId', 'fact_id', '事实id']
const PROJECT_KEYS = ['projectId', 'project', '项目id', '项目']
const VALID_FROM_KEYS = ['validFrom', 'validFromAt', '生效时间', '起始时间']
const VALID_UNTIL_KEYS = ['validUntil', 'validTo', '失效时间', '结束时间']
const SUPERSEDED_BY_KEYS = ['supersededBy', 'replacedBy', '取代者', '被取代为']
const CONFLICTS_KEYS = ['conflictsWith', 'conflictWith', 'contradicts', '冲突', '冲突事实']
const CREATED_AT_KEYS = ['createdAt', 'created', '创建时间']
const UPDATED_AT_KEYS = ['updatedAt', 'updated', '更新时间']
const LAST_USED_AT_KEYS = ['lastUsedAt', 'lastUsed', '最近使用时间']
const HIT_COUNT_KEYS = ['hitCount', 'hits', 'hitTimes', '命中次数']
const ALIASES_KEYS = ['aliases', 'alias', '同义表述', '别名']

/* -------------------------------------------------------------------------- */
/* 通用小工具                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * 是否为普通对象（排除 null / 数组）。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 判断结果。
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 把任意值压成一行文本：换行/制表符/连续空白折叠为单个空格并 trim。
 * @param {unknown} value - 任意值。
 * @returns {string} 一行文本。
 */
function cleanInline(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/gu, ' ').trim()
}

/**
 * 按 code point 安全截断（不拆分代理对，不加省略号）。
 * @param {string} text - 文本。
 * @param {number} maxChars - 最大 code point 数。
 * @returns {string} 截断结果。
 */
function truncateCodePoints(text, maxChars) {
  if (typeof text !== 'string' || text === '') return ''
  if (!Number.isFinite(maxChars) || maxChars <= 0) return ''
  let count = 0
  let index = 0
  while (index < text.length && count < maxChars) {
    const code = text.codePointAt(index)
    index += code !== undefined && code > 0xffff ? 2 : 1
    count += 1
  }
  return index >= text.length ? text : text.slice(0, index)
}

/**
 * 把文本折叠成一行并按 code point 截断。
 * @param {unknown} value - 任意值（非字符串/数字返回空串）。
 * @param {number} maxChars - 字符上限。
 * @returns {string} 清洗结果。
 */
function cleanText(value, maxChars) {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  return truncateCodePoints(cleanInline(String(value)), maxChars)
}

/**
 * 取第一个非空字符串（数字会转成字符串）。
 * @param {...unknown} values - 候选值。
 * @returns {string} 结果或空串。
 */
function pickString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

/**
 * 读取有限数字（数字或纯数字字符串），非法返回 null。
 * @param {unknown} value - 任意值。
 * @returns {number | null} 数字或 null。
 */
function readNumber(value) {
  let number = NaN
  if (typeof value === 'number') number = value
  else if (typeof value === 'string' && value.trim() !== '') number = Number(value.trim())
  if (!Number.isFinite(number)) return null
  return number
}

/**
 * 读取时间戳（毫秒，非负，四舍五入），非法/缺失返回 null。
 * @param {unknown} value - 任意值。
 * @returns {number | null} 时间戳或 null。
 */
function readTimestamp(value) {
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isFinite(time) && time >= 0 ? Math.round(time) : null
  }
  const number = readNumber(value)
  if (number === null || number < 0) return null
  return Math.round(number)
}

/**
 * 读取非负整数（数字或数字字符串），非法返回 null。
 * @param {unknown} value - 任意值。
 * @returns {number | null} 整数或 null。
 */
function readNonNegativeInt(value) {
  const number = readNumber(value)
  if (number === null || number < 0) return null
  return Math.round(number)
}

/**
 * 读取正整数，非法回退默认值。
 * @param {unknown} value - 任意值。
 * @param {number} fallback - 默认值。
 * @returns {number} 正整数。
 */
function readPositiveInt(value, fallback) {
  const number = readNumber(value)
  return number !== null && number >= 1 ? Math.floor(number) : fallback
}

/**
 * 读取闭区间浮点数，非法回退默认值。
 * @param {unknown} value - 任意值。
 * @param {number} fallback - 默认值。
 * @param {number} min - 下界。
 * @param {number} max - 上界。
 * @returns {number} 合法数字。
 */
function readBoundedNumber(value, fallback, min, max) {
  const number = readNumber(value)
  return number !== null && number >= min && number <= max ? number : fallback
}

/**
 * 读取整数并夹紧到 [min, max]；非法时返回 fallback。
 * @param {unknown} value - 任意值。
 * @param {number} fallback - 默认值。
 * @param {number} min - 下界。
 * @param {number} max - 上界。
 * @returns {number} 夹紧后的整数。
 */
function clampInt(value, fallback, min, max) {
  const number = readNonNegativeInt(value)
  if (number === null) return fallback
  return Math.min(max, Math.max(min, number))
}

/**
 * 保留 3 位小数（避免浮点噪声影响确定性比较）。
 * @param {number} value - 数字。
 * @returns {number} 四舍五入后的数字。
 */
function round3(value) {
  if (!Number.isFinite(value)) return 0
  return Math.round(value * 1000) / 1000
}

/**
 * 夹紧到 [0, 1] 并保留 3 位小数。
 * @param {number} value - 数字。
 * @returns {number} 夹紧后的权重。
 */
function clampWeight(value) {
  if (!Number.isFinite(value)) return 0
  return round3(Math.min(1, Math.max(0, value)))
}

/**
 * 与 locale 无关的字符串比较（确定性排序的基础）。
 * @param {string} a - 左值。
 * @param {string} b - 右值。
 * @returns {number} -1 / 0 / 1。
 */
function compareStrings(a, b) {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/**
 * 比较两个 scopePath 数组（父在前、同层按段字典序）。
 * @param {string[]} a - 左路径。
 * @param {string[]} b - 右路径。
 * @returns {number} 比较结果。
 */
function compareScopePaths(a, b) {
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const compared = compareStrings(a[index], b[index])
    if (compared !== 0) return compared
  }
  return a.length - b.length
}

/**
 * 计算两个数组的公共前缀长度。
 * @param {string[]} a - 左数组。
 * @param {string[]} b - 右数组。
 * @returns {number} 公共前缀长度。
 */
function commonPrefixLength(a, b) {
  const length = Math.min(a.length, b.length)
  let index = 0
  while (index < length && a[index] === b[index]) index += 1
  return index
}

/**
 * 判断路径是否以指定前缀开头（含相等）。
 * @param {string[]} prefix - 前缀路径。
 * @param {string[]} path - 待判断路径。
 * @returns {boolean} 是否前缀匹配。
 */
function isScopePrefix(prefix, path) {
  if (prefix.length > path.length) return false
  for (let index = 0; index < prefix.length; index += 1) {
    if (prefix[index] !== path[index]) return false
  }
  return true
}

/**
 * scopePath 数组 → 稳定的字符串键。
 * @param {string[]} path - 路径。
 * @returns {string} 键。
 */
function scopeKeyOf(path) {
  return path.join('/')
}

/**
 * 深比较两个归一化事实是否完全一致（字段顺序固定，可直接 JSON 比较）。
 * @param {object} a - 事实 A。
 * @param {object} b - 事实 B。
 * @returns {boolean} 是否一致。
 */
function factsEqual(a, b) {
  if (a === b) return true
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

/**
 * 把任意异常/输入安全转成字符串（绝不抛出）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本。
 */
function safeString(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/* -------------------------------------------------------------------------- */
/* 配置解析                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * 合并默认配置与调用方覆盖项，逐项校验非法值（坏值一律回退默认）。
 * @param {unknown} overrides - 调用方传入的部分配置（可为 undefined）。
 * @returns {typeof DEFAULT_GRAPH_CONFIG} 完整且合法的配置。
 */
function resolveConfig(overrides) {
  const source = isRecord(overrides) ? overrides : {}
  const d = DEFAULT_GRAPH_CONFIG
  return {
    maxFacts: readPositiveInt(source.maxFacts, d.maxFacts),
    maxScopeDepth: readPositiveInt(source.maxScopeDepth, d.maxScopeDepth),
    maxStatementChars: readPositiveInt(source.maxStatementChars, d.maxStatementChars),
    maxScopeSegmentChars: readPositiveInt(source.maxScopeSegmentChars, d.maxScopeSegmentChars),
    maxEntities: readPositiveInt(source.maxEntities, d.maxEntities),
    maxEntityChars: readPositiveInt(source.maxEntityChars, d.maxEntityChars),
    maxIdChars: readPositiveInt(source.maxIdChars, d.maxIdChars),
    maxProjectIdChars: readPositiveInt(source.maxProjectIdChars, d.maxProjectIdChars),
    maxLineageKeyChars: readPositiveInt(source.maxLineageKeyChars, d.maxLineageKeyChars),
    maxSeqs: readPositiveInt(source.maxSeqs, d.maxSeqs),
    maxAliases: readPositiveInt(source.maxAliases, d.maxAliases),
    maxSources: readPositiveInt(source.maxSources, d.maxSources),
    maxSupersedeRefs: readPositiveInt(source.maxSupersedeRefs, d.maxSupersedeRefs),
    maxConflictRefs: readPositiveInt(source.maxConflictRefs, d.maxConflictRefs),
    mergeDiceThreshold: readBoundedNumber(source.mergeDiceThreshold, d.mergeDiceThreshold, 0, 1),
    mergeEntityThreshold: readBoundedNumber(source.mergeEntityThreshold, d.mergeEntityThreshold, 0, 1),
    mergeEntityDiceFloor: readBoundedNumber(source.mergeEntityDiceFloor, d.mergeEntityDiceFloor, 0, 1),
    conflictDiceMin: readBoundedNumber(source.conflictDiceMin, d.conflictDiceMin, 0, 1),
    approxScanLimit: readPositiveInt(source.approxScanLimit, d.approxScanLimit),
  }
}

/* -------------------------------------------------------------------------- */
/* 字段归一化                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * 归一化字段名：大小写、空格、下划线、连字符都不敏感。
 * @param {string} key - 原始字段名。
 * @returns {string} 归一化字段名。
 */
function normalizeFieldKey(key) {
  return String(key).toLowerCase().replace(/[\s_-]+/gu, '')
}

/**
 * 按别名读取条目字段（大小写/下划线/连字符不敏感，取第一个命中的别名）。
 * @param {Record<string, unknown>} record - 原始对象。
 * @param {string[]} keys - 字段别名（优先顺序）。
 * @returns {unknown} 字段值。
 */
function readFieldValue(record, keys) {
  if (!isRecord(record)) return undefined
  // 快路径：规范字段名直接命中（绝大多数事实走这里）。
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key)) return record[key]
  }
  const normalized = new Map()
  for (const [key, value] of Object.entries(record)) {
    const canonical = normalizeFieldKey(key)
    if (!normalized.has(canonical)) normalized.set(canonical, value)
  }
  for (const key of keys) {
    const canonical = normalizeFieldKey(key)
    if (normalized.has(canonical)) return normalized.get(canonical)
  }
  return undefined
}

/**
 * 归一化 statement：折叠空白 + 按 code point 截断。
 * @param {unknown} value - 原始值。
 * @param {number} maxChars - 字符上限。
 * @returns {string} 归一化后陈述（空串表示非法）。
 */
function normalizeStatement(value, maxChars) {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  return truncateCodePoints(cleanInline(String(value)), maxChars)
}

/**
 * 把 kind 映射到合法 id；非法返回 null（调用方跳过该条）。
 * @param {unknown} value - 原始 kind。
 * @returns {string | null} 合法 kind 或 null。
 */
function normalizeKind(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '') return null
  const lower = text.toLowerCase()
  if (FACT_KIND_SET.has(lower)) return lower
  const compact = lower.replace(/[\s_-]+/gu, '')
  if (FACT_KIND_SET.has(compact)) return compact
  return KIND_ALIASES.get(lower) ?? KIND_ALIASES.get(compact) ?? null
}

/**
 * 归一化 confidence：非法/缺失 → 'medium'。
 * @param {unknown} value - 原始值。
 * @returns {'high' | 'medium' | 'low'} 置信度。
 */
function normalizeConfidence(value) {
  if (typeof value !== 'string') return 'medium'
  const text = value.trim()
  if (text === '') return 'medium'
  const lower = text.toLowerCase()
  if (CONFIDENCE_SET.has(lower)) return lower
  const compact = lower.replace(/[\s_-]+/gu, '')
  if (CONFIDENCE_SET.has(compact)) return compact
  return CONFIDENCE_ALIASES.get(text) ?? CONFIDENCE_ALIASES.get(lower) ?? CONFIDENCE_ALIASES.get(compact) ?? 'medium'
}

/**
 * 归一化 status：合法值 active/superseded/archived；非法/缺失 → 'active'。
 * @param {unknown} value - 原始值。
 * @returns {'active' | 'superseded' | 'archived'} 状态。
 */
function normalizeStatus(value) {
  if (typeof value !== 'string') return 'active'
  const lower = value.trim().toLowerCase()
  if (lower === '') return 'active'
  if (STATUS_SET.has(lower)) return lower
  const compact = lower.replace(/[\s_-]+/gu, '')
  if (STATUS_SET.has(compact)) return compact
  return STATUS_ALIASES.get(lower) ?? STATUS_ALIASES.get(compact) ?? 'active'
}

/**
 * 归一化 scopePath：数组或带分隔符字符串 → 干净的相对层级路径。
 * @param {unknown} value - 原始值。
 * @param {number} maxDepth - 最多保留层数。
 * @param {number} maxSegmentChars - 单段字符上限。
 * @returns {string[]} 路径段数组。
 */
function normalizeScopePath(value, maxDepth, maxSegmentChars) {
  let parts = []
  if (Array.isArray(value)) {
    parts = value
  } else if (typeof value === 'string' && value.trim() !== '') {
    parts = value.trim().split(/\s*(?:\/|>|→|::|、|，|,|;|；|\|)\s*/u)
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    parts = [String(value)]
  }
  const path = []
  for (const part of parts) {
    if (typeof part !== 'string' && typeof part !== 'number') continue
    let segment = cleanInline(String(part))
    segment = segment.replace(/^(?:\.?\/+)+/u, '').replace(/\/+$/u, '')
    segment = truncateCodePoints(segment, maxSegmentChars)
    if (segment === '' || segment === '.' || segment === '..') continue
    if (path.includes(segment)) continue
    path.push(segment)
    if (path.length >= maxDepth) break
  }
  return path
}

/**
 * 归一化 entities：字符串/数组 → 去重（大小写不敏感）、清洗、限量。
 * @param {unknown} value - 原始值。
 * @param {number} maxCount - 最多保留个数。
 * @param {number} maxChars - 单个实体的字符上限。
 * @returns {string[]} 实体数组（保留首次出现的写法）。
 */
function normalizeEntities(value, maxCount, maxChars) {
  const entities = []
  const seen = new Set()
  /**
   * 追加一个实体（大小写不敏感去重）。
   * @param {unknown} raw - 原始实体。
   */
  const push = raw => {
    if (typeof raw !== 'string' && typeof raw !== 'number') return
    const text = truncateCodePoints(cleanInline(String(raw)), maxChars)
    if (text === '') return
    const key = text.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    entities.push(text)
  }
  const walk = raw => {
    if (typeof raw === 'string') {
      for (const part of raw.split(/[,，、;；|/]+/u)) push(part)
      return
    }
    if (Array.isArray(raw)) {
      for (const item of raw) walk(item)
      return
    }
    if (isRecord(raw)) push(pickString(raw.name, raw.text, raw.id))
  }
  walk(value)
  return entities.slice(0, maxCount)
}

/**
 * 归一化 projectId（顶层与 source 共用）。
 * @param {unknown} value - 原始值。
 * @param {number} maxChars - 字符上限。
 * @returns {string} projectId（缺失为空串）。
 */
function normalizeProjectId(value, maxChars) {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  return truncateCodePoints(cleanInline(String(value)), maxChars)
}

/**
 * 归一化 lineageKey（卡片血统稳定标识）。
 * @param {unknown} value - 原始值。
 * @param {number} maxChars - 字符上限。
 * @returns {string} lineageKey（缺失为空串）。
 */
function normalizeLineageKey(value, maxChars) {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  return truncateCodePoints(cleanInline(String(value)), maxChars)
}

/**
 * 归一化 seqs（对话序号数组）：去重升序、限量。
 * @param {unknown} value - 原始值（数组 / 逗号分隔字符串 / 数字）。
 * @param {number} maxCount - 最多保留个数。
 * @returns {number[]} 序号数组。
 */
function normalizeSeqs(value, maxCount) {
  const seqs = []
  const push = raw => {
    const number = readNonNegativeInt(raw)
    if (number === null || seqs.includes(number)) return
    seqs.push(number)
  }
  if (Array.isArray(value)) {
    for (const item of value) push(item)
  } else if (typeof value === 'string') {
    for (const part of value.split(/[,，、;；\s]+/u)) push(part)
  } else if (typeof value === 'number') {
    push(value)
  }
  return seqs.sort((a, b) => a - b).slice(0, maxCount)
}

/**
 * 归一化 importance（存储层排序用，0~1）；非法/缺失返回 null。
 * @param {unknown} value - 原始值。
 * @returns {number | null} importance 或 null。
 */
function normalizeImportance(value) {
  const number = readNumber(value)
  if (number === null || number < 0 || number > 1) return null
  return round3(number)
}

/**
 * 归一化事实 id：字符串/数字 → 清洗后的非空 id；非法返回 null。
 * @param {unknown} value - 原始值。
 * @param {number} maxChars - 字符上限。
 * @returns {string | null} 事实 id 或 null。
 */
function normalizeFactId(value, maxChars) {
  let text = ''
  if (typeof value === 'string') text = value
  else if (typeof value === 'number' && Number.isFinite(value)) text = String(Math.round(value))
  if (text === '') return null
  const cleaned = text.trim().replace(/[\u0000-\u001f\u007f]+/gu, '')
  if (cleaned === '') return null
  return truncateCodePoints(cleaned, maxChars)
}

/**
 * 归一化 id 引用列表（supersededBy / conflictsWith）。
 * @param {unknown} value - 字符串 / 数组 / 对象数组。
 * @param {number} maxCount - 最多保留个数。
 * @returns {string[]} id 数组（去重、保序）。
 */
function normalizeIdList(value, maxCount) {
  const list = []
  const push = raw => {
    if (typeof raw === 'string') {
      const id = raw.trim()
      if (id !== '' && !list.includes(id)) list.push(id)
      return
    }
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      const id = String(Math.round(raw))
      if (!list.includes(id)) list.push(id)
      return
    }
    if (isRecord(raw)) push(raw.id ?? raw.factId ?? raw.fact_id)
  }
  if (Array.isArray(value)) {
    for (const item of value) push(item)
  } else {
    push(value)
  }
  return list.slice(0, maxCount)
}

/**
 * 归一化来源对象（source）：容忍对象/字符串/数字，扩展字段可选。
 * @param {unknown} value - 原始来源值。
 * @param {typeof DEFAULT_GRAPH_CONFIG} cfg - 已解析配置。
 * @returns {object} 归一化来源对象。
 */
function normalizeSourceRecord(value, cfg) {
  let cardId = ''
  let turn = null
  let at = null
  let lineageKey = ''
  let seqs = []
  let projectId = ''
  let sessionId = ''
  if (isRecord(value)) {
    cardId = pickString(value.cardId, value.cardid, value.sourceCardId, value.id, value.card)
    turn = readNonNegativeInt(value.turn)
    at = readTimestamp(value.at) ?? readTimestamp(value.time) ?? readTimestamp(value.createdAt)
    lineageKey = normalizeLineageKey(value.lineageKey ?? value.lineage, cfg.maxLineageKeyChars)
    seqs = normalizeSeqs(value.seqs ?? value.sequences, cfg.maxSeqs)
    projectId = normalizeProjectId(value.projectId ?? value.project, cfg.maxProjectIdChars)
    sessionId = normalizeProjectId(value.sessionId ?? value.session, cfg.maxProjectIdChars)
  } else if (typeof value === 'string') {
    cardId = cleanInline(value)
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    cardId = String(Math.round(value))
  }
  const source = { cardId, turn, at: at ?? 0 }
  if (lineageKey !== '') source.lineageKey = lineageKey
  if (seqs.length > 0) source.seqs = seqs
  if (projectId !== '') source.projectId = projectId
  if (sessionId !== '') source.sessionId = sessionId
  return source
}

/**
 * 来源对象的稳定去重键。
 * @param {object} source - 归一化来源。
 * @returns {string} 键。
 */
function sourceKeyOf(source) {
  return `${source.cardId}\u0000${source.turn === null ? '' : source.turn}\u0000${source.at}`
}

/**
 * 合并来源列表：去重、保序、限量。
 * @param {object[]} list - 来源列表。
 * @param {number} maxCount - 上限。
 * @returns {object[]} 合并结果。
 */
function dedupeSources(list, maxCount) {
  const result = []
  const seen = new Set()
  for (const source of list) {
    if (!isRecord(source)) continue
    const key = sourceKeyOf(source)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(source)
    if (result.length >= maxCount) break
  }
  return result
}

/**
 * 归一化别名列表：清洗成 statement 形态、去重、排除主陈述、限量。
 * @param {unknown} value - 原始值。
 * @param {string} primary - 主 statement。
 * @param {typeof DEFAULT_GRAPH_CONFIG} cfg - 已解析配置。
 * @returns {string[]} 别名数组。
 */
function normalizeAliases(value, primary, cfg) {
  const list = []
  const push = raw => {
    const text = normalizeStatement(raw, cfg.maxStatementChars)
    if (text === '' || text === primary) return
    if (list.includes(text)) return
    list.push(text)
  }
  if (Array.isArray(value)) {
    for (const item of value) push(item)
  } else {
    push(value)
  }
  return list.slice(0, cfg.maxAliases)
}

/* -------------------------------------------------------------------------- */
/* 事实归一化                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * 归一化一条事实（内部版本，复用已解析配置）。
 *
 * 规则（与 lib/extract.js 一致并向后兼容其 v15.1 扩展字段）：
 * - statement 折叠空白并截断；kind 必须合法（否则返回 null 由调用方跳过）；
 * - scopePath 清洗为相对层级路径（≤ maxScopeDepth 段）；
 * - entities 去重（大小写不敏感）≤ maxEntities；
 * - confidence 非法 → medium；status 缺省 active（支持 archived）；
 * - source 校验/扩展（cardId/turn/at/lineageKey/seqs/projectId/sessionId）；
 * - projectId / validFrom / validUntil / supersededBy / conflictsWith /
 *   createdAt / updatedAt / lastUsedAt / hitCount / aliases / sources 透传并容错；
 * - 缺 id 时用 `statement + scopePath + sourceCardId` 稳定派生（与 extract.factId 一致）。
 *
 * @param {unknown} raw - 原始事实。
 * @param {typeof DEFAULT_GRAPH_CONFIG} cfg - 已解析配置。
 * @returns {object | null} 归一化事实或 null（非法输入）。
 */
function normalizeFactWithConfig(raw, cfg) {
  if (!isRecord(raw)) return null

  const statement = normalizeStatement(readFieldValue(raw, STATEMENT_KEYS), cfg.maxStatementChars)
  if (statement === '') return null

  const kind = normalizeKind(readFieldValue(raw, KIND_KEYS))
  if (kind === null) return null

  const scopePath = normalizeScopePath(readFieldValue(raw, SCOPE_KEYS), cfg.maxScopeDepth, cfg.maxScopeSegmentChars)
  const entities = normalizeEntities(readFieldValue(raw, ENTITY_KEYS), cfg.maxEntities, cfg.maxEntityChars)
  const confidence = normalizeConfidence(readFieldValue(raw, CONFIDENCE_KEYS))
  const status = normalizeStatus(readFieldValue(raw, STATUS_KEYS))

  // ── source（主来源 + 全部来源）──
  const rawSource = readFieldValue(raw, SOURCE_KEYS)
  const primary = normalizeSourceRecord(rawSource, cfg)
  if (primary.cardId === '') primary.cardId = pickString(raw.cardId, raw.sourceCardId, raw.sourceId)
  if (primary.turn === null) primary.turn = readNonNegativeInt(raw.turn)
  if (primary.at === 0) primary.at = readTimestamp(raw.at) ?? 0
  const rawSources = Array.isArray(raw.sources) ? raw.sources.map(item => normalizeSourceRecord(item, cfg)) : []
  const sources = dedupeSources([primary, ...rawSources], cfg.maxSources)

  // ── 时间/生存字段 ──
  const createdAt = readTimestamp(readFieldValue(raw, CREATED_AT_KEYS)) ?? primary.at
  const updatedAt = readTimestamp(readFieldValue(raw, UPDATED_AT_KEYS)) ?? createdAt
  const validFrom = readTimestamp(readFieldValue(raw, VALID_FROM_KEYS)) ?? createdAt
  const rawValidUntil = readFieldValue(raw, VALID_UNTIL_KEYS)
  const validUntil = rawValidUntil === undefined || rawValidUntil === null || rawValidUntil === ''
    ? null
    : readTimestamp(rawValidUntil)
  const rawLastUsedAt = readFieldValue(raw, LAST_USED_AT_KEYS)
  const lastUsedAt = rawLastUsedAt === undefined || rawLastUsedAt === null || rawLastUsedAt === ''
    ? null
    : readTimestamp(rawLastUsedAt)
  const hitCount = readNonNegativeInt(readFieldValue(raw, HIT_COUNT_KEYS)) ?? 0

  // ── 项目与关系字段 ──
  const projectId = normalizeProjectId(readFieldValue(raw, PROJECT_KEYS), cfg.maxProjectIdChars)
    || normalizeProjectId(primary.projectId, cfg.maxProjectIdChars)
  const id = normalizeFactId(readFieldValue(raw, ID_KEYS), cfg.maxIdChars)
    ?? factId(statement, scopePath, primary.cardId)
  const supersededBy = normalizeIdList(readFieldValue(raw, SUPERSEDED_BY_KEYS), cfg.maxSupersedeRefs)
    .filter(ref => ref !== id)
  const conflictsWith = normalizeIdList(readFieldValue(raw, CONFLICTS_KEYS), cfg.maxConflictRefs)
    .filter(ref => ref !== id)

  const aliases = normalizeAliases(readFieldValue(raw, ALIASES_KEYS), statement, cfg)

  // 字段顺序固定：serialize / 深比较依赖该顺序。
  const fact = {
    id,
    statement,
    kind,
    scopePath,
    entities,
    confidence,
    source: sources[0],
    status,
    projectId,
    validFrom,
    validUntil,
    supersededBy,
    conflictsWith,
    createdAt,
    updatedAt,
    lastUsedAt,
    hitCount,
    aliases,
    sources,
  }
  // 存储层可选字段（kg-store 的 pinned/importance）：有值才出现，保证往返不丢。
  if (raw.pinned === true) fact.pinned = true
  const importance = normalizeImportance(raw.importance)
  if (importance !== null) fact.importance = importance
  return fact
}

/**
 * 归一化一条事实（公开版本）：非法输入（非对象、缺 statement、非法 kind 等）返回 null。
 *
 * 绝不抛出；对 `lib/extract.js` 产出的 v15.1 事实向后兼容（缺失字段走安全缺省）。
 *
 * @param {unknown} fact - 原始事实。
 * @param {object} [opts] - 可覆盖 maxScopeDepth / maxEntities / maxStatementChars 等配置。
 * @returns {object | null} 归一化事实或 null。
 */
export function normalizeFact(fact, opts = {}) {
  try {
    return normalizeFactWithConfig(fact, resolveConfig(opts))
  } catch {
    return null
  }
}

/* -------------------------------------------------------------------------- */
/* 图容器                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * 归一化 meta 对象。
 * @param {unknown} raw - 原始 meta。
 * @returns {{ createdAt: number, updatedAt: number, revision: number }} 归一化 meta。
 */
function normalizeMeta(raw) {
  const source = isRecord(raw) ? raw : {}
  const createdAt = readTimestamp(source.createdAt) ?? 0
  const updatedAt = readTimestamp(source.updatedAt) ?? createdAt
  const revision = readNonNegativeInt(source.revision) ?? 0
  return { createdAt, updatedAt, revision }
}

/**
 * 创建空图。
 * @param {{ now?: number }} [opts] - 可选创建时间（缺省 0，保证确定性）。
 * @returns {{ version: number, facts: object, edges: object, scopes: object, meta: object }} 空图。
 */
export function emptyGraph(opts = {}) {
  const source = isRecord(opts) ? opts : {}
  const now = readTimestamp(source.now) ?? 0
  return {
    version: GRAPH_VERSION,
    facts: {},
    meta: { createdAt: now, updatedAt: now, revision: 0 },
  }
}

/**
 * 把任意输入整理成合法图（坏输入回退空图，不抛错）。
 *
 * 事实逐条归一化（非法跳过）；edges/scopes 字段（旧图谱数据）直接忽略。
 *
 * @param {unknown} raw - 任意图对象。
 * @returns {{ version: number, facts: object, meta: object }} 合法信息库数据。
 */
function ensureGraph(raw) {
  if (!isRecord(raw)) return emptyGraph()
  const cfg = resolveConfig()
  const factsSource = isRecord(raw.facts) ? Object.values(raw.facts) : Array.isArray(raw.facts) ? raw.facts : []
  const facts = {}
  let processed = 0
  const processLimit = Math.max(1, cfg.maxFacts * 4) // 防止畸形输入无限处理
  for (const item of factsSource) {
    if (processed >= processLimit) break
    processed += 1
    const fact = normalizeFactWithConfig(item, cfg)
    if (fact === null) continue
    if (facts[fact.id] === undefined) facts[fact.id] = fact
  }
  return {
    version: GRAPH_VERSION,
    facts,
    meta: normalizeMeta(raw.meta),
  }
}

/* -------------------------------------------------------------------------- */
/* 邻接/度数工具                                                                */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* 合并事实                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * 把「疑似同一事实」的输入整理成事实数组（容忍数组/可迭代/单对象/空值）。
 * @param {unknown} value - 输入。
 * @returns {unknown[]} 待归一化的事实数组。
 */
function toFactInputList(value) {
  if (value === null || value === undefined) return []
  if (Array.isArray(value)) return value
  if (typeof value === 'string') return []
  if (typeof value === 'object' && typeof value[Symbol.iterator] === 'function') {
    try {
      return Array.from(value)
    } catch {
      return []
    }
  }
  return [value]
}

/**
 * 计算 statement 归一化键（小写、去标点/空白），用于完全重复与近似去重。
 * @param {string} statement - 陈述。
 * @returns {string} 归一化键。
 */
function normalizeStatementKey(statement) {
  if (typeof statement !== 'string') return ''
  return statement
    .toLowerCase()
    .replace(/[\s,，。.;；:：!！?？、"'“”‘’()（）[\]【】{}<>《》/\\|_-]+/gu, '')
}

/**
 * 计算 statement 的字符 bigram 频次表（中文/英文通用，确定性）。
 * @param {string} statement - 陈述。
 * @returns {Map<string, number>} bigram → 次数。
 */
function statementBigrams(statement) {
  const text = normalizeStatementKey(statement)
  const grams = new Map()
  if (text === '') return grams
  if (text.length === 1) {
    grams.set(text, 1)
    return grams
  }
  for (let index = 0; index + 1 < text.length; index += 1) {
    const gram = text.slice(index, index + 2)
    grams.set(gram, (grams.get(gram) ?? 0) + 1)
  }
  return grams
}

/**
 * 提取 statement 归一化键中的数字签名（逗号分隔）。
 *
 * 近似合并时用于保护「只差数字」的事实（如「端口 8080」vs「端口 9090」）不被误并。
 * @param {string} statement - 陈述。
 * @returns {string} 数字签名（无数字为空串）。
 */
function statementDigitKey(statement) {
  const numbers = normalizeStatementKey(statement).match(/\d+/gu)
  return numbers === null ? '' : numbers.join(',')
}

/**
 * 由 bigram 频次表计算 Dice 系数（2|A∩B| / (|A|+|B|)）。
 * @param {Map<string, number>} a - A 的 bigram 表。
 * @param {Map<string, number>} b - B 的 bigram 表。
 * @returns {number} Dice 系数（0~1）。
 */
function diceFromBigrams(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  let intersection = 0
  for (const [gram, count] of small) {
    const other = large.get(gram)
    if (other !== undefined) intersection += Math.min(count, other)
  }
  const total = [...a.values()].reduce((sum, count) => sum + count, 0)
    + [...b.values()].reduce((sum, count) => sum + count, 0)
  return total === 0 ? 0 : (2 * intersection) / total
}

/**
 * 计算两个实体集合的 Jaccard 系数（大小写不敏感）。
 * @param {Set<string>} a - 实体集合 A。
 * @param {Set<string>} b - 实体集合 B。
 * @returns {number} Jaccard 系数（0~1）。
 */
function jaccardOfSets(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  let intersection = 0
  for (const item of small) if (large.has(item)) intersection += 1
  const union = a.size + b.size - intersection
  return union === 0 ? 0 : intersection / union
}

/**
 * 合并两条「同一事实」记录（保留既有 id/statement/kind/scopePath）。
 *
 * @param {object} existing - 图中既有事实。
 * @param {object} incoming - 新归一化事实。
 * @param {typeof DEFAULT_GRAPH_CONFIG} cfg - 已解析配置。
 * @returns {{ fact: object, changed: boolean, supersededNow: boolean }} 合并结果。
 */
function mergeFactRecords(existing, incoming, cfg) {
  // 实体并集（大小写不敏感去重，保留既有写法优先）。
  const entities = existing.entities.slice()
  const entitySeen = new Set(entities.map(entity => entity.toLowerCase()))
  for (const entity of incoming.entities) {
    if (entities.length >= cfg.maxEntities) break
    const key = entity.toLowerCase()
    if (entitySeen.has(key)) continue
    entitySeen.add(key)
    entities.push(entity)
  }

  // 别名并集：既有别名 + 新陈述 + 新别名（排除主陈述）。
  const aliases = []
  const aliasSeen = new Set()
  const pushAlias = raw => {
    const text = normalizeStatement(raw, cfg.maxStatementChars)
    if (text === '' || text === existing.statement || aliasSeen.has(text)) return
    aliasSeen.add(text)
    aliases.push(text)
  }
  for (const alias of existing.aliases) pushAlias(alias)
  pushAlias(incoming.statement)
  for (const alias of incoming.aliases) pushAlias(alias)

  // 来源并集（既有来源在前）。
  const sources = dedupeSources(
    [...existing.sources, ...incoming.sources, incoming.source],
    cfg.maxSources,
  )

  // 置信度取高者；状态非 active 粘滞（archived/superseded 不会被一次 active 覆盖）。
  const confidence = (CONFIDENCE_RANK.get(incoming.confidence) ?? 0) > (CONFIDENCE_RANK.get(existing.confidence) ?? 0)
    ? incoming.confidence
    : existing.confidence
  const status = existing.status !== 'active' ? existing.status : incoming.status
  const supersededNow = existing.status === 'active' && status !== 'active'

  // 引用并集（去重、排除自身）。
  const mergeRefs = (left, right, max) => {
    const list = []
    for (const ref of [...left, ...right]) {
      if (typeof ref !== 'string' || ref === '' || ref === existing.id || list.includes(ref)) continue
      list.push(ref)
      if (list.length >= max) break
    }
    return list
  }

  // 时间字段：createdAt/validFrom 取最早已知值（0 视为未知），updatedAt 取最新。
  const minKnown = (left, right) => {
    if (left === 0 || left === null || left === undefined) return right ?? 0
    if (right === 0 || right === null || right === undefined) return left
    return Math.min(left, right)
  }
  const maxKnown = (left, right) => Math.max(left ?? 0, right ?? 0)
  let validUntil = null
  if (existing.validUntil !== null && incoming.validUntil !== null) {
    validUntil = Math.max(existing.validUntil, incoming.validUntil)
  }
  let lastUsedAt = null
  if (existing.lastUsedAt !== null || incoming.lastUsedAt !== null) {
    lastUsedAt = Math.max(existing.lastUsedAt ?? 0, incoming.lastUsedAt ?? 0)
  }

  const fact = {
    id: existing.id,
    statement: existing.statement,
    kind: existing.kind,
    scopePath: existing.scopePath,
    entities,
    confidence,
    source: sources[0],
    status,
    projectId: existing.projectId !== '' ? existing.projectId : incoming.projectId,
    validFrom: minKnown(existing.validFrom, incoming.validFrom),
    validUntil,
    supersededBy: mergeRefs(existing.supersededBy, incoming.supersededBy, cfg.maxSupersedeRefs),
    conflictsWith: mergeRefs(existing.conflictsWith, incoming.conflictsWith, cfg.maxConflictRefs),
    createdAt: minKnown(existing.createdAt, incoming.createdAt),
    updatedAt: maxKnown(existing.updatedAt, incoming.updatedAt),
    lastUsedAt,
    hitCount: Math.max(existing.hitCount ?? 0, incoming.hitCount ?? 0),
    aliases: aliases.slice(0, cfg.maxAliases),
    sources,
  }
  const existingImportance = normalizeImportance(existing.importance)
  const incomingImportance = normalizeImportance(incoming.importance)
  if (existing.pinned === true || incoming.pinned === true) fact.pinned = true
  if (existingImportance !== null || incomingImportance !== null) {
    fact.importance = Math.max(existingImportance ?? 0, incomingImportance ?? 0)
  }
  return { fact, changed: !factsEqual(existing, fact), supersededNow }
}

/**
 * 合并一批新事实进图（自动去重 / 近似归并 / 上限淘汰）。
 *
 * 去重顺序：
 * 1. 同 `id` → 合并字段；
 * 2. 同 `(归一化 statement, scopePath)` → 合并字段（不同来源的同一事实）；
 * 3. 同 scopePath 内近似：statement 归一化后 Dice ≥ mergeDiceThreshold，或
 *    实体 Jaccard ≥ mergeEntityThreshold 且 Dice ≥ mergeEntityDiceFloor → 归并，
 *    保留 aliases 与全部 source；不同表述的独立事实**不会**被强行合并。
 *
 * 合并结果保证：完全重复不计新增（skipped）；新事实 added；字段有更新 merged；
 * 状态转为 superseded/archived 计入 superseded；超 maxFacts 时按重要度淘汰计入
 * **条件字段** `stats.pruned`（仅在有淘汰时出现，其余情况 stats 严格为
 * `{added, merged, skipped, superseded}`）。
 *
 * @param {object} graph - 现有图（坏输入视为空图）。
 * @param {unknown} newFacts - 新事实（数组/可迭代/单对象）。
 * @param {object} [opts] - `{ now?, maxFacts?, ...配置覆盖, linkConflicts? }`。
 * @returns {{ graph: object, stats: { added: number, merged: number, skipped: number, superseded: number, pruned?: number } }} 新图与统计。
 */
export function mergeFacts(graph, newFacts, opts = {}) {
  /** 统计（键顺序固定，便于测试/序列化）。 */
  const stats = { added: 0, merged: 0, skipped: 0, superseded: 0 }
  try {
    const cfg = resolveConfig(opts)
    const base = ensureGraph(graph)
    const now = readTimestamp(opts.now)
    const items = toFactInputList(newFacts)

    // 工作副本：既有事实浅拷贝（事实对象保持不可变约定，只在需要时整体替换）。
    const facts = { ...base.facts }
    const logicalIndex = new Map() // normalizeStatementKey + \0 + scopeKey → id
    /** scopeKey → 最近登记的同 scope 事实 entry 数组（近似去重索引）。 */
    const scopeBuckets = new Map()
    /** id → bucket entry（用于更新 updatedAt/entitySet）。 */
    const bucketEntries = new Map()

    /**
     * 登记一条事实到近似去重索引。
     * @param {object} fact - 归一化事实。
     */
    const register = fact => {
      const key = scopeKeyOf(fact.scopePath)
      let bucket = scopeBuckets.get(key)
      if (bucket === undefined) {
        bucket = []
        scopeBuckets.set(key, bucket)
      }
      const entry = {
        id: fact.id,
        grams: statementBigrams(fact.statement),
        digits: statementDigitKey(fact.statement),
        entitySet: new Set(fact.entities.map(entity => entity.toLowerCase())),
        updatedAt: fact.updatedAt,
      }
      // 同一 id 重复登记时替换旧 entry。
      const previous = bucketEntries.get(fact.id)
      if (previous !== undefined) {
        bucket[previous.bucketIndex] = entry
      } else {
        entry.bucketIndex = bucket.length
        bucket.push(entry)
      }
      bucketEntries.set(fact.id, entry)
      // 限制桶内存：只保留最近 approxScanLimit * 2 条（确定性淘汰最旧）。
      if (bucket.length > cfg.approxScanLimit * 2) {
        const removeCount = bucket.length - cfg.approxScanLimit * 2
        for (const removed of bucket.slice(0, removeCount)) {
          if (removed !== undefined) bucketEntries.delete(removed.id)
        }
        bucket.splice(0, removeCount)
        for (let index = 0; index < bucket.length; index += 1) bucket[index].bucketIndex = index
      }
    }

    for (const fact of Object.values(facts)) {
      const logicalKey = `${normalizeStatementKey(fact.statement)}\u0000${scopeKeyOf(fact.scopePath)}`
      if (!logicalIndex.has(logicalKey)) logicalIndex.set(logicalKey, fact.id)
      register(fact)
    }

    /**
     * 在同一个 scope 桶内找最相似的既有事实（近似去重）。
     * @param {object} incoming - 新事实。
     * @param {Map<string, number>} incomingGrams - 新事实 statement bigram 表。
     * @param {Set<string>} incomingEntitySet - 新事实实体集合。
     * @returns {string | null} 最相似事实 id 或 null。
     */
    const findApproximate = (incoming, incomingGrams, incomingDigits, incomingEntitySet) => {
      const bucket = scopeBuckets.get(scopeKeyOf(incoming.scopePath))
      if (bucket === undefined || bucket.length === 0) return null
      let bestId = null
      let bestDice = 0
      let bestJaccard = 0
      let bestUpdatedAt = -1
      const limit = Math.min(bucket.length, cfg.approxScanLimit)
      // 从最近登记的事实向前扫描（新事实更可能与近期事实重复）。
      for (let offset = 0; offset < limit; offset += 1) {
        const entry = bucket[bucket.length - 1 - offset]
        if (entry === undefined || entry.id === incoming.id) continue
        // 只差数字的表述视为不同事实（防「端口 8080/9090」类误并）。
        if (entry.digits !== incomingDigits) continue
        const dice = diceFromBigrams(incomingGrams, entry.grams)
        const jaccard = jaccardOfSets(incomingEntitySet, entry.entitySet)
        const qualified = dice >= cfg.mergeDiceThreshold
          || (jaccard >= cfg.mergeEntityThreshold && dice >= cfg.mergeEntityDiceFloor)
        if (!qualified) continue
        const better = dice > bestDice
          || (dice === bestDice && jaccard > bestJaccard)
          || (dice === bestDice && jaccard === bestJaccard && entry.updatedAt > bestUpdatedAt)
          || (dice === bestDice && jaccard === bestJaccard && entry.updatedAt === bestUpdatedAt
            && (bestId === null || compareStrings(entry.id, bestId) < 0))
        if (better) {
          bestId = entry.id
          bestDice = dice
          bestJaccard = jaccard
          bestUpdatedAt = entry.updatedAt
        }
      }
      return bestId
    }

    // ── 逐条处理新事实 ──
    for (const item of items) {
      const incoming = normalizeFactWithConfig(item, cfg)
      if (incoming === null) {
        stats.skipped += 1
        continue
      }
      const incomingKey = normalizeStatementKey(incoming.statement)
      const logicalKey = `${incomingKey}\u0000${scopeKeyOf(incoming.scopePath)}`

      // 1) 同 id / 同 (statement, scope) / 同 scope 近似 → 合并。
      let targetId = facts[incoming.id] !== undefined
        ? incoming.id
        : logicalIndex.get(logicalKey) ?? null
      let incomingGrams = null
      let incomingEntitySet = null
      if (targetId === null) {
        incomingGrams = statementBigrams(incoming.statement)
        incomingEntitySet = new Set(incoming.entities.map(entity => entity.toLowerCase()))
        targetId = findApproximate(incoming, incomingGrams, statementDigitKey(incoming.statement), incomingEntitySet)
      }

      if (targetId !== null && facts[targetId] !== undefined) {
        const { fact, changed, supersededNow } = mergeFactRecords(facts[targetId], incoming, cfg)
        facts[targetId] = fact
        if (supersededNow) stats.superseded += 1
        if (changed) stats.merged += 1
        else stats.skipped += 1
        // 近似归并后，新表述也纳入逻辑索引，后续同表述可直接命中。
        if (changed && !logicalIndex.has(logicalKey)) logicalIndex.set(logicalKey, targetId)
        const entry = bucketEntries.get(targetId)
        if (entry !== undefined) {
          entry.updatedAt = fact.updatedAt
          entry.entitySet = new Set(fact.entities.map(entity => entity.toLowerCase()))
        }
        continue
      }

      // 2) 新节点。
      facts[incoming.id] = incoming
      if (!logicalIndex.has(logicalKey)) logicalIndex.set(logicalKey, incoming.id)
      register(incoming)
      stats.added += 1
      if (incoming.status !== 'active') stats.superseded += 1

      // 可选：把同 scope 内「表述相近但不足以合并」的独立事实标记为冲突关系。
      if (opts.linkConflicts === true) {
        const bucket = scopeBuckets.get(scopeKeyOf(incoming.scopePath)) ?? []
        const grams = statementBigrams(incoming.statement)
        const candidates = []
        for (const entry of bucket) {
          if (entry.id === incoming.id) continue
          const dice = diceFromBigrams(grams, entry.grams)
          if (dice < cfg.conflictDiceMin || dice >= cfg.mergeDiceThreshold) continue
          candidates.push({ id: entry.id, dice })
        }
        candidates.sort((a, b) => b.dice - a.dice || compareStrings(a.id, b.id))
        const conflictIds = candidates.slice(0, cfg.maxConflictRefs).map(candidate => candidate.id)
        if (conflictIds.length > 0) {
          facts[incoming.id] = {
            ...incoming,
            conflictsWith: normalizeIdList([...incoming.conflictsWith, ...conflictIds], cfg.maxConflictRefs),
          }
          for (const conflictId of conflictIds) {
            const target = facts[conflictId]
            if (target === undefined) continue
            facts[conflictId] = {
              ...target,
              conflictsWith: normalizeIdList([...target.conflictsWith, incoming.id], cfg.maxConflictRefs),
            }
          }
        }
      }
    }

    // ── 容量上限：按重要度淘汰 ──
    let nextFacts = facts
    if (Object.keys(nextFacts).length > cfg.maxFacts) {
      const before = Object.keys(nextFacts).length
      nextFacts = pruneFacts({ facts: nextFacts, meta: base.meta }, { maxFacts: cfg.maxFacts })
      stats.pruned = before - Object.keys(nextFacts).length
    }

    const maxFactAt = maxUpdatedAtOf(nextFacts)
    const changedAny = stats.added + stats.merged + (stats.pruned ?? 0) > 0
    const meta = {
      createdAt: base.meta.createdAt > 0 ? base.meta.createdAt : (now ?? maxFactAt),
      updatedAt: changedAny ? (now ?? Math.max(base.meta.updatedAt, maxFactAt)) : base.meta.updatedAt,
      revision: changedAny ? base.meta.revision + 1 : base.meta.revision,
    }
    return {
      graph: { version: GRAPH_VERSION, facts: nextFacts, meta },
      stats,
    }
  } catch {
    return { graph: emptyGraph(), stats }
  }
}

/**
 * 事实表中最大的 updatedAt（缺失视为 0）。
 * @param {Record<string, object>} facts - 事实表。
 * @returns {number} 最大 updatedAt。
 */
function maxUpdatedAtOf(facts) {
  let max = 0
  for (const fact of Object.values(facts)) {
    if (typeof fact.updatedAt === 'number' && fact.updatedAt > max) max = fact.updatedAt
  }
  return max
}

/* -------------------------------------------------------------------------- */
/* 边计算                                                                       */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* 检索：倒排索引 + 评分                                                        */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* 图扩展（BFS）                                                                */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* scope 查询                                                                   */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* 统计 / 裁剪                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * 按重要度裁剪事实数到 maxFacts（确定性）。
 *
 * 排序优先级：pinned → confidence 高 → 状态 active → importance 高 → updatedAt 新 → id 小。
 * @param {{facts?: object, meta?: object}} graph - 事实容器（坏输入视为空）。
 * @param {{maxFacts?: number}} [opts] - 覆盖上限。
 * @returns {Record<string, object>} 裁剪后的事实表（不修改输入）。
 */
function pruneFacts(graph, opts = {}) {
  try {
    const cfg = resolveConfig(opts)
    const base = ensureGraph(graph)
    const maxFacts = clampInt(opts.maxFacts, cfg.maxFacts, 1, 1_000_000)
    const facts = Object.values(base.facts)
    if (facts.length <= maxFacts) return { ...base.facts }
    const statusRankOf = fact => (fact.status === 'active' ? 2 : (fact.status === 'archived' ? 0 : 1))
    const ranked = facts.slice().sort((a, b) => {
      const pinnedDiff = (b.pinned === true ? 1 : 0) - (a.pinned === true ? 1 : 0)
      if (pinnedDiff !== 0) return pinnedDiff
      const confidenceDiff = (CONFIDENCE_RANK.get(b.confidence) ?? 0) - (CONFIDENCE_RANK.get(a.confidence) ?? 0)
      if (confidenceDiff !== 0) return confidenceDiff
      const statusDiff = statusRankOf(b) - statusRankOf(a)
      if (statusDiff !== 0) return statusDiff
      const importanceDiff = (normalizeImportance(b.importance) ?? 0) - (normalizeImportance(a.importance) ?? 0)
      if (importanceDiff !== 0) return importanceDiff
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
      return compareStrings(a.id, b.id)
    })
    const keep = new Set(ranked.slice(0, maxFacts).map(fact => fact.id))
    const factsNext = {}
    for (const fact of facts) {
      if (keep.has(fact.id)) factsNext[fact.id] = fact
    }
    return factsNext
  } catch {
    return {}
  }
}

/**
 * 图统计（facts/active/superseded/rejected/archived/edges/scopes/isolated）。
 * @param {object} graph - 图（坏输入视为空图）。
 * @returns {{ facts: number, active: number, superseded: number, rejected: number, archived: number, edges: number, scopes: number, isolated: number }} 统计。
 */
export function graphStats(graph) {
  try {
    const base = ensureGraph(graph)
    const facts = Object.values(base.facts)
    let active = 0
    let superseded = 0
    let rejected = 0
    let archived = 0
    for (const fact of facts) {
      if (fact.status === 'active') active += 1
      else if (fact.status === 'archived') archived += 1
      else if (fact.status === 'rejected') rejected += 1
      else superseded += 1
    }
    return { facts: facts.length, active, superseded, rejected, archived }
  } catch {
    return { facts: 0, active: 0, superseded: 0, rejected: 0, archived: 0 }
  }
}

/* -------------------------------------------------------------------------- */
/* 序列化                                                                       */

/**
 * 序列化事实（字段白名单，保证 JSON 安全、无 undefined/函数/循环）。
 * @param {object} fact - 归一化事实。
 * @returns {object} 可 JSON 化的事实快照。
 */
function snapshotFact(fact) {
  const source = fact.source
  const sourceSnapshot = { cardId: source.cardId, turn: source.turn, at: source.at }
  if (typeof source.lineageKey === 'string' && source.lineageKey !== '') sourceSnapshot.lineageKey = source.lineageKey
  if (Array.isArray(source.seqs) && source.seqs.length > 0) sourceSnapshot.seqs = source.seqs.slice()
  if (typeof source.projectId === 'string' && source.projectId !== '') sourceSnapshot.projectId = source.projectId
  if (typeof source.sessionId === 'string' && source.sessionId !== '') sourceSnapshot.sessionId = source.sessionId
  return {
    id: fact.id,
    statement: fact.statement,
    kind: fact.kind,
    scopePath: fact.scopePath.slice(),
    entities: fact.entities.slice(),
    confidence: fact.confidence,
    source: sourceSnapshot,
    status: fact.status,
    projectId: fact.projectId,
    validFrom: fact.validFrom,
    validUntil: fact.validUntil,
    supersededBy: fact.supersededBy.slice(),
    conflictsWith: fact.conflictsWith.slice(),
    createdAt: fact.createdAt,
    updatedAt: fact.updatedAt,
    lastUsedAt: fact.lastUsedAt,
    hitCount: fact.hitCount,
    aliases: fact.aliases.slice(),
    ...(fact.pinned === true ? { pinned: true } : {}),
    ...(normalizeImportance(fact.importance) !== null ? { importance: normalizeImportance(fact.importance) } : {}),
    sources: fact.sources.map(item => {
      const snapshot = { cardId: item.cardId, turn: item.turn, at: item.at }
      if (typeof item.lineageKey === 'string' && item.lineageKey !== '') snapshot.lineageKey = item.lineageKey
      if (Array.isArray(item.seqs) && item.seqs.length > 0) snapshot.seqs = item.seqs.slice()
      if (typeof item.projectId === 'string' && item.projectId !== '') snapshot.projectId = item.projectId
      if (typeof item.sessionId === 'string' && item.sessionId !== '') snapshot.sessionId = item.sessionId
      return snapshot
    }),
  }
}
/* -------------------------------------------------------------------------- */

/**
 * 序列化为 JSON 安全的普通对象（字段白名单）。
 *
 * 输出形状：`{ version, facts: Fact[], edges: { [from]: Edge[] }, scopes, meta }`。
 * 与 `deserializeGraph` 互逆；可直接 `JSON.stringify` 落盘（宿主用 kg-store 处理原子写）。
 *
 * @param {object} graph - 图（坏输入视为空图）。
 * @returns {{ version: number, facts: object[], edges: object, scopes: object, meta: object }} 序列化快照。
 */
export function serializeGraph(graph) {
  try {
    const base = ensureGraph(graph)
    const facts = Object.values(base.facts)
      .sort((a, b) => compareStrings(a.id, b.id))
      .map(snapshotFact)
    return {
      version: GRAPH_VERSION,
      facts,
      meta: { createdAt: base.meta.createdAt, updatedAt: base.meta.updatedAt, revision: base.meta.revision },
    }
  } catch {
    return { version: GRAPH_VERSION, facts: [], meta: { createdAt: 0, updatedAt: 0, revision: 0 } }
  }
}

/**
 * 从序列化快照/JSON 字符串恢复图。
 *
 * 防御式：坏 JSON、非对象、版本不匹配 → 空图；非法事实跳过；悬空边丢弃；
 * 缺失边时按事实自动重建；事实数受 maxFacts 上限约束（超出只取前 N 条）。
 *
 * @param {unknown} raw - serializeGraph 输出、JSON 字符串或任意脏数据。
 * @param {object} [opts] - `{ maxFacts?, ...配置覆盖 }`。
 * @returns {object} 合法图（绝不抛出）。
 */
export function deserializeGraph(raw, opts = {}) {
  try {
    const cfg = resolveConfig(opts)
    let data = raw
    if (typeof raw === 'string') {
      try {
        data = JSON.parse(raw)
      } catch {
        return emptyGraph()
      }
    }
    if (!isRecord(data)) return emptyGraph()
    if (Object.prototype.hasOwnProperty.call(data, 'version')) {
      const version = readNumber(data.version)
      if (version === null || Math.trunc(version) !== GRAPH_VERSION) return emptyGraph()
    }

    const factsSource = isRecord(data.facts) ? Object.values(data.facts) : Array.isArray(data.facts) ? data.facts : []
    const facts = {}
    let factCount = 0
    for (const item of factsSource) {
      if (factCount >= cfg.maxFacts) break
      const fact = normalizeFactWithConfig(item, cfg)
      if (fact === null) continue
      if (facts[fact.id] !== undefined) continue
      facts[fact.id] = fact
      factCount += 1
    }

    const metaSource = isRecord(data.meta) ? data.meta : {}
    const maxFactAt = maxUpdatedAtOf(facts)
    const createdAt = readTimestamp(metaSource.createdAt) ?? maxFactAt
    const updatedAt = readTimestamp(metaSource.updatedAt) ?? Math.max(createdAt, maxFactAt)
    const revision = readNonNegativeInt(metaSource.revision) ?? 0
    return {
      version: GRAPH_VERSION,
      facts,
      meta: { createdAt, updatedAt, revision },
    }
  } catch {
    return emptyGraph()
  }
}
