/**
 * context-manager — 信息库的项目级持久化层（派生长期记忆，不是真相源）。
 *
 * 背景：`lib/extract.js` 从阶段卡里抽出项目级持久事实（FACT），`lib/graph.js`
 * 在内存里做去重/连边/检索/BFS。本模块只负责**落盘**：
 *
 * - **每项目一个 JSON 图文件**：`$DSH_HOME/context-manager/kg/graphs/<key>.json`，
 *   其中 `key = sha256(规范化 cwd)` 的前 32 位（无 cwd 时回退会话 id）。
 *   同一个项目（同一工作目录）跨会话共享一份图谱；临时会话（无 cwd）按会话隔离。
 * - **原子写**：先写 `<file>.tmp-<pid>-<rand>`，fsync 后 rename 覆盖；rename 前把
 *   旧主文件复制成 `.bak`（保留一份上一版）；跨设备 rename 失败时退化为
 *   `copyFileSync`（非原子但内容完整）。
 * - **坏文件隔离**：主文件坏 JSON / 版本不符 / 结构非法时，先尝试 `.bak`；
 *   备份可用则标记 `recovered` 并写回主文件；主备都坏则把坏文件改名为
 *   `<file>.corrupt-<ts>` 隔离，返回空图（绝不因为派生缓存损坏而拖垮宿主）。
 * - **上限与淘汰**：facts 默认上限 3000（可配），超限按
 *   importance / confidence / hitCount / updatedAt 淘汰“低价值、非 pinned、
 *   非 high”的事实，并同步清理 turns.factIds 里对已淘汰事实的引用。
 * - **轮次索引**：`turns` 记录每轮抽取状态（status/hash/factIds/at/model/error），
 *   供上层按内容哈希做幂等去重（内容没变不重复花钱调用模型）。
 * - **防御式归一化**：所有读入数据都过白名单校验（字段类型/枚举/长度/条数），
 *   脏字段丢弃、可选字段补默认，未知字段不落盘。
 *
 * 与 `lib/graph.js` 的接线（供 lib/actions.js 集成）：
 * ```js
 * // 读：state → graph
 * const { state } = loadKgState(key, project.label)
 * const graph = deserializeGraph({ version: 1, facts: state.facts, meta: { createdAt: state.createdAt, updatedAt: state.updatedAt, revision: state.revision } })
 * // 写：graph → state → 原子落盘
 * const snap = serializeGraph(graph)
 * state.facts = Object.fromEntries(snap.facts.map(fact => [fact.id, fact]))
 * saveKgState(key, state)
 * ```
 * 因此落盘事实的 confidence 用 extract/graph 的字符串标签
 * （'high' | 'medium' | 'low'），边用 graph 展开后的扁平形状
 * `{from,to,type,weight,reason}`——直接喂给 `deserializeGraph` 即可。
 *
 * 设计约束（与 lib/store.js 保持一致）：
 * - 同步 fs（宿主单进程、项目图文件较小，几十 KB 量级）；
 * - 无第三方依赖，不访问 Cordis `ctx`，可直接在 `node --test` 里覆盖；
 * - 只读写自己的目录，不碰会话日志；坏文件只隔离不删除。
 *
 * 独立测试：`node --test tests/kg-store.test.mjs`。
 * @module context-manager/kg-store
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, posix } from 'node:path'

import { dataDir } from './store.js'

/* -------------------------------------------------------------------------- */
/* 契约常量                                                                    */
/* -------------------------------------------------------------------------- */

/** 项目图状态文件格式版本；字段语义变化时 +1（旧文件会被安全隔离/重置）。 */
export const KG_VERSION = 1

/** 事实种类（与 lib/extract.js 的 FACT_KINDS 对齐；非法种类的事实直接丢弃）。 */
export const KG_FACT_KINDS = Object.freeze([
  'requirement',
  'constraint',
  'structure',
  'decision',
  'result',
  'interface',
  'convention',
])

/** 事实状态：active 现行；superseded 被替代；rejected 被否决；archived 归档。 */
export const KG_FACT_STATUSES = Object.freeze(['active', 'superseded', 'rejected', 'archived'])

/** 轮次索引状态：done 已完成；pending 待抽取；failed 抽取失败；skipped 跳过。 */
export const KG_TURN_STATUSES = Object.freeze(['done', 'pending', 'failed', 'skipped'])

/**
 * 置信度标签（与 `lib/extract.js` / `lib/graph.js` 完全一致）。
 *
 * 注意：落盘格式就是这三个字符串，**不是** 0..1 数值——图谱层的
 * `normalizeConfidence` 只认字符串，数值会被降级成 'medium'。数值输入（0..1）
 * 会在归一化时映射到标签（≥0.75 high / ≥0.4 medium / 其余 low），淘汰排序时
 * 再映射回 1 / 0.6 / 0.3。
 */
export const KG_CONFIDENCES = Object.freeze(['high', 'medium', 'low'])

/**
 * 默认上限。全部可被 `options.limits` / `options.maxFacts` 覆盖。
 * - maxFacts：单个项目图的事实上限（默认 3000）；
 * - maxTurns：轮次索引条目上限；
 * - maxShadowedSeqs：archive.shadowedSeqs 上限；
 * - maxStatementChars：statement 字符上限；
 * - maxScopeSegments / maxEntities：单事实的路径段数 / 实体数上限。
 */
export const DEFAULT_KG_LIMITS = Object.freeze({
  maxFacts: 3000,
  maxTurns: 1000,
  maxShadowedSeqs: 5000,
  maxStatementChars: 240,
  maxScopeSegments: 8,
  maxEntities: 8,
})

/** 置信度标签 → 数值（图谱排序/淘汰统一用数值）。 */
const CONFIDENCE_BY_LABEL = Object.freeze({ high: 1, medium: 0.6, low: 0.3 })

/** 置信度标签集合。 */
const CONFIDENCE_LABEL_SET = new Set(KG_CONFIDENCES)

/** 达到该数值的 confidence/importance 视为“high”，淘汰时永不优先丢弃。 */
const HIGH_VALUE_THRESHOLD = 0.8

/** 单条事实 source.seqs / turn.factIds / 关系引用的条数上限。 */
const MAX_FACT_ID_REFS = 500

/** 单条事实 supersededBy / conflictsWith / aliases / sources 的条数上限。 */
const MAX_FACT_REFS = 20
const MAX_FACT_ALIASES = 8
const MAX_FACT_SOURCES = 4

/** 计数器上限，防止脏数据把 JSON 撑爆。 */
const MAX_COUNTER = 1_000_000_000

/** 边端点字段别名（graph 输出 from/to；兼容 source/target、a/b、left/right）。 */
const EDGE_FROM_KEYS = Object.freeze(['from', 'source', 'a', 'left'])
const EDGE_TO_KEYS = Object.freeze(['to', 'target', 'b', 'right'])

/** 合法边类型集合。 */

/** 危险的 Record 键（防原型污染：模型/文件给的 id 不能直接当对象键写入）。 */
const UNSAFE_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** 是否可作为普通 Record 的自有键（非空且不是危险键）。 */
function isSafeRecordKey(value) {
  return typeof value === 'string' && value !== '' && !UNSAFE_RECORD_KEYS.has(value)
}

/** 事实状态对“当前价值”的修正项（rejected 最先被淘汰，active 最保值）。 */
const STATUS_VALUE = Object.freeze({ active: 0.3, superseded: 0, archived: -0.1, rejected: -0.4 })

