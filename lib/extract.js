/**
 * context-manager — 事实抽取模块（信息库长期记忆的基础）。
 *
 * 职责：把「阶段卡」（用户/助手对话按轮次切出的语义分组）交给一次 AI 调用，
 * 抽取**项目级持久事实**（需求/约束/结构/决策/交付结果/接口/约定），供上层
 * 信息库长期记忆与检索。过程流水账、工具输出、闲聊、临时状态一律不抽。
 *
 * 设计要点（与 lib/scan.js 同风格，但保持独立、不互相 import）：
 *
 * 1. **纯函数优先**：prompt 构建、响应解析、字段归一化、稳定 id 都是不碰 IO 的
 *    纯函数；唯一副作用是 `extractFacts` 通过参数注入的 `llm.stream` 发请求。
 *    模块绝不访问 Cordis 的 `ctx`，可直接在 `node --test` 里用假 llm 覆盖。
 *
 * 2. **绝不拖垮宿主**：单批超时 / 模型报错 / 坏 JSON 只记 `lastError` 并让该批
 *    返回 `[]`（降级），整次抽取永远 resolve；唯一例外是调用方主动 abort。
 *
 * 3. **幂等**：事实 id 由 `statement + scopePath + sourceCardId` 稳定哈希得到，
 *    重复抽取同一批卡片得到相同 id，上层可安全去重/更新图谱。
 *
 * 4. **防御式解析**：模型输出常带 ```json 围栏、前后废话、对象包装、尾逗号、
 *    字段大小写差异；解析器逐层降级并做字段归一化，非法条目进 `invalid` 不抛错。
 *
 * 独立测试：`node --test tests/extract.test.mjs`。
 * @module context-manager/extract
 */

import { createHash } from 'node:crypto'
import { normalizeStateCard } from './state-card.js'
import { isTemporaryKind } from './memory-kinds.js'

/**
 * 事实种类词表（信息库节点 kind）。
 * - requirement：需求与目标（用户对整个项目要做什么/为什么）
 * - constraint：约束与规则（必须/禁止/技术原则）
 * - structure：项目结构（目录、模块、分层、关键组成）
 * - decision：关键决策（方案取舍及原因）
 * - result：交付结果（已交付、验证通过、验收结论）
 * - interface：接口契约（API/函数签名/数据结构/协议）
 * - convention：约定与规范（命名、风格、流程约定）
 */
export const FACT_KINDS = [
  { id: 'requirement', label: '需求与目标' },
  { id: 'constraint', label: '约束与规则' },
  { id: 'structure', label: '项目结构' },
  { id: 'decision', label: '关键决策' },
  { id: 'result', label: '交付结果' },
  { id: 'interface', label: '接口契约' },
  { id: 'convention', label: '约定与规范' },
  // 临时信息库（当前状态分节）：可被后续轮次判定过期并物理删除。
  { id: 'active', label: '当前状态' },
  { id: 'pending', label: '待办' },
  { id: 'error', label: '错误/阻塞' },
  { id: 'tool', label: '工具结果' },
]

/** 置信度三档（供图谱层排序/衰减用）。 */
export const CONFIDENCES = [
  { id: 'high', label: '高' },
  { id: 'medium', label: '中' },
  { id: 'low', label: '低' },
]

/** 事实状态：新抽取默认 active；superseded/archived 由上层图谱演进时使用。 */
export const FACT_STATUSES = ['active', 'superseded', 'archived']

/** Prompt 语义版本：prompt 规则变化时递增，宿主可据此决定是否重抽（不影响事实 id）。 */
export const EXTRACT_PROMPT_VERSION = 'fact-v4'

/**
 * 默认抽取配置。宿主可以只覆盖其中几项；内部会把缺省项补齐并校验非法值。
 */
export const DEFAULT_EXTRACT_CONFIG = {
  batchSize: 20, // 每批卡片数
  maxTokens: 2000, // 单批模型输出上限
  previewChars: 900, // 每张卡片送进 prompt 的预览字符数上限
  temperature: 0.1, // 抽取要稳定，温度低
  timeoutMs: 90_000, // 单批超时
  maxConcurrentBatches: 1, // 默认串行：同一 session 网关通常只允许单并发流
  maxCardsPerPass: 200, // 单次抽取最多处理的卡片数
  retries: 2, // 每批失败后的重试次数（不含首次尝试）
  retryDelayMs: 1500, // 重试退避基数：第 n 次重试前等待 retryDelayMs * 2^(n-1)
}

/** statement 的字符上限（按 code point）。 */
const STATEMENT_MAX_CHARS = 80

/** scopePath 最多保留几段。 */
const SCOPE_MAX_SEGMENTS = 8

/** scopePath 单段字符上限。 */
const SCOPE_SEGMENT_MAX_CHARS = 48

/** entities 最多保留几个。 */
const ENTITY_MAX = 8

/** 单个 entity 字符上限。 */
const ENTITY_MAX_CHARS = 48

/** 事实 id 的 16 进制前缀长度。 */
const FACT_ID_HEX_CHARS = 16

/** 预览截断标记。 */
const TRUNCATED_MARK = '…（已截断）'

/** 合法 kind / confidence / status 集合。 */
const FACT_KIND_SET = new Set(FACT_KINDS.map(kind => kind.id))
const CONFIDENCE_SET = new Set(CONFIDENCES.map(confidence => confidence.id))
const FACT_STATUS_SET = new Set(FACT_STATUSES)

/** kind 的中文/同义写法 → id（模型偶尔不按词表输出）。 */
const FACT_KIND_ALIASES = new Map([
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
  ['medium-confidence', 'medium'],
  ['strong', 'high'],
  ['weak', 'low'],
])

/** 解析结果文档的字段别名（大小写/下划线/连字符由 normalizeFieldKey 抹平）。 */
const STATEMENT_KEYS = ['statement', 'text', 'fact', 'content', 'claim', '事实', '陈述']
const KIND_KEYS = ['kind', 'factkind', 'facttype', 'type', 'category', '种类', '类型']
const SCOPE_KEYS = ['scopepath', 'scope', 'path', 'hierarchy', '层级', '作用域', '路径']
const ENTITY_KEYS = ['entities', 'entity', 'keywords', 'tags', '实体', '关键实体']
const CONFIDENCE_KEYS = ['confidence', 'certainty', 'level', '置信度', '可信度']
const STATUS_KEYS = ['status', 'state', '状态']
const SOURCE_CARD_KEYS = ['sourcecardid', 'sourceid', 'cardid', 'card', 'source', '来源卡片']
const SOURCE_DIRECT_KEYS = ['cardid', 'sourceid', 'sourcecardid', 'card']
const PROJECT_KEYS = ['projectid', 'project', '项目id', '项目']
const VALID_FROM_KEYS = ['validfrom', 'validfromat', '生效时间', '起始时间']
const VALID_UNTIL_KEYS = ['validuntil', 'validto', '失效时间', '结束时间']
const SUPERSEDED_BY_KEYS = ['supersededby', 'replacedby', '取代者', '被取代为']
const CREATED_AT_KEYS = ['createdat', 'created', '创建时间']
const UPDATED_AT_KEYS = ['updatedat', 'updated', '更新时间']
const LAST_USED_AT_KEYS = ['lastusedat', 'lastused', '最近使用时间']
const HIT_COUNT_KEYS = ['hitcount', 'hits', 'hittimes', '命中次数']
const LINEAGE_KEY_KEYS = ['lineagekey', 'lineage', '血统']
const SEQS_KEYS = ['seqs', 'sequences', 'seq', '序列']
const SESSION_ID_KEYS = ['sessionid', 'session', '会话id', '会话']

/* -------------------------------------------------------------------------- */
/* 通用小工具                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * 是不是「普通对象」（排除 null / 数组）。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 判断结果。
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 把任意异常转成一行可读文本（绝不抛出）。
 * @param {unknown} error - 任意异常。
 * @returns {string} 文本。
 */
function toErrorMessage(error) {
  if (error instanceof Error) return error.message === '' ? error.name : error.message
  try {
    return String(error)
  } catch {
    return '未知错误'
  }
}

/**
 * 把文本压成一行：换行/制表符/连续空白折叠为单个空格并 trim。
 * @param {unknown} value - 任意值。
 * @returns {string} 一行文本。
 */
function cleanInline(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/gu, ' ').trim()
}

/**
 * 找到按 code point 截断的最大 UTF-16 下标（不拆分代理对）。
 * @param {string} text - 文本。
 * @param {number} maxChars - 最大 code point 数。
 * @returns {number} 可安全 slice 的下标。
 */
function codePointCutIndex(text, maxChars) {
  if (maxChars <= 0) return 0
  let count = 0
  let index = 0
  while (index < text.length && count < maxChars) {
    const code = text.codePointAt(index)
    index += code !== undefined && code > 0xffff ? 2 : 1
    count += 1
  }
  return index
}

/**
 * 按 code point 截断（不加省略号）。
 * @param {string} text - 文本。
 * @param {number} maxChars - 最大 code point 数。
 * @returns {string} 截断结果。
 */
function truncateCodePoints(text, maxChars) {
  if (typeof text !== 'string' || text === '') return ''
  if (maxChars <= 0) return ''
  const cut = codePointCutIndex(text, maxChars)
  return cut >= text.length ? text : text.slice(0, cut)
}

/**
 * 截断卡片预览并追加「…（已截断）」标记。
 * @param {string} text - 预览文本。
 * @param {number} maxChars - 上限。
 * @returns {string} 截断结果。
 */
function truncatePreview(text, maxChars) {
  if (typeof text !== 'string' || text === '') return ''
  if (maxChars <= 0) return TRUNCATED_MARK
  const cut = codePointCutIndex(text, maxChars)
  return cut >= text.length ? text : `${text.slice(0, cut)}${TRUNCATED_MARK}`
}

/**
 * 依次取第一个非空字符串（数字会转字符串）。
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
 * 读取非负整数，非法返回 null。
 * @param {unknown} value - 原始值。
 * @returns {number | null} 整数或 null。
 */
function readNonNegativeInt(value) {
  let number = NaN
  if (typeof value === 'number') number = value
  else if (typeof value === 'string' && value.trim() !== '') number = Number(value)
  if (!Number.isFinite(number) || number < 0) return null
  return Math.round(number)
}

/**
 * config 里读正整数，非法回退默认值。
 * @param {unknown} value - 原始值。
 * @param {number} fallback - 默认值。
 * @returns {number} 合法正整数。
 */
function readPositiveInt(value, fallback) {
  const number = typeof value === 'number' ? value : NaN
  return Number.isFinite(number) && number >= 1 ? Math.floor(number) : fallback
}

/**
 * config 里读非负整数（0 合法，用于 retries / retryDelayMs）。
 * @param {unknown} value - 原始值。
 * @param {number} fallback - 默认值。
 * @returns {number} 合法非负整数。
 */
function readNonNegativeConfigInt(value, fallback) {
  const number = typeof value === 'number' ? value : NaN
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback
}

/**
 * config 里读闭区间数字。
 * @param {unknown} value - 原始值。
 * @param {number} fallback - 默认值。
 * @param {number} min - 下界。
 * @param {number} max - 上界。
 * @returns {number} 合法数字。
 */
function readBoundedNumber(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : NaN
  return Number.isFinite(number) && number >= min && number <= max ? number : fallback
}

/**
 * 合并用户配置与默认配置，逐项校验非法值。
 * @param {unknown} config - 调用方传入的部分配置。
 * @returns {typeof DEFAULT_EXTRACT_CONFIG} 完整且合法的配置。
 */
function resolveExtractConfig(config) {
  const source = isRecord(config) ? config : {}
  return {
    batchSize: readPositiveInt(source.batchSize, DEFAULT_EXTRACT_CONFIG.batchSize),
    maxTokens: readPositiveInt(source.maxTokens, DEFAULT_EXTRACT_CONFIG.maxTokens),
    previewChars: readPositiveInt(source.previewChars, DEFAULT_EXTRACT_CONFIG.previewChars),
    temperature: readBoundedNumber(source.temperature, DEFAULT_EXTRACT_CONFIG.temperature, 0, 2),
    timeoutMs: readPositiveInt(source.timeoutMs, DEFAULT_EXTRACT_CONFIG.timeoutMs),
    maxConcurrentBatches: readPositiveInt(source.maxConcurrentBatches, DEFAULT_EXTRACT_CONFIG.maxConcurrentBatches),
    maxCardsPerPass: readPositiveInt(source.maxCardsPerPass, DEFAULT_EXTRACT_CONFIG.maxCardsPerPass),
    retries: readNonNegativeConfigInt(source.retries, DEFAULT_EXTRACT_CONFIG.retries),
    retryDelayMs: readNonNegativeConfigInt(source.retryDelayMs, DEFAULT_EXTRACT_CONFIG.retryDelayMs),
  }
}

/**
 * 把数组按 size 切成批（保持顺序，不修改入参）。
 * @template T
 * @param {T[]} list - 原数组。
 * @param {number} size - 每批大小。
 * @returns {T[][]} 批次数组。
 */
function chunk(list, size) {
  const batches = []
  for (let index = 0; index < list.length; index += size) {
    batches.push(list.slice(index, index + size))
  }
  return batches
}

/* -------------------------------------------------------------------------- */
/* 字段归一化                                                                  */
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
 * 按别名读取条目字段（大小写不敏感，取第一个命中的别名）。
 * @param {Record<string, unknown>} record - 模型输出的一条事实。
 * @param {string[]} keys - 字段别名（优先顺序）。
 * @returns {unknown} 字段值。
 */
function readFieldValue(record, keys) {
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
 * 读取并清洗 statement（折叠空白 + 按 code point 截断到 80）；空返回空串。
 * @param {unknown} value - 原始值。
 * @returns {string} 归一化后的 statement。
 */
function normalizeStatement(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  const text = cleanInline(String(value))
  if (text === '') return ''
  return truncateCodePoints(text, STATEMENT_MAX_CHARS)
}

/**
 * 把 kind 映射到合法 id：非法 → null（调用方跳过该条）。
 * @param {unknown} value - 模型输出里的 kind。
 * @returns {string | null} 合法 kind 或 null。
 */
export function normalizeFactKind(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '') return null
  const lower = text.toLowerCase()
  if (FACT_KIND_SET.has(lower)) return lower
  const compact = lower.replace(/[\s_-]+/gu, '')
  if (FACT_KIND_SET.has(compact)) return compact
  return FACT_KIND_ALIASES.get(lower) ?? FACT_KIND_ALIASES.get(compact) ?? null
}

/**
 * 归一化 confidence：非法/缺失 → 'medium'；中文/同义写法也能接住。
 * @param {unknown} value - 模型输出里的 confidence。
 * @returns {'high' | 'medium' | 'low'} 合法置信度。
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
 * 归一化 status：非法/缺失 → 'active'（新抽取的事实默认有效）。
 * @param {unknown} value - 模型输出里的 status。
 * @returns {'active' | 'superseded'} 合法状态。
 */
function normalizeStatus(value) {
  if (typeof value !== 'string') return 'active'
  const lower = value.trim().toLowerCase()
  if (FACT_STATUS_SET.has(lower)) return lower
  if (lower === 'archive' || lower === '归档' || lower === '已归档') return 'archived'
  if (lower === 'deprecated' || lower === '过时' || lower === '已取代' || lower === 'supersede') return 'superseded'
  return 'active'
}

/**
 * 归一化 scopePath：数组或带分隔符的字符串 → 干净的相对层级路径。
 * @param {unknown} value - 模型输出里的 scopePath。
 * @returns {string[]} 路径段数组。
 */
function normalizeScopePath(value) {
  let parts = []
  if (Array.isArray(value)) {
    parts = value
  } else if (typeof value === 'string' && value.trim() !== '') {
    parts = value.trim().split(/\s*(?:\/|>|→|::|、|，|,|;|；|\|)\s*/u)
  } else if (typeof value === 'number') {
    parts = [String(value)]
  }
  const path = []
  for (const part of parts) {
    if (typeof part !== 'string') continue
    let segment = cleanInline(part)
    // 去掉首尾的 ./ 与 /，以及路径引导符。
    segment = segment.replace(/^(?:\.?\/+)+/u, '').replace(/\/+$/u, '')
    segment = truncateCodePoints(segment, SCOPE_SEGMENT_MAX_CHARS)
    if (segment === '' || segment === '.' || segment === '..') continue
    if (path.includes(segment)) continue
    path.push(segment)
    if (path.length >= SCOPE_MAX_SEGMENTS) break
  }
  return path
}

/**
 * 归一化 entities：字符串/数组 → 去重、清洗、最多 8 个。
 * @param {unknown} value - 模型输出里的 entities。
 * @returns {string[]} 实体数组。
 */