/* -------------------------------------------------------------------------- */
/* 基础工具                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 是否为普通对象（排除 null / 数组）。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是否普通对象。
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 折叠空白（换行/制表/连续空格 → 单个空格）并去首尾空白。
 * @param {string} text - 原始文本。
 * @returns {string} 折叠后的文本。
 */
function collapseWhitespace(text) {
  return text.replace(/\s+/gu, ' ').trim()
}

/**
 * 按 code point 截断字符串（中文/emoji 不会被截半）。
 * @param {string} text - 原始文本。
 * @param {number} max - 最大字符数。
 * @returns {string} 截断后的文本。
 */
function truncateCodePoints(text, max) {
  if (max <= 0) return ''
  const chars = Array.from(text)
  return chars.length <= max ? text : chars.slice(0, max).join('')
}

/**
 * 清洗任意值为单行短文本：数字转字符串、折叠空白、截断；非法/空返回 fallback。
 * @param {unknown} value - 原始值。
 * @param {number} max - 最大字符数。
 * @param {string} [fallback] - 非法/空时的兜底。
 * @returns {string} 清洗后的文本。
 */
function cleanText(value, max, fallback = '') {
  if (typeof value !== 'string') {
    if (typeof value === 'number' && Number.isFinite(value)) value = String(value)
    else return fallback
  }
  const text = collapseWhitespace(value)
  if (text === '') return fallback
  return truncateCodePoints(text, max)
}

/** 测试/日志用：把错误压成一行短文本。 */
function describeError(error) {
  if (error === null || error === undefined) return '未知错误'
  const message = error instanceof Error ? error.message : String(error)
  return truncateCodePoints(collapseWhitespace(message), 240)
}

/* -------------------------------------------------------------------------- */
/* 目录与文件名                                                                 */
/* -------------------------------------------------------------------------- */

/** 项目图目录：`$DSH_HOME/context-manager/kg/graphs/`。 */
export function kgGraphsDir() {
  return join(dataDir(), 'kg', 'graphs')
}

/**
 * 清洗项目 key：合法 16~32 位十六进制原样（小写）返回；其它值（空串、路径穿越、
 * 超长 id）统一安全哈希成 32 位十六进制，保证不会越出图谱目录。
 * @param {unknown} key - 原始 key。
 * @returns {string} 安全 key。
 */
export function sanitizeKgKey(key) {
  const raw = typeof key === 'string'
    ? key.trim()
    : (typeof key === 'number' && Number.isFinite(key) ? String(key) : '')
  if (/^[0-9a-f]{16,32}$/iu.test(raw)) return raw.toLowerCase()
  return createHash('sha256')
    .update(raw === '' ? 'context-manager/kg' : `context-manager/kg\u0000${raw}`)
    .digest('hex')
    .slice(0, 32)
}

/**
 * 项目图主文件：`.../kg/graphs/<key>.json`。
 * @param {unknown} key - 项目 key。
 * @returns {string} 文件路径。
 */
export function kgFile(key) {
  return join(kgGraphsDir(), `${sanitizeKgKey(key)}.json`)
}

/**
 * 项目图备份文件：`<key>.json.bak`（保存时保留一份上一版）。
 * @param {unknown} key - 项目 key。
 * @returns {string} 文件路径。
 */
export function kgBackupFile(key) {
  return `${kgFile(key)}.bak`
}

/**
 * 损坏文件隔离路径：`<key>.json.corrupt-<ts>`。
 * @param {unknown} key - 项目 key。
 * @param {number|string} [ts] - 时间戳（数字毫秒或安全字符串；缺省当前时间）。
 * @returns {string} 隔离文件路径。
 */
export function kgQuarantineFile(key, ts) {
  const base = kgFile(key)
  const stamp = typeof ts === 'number' && Number.isFinite(ts)
    ? String(Math.max(0, Math.trunc(ts)))
    : (typeof ts === 'string' && ts.replace(/[^0-9A-Za-z_-]/gu, '') !== ''
      ? ts.replace(/[^0-9A-Za-z_-]/gu, '').slice(0, 64)
      : String(Date.now()))
  return `${base}.corrupt-${stamp}`
}

/* -------------------------------------------------------------------------- */
/* 会话 → 项目 key                                                             */
/* -------------------------------------------------------------------------- */

/**
 * 规范化工作目录：反斜杠转 `/`、折叠重复分隔符、小写盘符、消解 `.`/`..`、
 * 去尾部斜杠；`~` 展开为用户主目录；相对路径按 `process.cwd()` 解析。
 *
 * 结论稳定性很重要：同一个项目（同一 cwd）跨进程/跨会话必须得到同一个字符串，
 * 否则会分裂成多份图谱。因此这里不依赖平台 `path.resolve`，而是用 posix 语义
 * 做确定性归一。
 *
 * @param {unknown} value - 原始 cwd。
 * @returns {string|null} 规范化后的绝对路径；非法/空返回 null。
 */
export function normalizeProjectCwd(value) {
  if (typeof value !== 'string') return null
  let text = value.trim()
  if (text === '') return null
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    text = join(homedir(), text.slice(1).replace(/^[\\/]+/u, ''))
  }
  text = text.replace(/\\/gu, '/')
  const unc = text.startsWith('//')
  text = text.replace(/\/{2,}/gu, '/')
  if (unc) text = `/${text}`
  const drive = /^([A-Za-z]):(?:\/|$)/u.exec(text)
  if (drive !== null) {
    // Windows 盘符路径：小写盘符 + posix 语义消解；不做 resolve（避免被 cwd 污染）。
    text = posix.normalize(`${drive[1].toLowerCase()}:${text.slice(2)}`)
  } else if (unc) {
    // UNC 路径（//server/share）：只折叠分隔符，不交给 posix.normalize（它会吃掉前导 //）。
  } else if (text.startsWith('/')) {
    text = posix.normalize(text)
  } else {
    text = posix.resolve(text)
  }
  if (text === '/' || text === '//' || /^[a-z]:\/$/u.test(text)) return text
  return text.replace(/\/+$/u, '')
}

/** 从规范化 cwd 取项目展示名（最后一段路径；根目录则用路径本身）。 */
function projectLabelFromCwd(cwd) {
  if (typeof cwd !== 'string' || cwd === '') return 'project'
  if (cwd === '/' || cwd === '//' || /^[a-z]:\/$/u.test(cwd)) return cwd
  const trimmed = cwd.replace(/\/+$/u, '')
  const index = trimmed.lastIndexOf('/')
  const base = index >= 0 ? trimmed.slice(index + 1) : trimmed
  const label = cleanText(base, 120)
  return label === '' ? cwd : label
}

/**
 * 从会话对象推导项目 key/label/cwd。
 *
 * 取值顺序：`session.header.cwd` → `session.meta.cwd` → `session.cwd`；
 * 有 cwd 时 `key = sha256(规范化 cwd).slice(0, 32)`、`label` 为目录名；
 * 无 cwd（临时会话）时回退 `session.id`（或 `sessionId`），`label = 'session'`。
 *
 * @param {unknown} session - 宿主会话对象（也接受字符串会话 id）。
 * @returns {{ key: string, label: string, cwd: string|null }} 项目标识。
 */