function normalizeEntities(value) {
  const entities = []
  /**
   * 追加一个实体。
   * @param {unknown} raw - 原始实体。
   */
  const push = raw => {
    if (typeof raw !== 'string' && typeof raw !== 'number') return
    const text = truncateCodePoints(cleanInline(String(raw)), ENTITY_MAX_CHARS)
    if (text === '' || entities.includes(text)) return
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
  return entities.slice(0, ENTITY_MAX)
}

/**
 * 读取事实的来源卡片 id（容忍 source 对象 / 各种别名）。
 * @param {Record<string, unknown>} record - 模型输出的一条事实。
 * @returns {string} 来源卡片 id（缺失为空串）。
 */
function normalizeSourceCardId(record) {
  const source = readFieldValue(record, SOURCE_CARD_KEYS)
  if (typeof source === 'string' && source.trim() !== '') return source.trim()
  if (typeof source === 'number' && Number.isFinite(source)) return String(Math.round(source))
  if (isRecord(source)) {
    const nested = pickString(source.cardId, source.cardid, source.sourceCardId, source.id, source.card)
    if (nested.trim() !== '') return nested.trim()
  }
  const direct = pickString(readFieldValue(record, SOURCE_DIRECT_KEYS))
  return direct.trim()
}

/* -------------------------------------------------------------------------- */
/* v15.1 FACT 契约扩展：时间/生存、血缘、projectId 归一化                      */
/* -------------------------------------------------------------------------- */

/**
 * 时间戳归一化：数字（毫秒；10 位秒级自动 ×1000）或 ISO 字符串 → 毫秒时间戳；
 * 非法/缺失返回 fallback。
 * @param {unknown} value - 原始时间值。
 * @param {number | null} fallback - 兜底值（null 表示「没有」）。
 * @returns {number | null} 毫秒时间戳或 null。
 */
function normalizeTimestamp(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value < 1e12 ? value * 1000 : value)
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const text = value.trim()
    const parsed = Date.parse(text)
    if (Number.isFinite(parsed)) return parsed
    const numeric = Number(text)
    if (Number.isFinite(numeric) && numeric >= 0) return Math.round(numeric < 1e12 ? numeric * 1000 : numeric)
  }
  return fallback
}

/**
 * 归一化 seqs（对话序号数组）：支持数组 / 逗号分隔字符串，去重并升序。
 * @param {unknown} value - 原始值。
 * @returns {number[]} 合法序号数组（最多 500 个）。
 */
function normalizeSeqList(value) {
  const seqs = []
  const push = raw => {
    const number = readNonNegativeInt(raw)
    if (number === null || seqs.includes(number)) return
    seqs.push(number)
  }
  const walk = raw => {
    if (Array.isArray(raw)) {
      for (const item of raw) walk(item)
      return
    }
    if (typeof raw === 'string') {
      for (const part of raw.split(/[,，、;；\s]+/u)) push(part)
      return
    }
    push(raw)
  }
  walk(value)
  return seqs.sort((a, b) => a - b).slice(0, 500)
}

/**
 * 归一化 lineageKey（卡片血统稳定标识，restore 后 group id 变化也能追溯）。
 * @param {unknown} value - 原始值。
 * @returns {string} 清理后的字符串（缺失为空串）。
 */
function normalizeLineageKey(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  return truncateCodePoints(cleanInline(String(value)), 120)
}

/**
 * 归一化 projectId（顶层与 source 共用）。
 * @param {unknown} value - 原始值。
 * @returns {string} 清理后的 projectId（缺失为空串）。
 */
function normalizeProjectId(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  return truncateCodePoints(cleanInline(String(value)), 120)
}

/**
 * 归一化可选字符串 id（sessionId 等）。
 * @param {unknown} value - 原始值。
 * @returns {string} 清理后的 id（缺失为空串）。
 */
function normalizeOptionalId(value) {
  return normalizeProjectId(value)
}

/**
 * 从输入卡片推导 lineageKey：优先 card.lineageKey/card.lineage，其次 units[].lineage。
 * @param {Record<string, unknown>} card - 输入卡片。
 * @returns {string} lineageKey（缺失为空串）。
 */
function deriveLineageKey(card) {
  const direct = normalizeLineageKey(card.lineageKey ?? card.lineage)
  if (direct !== '') return direct
  const units = Array.isArray(card.units) ? card.units : []
  for (const unit of units) {
    if (!isRecord(unit)) continue
    const lineage = normalizeLineageKey(unit.lineage ?? unit.lineageKey)
    if (lineage !== '') return lineage
  }
  return ''
}

/**
 * 从输入卡片推导 seqs：优先 card.seqs，其次汇总 units[].seqs。
 * @param {Record<string, unknown>} card - 输入卡片。
 * @returns {number[]} 去重升序的序号数组。
 */
function deriveSeqs(card) {
  const direct = normalizeSeqList(card.seqs)
  if (direct.length > 0) return direct
  const units = Array.isArray(card.units) ? card.units : []
  const collected = []
  for (const unit of units) {
    if (!isRecord(unit)) continue
    collected.push(...normalizeSeqList(unit.seqs))
  }
  return normalizeSeqList(collected)
}

/**
 * 从输入卡片读取 projectId。
 * @param {Record<string, unknown>} card - 输入卡片。
 * @returns {string} projectId（缺失为空串）。
 */
function readCardProjectId(card) {
  return normalizeProjectId(card.projectId ?? card.project)
}

/* -------------------------------------------------------------------------- */
/* 稳定事实 id                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * 计算事实的稳定 id：`statement + scopePath + sourceCardId` 的 sha1 前缀。
 *
 * 同一事实重复抽取得到相同 id（幂等）；statement / 路径 / 来源卡任一变化都会
 * 产生新 id（图谱层据此更新或保留旧版本）。
 *
 * @param {unknown} statement - 事实陈述。
 * @param {unknown} scopePath - 项目层级路径（数组或字符串）。
 * @param {unknown} sourceCardId - 来源卡片 id。
 * @returns {string} `fact_` + 16 位 16 进制。
 */
export function factId(statement, scopePath, sourceCardId) {
  const hash = createHash('sha1')
  const parts = [
    'context-manager/fact',
    cleanInline(typeof statement === 'string' ? statement : String(statement ?? '')),
    normalizeScopePath(scopePath).join('/'),
    typeof sourceCardId === 'string' ? sourceCardId.trim() : String(sourceCardId ?? ''),
  ]
  for (const part of parts) {
    hash.update(String(part.length))
    hash.update(':')
    hash.update(part)
    hash.update('\u0000')
  }
  return `fact_${hash.digest('hex').slice(0, FACT_ID_HEX_CHARS)}`
}

/* -------------------------------------------------------------------------- */
/* Prompt                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * 读取卡片的原始内容文本（未截断、保留换行）。
 * @param {Record<string, unknown>} card - 卡片。
 * @returns {string} 内容文本。
 */
function readCardPreview(card) {
  for (const candidate of [card.preview, card.text, card.body, card.snippet, card.excerpt, card.content]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
    if (Array.isArray(candidate)) {
      const text = candidate
        .map(item => (typeof item === 'string' ? item : (isRecord(item) && typeof item.text === 'string' ? item.text : '')))
        .filter(part => part !== '')
        .join('\n')
      if (text.trim() !== '') return text
    }
  }
  return ''
}

/**
 * 把一张卡片归一化成 prompt 里的展示信息。
 * @param {unknown} card - 输入卡片。
 * @param {typeof DEFAULT_EXTRACT_CONFIG} config - 已解析的配置。
 * @returns {{ id: string, turn: number | null, title: string, summary: string, preview: string }} 展示信息。
 */
function normalizeCardForPrompt(card, config) {
  const raw = isRecord(card) ? card : {}
  return {
    id: cleanInline(pickString(raw.id, raw.cardId)),
    turn: readNonNegativeInt(raw.turn ?? raw.turnIndex),
    title: truncateCodePoints(cleanInline(pickString(raw.title, raw.name)), 120),
    summary: truncateCodePoints(cleanInline(pickString(raw.summary, raw.desc, raw.description)), 240),
    preview: truncatePreview(readCardPreview(raw), config.previewChars),
  }
}

/** 状态卡 JSON 字段（stateOnly 修复与普通抽取共用，避免两份 prompt 漂移）。 */
const STATE_CARD_FIELDS = {
  sourceCardId: '卡片id',
  currentTask: '当前正在做什么（≤120字）',
  artifacts: ['涉及的文件/路径/看板/标识'],
}

/** 拼出带 pending/lastError 示例的状态卡 JSON 结构文本。 */
function stateCardJson(pendingSample, lastErrorSample) {
  return JSON.stringify({
    sourceCardId: STATE_CARD_FIELDS.sourceCardId,
    currentTask: STATE_CARD_FIELDS.currentTask,
    pending: [pendingSample],
    lastError: lastErrorSample,
    artifacts: STATE_CARD_FIELDS.artifacts,
  })
}

/**
 * 构造事实抽取 prompt（单个中文 user 文本，要求模型只输出 JSON 数组）。
 *
 * @param {unknown} cards - 阶段卡数组（id/turn/title/summary/preview）。
 * @param {unknown} [config] - 部分抽取配置（previewChars 等）。
 * @returns {string} prompt 文本。
 */