export function projectKeyOf(session) {
  const record = isRecord(session) ? session : (typeof session === 'string' ? { id: session } : {})
  const header = isRecord(record.header) ? record.header : {}
  const meta = isRecord(record.meta) ? record.meta : {}
  const candidates = [header.cwd, meta.cwd, record.cwd]
  let cwd = null
  for (const candidate of candidates) {
    const normalized = normalizeProjectCwd(candidate)
    if (normalized !== null) {
      cwd = normalized
      break
    }
  }
  if (cwd !== null) {
    return {
      key: createHash('sha256').update(cwd).digest('hex').slice(0, 32),
      label: projectLabelFromCwd(cwd),
      cwd,
    }
  }
  const sessionId = cleanText(record.id ?? record.sessionId, 200)
  const source = sessionId === ''
    ? 'context-manager/session/unknown'
    : `context-manager/session/${sessionId}`
  return {
    key: createHash('sha256').update(source).digest('hex').slice(0, 32),
    label: 'session',
    cwd: null,
  }
}

/* -------------------------------------------------------------------------- */
/* 上限解析                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 解析调用方传入的上限/选项：支持 `options.limits` 嵌套，也支持 `options.maxFacts`
 * 这类直接覆盖；非法值忽略、回退默认。
 * @param {unknown} options - 调用选项。
 * @returns {typeof DEFAULT_KG_LIMITS} 完整上限对象。
 */
function resolveLimits(options) {
  const source = isRecord(options) ? options : {}
  const nested = isRecord(source.limits) ? source.limits : {}
  const limits = { ...DEFAULT_KG_LIMITS }
  for (const target of [nested, source]) {
    for (const key of Object.keys(DEFAULT_KG_LIMITS)) {
      const value = target[key]
      if (Number.isFinite(value) && value >= 0) limits[key] = Math.trunc(value)
    }
  }
  return limits
}

/* -------------------------------------------------------------------------- */
/* 标量归一化                                                                  */
/* -------------------------------------------------------------------------- */

/** 非负整数（可选 null）；非法返回 fallback。 */
function normalizeNonNegativeInt(value, fallback = null) {
  let number = null
  if (typeof value === 'number' && Number.isFinite(value)) number = value
  else if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed)) number = parsed
  }
  if (number === null) return fallback
  return Math.min(MAX_COUNTER, Math.max(0, Math.trunc(number)))
}

/** 是否为合法的非负数字/数字字符串（helper 的“非法值忽略”语义用）。 */
function isNonNegativeNumeric(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value.trim())
    return Number.isFinite(numeric) && numeric >= 0
  }
  return false
}

/** 时间戳归一化：毫秒数字 / 秒级数字（10 位自动 ×1000）/ ISO 字符串 → 毫秒；非法回退。 */
function normalizeTimestamp(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value < 1e12 ? value * 1000 : value)
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const text = value.trim()
    const parsed = Date.parse(text)
    if (Number.isFinite(parsed)) return parsed
    const numeric = Number(text)
    if (Number.isFinite(numeric) && numeric >= 0) {
      return Math.round(numeric < 1e12 ? numeric * 1000 : numeric)
    }
  }
  return fallback
}

/**
 * 置信度归一化：落盘格式是 'high' | 'medium' | 'low'（与 extract/graph 一致）。
 * 数值输入（0..1）按 ≥0.75 high / ≥0.4 medium / 其余 low 映射；非法/缺失 → 'medium'。
 * @param {unknown} value - 原始值。
 * @returns {'high'|'medium'|'low'} 置信度标签。
 */
function normalizeConfidence(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return confidenceLabelOfNumber(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const text = value.trim().toLowerCase()
    if (CONFIDENCE_LABEL_SET.has(text)) return text
    const numeric = Number(text)
    if (Number.isFinite(numeric)) return confidenceLabelOfNumber(numeric)
  }
  return 'medium'
}

/** 0..1 数值 → 置信度标签。 */
function confidenceLabelOfNumber(value) {
  const number = Math.min(1, Math.max(0, value))
  if (number >= 0.75) return 'high'
  if (number >= 0.4) return 'medium'
  return 'low'
}

/** 置信度 → 数值（淘汰排序用：high=1 / medium=0.6 / low=0.3）。 */
function confidenceRank(value) {
  return CONFIDENCE_BY_LABEL[normalizeConfidence(value)]
}

/** importance 归一化（可选）：0..1 数值或 high/medium/low；缺失/非法 → null。 */
function normalizeImportance(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.min(1, Math.max(0, value))
  if (typeof value === 'string' && value.trim() !== '') {
    const text = value.trim().toLowerCase()
    if (Object.hasOwn(CONFIDENCE_BY_LABEL, text)) return CONFIDENCE_BY_LABEL[text]
    const numeric = Number(text)
    if (Number.isFinite(numeric)) return Math.min(1, Math.max(0, numeric))
  }
  return null
}

/** 事实种类归一化：大小写不敏感；不在词表内返回空串（调用方丢弃该事实）。 */
function normalizeFactKind(value) {
  const text = cleanText(value, 40).toLowerCase()
  return KG_FACT_KINDS.includes(text) ? text : ''
}

/** 事实状态归一化：合法枚举原样；缺失/非法回退 active。 */
function normalizeFactStatus(value) {
  const text = cleanText(value, 40).toLowerCase()
  return KG_FACT_STATUSES.includes(text) ? text : 'active'
}

/**
 * seqs 归一化：数组 / 逗号分隔字符串 → 去重升序的非负整数数组。
 * @param {unknown} value - 原始值。
 * @param {number} [maxItems] - 条数上限。
 * @returns {number[]} 归一化后的序号数组。
 */
function normalizeSeqList(value, maxItems = MAX_FACT_ID_REFS) {
  const list = Array.isArray(value)
    ? value
    : (typeof value === 'string' ? value.split(/[,，、;；\s]+/u) : [])
  const out = []
  for (const item of list) {
    // 负数/非数字是脏数据，直接丢弃（normalizeNonNegativeInt 会把 -1 clamp 成 0）。
    if (typeof item === 'number' && (!Number.isFinite(item) || item < 0)) continue
    if (typeof item === 'string') {
      const text = item.trim()
      if (text === '') continue
      const numeric = Number(text)
      if (!Number.isFinite(numeric) || numeric < 0) continue
    }
    const number = normalizeNonNegativeInt(item)
    if (number === null || out.includes(number)) continue
    out.push(number)
    if (out.length >= maxItems) break
  }
  return out.sort((left, right) => left - right)
}

/** 项目内相对层级路径归一化：数组或 `/` 分隔字符串；段数/单段长度受限。 */
function normalizeScopePath(value, limits) {
  let segments = []
  if (Array.isArray(value)) segments = value
  else if (typeof value === 'string' && value.trim() !== '') segments = value.split(/[\\/>]+/u)
  const out = []
  for (const segment of segments) {
    const text = cleanText(segment, 120)
    if (text === '') continue
    out.push(text)
    if (out.length >= limits.maxScopeSegments) break
  }
  return out
}

/** 实体列表归一化：数组或分隔字符串；去重（大小写不敏感、保留首次写法）且 ≤8。 */
function normalizeEntities(value, limits) {
  const list = Array.isArray(value)
    ? value
    : (typeof value === 'string' && value.trim() !== ''
      ? value.split(/[,，、;；\n]+/u)
      : [])
  const out = []
  const seen = new Set()
  for (const item of list) {
    const text = cleanText(item, 80)
    if (text === '') continue
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(text)
    if (out.length >= limits.maxEntities) break
  }
  return out
}

/** 轮次索引的 key 归一化：数字 turn 或字符串 key；非法返回空串。 */
function normalizeTurnKey(turn) {
  if (typeof turn === 'number' && Number.isFinite(turn)) return String(Math.max(0, Math.trunc(turn)))
  const key = cleanText(turn, 200)
  return isSafeRecordKey(key) ? key : ''
}

/** label 归一化（空/非法回退）。 */
function normalizeLabel(value, fallback = 'project') {
  const text = cleanText(value, 120)
  return text === '' ? fallback : text
}

/** 更新 updatedAt（严格递增，避免同毫秒连续写时时间戳不变）。 */
function stampUpdatedAt(state) {
  if (!isRecord(state)) return state
  const previous = Number.isFinite(state.updatedAt) ? state.updatedAt : 0
  state.updatedAt = Math.max(Date.now(), previous + 1)
  return state
}

/* -------------------------------------------------------------------------- */
/* 空状态                                                                      */
/* -------------------------------------------------------------------------- */

/** 新建 stats 段。 */
function emptyKgStats() {
  return { extractions: 0, failures: 0, accesses: 0, lastHitAt: null }
}

/** 新建 archive 段（替换/影子化轮次的状态机）。 */
function emptyKgArchive() {
  return {
    archivedThroughTurn: null,
    replacementSeq: null,
    shadowedSeqs: [],
    tokensSaved: 0,
    at: null,
    paused: false,
    lastError: null,
  }
}

/**
 * 新建一份空的项目图状态。
 * @param {unknown} key - 项目 key（会做安全清洗）。
 * @param {unknown} [label] - 项目展示名。
 * @returns {object} 空状态（version=1，revision=0）。
 */
export function emptyKgState(key, label) {
  const now = Date.now()
  return {
    version: KG_VERSION,
    key: sanitizeKgKey(key),
    label: normalizeLabel(label, 'project'),
    revision: 0,
    createdAt: now,
    updatedAt: now,
    facts: {},
    turns: {},
    stats: emptyKgStats(),
    archive: emptyKgArchive(),
  }
}

/* -------------------------------------------------------------------------- */
/* 单事实归一化                                                                */
/* -------------------------------------------------------------------------- */

/**
 * 归一化一条事实（FACT 白名单校验，与 lib/graph.js 的 Fact 契约对齐）。
 *
 * 保留字段：id / statement / kind / scopePath / entities / confidence / source /
 * status / projectId / validFrom / validUntil / supersededBy / conflictsWith /
 * createdAt / updatedAt / lastUsedAt / hitCount / aliases / sources，
 * 以及存储层可选的 pinned / importance（0..1，淘汰排序用）；其它字段全部丢弃。
 *
 * 必填：id（可用记录 key 兜底）、statement、kind。缺失或 kind 非法 → 返回 null。
 * confidence 落盘为 'high' | 'medium' | 'low'（数值输入映射到标签）。
 * 可空字段（validUntil/lastUsedAt）保留 null；引用字段统一为 string[]。
 *
 * @param {unknown} raw - 原始事实（来自 extract / graph / 旧文件）。
 * @param {object} [options] - `{ limits?, now?, id? }`。
 * @returns {object|null} 归一化事实；非法返回 null。
 */
export function normalizeKgFact(raw, options = {}) {
  const limits = resolveLimits(options)
  const now = Number.isFinite(options.now) ? Math.round(options.now) : Date.now()
  if (!isRecord(raw)) return null
  const id = cleanText(raw.id ?? raw.factId ?? options.id, 200)
  if (!isSafeRecordKey(id)) return null
  const statement = cleanText(raw.statement ?? raw.text ?? raw.fact, limits.maxStatementChars)
  if (statement === '') return null
  const kind = normalizeFactKind(raw.kind)
  if (kind === '') return null
  const scopePath = normalizeScopePath(raw.scopePath ?? raw.scope ?? raw.path, limits)
  const entities = normalizeEntities(raw.entities ?? raw.entity, limits)
  const source = normalizeFactSource(raw.source, now)
  const createdAt = normalizeTimestamp(raw.createdAt, now)
  const updatedAt = Math.max(createdAt, normalizeTimestamp(raw.updatedAt, createdAt))

  const fact = {
    id,
    statement,
    kind,
    scopePath,
    entities,
    confidence: normalizeConfidence(raw.confidence),
    source,
    status: normalizeFactStatus(raw.status),
    validFrom: normalizeTimestamp(raw.validFrom, createdAt),
    createdAt,
    updatedAt,
    hitCount: normalizeNonNegativeInt(raw.hitCount ?? raw.hits, 0) ?? 0,
  }
  const projectId = cleanText(raw.projectId ?? raw.project, 200)
  if (projectId !== '') fact.projectId = projectId
  // 可空时间字段：字段存在时保留 null 语义（graph 快照固定包含这两项）。
  if (raw.validUntil !== undefined) fact.validUntil = normalizeTimestamp(raw.validUntil, null)
  if (raw.lastUsedAt !== undefined) fact.lastUsedAt = normalizeTimestamp(raw.lastUsedAt, null)
  // 关系字段：extract 可能给单个字符串，graph 统一为 string[]。
  if (raw.supersededBy !== undefined) fact.supersededBy = normalizeIdRefs(raw.supersededBy, id)
  if (raw.conflictsWith !== undefined) fact.conflictsWith = normalizeIdRefs(raw.conflictsWith, id)
  if (raw.aliases !== undefined) fact.aliases = normalizeAliases(raw.aliases, statement)
  if (raw.sources !== undefined) fact.sources = normalizeSourceList(raw.sources, now)
  if (raw.pinned === true) fact.pinned = true
  const importance = normalizeImportance(raw.importance)
  if (importance !== null) fact.importance = importance
  return fact
}

/**
 * 归一化事实 id 引用列表（supersededBy / conflictsWith）：字符串或数组 →
 * 去重、去自引用、截断的 string[]。
 * @param {unknown} value - 原始值。
 * @param {string} selfId - 自身 id（过滤自引用）。
 * @returns {string[]} 归一化引用列表。
 */
function normalizeIdRefs(value, selfId) {
  const list = Array.isArray(value)
    ? value
    : (typeof value === 'string' && value.trim() !== '' ? [value] : [])
  const out = []
  for (const item of list) {
    const id = cleanText(typeof item === 'string' ? item : (isRecord(item) ? item.id : ''), 200)
    if (id === '' || id === selfId || out.includes(id)) continue
    out.push(id)
    if (out.length >= MAX_FACT_REFS) break
  }
  return out
}

/** 归一化事实别名列表：字符串/数组 → 去重、去掉与 statement 相同的项。 */
function normalizeAliases(value, statement) {
  const list = Array.isArray(value)
    ? value
    : (typeof value === 'string' && value.trim() !== '' ? value.split(/[,，、;；\n]+/u) : [])
  const out = []
  const seen = new Set([statement])
  for (const item of list) {
    const text = cleanText(item, 120)
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    out.push(text)
    if (out.length >= MAX_FACT_ALIASES) break
  }
  return out
}

/** 归一化事实多来源列表（graph 的 sources[]，主来源在最前）。 */
function normalizeSourceList(value, now) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (!isRecord(item)) continue
    out.push(normalizeFactSource(item, now))
    if (out.length >= MAX_FACT_SOURCES) break
  }
  return out
}

/**
 * 归一化事实来源（source 白名单）：cardId/turn/at 必有（可空），血缘扩展可选。
 * @param {unknown} raw - 原始 source。
 * @param {number} now - 抽取时间兜底。
 * @returns {{ cardId: string, turn: number|null, at: number, lineageKey?: string, seqs?: number[], projectId?: string, sessionId?: string }} 归一化来源。
 */