export function buildFactExtractionPrompt(cards, config = DEFAULT_EXTRACT_CONFIG, options = {}) {
  const settings = resolveExtractConfig(config)
  const opts = isRecord(options) ? options : {}
  const stateOnly = opts.stateOnly === true
  const includeState = opts.includeState !== false
  const existingTemp = Array.isArray(opts.existingTemp) ? opts.existingTemp.filter(isRecord) : []
  const repairMissing = Array.isArray(opts.repairMissing) ? opts.repairMissing.filter(item => typeof item === 'string') : []
  const repairDraft = isRecord(opts.repairDraft) ? opts.repairDraft : null
  const list = Array.isArray(cards) ? cards.filter(card => isRecord(card)) : []
  const normalized = list.map(card => normalizeCardForPrompt(card, settings))
  const lines = []

  const renderCards = () => {
    lines.push(`卡片共 ${normalized.length} 张：`)
    for (let index = 0; index < normalized.length; index += 1) {
      const card = normalized[index]
      lines.push('')
      lines.push(`--- 卡片 ${index + 1} / ${normalized.length} ---`)
      lines.push(`id: ${card.id === '' ? '（缺失）' : card.id}`)
      lines.push(`turn: ${card.turn === null ? '未知' : String(card.turn)}`)
      lines.push(`标题: ${card.title === '' ? '（未提供）' : card.title}`)
      lines.push(`简介: ${card.summary === '' ? '（未提供）' : card.summary}`)
      lines.push('内容预览:')
      lines.push(card.preview === '' ? '（无预览内容）' : card.preview)
    }
  }

  if (stateOnly) {
    lines.push('你是「上下文管理器」信息库的状态卡修复程序。输入是一轮对话；你的任务是补全一张任务状态卡。')
    lines.push('')
    lines.push(`只输出一个 JSON 对象：{"state":${stateCardJson('未完成的待办/下一步', '最近一次错误或阻塞；没有则空串')}}`)
    lines.push('规则：currentTask 必须非空且来自原文；有工具报错/超时时 lastError 必须写清；artifacts 只列原文出现过的文件/路径/标识；不要输出 Markdown、解释或其它对象。')
    if (repairMissing.length > 0) lines.push(`上一张卡缺少/不合格的字段：${repairMissing.join('、')}。请重点补齐这些字段。`)
    if (repairDraft !== null) lines.push(`上一张卡（参考，可修正）：${JSON.stringify({ currentTask: repairDraft.currentTask, pending: repairDraft.pending, lastError: repairDraft.lastError, artifacts: repairDraft.artifacts, sourceCardId: repairDraft.sourceCardId })}`)
    lines.push('')
    renderCards()
    lines.push('')
    lines.push('请现在输出 JSON 对象（key 为 "state"）：')
    return lines.join('\n')
  }

  lines.push('你是「上下文管理器」信息库的抽取引擎。输入是一段对话按轮次切出的「阶段卡」；请抽取：① 项目级长期事实；② 临时观察（当前状态/错误/工具结果）；③ 任务状态卡（仅本批要求时）；④ 对已有临时条目的移除指令。')
  lines.push('')
  lines.push('一、长期事实（facts；kind 只能取以下 7 种，只抽跨轮仍成立的内容）：')
  lines.push('   - "requirement"：需求与目标（用户对整个项目要做什么、为什么做）')
  lines.push('   - "constraint"：约束与规则（必须遵守 / 禁止 / 技术原则 / 不能违反的限制）')
  lines.push('   - "structure"：项目结构（目录、模块、分层、关键组成部分）')
  lines.push('   - "decision"：关键决策（方案取舍及原因）')
  lines.push('   - "result"：交付结果（已交付、验证通过、验收结论）')
  lines.push('   - "interface"：接口契约（API / 函数签名 / 数据结构 / 协议）')
  lines.push('   - "convention"：约定与规范（命名、风格、流程约定）')
  lines.push('二、临时观察（temp；kind 只能取 active/error/tool，按会话拥有，后续轮次可能被移除；待办不要放进这里）：')
  lines.push('   - "active"：当前状态（正在进行的任务、代码/文件现状、未完成的决策）')
  lines.push('   - "error"：失败/阻塞（工具报错、超时、测试失败、被拒绝的操作）')
  lines.push('   - "tool"：工具调用与结果摘要（例如“调用 search 搜索 per_board，结果超时”，只写调用+关键结果，不贴完整输出）')
  lines.push('三、状态卡（state；仅当提示“本批需要输出状态卡”时输出一条，对应本批 turn 最大的卡片）：')
  lines.push(`   完整结构：${stateCardJson('待办/下一步', '最近错误或阻塞；没有则空串')}`)
  lines.push('   currentTask 必须非空；如果本轮工具报错/超时，lastError 必须写明；artifacts 只列原文出现过的文件/路径/标识；待办放在 pending，不另写 pending 临时条目。')
  lines.push('四、移除指令（remove；可选）：若下方“现有临时条目”中某条已经过时（任务完成、切换开发、被新结果覆盖），输出 {"id":"该临时条目id"}；不要移除长期事实或状态卡，不要输出不存在的 id。')
  lines.push('五、statement 必须自包含：写清「主语 + 结论/原因」，脱离上下文也能读懂；禁止用“它 / 该功能 / 刚才 / 如上”等指代；只从卡片原文抽取，不补充、不猜测、不推断；≤80 个字符。')
  lines.push('六、不要抽取：实现过程流水账、工具/命令输出（工具调用与结果只按临时条目 tool/error 摘要记录，不贴过程本身）、普通闲聊与确认、一次性调试细节（除非它们是上面二/三/四类）；不要重复已有的临时条目。')
  lines.push('七、scopePath 是项目内相对层级路径（字符串数组，如 ["context-manager","host","scan"]；无法判断时用 []）；entities 列出关键实体（模块名/文件名/函数名/接口名/技术名），最多 8 个，去重。')
  lines.push('八、confidence 取 "high" | "medium" | "low"；facts/temp 每条都必须带 sourceCardId（下方卡片的 id，原样照抄）。')
  lines.push('九、只输出一个严格的 JSON 对象，键固定为：')
  lines.push('   {"facts":[长期事实],"temp":[临时观察],"state":{状态卡或 null},"remove":[{"id":"已有临时条目id"}]}')
  lines.push('   不要数组、不要 Markdown 代码围栏、不要解释。没有内容的数组输出 []，没有移除时 remove 输出 []。')
  lines.push('')
  lines.push('示例（本批需要状态卡时）：')
  lines.push(JSON.stringify({
    facts: [],
    temp: [{ sourceCardId: 'turn-3', statement: '调用 search 搜索 per_board 注释，结果空闲超时', kind: 'tool', scopePath: ['日程'], entities: ['per_board'], confidence: 'high' }],
    state: { sourceCardId: 'turn-3', currentTask: '完成 12/15 点评并恢复日程改造', pending: ['把日程提示更新到 per_board'], lastError: 'search 空闲超时', artifacts: ['12/15 文件', 'per_board'] },
    remove: existingTemp.length > 0 ? [{ id: existingTemp[0].id ?? 'tmp-old-id' }] : [],
  }))
  lines.push('')
  if (!includeState) lines.push('本批不需要输出状态卡：state 输出 null。')
  else lines.push('本批需要输出状态卡：state 必须是一个完整对象。')
  lines.push('')
  renderCards()
  if (existingTemp.length > 0) {
    lines.push('')
    lines.push('现有临时条目（仅用于判断是否需要移除，不要重复输出）：')
    for (const entry of existingTemp.slice(0, 40)) {
      const id = typeof entry.id === 'string' ? entry.id : ''
      if (id === '') continue
      const kind = typeof entry.kind === 'string' ? entry.kind : ''
      const statement = typeof entry.statement === 'string' ? entry.statement : ''
      const turn = Number.isFinite(entry.turn) ? `（第 ${entry.turn} 轮）` : ''
      lines.push(`- id: ${id} [${kind}] ${statement}${turn}`)
    }
  }
  lines.push('')
  lines.push('请现在输出 JSON 对象：')
  return lines.join('\n')
}

/* -------------------------------------------------------------------------- */
/* 响应解析                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 去掉 JSON 里对象/数组末尾多余的逗号（字符串内部的逗号不动）。
 * @param {string} text - 原始 JSON 文本。
 * @returns {string} 修复后的文本。
 */
function stripTrailingCommas(text) {
  let out = ''
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      out += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      continue
    }
    if (char === ',') {
      let next = index + 1
      while (next < text.length && /\s/u.test(text[next])) next += 1
      if (text[next] === ']' || text[next] === '}') continue
    }
    out += char
  }
  return out
}

/**
 * 单次 JSON.parse（失败时试一次去尾逗号的修复版）。
 * @param {string} candidate - JSON 候选文本。
 * @returns {unknown} 解析结果；失败 undefined。
 */
function tryParseJson(candidate) {
  try {
    return JSON.parse(candidate)
  } catch {
    /* 继续尝试修复版 */
  }
  try {
    return JSON.parse(stripTrailingCommas(candidate))
  } catch {
    return undefined
  }
}