function normalizeFactSource(raw, now) {
  const source = isRecord(raw) ? raw : {}
  const out = {
    cardId: cleanText(source.cardId ?? source.cardid ?? source.sourceCardId ?? source.card, 200),
    turn: normalizeNonNegativeInt(source.turn ?? source.turnIndex),
    at: normalizeTimestamp(source.at, now),
  }
  const lineageKey = cleanText(source.lineageKey ?? source.lineage, 200)
  if (lineageKey !== '') out.lineageKey = lineageKey
  const seqs = normalizeSeqList(source.seqs)
  if (seqs.length > 0) out.seqs = seqs
  const projectId = cleanText(source.projectId ?? source.project, 200)
  if (projectId !== '') out.projectId = projectId
  const sessionId = cleanText(source.sessionId ?? source.session, 200)
  if (sessionId !== '') out.sessionId = sessionId
  return out
}

/* -------------------------------------------------------------------------- */
/* 事实淘汰评分                                                                */
/* -------------------------------------------------------------------------- */

/** 是否为受保护事实（pinned 或 confidence/importance 达到 high 档）。 */
function isProtectedFact(fact) {
  if (!isRecord(fact)) return false
  if (fact.pinned === true) return true
  if (fact.confidence === 'high') return true
  if (confidenceRank(fact.confidence) >= HIGH_VALUE_THRESHOLD) return true
  const importance = normalizeImportance(fact.importance)
  return importance !== null && importance >= HIGH_VALUE_THRESHOLD
}

/**
 * 事实价值分：importance(×2) + confidence + hitCount 饱和度(×0.5) + 状态修正。
 * 分数越低越先被淘汰；只用于上限淘汰的排序，不参与展示。
 */
function factValueScore(fact) {
  if (!isRecord(fact)) return Number.NEGATIVE_INFINITY
  const importance = normalizeImportance(fact.importance) ?? 0.5
  const confidence = confidenceRank(fact.confidence)
  const hitCount = Number.isFinite(fact.hitCount) ? Math.max(0, fact.hitCount) : 0
  const hits = Math.min(hitCount, 20) / 20
  const status = STATUS_VALUE[fact.status] ?? 0
  return importance * 2 + confidence + hits * 0.5 + status
}

/** 淘汰排序：价值低者在前；同分时 updatedAt 更旧者先；再按 id 保证确定性。 */
function compareEvictionFacts(left, right) {
  const diff = factValueScore(left) - factValueScore(right)
  if (diff !== 0) return diff
  const leftAt = Number.isFinite(left?.updatedAt) ? left.updatedAt : 0
  const rightAt = Number.isFinite(right?.updatedAt) ? right.updatedAt : 0
  if (leftAt !== rightAt) return leftAt - rightAt
  const leftId = String(left?.id ?? '')
  const rightId = String(right?.id ?? '')
  if (leftId === rightId) return 0
  return leftId < rightId ? -1 : 1
}

/**
 * 事实记录按上限淘汰。
 *
 * 第一轮只淘汰“非 pinned、非 high”的低价值事实；若受保护事实本身已超过上限，
 * `hard=true` 时再按价值保留最好的 `maxFacts` 条（防御性硬上限），`hard=false`
 * 时保留全部受保护事实（prune 语义：绝不丢弃 pinned/high）。
 *
 * @param {Record<string, object>} facts - 事实记录（原地删除）。
 * @param {number} maxFacts - 上限。
 * @param {{ hard?: boolean }} [options] - hard 模式。
 * @returns {{ evicted: string[] }} 被淘汰的 fact id（按淘汰顺序）。
 */
function capFactRecord(facts, maxFacts, options = {}) {
  const ids = Object.keys(facts)
  const evicted = []
  if (ids.length <= maxFacts) return { evicted }
  const evictable = ids
    .filter(id => !isProtectedFact(facts[id]))
    .sort((left, right) => compareEvictionFacts(facts[left], facts[right]))
  let count = ids.length
  for (const id of evictable) {
    if (count <= maxFacts) break
    delete facts[id]
    evicted.push(id)
    count -= 1
  }
  if (count > maxFacts && options.hard === true) {
    // 极端情况（受保护事实超过上限）：按价值从高到低保留，其余硬淘汰。
    // 注意 maxFacts=0 时 slice(-0) 会保留全部，必须单独处理。
    const keep = maxFacts <= 0
      ? []
      : Object.keys(facts)
        .sort((left, right) => compareEvictionFacts(facts[left], facts[right]))
        .slice(-maxFacts)
    const keepSet = new Set(keep)
    for (const id of Object.keys(facts)) {
      if (keepSet.has(id)) continue
      delete facts[id]
      evicted.push(id)
    }
  }
  return { evicted }
}

/* -------------------------------------------------------------------------- */
/* 边 / scope / turns 归一化                                                   */
/* -------------------------------------------------------------------------- */

/**
 * 归一化单条轮次索引记录。
 * @param {unknown} raw - 原始记录。
 * @param {{ now?: number }} [options] - 时间兜底。
 * @returns {{ status: string, hash: string, factIds: string[], at: number, model?: string, error?: string }|null} 归一化记录。
 */
export function normalizeKgTurnRecord(raw, options = {}) {
  const now = Number.isFinite(options.now) ? Math.round(options.now) : Date.now()
  if (!isRecord(raw)) return null
  const statusText = cleanText(raw.status, 40).toLowerCase()
  const status = KG_TURN_STATUSES.includes(statusText) ? statusText : 'pending'
  const hash = cleanText(raw.hash ?? raw.digest, 200)
  const factIds = []
  const seen = new Set()
  const sourceList = Array.isArray(raw.factIds)
    ? raw.factIds
    : (Array.isArray(raw.facts) ? raw.facts : [])
  for (const item of sourceList) {
    const id = cleanText(typeof item === 'string' ? item : (isRecord(item) ? item.id : ''), 200)
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    factIds.push(id)
    if (factIds.length >= MAX_FACT_ID_REFS) break
  }
  const record = { status, hash, factIds, at: normalizeTimestamp(raw.at, now) }
  const model = cleanText(raw.model, 200)
  if (model !== '') record.model = model
  const error = cleanText(raw.error, 300)
  if (error !== '') record.error = error
  return record
}

/** 轮次索引归一化：坏记录丢弃；超过 maxTurns 时保留最近抽取的记录。 */
function normalizeTurns(raw, limits, now) {
  const turns = {}
  if (!isRecord(raw)) return turns
  const entries = []
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    const key = normalizeTurnKey(rawKey)
    if (key === '') continue
    const record = normalizeKgTurnRecord(rawValue, { now })
    if (record === null) continue
    entries.push([key, record])
  }
  if (entries.length > limits.maxTurns) {
    entries.sort((left, right) => {
      if (right[1].at !== left[1].at) return right[1].at - left[1].at
      return left[0] < right[0] ? -1 : (left[0] > right[0] ? 1 : 0)
    })
    entries.length = limits.maxTurns
  }
  for (const [key, record] of entries) turns[key] = record
  return turns
}

/* -------------------------------------------------------------------------- */
/* stats / archive 归一化                                                      */
/* -------------------------------------------------------------------------- */

/** stats 段归一化（计数器非负、lastHitAt 可空）。 */
function normalizeKgStats(raw) {
  const record = isRecord(raw) ? raw : {}
  const stats = emptyKgStats()
  stats.extractions = normalizeNonNegativeInt(record.extractions, 0) ?? 0
  stats.failures = normalizeNonNegativeInt(record.failures, 0) ?? 0
  stats.accesses = normalizeNonNegativeInt(record.accesses, 0) ?? 0
  stats.lastHitAt = record.lastHitAt === undefined || record.lastHitAt === null
    ? null
    : normalizeTimestamp(record.lastHitAt, null)
  return stats
}