/**
 * 把解析出的 JSON 值拉平成「事实数组」：数组直接用；对象则找 facts/results
 * 之类的包装数组，或把单条事实对象包成数组；都不是返回 null。
 * @param {unknown} parsed - JSON.parse 的结果。
 * @param {number} [depth] - 递归深度。
 * @returns {unknown[] | null} 事实数组或 null。
 */
function coerceItems(parsed, depth = 0) {
  if (Array.isArray(parsed)) return parsed
  if (!isRecord(parsed)) return null
  const wrapperKeys = ['facts', 'results', 'items', 'data', 'knowledge', 'factslist']
  for (const key of wrapperKeys) {
    const value = parsed[key]
    if (Array.isArray(value)) return value
  }
  for (const value of Object.values(parsed)) {
    if (Array.isArray(value) && value.length > 0) return value
  }
  if (depth < 3) {
    for (const value of Object.values(parsed)) {
      if (isRecord(value)) {
        const nested = coerceItems(value, depth + 1)
        if (nested !== null) return nested
      }
    }
  }
  // 单条事实对象包装。
  if (readFieldValue(parsed, STATEMENT_KEYS) !== undefined) return [parsed]
  return null
}

/**
 * 从可能被截断的文本里抢救完整的 JSON 对象（按括号配平、跳过字符串内部）。
 * @param {string} text - 模型原始输出。
 * @returns {unknown[]} 可解析的对象数组（保持出现顺序）。
 */
function salvageCompleteObjects(text) {
  const objects = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === '{') {
      if (depth === 0) start = index
      depth += 1
      continue
    }
    if (char === '}') {
      if (depth === 0) continue
      depth -= 1
      if (depth === 0 && start >= 0) {
        const parsed = tryParseJson(text.slice(start, index + 1))
        if (isRecord(parsed)) objects.push(parsed)
        start = -1
      }
    }
  }
  return objects
}

/**
 * 从模型输出里提取事实数组：容忍 ```json 围栏、前后解释文字、对象包装、
 * 单对象、尾逗号，以及被 maxTokens 截断时的完整对象抢救。
 * @param {unknown} text - 模型原始输出。
 * @returns {unknown[] | null} 事实数组或 null（完全解析不出来）。
 */
function extractFactItems(text) {
  if (typeof text !== 'string') return null
  const cleaned = text.replace(/^\uFEFF/u, '').trim()
  if (cleaned === '') return null

  const candidates = [cleaned]

  // 1) Markdown 代码围栏（```json / ``` 都认）。
  const fencePattern = /```[^\n`]*\n?([\s\S]*?)```/gu
  let match
  while ((match = fencePattern.exec(cleaned)) !== null) {
    const body = match[1].trim()
    if (body !== '') candidates.push(body)
  }

  // 2) 前后带解释文字：截取第一个 '[' 到最后一个 ']'，或第一个 '{' 到最后一个 '}'。
  const arrayStart = cleaned.indexOf('[')
  const arrayEnd = cleaned.lastIndexOf(']')
  if (arrayStart >= 0 && arrayEnd > arrayStart) candidates.push(cleaned.slice(arrayStart, arrayEnd + 1))
  const objectStart = cleaned.indexOf('{')
  const objectEnd = cleaned.lastIndexOf('}')
  if (objectStart >= 0 && objectEnd > objectStart) candidates.push(cleaned.slice(objectStart, objectEnd + 1))

  for (const candidate of candidates) {
    const items = coerceItems(tryParseJson(candidate))
    if (items !== null) return items
  }
  // 3) 被 maxTokens 截断（数组没闭合）：抢救已完整生成的事实对象。
  const salvaged = salvageCompleteObjects(cleaned)
  if (salvaged.length > 0) return salvaged
  return null
}

/**
 * 解析事实抽取响应，返回「有效事实 + 无效条目」。
 *
 * 容错规则：
 * - 裸 JSON 数组、```json 围栏、前后解释文字、{ facts: [...] } 包装、单对象、
 *   尾逗号、被截断时抢救完整对象；字段名大小写/下划线/连字符不敏感；
 * - 非法 kind → 跳过该条（进 invalid）；缺 statement 或 sourceCardId → 跳过；
 * - statement 折叠空白并截断到 80 个字符；scopePath 清洗为相对层级路径；
 *   entities 去重且最多 8 个；confidence 非法/缺失 → medium；status 缺省 active
 *   （合法值 active / superseded / archived）；
 * - 同一响应内 id 重复只保留第一条（幂等去重）。
 *
 * v15.1 扩展字段（全部可选、缺失安全降级，不影响既有字段与 id 规则）：
 * - 时间/生存：`validFrom`（缺省=抽取时间）、`validUntil?`、`supersededBy?`、
 *   `createdAt`、`updatedAt`、`lastUsedAt?`、`hitCount?`（缺省 0）；
 * - 顶层 `projectId?`（模型值 > options.projectId > scopePath[0] 回退）；
 * - `source` 扩展：`lineageKey?`、`seqs?`、`projectId?`、`sessionId?`。
 *
 * 注意：`source.turn`/`source.at` 在解析阶段先用 null/now，`extractFacts` 会按
 * 输入卡片与批次时间补全。
 *
 * @param {unknown} text - 模型原始输出。
 * @param {{ now?: number, sessionId?: string, projectId?: string }} [options] - 上下文（抽取时间/会话/项目）。
 * @returns {{ facts: object[], invalid: Array<{ index: number, reason: string, statement?: string }> }} 解析结果。
 */