/** archive 段归一化（替换/影子化状态机；未知字段丢弃）。 */
function normalizeKgArchive(raw, limits) {
  const record = isRecord(raw) ? raw : {}
  const archive = emptyKgArchive()
  archive.archivedThroughTurn = record.archivedThroughTurn === undefined || record.archivedThroughTurn === null
    ? null
    : normalizeNonNegativeInt(record.archivedThroughTurn)
  archive.replacementSeq = record.replacementSeq === undefined || record.replacementSeq === null
    ? null
    : normalizeNonNegativeInt(record.replacementSeq)
  archive.shadowedSeqs = normalizeSeqList(record.shadowedSeqs, limits.maxShadowedSeqs)
  archive.tokensSaved = normalizeNonNegativeInt(record.tokensSaved, 0) ?? 0
  archive.at = record.at === undefined || record.at === null ? null : normalizeTimestamp(record.at, null)
  archive.paused = record.paused === true
  archive.lastError = cleanText(record.lastError, 300) || null
  return archive
}

/* -------------------------------------------------------------------------- */
/* 引用一致性                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * 事实被淘汰后同步清理引用：从 turns.factIds 里移除已淘汰的 fact id。
 * @param {{ turns?: unknown }} state - 状态（原地修改）。
 * @param {Set<string>} removedIds - 已淘汰事实 id。
 */