/** 从模型输出里找根 JSON 对象（容忍围栏/前后解释）；找不到返回 null。 */
function extractRootObject(text) {
  if (typeof text !== 'string') return null
  const cleaned = text.replace(/^\uFEFF/u, '').trim()
  if (cleaned === '') return null
  const candidates = [cleaned]
  const fencePattern = /```[^\n`]*\n?([\s\S]*?)```/gu
  let match
  while ((match = fencePattern.exec(cleaned)) !== null) {
    const body = match[1].trim()
    if (body !== '') candidates.push(body)
  }
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(cleaned.slice(start, end + 1))
  for (const candidate of candidates) {
    const parsed = tryParseJson(candidate)
    if (isRecord(parsed)) return parsed
  }
  return null
}

export function parseFactExtractionResponse(text, options = {}) {
  const context = isRecord(options) ? options : {}
  const now = Number.isFinite(context.now) ? Math.round(context.now) : Date.now()
  const contextSessionId = normalizeOptionalId(context.sessionId)
  const contextProjectId = normalizeProjectId(context.projectId)
  const facts = []
  const invalid = []
  const removed = []
  let stateCard = null
  const seen = new Set()
  const root = extractRootObject(text)
  const structured = isRecord(root) && ['facts', 'temp', 'state', 'remove'].some(key => Object.hasOwn(root, key))
  const addRemoved = raw => {
    if (typeof raw === 'string' && raw.trim() !== '') {
      const id = raw.trim()
      if (!removed.includes(id)) removed.push(id)
      return
    }
    if (isRecord(raw) && typeof raw.id === 'string' && raw.id.trim() !== '') {
      const id = raw.id.trim()
      if (!removed.includes(id)) removed.push(id)
    }
  }
  const items = structured
    ? [
      ...(Array.isArray(root.facts) ? root.facts : []),
      ...(Array.isArray(root.temp) ? root.temp : []),
    ]
    : extractFactItems(text)
  if (structured) {
    if (Array.isArray(root.remove)) for (const entry of root.remove) addRemoved(entry)
    else if (root.remove !== undefined && root.remove !== null) addRemoved(root.remove)
    const stateCandidates = Array.isArray(root.state) ? root.state : (root.state === null || root.state === undefined ? [] : [root.state])
    for (const rawState of stateCandidates) {
      const card = normalizeStateCard(rawState)
      if (card === null) invalid.push({ index: -1, reason: 'state-card-invalid' })
      else if (stateCard === null) stateCard = card
    }
  }
  if (items === null) {
    return { facts, invalid: [{ index: -1, reason: 'unparseable' }], removed, stateCard }
  }
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (!isRecord(item)) {
      invalid.push({ index, reason: 'not-object' })
      continue
    }
    const removeId = readFieldValue(item, ['remove', 'removeTempId', 'removeId'])
    if (typeof removeId === 'string' && removeId.trim() !== '') {
      const id = removeId.trim()
      if (!removed.includes(id)) removed.push(id)
      continue
    }
    const rawKind = readFieldValue(item, KIND_KEYS)
    const rawKindText = typeof rawKind === 'string' ? rawKind.trim().toLowerCase() : ''
    if (rawKindText === 'state' || rawKindText === '状态卡') {
      const card = normalizeStateCard(item)
      if (card === null) {
        invalid.push({ index, reason: 'state-card-invalid' })
      } else if (stateCard === null) {
        stateCard = card
      }
      continue
    }
    const kind = normalizeFactKind(rawKind)
    const statement = normalizeStatement(readFieldValue(item, STATEMENT_KEYS))
    if (statement === '') {
      invalid.push({ index, reason: 'statement-missing' })
      continue
    }
    if (kind === null) {
      invalid.push({ index, reason: 'kind-invalid', statement })
      continue
    }
    const sourceCardId = normalizeSourceCardId(item)
    if (sourceCardId === '') {
      invalid.push({ index, reason: 'source-missing', statement })
      continue
    }
    const scopePath = normalizeScopePath(readFieldValue(item, SCOPE_KEYS))
    const entities = normalizeEntities(readFieldValue(item, ENTITY_KEYS))
    const confidence = normalizeConfidence(readFieldValue(item, CONFIDENCE_KEYS))
    const status = normalizeStatus(readFieldValue(item, STATUS_KEYS))
    // 临时条目按会话拥有：id 包含 session + kind，保证跨会话不碰撞、跨轮可重观察。
    const id = isTemporaryKind(kind)
      ? factId(statement, scopePath, `tmp:${contextSessionId}:${kind}`)
      : factId(statement, scopePath, sourceCardId)
    if (seen.has(id)) continue
    seen.add(id)

    // ── v15.1 扩展字段（全部可选，缺失时不报错、走安全缺省）───────────────
    const projectId = normalizeProjectId(readFieldValue(item, PROJECT_KEYS))
      || contextProjectId
      || (scopePath.length > 0 ? scopePath[0] : '')

    // 时间/生存字段：模型给值则尽量归一化，否则用抽取时间缺省。
    const validFrom = normalizeTimestamp(readFieldValue(item, VALID_FROM_KEYS), now)
    const rawValidUntil = readFieldValue(item, VALID_UNTIL_KEYS)
    const validUntil = rawValidUntil === undefined || rawValidUntil === null || rawValidUntil === ''
      ? null
      : normalizeTimestamp(rawValidUntil, null)
    const rawSupersededBy = readFieldValue(item, SUPERSEDED_BY_KEYS)
    const supersededBy = typeof rawSupersededBy === 'string'
      ? rawSupersededBy.trim()
      : (isRecord(rawSupersededBy) && typeof rawSupersededBy.id === 'string' ? rawSupersededBy.id.trim() : '')
    const createdAt = normalizeTimestamp(readFieldValue(item, CREATED_AT_KEYS), now)
    const updatedAt = normalizeTimestamp(readFieldValue(item, UPDATED_AT_KEYS), createdAt)
    const rawLastUsedAt = readFieldValue(item, LAST_USED_AT_KEYS)
    const lastUsedAt = rawLastUsedAt === undefined || rawLastUsedAt === null || rawLastUsedAt === ''
      ? null
      : normalizeTimestamp(rawLastUsedAt, null)
    const hitCount = readNonNegativeInt(readFieldValue(item, HIT_COUNT_KEYS)) ?? 0

    // source 血缘扩展：lineageKey / seqs / projectId / sessionId 均可选。
    // 注意：不能用 SOURCE_CARD_KEYS 读 source 对象（顶层 sourceCardId 会先命中字符串），
    // 这里专门取 `source` 字段本身，容忍它被写成对象/字符串。
    const rawSourceValue = readFieldValue(item, ['source', '来源卡片'])
    const modelSource = isRecord(rawSourceValue) ? rawSourceValue : {}
    const lineageKey = normalizeLineageKey(modelSource.lineageKey ?? modelSource.lineage ?? readFieldValue(item, LINEAGE_KEY_KEYS))
    const sourceSeqs = normalizeSeqList(modelSource.seqs ?? readFieldValue(item, SEQS_KEYS))
    const sourceProjectId = normalizeProjectId(modelSource.projectId)
    const sourceSessionId = normalizeOptionalId(modelSource.sessionId ?? readFieldValue(item, SESSION_ID_KEYS))
      || contextSessionId

    const source = { cardId: sourceCardId, turn: null, at: now }
    if (lineageKey !== '') source.lineageKey = lineageKey
    if (sourceSeqs.length > 0) source.seqs = sourceSeqs
    if (sourceProjectId !== '') source.projectId = sourceProjectId
    else if (projectId !== '') source.projectId = projectId
    if (sourceSessionId !== '') source.sessionId = sourceSessionId

    const fact = {
      id,
      statement,
      kind,
      scopePath,
      entities,
      confidence,
      source,
      status,
      validFrom: validFrom === null ? now : validFrom,
      createdAt: createdAt === null ? now : createdAt,
      updatedAt: updatedAt === null ? createdAt : updatedAt,
      hitCount,
    }
    if (projectId !== '') fact.projectId = projectId
    if (validUntil !== null) fact.validUntil = validUntil
    if (supersededBy !== '') fact.supersededBy = supersededBy
    if (lastUsedAt !== null) fact.lastUsedAt = lastUsedAt
    facts.push(fact)
  }
  return { facts, invalid, removed, stateCard }
}

/* -------------------------------------------------------------------------- */
/* 模型流读取与取消                                                            */
/* -------------------------------------------------------------------------- */

/**
 * 构造取消错误：优先原样返回 `signal.reason`（若它像错误对象），否则造 AbortError。
 * @param {AbortSignal | null} signal - 中止信号。
 * @returns {Error | DOMException} 可抛出的取消错误。
 */
function abortErrorFrom(signal) {
  let reason
  try {
    reason = signal !== null && signal !== undefined ? signal.reason : undefined
  } catch {
    reason = undefined
  }
  if (reason !== undefined && reason !== null
    && (reason instanceof Error || (typeof reason === 'object' && typeof reason.name === 'string' && reason.name !== ''))) {
    return reason
  }
  const error = new Error(reason === undefined || reason === null ? '事实抽取已取消' : `事实抽取已取消：${String(reason)}`)
  error.name = 'AbortError'
  return error
}

/**
 * 信号已中止时立即抛出取消错误。
 * @param {AbortSignal | null} signal - 中止信号。
 */
function throwIfAborted(signal) {
  if (signal !== null && signal !== undefined && signal.aborted === true) throw abortErrorFrom(signal)
}

/**
 * 只接受「看起来像 AbortSignal」的对象。
 * @param {unknown} value - 候选值。
 * @returns {AbortSignal | null} 合法信号或 null。
 */
function normalizeAbortSignal(value) {
  if (value === undefined || value === null || typeof value !== 'object') return null
  try {
    if (typeof value.aborted !== 'boolean' || typeof value.addEventListener !== 'function') return null
    return value
  } catch {
    return null
  }
}

/**
 * 让一个 promise 与 AbortSignal 赛跑：signal 一 abort 就立即 reject。
 * @template T
 * @param {Promise<T>} promise - 底层 promise。
 * @param {AbortSignal | null} signal - 中止信号。
 * @returns {Promise<T>} 与信号联动后的 promise。
 */
function raceWithSignal(promise, signal) {
  if (signal === undefined || signal === null || typeof signal.addEventListener !== 'function') return promise
  if (signal.aborted) return Promise.reject(abortErrorFrom(signal))
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      try {
        signal.removeEventListener('abort', onAbort)
      } catch {
        /* 忽略 */
      }
    }
    const onAbort = () => {
      cleanup()
      reject(abortErrorFrom(signal))
    }
    try {
      signal.addEventListener('abort', onAbort, { once: true })
    } catch {
      resolve(promise)
      return
    }
    promise.then(
      value => {
        cleanup()
        resolve(value)
      },
      error => {
        cleanup()
        reject(error)
      },
    )
  })
}

/**
 * 读取异步迭代器的下一步，并与 signal 赛跑。
 * @param {AsyncIterator<unknown>} iterator - 异步迭代器。
 * @param {AbortSignal | null} signal - 中止信号。
 * @returns {Promise<IteratorResult<unknown>>} 迭代结果。
 */
function nextWithSignal(iterator, signal) {
  return raceWithSignal(Promise.resolve().then(() => iterator.next()), signal)
}

/**
 * 可被 signal 打断的 sleep（用于重试退避）。
 * @param {number} ms - 等待毫秒数（<=0 直接返回）。
 * @param {AbortSignal | null} signal - 中止信号。
 * @returns {Promise<void>} 等待结束。
 */
function sleepWithSignal(ms, signal) {
  if (!(typeof ms === 'number' && Number.isFinite(ms) && ms > 0)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    let timer
    const cleanup = () => {
      clearTimeout(timer)
      try {
        if (signal !== null && signal !== undefined && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort)
        }
      } catch {
        /* 忽略 */
      }
    }
    const onAbort = () => {
      cleanup()
      reject(abortErrorFrom(signal))
    }
    if (signal !== null && signal !== undefined && typeof signal.addEventListener === 'function') {
      if (signal.aborted) {
        reject(abortErrorFrom(signal))
        return
      }
      try {
        signal.addEventListener('abort', onAbort, { once: true })
      } catch {
        /* 加不上监听则退化为普通 sleep */
      }
    }
    timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
  })
}

/**
 * finish reason 的失败原因文本。
 * @param {unknown} failure - FinishReason.failure。
 * @returns {string} 可读原因。
 */
function failureText(failure) {
  if (typeof failure === 'string' && failure !== '') return failure
  if (isRecord(failure) && typeof failure.message === 'string' && failure.message !== '') return failure.message
  return '未知原因'
}

/**
 * 把 finish reason 翻译成需要抛出的错误；'stop' / 缺失都放行。
 * @param {unknown} reason - finish reason。
 * @returns {Error | null} 失败错误或 null。
 */
function finishFailure(reason) {
  if (!isRecord(reason) || typeof reason.kind !== 'string') return null
  switch (reason.kind) {
    case 'error':
      return new Error(`模型返回错误：${failureText(reason.failure)}`)
    case 'aborted':
      return new Error(`模型调用被中止：${failureText(reason.failure)}`)
    case 'max-tokens':
      return new Error('模型输出触达 maxTokens 上限，结果被截断')
    default:
      return null
  }
}

/**
 * 调用注入的 `llm.stream(options)` 并把流里的文本拼起来。
 *
 * options 按宿主 GenerateOptions 构造（provider/model/messages/maxTokens/
 * temperature/signal，可选 sessionId）；兼容：
 * - `llm.stream` 同步抛错；返回 Promise<AsyncIterable>；只有 text-delta 没有 finish；
 * - 只有 block-end 没有 text-delta；
 * - signal 中止（立即 reject，不依赖适配器配合）。
 *
 * @param {{
 *   streamFn: (options: object) => unknown,
 *   target: { provider: string, model: string },
 *   prompt: string,
 *   maxTokens: number,
 *   temperature: number,
 *   signal: AbortSignal,
 *   sessionId?: string,
 * }} options - 调用参数。
 * @returns {Promise<string>} 模型输出的完整文本。
 */
async function collectModelText(options) {
  const generateOptions = {
    provider: options.target.provider,
    model: options.target.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: options.prompt }] }],
    maxTokens: options.maxTokens,
    temperature: options.temperature,
    signal: options.signal,
  }
  if (typeof options.sessionId === 'string' && options.sessionId !== '') {
    generateOptions.sessionId = options.sessionId
  }

  let stream
  try {
    stream = options.streamFn(generateOptions)
  } catch (error) {
    throw error instanceof Error ? error : new Error(toErrorMessage(error))
  }

  if (stream !== null && typeof stream === 'object' && typeof stream.then === 'function'
    && typeof stream[Symbol.asyncIterator] !== 'function') {
    stream = await raceWithSignal(stream, options.signal)
  }

  const iterable = stream
  if (iterable === null || iterable === undefined
    || (typeof iterable !== 'object' && typeof iterable !== 'function')
    || typeof iterable[Symbol.asyncIterator] !== 'function') {
    throw new Error('模型调用接口没有返回可迭代的输出流')
  }

  const iterator = iterable[Symbol.asyncIterator]()
  const textParts = []
  const blockTextParts = []
  let finishReason = null
  let drained = false

  try {
    while (true) {
      const step = await nextWithSignal(iterator, options.signal)
      if (!isRecord(step)) continue
      if (step.done === true) {
        drained = true
        break
      }
      const responseChunk = step.value
      if (!isRecord(responseChunk)) continue
      if (responseChunk.type === 'text-delta') {
        if (typeof responseChunk.text === 'string' && responseChunk.text !== '') textParts.push(responseChunk.text)
        continue
      }
      if (responseChunk.type === 'block-end') {
        const block = responseChunk.block
        if (isRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
          blockTextParts.push(block.text)
        }
        continue
      }
      if (responseChunk.type === 'finish') {
        finishReason = isRecord(responseChunk.reason) ? responseChunk.reason : null
        break
      }
      // 其余 chunk（block-start / reasoning-delta / tool-call-delta / usage）与文本无关。
    }
  } finally {
    if (!drained) {
      try {
        const returned = typeof iterator.return === 'function' ? iterator.return() : undefined
        if (returned !== null && returned !== undefined && typeof returned.then === 'function') {
          returned.then(() => undefined, () => undefined)
        }
      } catch {
        /* 关闭失败不影响结果 */
      }
    }
  }

  const failure = finishFailure(finishReason)
  if (failure !== null) throw failure
  const direct = textParts.join('')
  return direct.trim() === '' ? blockTextParts.join('') : direct
}

/* -------------------------------------------------------------------------- */
/* 批量抽取                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 读取模型目标（provider/model 同时存在才算合法）。
 * @param {unknown} model - { provider, model }。
 * @returns {{ provider: string, model: string, label: string } | null} 目标或 null。
 */
function resolveModelTarget(model) {
  const source = isRecord(model) ? model : {}
  const provider = typeof source.provider === 'string' ? source.provider.trim() : ''
  const name = typeof source.model === 'string' ? source.model.trim() : ''
  if (provider === '' || name === '') return null
  return { provider, model: name, label: `${provider}/${name}` }
}

/**
 * 从「看起来像 ctx.llm」的对象里取 stream 调用器（绑定 this）。
 * @param {unknown} llm - 注入的 llm。
 * @returns {((options: object) => unknown) | null} stream 调用器或 null。
 */
function resolveStreamFn(llm) {
  try {
    if (!isRecord(llm) || typeof llm.stream !== 'function') return null
    return options => llm.stream(options)
  } catch {
    return null
  }
}

/**
 * 预处理输入卡片：只保留带合法 id 的对象，按 id 去重并截断到 maxCardsPerPass。
 * @param {unknown} cards - 原始卡片数组。
 * @param {number} maxCards - 单次上限。
 * @returns {Array<{ id: string, raw: Record<string, unknown> }>} 待抽取卡片。
 */
function prepareCards(cards, maxCards) {
  if (!Array.isArray(cards)) return []
  const seen = new Set()
  const items = []
  for (const raw of cards) {
    if (!isRecord(raw)) continue
    const id = cleanInline(pickString(raw.id, raw.cardId))
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    items.push({ id, raw })
    if (items.length >= maxCards) break
  }
  return items
}

/**
 * 在一批卡片上执行一次抽取（已解析的文本 → 事实数组）。
 *
 * @param {{
 *   batchCards: Record<string, unknown>[],
 *   config: typeof DEFAULT_EXTRACT_CONFIG,
 *   target: { provider: string, model: string, label: string },
 *   streamFn: (options: object) => unknown,
 *   sessionId: string,
 *   projectId: string,
 *   cardsById: Map<string, Record<string, unknown>>,
 *   callerSignal: AbortSignal | null,
 *   batchNumber: number,
 *   activeControllers: Set<AbortController>,
 * }} options - 批次执行参数。
 * @returns {Promise<object[]>} 该批抽到的事实（失败时由调用方兜底为 []）。
 */
async function runExtractionAttempt(options) {
  const {
    batchCards, config, target, streamFn, sessionId, projectId, cardsById, callerSignal, batchNumber, activeControllers,
    existingTemp, stateOnly, includeState, repairMissing, repairDraft,
  } = options

  const controller = new AbortController()
  activeControllers.add(controller)
  let timedOut = false
  const handleCallerAbort = () => {
    try {
      controller.abort(callerSignal === null ? undefined : callerSignal.reason)
    } catch {
      try {
        controller.abort()
      } catch {
        /* 已经中止过 */
      }
    }
  }
  if (callerSignal !== null) callerSignal.addEventListener('abort', handleCallerAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    const error = new Error(`事实抽取请求超时（超过 ${config.timeoutMs}ms，批次 ${batchNumber}）`)
    error.name = 'TimeoutError'
    try {
      controller.abort(error)
    } catch {
      /* 已经中止过 */
    }
  }, config.timeoutMs)

  try {
    const prompt = buildFactExtractionPrompt(batchCards, config, { existingTemp, stateOnly, includeState, repairMissing, repairDraft })
    const text = await collectModelText({
      streamFn,
      target,
      prompt,
      maxTokens: config.maxTokens,
      temperature: config.temperature,
      signal: controller.signal,
      sessionId,
    })
    const at = Date.now()
    const parsed = parseFactExtractionResponse(text, { now: at, sessionId, projectId })
    // 完全无法解析成 JSON → 视为该批失败（触发重试）。
    if (parsed.invalid.some(entry => entry.reason === 'unparseable')) {
      throw new Error('模型输出无法解析为 JSON 数组')
    }
    const facts = []
    for (const fact of parsed.facts) {
      const card = cardsById.get(fact.source.cardId)
      // 补全 source：turn 来自输入卡片；血缘/序号/项目/会话用卡片与调用上下文回退。
      const source = {
        cardId: fact.source.cardId,
        turn: card === undefined ? null : readNonNegativeInt(card.turn ?? card.turnIndex),
        at,
      }
      if (typeof fact.source.lineageKey === 'string' && fact.source.lineageKey !== '') source.lineageKey = fact.source.lineageKey
      if (Array.isArray(fact.source.seqs) && fact.source.seqs.length > 0) source.seqs = fact.source.seqs
      if (typeof fact.source.projectId === 'string' && fact.source.projectId !== '') source.projectId = fact.source.projectId
      if (typeof fact.source.sessionId === 'string' && fact.source.sessionId !== '') source.sessionId = fact.source.sessionId
      if (card !== undefined) {
        if (source.lineageKey === undefined) {
          const lineageKey = deriveLineageKey(card)
          if (lineageKey !== '') source.lineageKey = lineageKey
        }
        if (source.seqs === undefined) {
          const seqs = deriveSeqs(card)
          if (seqs.length > 0) source.seqs = seqs
        }
        if (source.projectId === undefined) {
          const cardProjectId = readCardProjectId(card)
          if (cardProjectId !== '') source.projectId = cardProjectId
        }
      }
      if (source.sessionId === undefined && sessionId !== '') source.sessionId = sessionId
      const next = { ...fact, source }
      if ((typeof next.projectId !== 'string' || next.projectId === '') && typeof source.projectId === 'string') {
        next.projectId = source.projectId
      }
      facts.push(next)
    }
    return { facts, stateCard: parsed.stateCard ?? null, removed: Array.isArray(parsed.removed) ? parsed.removed : [] }
  } catch (error) {
    if (timedOut) {
      const timeoutError = new Error(`事实抽取请求超时（超过 ${config.timeoutMs}ms）`)
      timeoutError.name = 'TimeoutError'
      throw timeoutError
    }
    throw error
  } finally {
    clearTimeout(timer)
    activeControllers.delete(controller)
    if (callerSignal !== null) {
      try {
        callerSignal.removeEventListener('abort', handleCallerAbort)
      } catch {
        /* 忽略 */
      }
    }
  }
}

/**
 * 事实抽取主入口：把阶段卡分批交给注入的 `llm.stream`，抽取项目级持久事实。
 *
 * 行为契约：
 * - 卡片按 `batchSize` 分批，`maxConcurrentBatches` 控制并发（默认 1）；
 * - 每批单独超时；失败（模型 error/aborted/max-tokens、超时、坏 JSON、流抛错）
 *   按 `retries` 重试（指数退避 `retryDelayMs * 2^(attempt-1)`）；
 *   调用方 abort 不重试、整次抽取抛出取消错误；
 * - 重试耗尽 → 该批返回 []（降级），记 `lastError`，**绝不 reject**；
 * - 解析出的每条事实用输入卡片补全 `source.turn`，`source.at` 为抽取时间；
 * - 事实 id 由 `statement+scopePath+sourceCardId` 稳定哈希，跨批次/多次抽取去重；
 * - 统计：`requested` 输入卡片数、`extracted` 抽出事实数、`failed` 失败批数、
 *   `batches` 总批数。
 *
 * @param {{
 *   cards?: unknown,
 *   llm?: unknown,
 *   model?: unknown,
 *   sessionId?: string,
 *   projectId?: string,
 *   config?: unknown,
 *   signal?: AbortSignal,
 * }} [options] - 抽取参数（全部可缺省；缺省时返回空结果而不是抛错）。
 *   `projectId`/`sessionId` 会写入事实（顶层与 source），便于图谱按项目/会话索引。
 * @returns {Promise<{
 *   facts: object[],
 *   stats: { requested: number, extracted: number, failed: number, batches: number },
 *   lastError: { batch: number, message: string } | null,
 * }>} 抽取结果。
 * @throws {Error|DOMException} 仅当调用方 signal 被 abort 时抛出取消错误。
 */
export async function extractFacts(options = {}) {
  const params = isRecord(options) ? options : {}
  const config = resolveExtractConfig(params.config)
  const callerSignal = normalizeAbortSignal(params.signal)

  const prepared = prepareCards(params.cards, config.maxCardsPerPass)
  const stats = { requested: prepared.length, extracted: 0, failed: 0, batches: 0 }
  /** @type {{ batch: number, message: string } | null} */
  let lastError = null
  /** @type {Map<string, object>} */
  const factsById = new Map()
  /** @type {object | null} */
  let stateCard = null
  /** @type {Set<string>} */
  const removedSet = new Set()

  /** 记录批次错误：并发下以批次号更大的为准，保证结果确定。 */
  const recordError = (batchNumber, message) => {
    if (lastError === null || batchNumber >= lastError.batch) {
      lastError = { batch: batchNumber, message: message === '' ? '事实抽取失败' : message }
    }
  }

  try {
    if (callerSignal !== null && callerSignal.aborted) throw abortErrorFrom(callerSignal)

    const cards = prepared.map(item => item.raw)
    const batches = chunk(cards, config.batchSize)
    stats.batches = batches.length
    const maxTurn = prepared.reduce((max, item) => {
      const turn = readNonNegativeInt(item.raw.turn ?? item.raw.turnIndex)
      return turn !== null && (max === null || turn > max) ? turn : max
    }, null)
    if (batches.length === 0) return { facts: [], stats, lastError: null, stateCard: null, removed: [] }

    const target = resolveModelTarget(params.model)
    const streamFn = resolveStreamFn(params.llm)
    if (target === null || streamFn === null) {
      stats.failed = batches.length
      const message = target === null ? '没有可用的抽取模型（缺少 provider/model）' : '模型调用接口不可用（缺少 llm.stream）'
      recordError(1, message)
      return { facts: [], stats, lastError, stateCard: null, removed: [] }
    }

    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
    const contextProjectId = normalizeProjectId(params.projectId)
    const cardsById = new Map(prepared.map(item => [item.id, item.raw]))
    const activeControllers = new Set()
    const total = batches.length
    let cursor = 0

    /** 执行一批（含重试）。除调用方 abort 外不向外抛错。 */
    const runBatch = async (batchNumber) => {
      const batchCards = batches[batchNumber - 1]
      throwIfAborted(callerSignal)
      const totalAttempts = config.retries + 1
      for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
        throwIfAborted(callerSignal)
        try {
          const includeState = params.stateOnly === true || maxTurn === null
            || batchCards.some(card => readNonNegativeInt(card.turn ?? card.turnIndex) === maxTurn)
          const attemptResult = await runExtractionAttempt({
            batchCards,
            config,
            target,
            streamFn,
            sessionId,
            projectId: contextProjectId,
            cardsById,
            callerSignal,
            batchNumber,
            activeControllers,
            existingTemp: params.existingTemp,
            stateOnly: params.stateOnly === true,
            includeState,
            repairMissing: params.repairMissing,
            repairDraft: params.repairDraft,
          })
          const facts = Array.isArray(attemptResult?.facts) ? attemptResult.facts : []
          if (includeState && attemptResult?.stateCard !== null && attemptResult?.stateCard !== undefined) stateCard = attemptResult.stateCard
          for (const id of attemptResult?.removed ?? []) removedSet.add(id)
          for (const fact of facts) {
            if (factsById.has(fact.id)) continue
            factsById.set(fact.id, fact)
            stats.extracted += 1
          }
          return
        } catch (error) {
          if (callerSignal !== null && callerSignal.aborted) throw abortErrorFrom(callerSignal)
          if (attempt < totalAttempts) {
            await sleepWithSignal(config.retryDelayMs * 2 ** (attempt - 1), callerSignal)
            throwIfAborted(callerSignal)
            continue
          }
          // 重试耗尽：该批降级为 []，不拖垮整次抽取。
          stats.failed += 1
          recordError(
            batchNumber,
            config.retries > 0
              ? `${toErrorMessage(error)}（已尝试 ${attempt} 次仍失败）`
              : toErrorMessage(error),
          )
          return
        }
      }
    }

    const worker = async () => {
      while (true) {
        if (callerSignal !== null && callerSignal.aborted) throw abortErrorFrom(callerSignal)
        const index = cursor
        cursor += 1
        if (index >= total) return
        await runBatch(index + 1)
      }
    }
    const workerCount = Math.max(1, Math.min(config.maxConcurrentBatches, total))
    const workers = []
    for (let index = 0; index < workerCount; index += 1) workers.push(worker())
    await Promise.all(workers)

    throwIfAborted(callerSignal)
    return { facts: [...factsById.values()], stats, lastError, stateCard, removed: [...removedSet] }
  } catch (error) {
    if (callerSignal !== null && callerSignal.aborted) throw abortErrorFrom(callerSignal)
    // 最后兜底：任何意外异常都不让整次抽取 reject。
    recordError(stats.batches === 0 ? 0 : 1, toErrorMessage(error))
    return { facts: [...factsById.values()], stats, lastError, stateCard, removed: [...removedSet] }
  }
}