function reconcileFactReferences(state, removedIds) {
  if (!isRecord(state) || !(removedIds instanceof Set) || removedIds.size === 0) return
  if (isRecord(state.turns)) {
    for (const record of Object.values(state.turns)) {
      if (isRecord(record) && Array.isArray(record.factIds)) {
        record.factIds = record.factIds.filter(id => !removedIds.has(id))
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 状态归一化                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * 归一化一份项目图状态（读文件 / 保存前共用）。
 *
 * 规则：
 * - `raw` 不是普通对象、`version` 不是 1、`key` 与调用方 key 不一致 → 空状态；
 * - facts 逐条白名单校验（非法事实丢弃），总数超限按“低价值优先”淘汰并清理引用；
 * - turns/stats/archive 补默认、限长、上限；未知字段不保留（旧数据的 edges/scopes 被忽略）。
 *
 * 注意：本函数**不抛错**；调用方负责隔离磁盘上的坏文件（见 `loadKgState`）。
 *
 * @param {unknown} key - 项目 key。
 * @param {unknown} raw - 原始状态。
 * @param {unknown} [label] - 项目展示名（raw.label 非法时兜底）。
 * @param {object} [options] - `{ limits?, maxFacts? }`。
 * @returns {object} 归一化状态。
 */
export function normalizeKgState(key, raw, label, options = {}) {
  const limits = resolveLimits(options)
  const safeKey = sanitizeKgKey(key)
  const fallback = emptyKgState(safeKey, label)
  if (!isRecord(raw)) return fallback
  if (raw.version !== KG_VERSION) return fallback
  if (raw.key !== undefined
    && (typeof raw.key !== 'string' || sanitizeKgKey(raw.key) !== safeKey)) {
    return fallback
  }
  const now = Date.now()
  const createdAt = normalizeTimestamp(raw.createdAt, now)
  const updatedAt = Math.max(createdAt, normalizeTimestamp(raw.updatedAt, createdAt))

  // facts：逐条校验 + 上限淘汰。
  // 兼容 graph serialize 快照的 `facts: Fact[]` 形态（Record 是 canonical 落盘形态）。
  const rawFacts = Array.isArray(raw.facts)
    ? raw.facts.map(item => [isRecord(item) ? item.id : undefined, item])
    : (isRecord(raw.facts) ? Object.entries(raw.facts) : [])
  const facts = {}
  for (const [rawId, rawFact] of rawFacts) {
    const fact = normalizeKgFact(rawFact, { limits, now, id: cleanText(rawId, 200) })
    if (fact === null) continue
    if (!Object.hasOwn(facts, fact.id)) facts[fact.id] = fact
  }
  const { evicted } = capFactRecord(facts, limits.maxFacts, { hard: true })
  const evictedIds = new Set(evicted)

  const state = {
    version: KG_VERSION,
    key: safeKey,
    label: normalizeLabel(raw.label, normalizeLabel(label, 'project')),
    revision: normalizeNonNegativeInt(raw.revision, 0) ?? 0,
    createdAt,
    updatedAt,
    facts,
    turns: normalizeTurns(raw.turns, limits, now),
    stats: normalizeKgStats(raw.stats),
    archive: normalizeKgArchive(raw.archive, limits),
  }
  if (evictedIds.size > 0) reconcileFactReferences(state, evictedIds)
  return state
}

/* -------------------------------------------------------------------------- */
/* 读写                                                                        */
/* -------------------------------------------------------------------------- */

const CROSS_DEVICE_CODES = new Set(['EXDEV', 'ENOTSUP'])

/** rename 失败是否属于“跨设备/不支持”的兜底场景。 */
function isCrossDeviceError(error) {
  const code = isRecord(error) || error instanceof Error ? error.code : undefined
  return typeof code === 'string' && CROSS_DEVICE_CODES.has(code)
}

/** 尽量 fsync 临时文件（失败不阻塞：rename 后即使掉电也只会丢派生缓存）。 */
function syncFile(file) {
  try {
    const fd = openSync(file, 'r+')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    /* fsync 失败不影响正确性 */
  }
}

/** 读取并解析 JSON 文件（不抛错；区分“文件不存在”和“读取/解析失败”）。 */
function readKgRawFile(file) {
  try {
    if (!existsSync(file)) return { ok: false, missing: true, raw: null, error: null }
    return { ok: true, missing: false, raw: JSON.parse(readFileSync(file, 'utf8')), error: null }
  } catch (error) {
    return { ok: false, missing: false, raw: null, error }
  }
}

/** 判断磁盘上的原始状态是否可用（版本/项目 key 都对得上）。 */
function isUsableKgRaw(raw, safeKey) {
  return isRecord(raw)
    && raw.version === KG_VERSION
    && typeof raw.key === 'string'
    && sanitizeKgKey(raw.key) === safeKey
}

/** 把损坏文件改名隔离（唯一路径；失败返回 null，不抛错）。 */
function quarantineArtifact(file) {
  const stamp = Date.now()
  let target = `${file}.corrupt-${stamp}`
  let suffix = 1
  while (existsSync(target)) {
    target = `${file}.corrupt-${stamp}-${suffix}`
    suffix += 1
  }
  try {
    renameSync(file, target)
    return target
  } catch {
    return null
  }
}

/**
 * 读取项目图状态，坏文件自动降级。
 *
 * 顺序：主文件 → `.bak` → 空状态。主文件坏 JSON / 版本不符 / key 不一致时先把
 * 它改名为 `.corrupt-<ts>` 隔离；备份可用则 `recovered=true` 并写回主文件；
 * 主备都坏则返回空状态（主备都隔离），绝不抛错。
 *
 * @param {unknown} key - 项目 key。
 * @param {unknown} [label] - 项目展示名（文件内 label 非法时兜底）。
 * @param {object} [options] - `{ limits?, maxFacts? }`。
 * @returns {{ state: object, recovered: boolean, warning: string|null, quarantined: string[] }} 读取结果。
 */
export function loadKgState(key, label, options = {}) {
  const limits = resolveLimits(options)
  const safeKey = sanitizeKgKey(key)
  const fallbackLabel = normalizeLabel(label, 'project')
  const file = kgFile(safeKey)
  const backup = kgBackupFile(safeKey)
  const quarantined = []

  const primary = readKgRawFile(file)
  let primaryProblem = null
  if (primary.ok && isUsableKgRaw(primary.raw, safeKey)) {
    return {
      state: normalizeKgState(safeKey, primary.raw, fallbackLabel, { limits }),
      recovered: false,
      warning: null,
      quarantined,
    }
  }
  if (primary.ok) primaryProblem = '主图文件版本不符或结构非法'
  else if (!primary.missing) primaryProblem = `主图文件读取失败：${describeError(primary.error)}`
  if (primaryProblem !== null) {
    const isolated = quarantineArtifact(file)
    if (isolated !== null) quarantined.push(isolated)
  }

  const saved = readKgRawFile(backup)
  if (saved.ok && isUsableKgRaw(saved.raw, safeKey)) {
    const recoveredState = normalizeKgState(safeKey, saved.raw, fallbackLabel, { limits })
    let warning = primaryProblem === null
      ? '主图文件缺失，已从备份恢复'
      : '主图文件损坏，已从备份恢复'
    let state = recoveredState
    try {
      state = saveKgState(safeKey, recoveredState, { limits })
    } catch (error) {
      warning = `${warning}（写回主文件失败：${describeError(error)}）`
    }
    return { state, recovered: true, warning, quarantined }
  }
  if (!saved.missing) {
    const isolated = quarantineArtifact(backup)
    if (isolated !== null) quarantined.push(isolated)
  }

  let warning = null
  if (primaryProblem !== null) {
    warning = saved.missing
      ? `${primaryProblem}，且无可用备份，已重置项目图（图谱会重新抽取，会话日志不受影响）`
      : `${primaryProblem}，备份也不可用，已重置项目图（图谱会重新抽取，会话日志不受影响）`
  }
  return {
    state: emptyKgState(safeKey, fallbackLabel),
    recovered: false,
    warning,
    quarantined,
  }
}

/**
 * 原子保存项目图状态。
 *
 * 流程：normalize → 写 `<file>.tmp-<pid>-<rand>` → fsync → 复制旧主文件到 `.bak`
 * → rename 覆盖。失败时抛错并尽力清理临时文件，旧主文件保持不变。
 *
 * @param {unknown} key - 项目 key。
 * @param {unknown} state - 要保存的状态（保存前会 normalize；revision 自增）。
 * @param {{ limits?: object, maxFacts?: number, io?: object }} [options] - 上限；`io` 仅供测试注入故障。
 * @returns {object} 实际写入磁盘的状态（含自增后的 revision）。
 * @throws {TypeError} state 非对象 / state.key 与目标 key 不一致 / 版本不兼容。
 * @throws {Error} 写盘失败（此时旧主文件保持不变，临时文件会被清理）。
 */
export function saveKgState(key, state, options = {}) {
  if (!isRecord(state)) throw new TypeError('saveKgState(key, state)：state 必须是普通对象')
  const safeKey = sanitizeKgKey(key)
  // 防呆：拿错项目的状态/旧版本状态直接写入会静默清空主文件，这里显式拒绝。
  if (state.key !== undefined && sanitizeKgKey(state.key) !== safeKey) {
    throw new TypeError('saveKgState(key, state)：state.key 与目标 key 不一致')
  }
  if (state.version !== undefined && state.version !== KG_VERSION) {
    throw new TypeError(`saveKgState(key, state)：不支持的 state.version=${String(state.version)}`)
  }
  const limits = resolveLimits(options)
  const normalized = normalizeKgState(safeKey, state, state.label, { limits })
  normalized.revision = (normalizeNonNegativeInt(normalized.revision, 0) ?? 0) + 1
  normalized.updatedAt = Math.max(Date.now(), normalized.updatedAt + 1)

  const io = isRecord(options) && isRecord(options.io) ? options.io : {}
  const writeImpl = typeof io.writeFileSync === 'function' ? io.writeFileSync : writeFileSync
  const renameImpl = typeof io.renameSync === 'function' ? io.renameSync : renameSync
  const copyImpl = typeof io.copyFileSync === 'function' ? io.copyFileSync : copyFileSync

  const file = kgFile(safeKey)
  const backup = kgBackupFile(safeKey)
  const payload = `${JSON.stringify(normalized)}\n`
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    writeImpl(temp, payload, 'utf8')
    syncFile(temp)
    if (existsSync(file)) {
      try {
        copyImpl(file, backup)
      } catch {
        /* 备份失败不阻塞主写入（最坏情况是少一份恢复副本） */
      }
    }
    try {
      renameImpl(temp, file)
    } catch (error) {
      if (!isCrossDeviceError(error)) throw error
      // 跨设备兜底：copyFileSync 非原子，但保证内容完整（temp 与目标同目录时几乎不会走到）。
      copyImpl(temp, file)
      try {
        rmSync(temp, { force: true })
      } catch {
        /* 临时文件残留不影响本次写入结果 */
      }
    }
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      /* 清理失败忽略 */
    }
    throw error
  }
  return normalized
}

/* -------------------------------------------------------------------------- */
/* 小 helper（供 lib/actions.js 使用）                                         */
/* -------------------------------------------------------------------------- */

/**
 * 累加 stats 计数器（原地修改并返回 state）。
 *
 * 语义：`extractions`/`failures`/`accesses` 是**增量**（传 1 表示 +1）；
 * `lastHitAt` 是**绝对值**（传时间戳，传 null 清空）。
 *
 * @param {object} state - 项目图状态（原地修改）。
 * @param {{ extractions?: number, failures?: number, accesses?: number, lastHitAt?: number|string|null }} [patch] - 增量/值。
 * @returns {object} 同一个 state。
 */
export function touchKgStats(state, patch = {}) {
  if (!isRecord(state)) return state
  if (!isRecord(state.stats)) state.stats = emptyKgStats()
  const stats = state.stats
  const source = isRecord(patch) ? patch : {}
  for (const counter of ['extractions', 'failures', 'accesses']) {
    if (source[counter] === undefined) continue
    const delta = normalizeNonNegativeInt(source[counter], 0) ?? 0
    stats[counter] = Math.min(MAX_COUNTER, (normalizeNonNegativeInt(stats[counter], 0) ?? 0) + delta)
  }
  if (source.lastHitAt === null) {
    stats.lastHitAt = null
  } else if (source.lastHitAt !== undefined) {
    const at = normalizeTimestamp(source.lastHitAt, null)
    if (at !== null) stats.lastHitAt = at
  }
  return stampUpdatedAt(state)
}

/**
 * 记录一轮抽取结果（原地修改并返回 state）。
 *
 * - 写入/覆盖 `turns[turn]`（记录 status/hash/factIds/at/model/error）；
 * - 状态统计幂等：同一轮从非 done 变为 done 时 `stats.extractions +1`，
 *   从非 failed 变为 failed 时 `stats.failures +1`（重复记录不会重复计数）。
 *
 * @param {object} state - 项目图状态（原地修改）。
 * @param {number|string} turn - 轮次（turn 号或自定义 key）。
 * @param {object|string} result - 记录（`{status, hash, factIds, at, model, error}`）或状态字符串。
 * @returns {object} 同一个 state。
 */
export function recordTurnResult(state, turn, result = {}) {
  if (!isRecord(state)) return state
  const turnKey = normalizeTurnKey(turn)
  if (turnKey === '') return state
  const payload = typeof result === 'string' ? { status: result } : (isRecord(result) ? result : {})
  const record = normalizeKgTurnRecord(payload, { now: Date.now() })
  if (record === null) return state
  if (!isRecord(state.turns)) state.turns = {}
  const previous = isRecord(state.turns[turnKey]) ? state.turns[turnKey].status : null
  state.turns[turnKey] = record
  if (!isRecord(state.stats)) state.stats = emptyKgStats()
  const stats = state.stats
  if (record.status === 'done' && previous !== 'done') {
    stats.extractions = Math.min(MAX_COUNTER, (normalizeNonNegativeInt(stats.extractions, 0) ?? 0) + 1)
  }
  if (record.status === 'failed' && previous !== 'failed') {
    stats.failures = Math.min(MAX_COUNTER, (normalizeNonNegativeInt(stats.failures, 0) ?? 0) + 1)
  }
  return stampUpdatedAt(state)
}

/**
 * 更新 archive 段（替换/影子化/暂停状态；原地修改并返回 state）。
 *
 * 白名单字段：archivedThroughTurn / replacementSeq / shadowedSeqs / tokensSaved /
 * at / paused / lastError。传 `null` 表示清空可空字段；未传的字段保持原值；
 * 非法值忽略。
 *
 * @param {object} state - 项目图状态（原地修改）。
 * @param {object} [patch] - 要更新的 archive 字段。
 * @returns {object} 同一个 state。
 */
export function setArchiveState(state, patch = {}) {
  if (!isRecord(state)) return state
  if (!isRecord(state.archive)) state.archive = emptyKgArchive()
  const archive = state.archive
  const source = isRecord(patch) ? patch : {}
  for (const field of ['archivedThroughTurn', 'replacementSeq']) {
    if (!Object.hasOwn(source, field)) continue
    if (source[field] === null) archive[field] = null
    else if (isNonNegativeNumeric(source[field])) archive[field] = normalizeNonNegativeInt(source[field])
  }
  if (Object.hasOwn(source, 'shadowedSeqs') && source.shadowedSeqs !== null
    && (Array.isArray(source.shadowedSeqs) || typeof source.shadowedSeqs === 'string')) {
    archive.shadowedSeqs = normalizeSeqList(source.shadowedSeqs, DEFAULT_KG_LIMITS.maxShadowedSeqs)
  }
  if (Object.hasOwn(source, 'tokensSaved') && isNonNegativeNumeric(source.tokensSaved)) {
    archive.tokensSaved = normalizeNonNegativeInt(source.tokensSaved) ?? archive.tokensSaved
  }
  if (Object.hasOwn(source, 'at')) {
    if (source.at === null) archive.at = null
    else {
      const value = normalizeTimestamp(source.at, null)
      if (value !== null) archive.at = value
    }
  }
  if (Object.hasOwn(source, 'paused')) archive.paused = source.paused === true
  if (Object.hasOwn(source, 'lastError')) {
    archive.lastError = source.lastError === null ? null : (cleanText(source.lastError, 300) || null)
  }
  return stampUpdatedAt(state)
}

/* -------------------------------------------------------------------------- */
/* 上限淘汰与统计                                                              */
/* -------------------------------------------------------------------------- */

/**
 * 按事实上限淘汰低价值事实（原地修改并返回 `{state, evicted}`）。
 *
 * 只淘汰“非 pinned、非 confidence/importance high”的事实；同一档内按
 * importance / confidence / hitCount 低者先淘汰，再按 updatedAt 旧者先淘汰，
 * 最后按 id 保证确定性。淘汰后同步清理 turns.factIds 引用。
 *
 * @param {object} state - 项目图状态（原地修改）。
 * @param {{ maxFacts?: number, limits?: object }} [options] - 上限（默认 3000）。
 * @returns {{ state: object, evicted: string[] }} 淘汰结果（evicted 为 fact id 列表）。
 */
export function pruneKgState(state, options = {}) {
  const source = isRecord(options) ? options : {}
  const limits = resolveLimits(source)
  const maxFacts = Number.isFinite(source.maxFacts)
    ? Math.max(0, Math.trunc(source.maxFacts))
    : limits.maxFacts
  if (!isRecord(state)) return { state, evicted: [] }
  if (!isRecord(state.facts)) state.facts = {}
  if (Object.keys(state.facts).length <= maxFacts) return { state, evicted: [] }
  const { evicted } = capFactRecord(state.facts, maxFacts, { hard: false })
  if (evicted.length > 0) {
    reconcileFactReferences(state, new Set(evicted))
    stampUpdatedAt(state)
  }
  return { state, evicted }
}

/**
 * 项目图概览统计（只返回计数/元信息，**不返回事实正文**）。
 *
 * @param {object} state - 项目图状态（容忍未归一化数据）。
 * @returns {object} 统计对象。
 */
export function kgStats(state) {
  const record = isRecord(state) ? state : {}
  const facts = isRecord(record.facts) ? record.facts : {}
  const turns = isRecord(record.turns) ? record.turns : {}
  const archive = isRecord(record.archive) ? record.archive : {}
  const stats = isRecord(record.stats) ? record.stats : {}

  const statusCounts = { active: 0, superseded: 0, rejected: 0, archived: 0 }
  const byKind = {}
  let factCount = 0
  for (const fact of Object.values(facts)) {
    if (!isRecord(fact)) continue
    factCount += 1
    const status = KG_FACT_STATUSES.includes(fact.status) ? fact.status : 'active'
    statusCounts[status] += 1
    const kind = cleanText(fact.kind, 40)
    const key = kind === '' ? 'unknown' : kind
    byKind[key] = (byKind[key] ?? 0) + 1
  }

  const turnCounts = { done: 0, pending: 0, failed: 0, skipped: 0 }
  let turnCount = 0
  for (const value of Object.values(turns)) {
    if (!isRecord(value)) continue
    turnCount += 1
    const status = KG_TURN_STATUSES.includes(value.status) ? value.status : 'pending'
    turnCounts[status] += 1
  }

  return {
    version: KG_VERSION,
    key: typeof record.key === 'string' ? record.key : '',
    label: typeof record.label === 'string' ? record.label : '',
    revision: normalizeNonNegativeInt(record.revision, 0) ?? 0,
    createdAt: normalizeTimestamp(record.createdAt, null),
    updatedAt: normalizeTimestamp(record.updatedAt, null),
    facts: factCount,
    active: statusCounts.active,
    superseded: statusCounts.superseded,
    rejected: statusCounts.rejected,
    archived: statusCounts.archived,
    byKind,
    turnsIndexed: turnCount,
    pendingTurns: turnCounts.pending,
    failedTurns: turnCounts.failed,
    doneTurns: turnCounts.done,
    skippedTurns: turnCounts.skipped,
    archive: {
      archivedThroughTurn: normalizeNonNegativeInt(archive.archivedThroughTurn),
      replacementSeq: normalizeNonNegativeInt(archive.replacementSeq),
      shadowedSeqs: Array.isArray(archive.shadowedSeqs) ? archive.shadowedSeqs.length : 0,
      tokensSaved: normalizeNonNegativeInt(archive.tokensSaved, 0) ?? 0,
      at: normalizeTimestamp(archive.at, null),
      paused: archive.paused === true,
      lastError: typeof archive.lastError === 'string' ? archive.lastError : null,
    },
    stats: {
      extractions: normalizeNonNegativeInt(stats.extractions, 0) ?? 0,
      failures: normalizeNonNegativeInt(stats.failures, 0) ?? 0,
      accesses: normalizeNonNegativeInt(stats.accesses, 0) ?? 0,
      lastHitAt: normalizeTimestamp(stats.lastHitAt, null),
    },
  }
}
