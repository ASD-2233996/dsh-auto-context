/**
 * context-manager — 信息库归档（P1 surface 接管）纯函数模块。
 *
 * 目标（用户需求）：除最近一轮外，旧轮次不再以 raw 形式进入模型上下文，
 * 只能通过信息库工具检索。实现方式沿用 DSH 官方 surface 协议：
 *   `compaction/prune`（影子价格）+ 紧跟一条 `user/message` 替换整个旧前缀，
 * 把旧历史折叠成一条**常量级归档标记**（`<context-archived …/>`）。
 * 原始事件一个都不删，人类对话记录/导出/fork 均不受影响。
 *
 * 本模块**不做任何 append**，只提供可测试的纯函数：
 * - `collectTurnBoundaries(events)`：从 snapshotEvents 形态的事件数组解析轮次边界；
 * - `selectArchiveRange({events,surface,keepCompletedTurns,archivedThroughTurn})`：
 *   选择要替换的 surface 区间（保留最近 N 个已完成轮、保护 node0、折叠旧 marker）；
 * - `validateArchivePlan({events,surface,plan,turnStatuses})`：六项覆盖证明；
 * - `buildArchiveMarkerText/buildArchiveMarkerMessage`：常量结构标记（可带 pinned 摘要）；
 * - `isArchiveMarker/archiveMarkerInfo`：标记识别与解析。
 *
 * 约定：
 * - 只把 `user/message` 且 `source.kind === 'user'` 视为"真实用户轮次起点"；
 *   context-manager 自己的占位（stub）/归档 marker/notice 的 source.kind 不是 'user'，
 *   因此不会污染轮次判定。
 * - surface 是 `session.surface.nodes`（模型可见顺序的 seq 列表）；事件数组是
 *   `session.snapshotEvents()`（不可变日志，seq 连续）。
 * - 归档标记固定使用 `source.kind = 'context-manager'`、`form = 'notice'`，
 *   与现有丢弃占位区分开；版本/预算常量见本文件顶部。
 * @module context-manager/kg-archive
 */

/** 归档标记的 XML 标签（模型可见；识别与折叠都依赖它）。 */
export const ARCHIVE_TAG = 'context-archived'
/** 归档标记的 message.source.kind（与 context-manager 其它注入一致）。 */
export const ARCHIVE_SOURCE_KIND = 'context-manager'
/** 归档标记的 message.source.form。 */
export const ARCHIVE_NOTICE_FORM = 'notice'
/** 默认保留的"已完成轮次"数量（用户目标=1；集成层可用配置覆盖）。 */
export const DEFAULT_KEEP_COMPLETED_TURNS = 1
/** marker 文本 token 预算（按宿主 token-meter 固定密度估算：4 字符/token + 8 开销）。 */
export const MARKER_TOKEN_BUDGET = 120
/** marker 基础文本（不含 pinned 摘要）的字符上限，= 预算换算并留出余量。 */
export const MARKER_MAX_CHARS = 448
/** pinned 摘要块的字符上限（单独预算，避免常驻信息把 marker 撑成第二段历史）。 */
export const PINNED_MAX_CHARS = 600
/** pinned 摘要单行字符上限。 */
export const PINNED_LINE_MAX_CHARS = 120

/** 覆盖证明/失败原因的结构化 code（供日志与工具返回区分失败原因）。 */
export const ARCHIVE_FAILURE = Object.freeze({
  /** plan/events/surface 形状非法（缺字段、非数组、索引非法）。 */
  PLAN_INVALID: 'ARCHIVE_PLAN_INVALID',
  /** 替换区间不是当前 surface 的连续切片（或 shadowedSeqs 与区间不一致）。 */
  NOT_CONTIGUOUS: 'ARCHIVE_NOT_CONTIGUOUS',
  /** shadowedSeqs 覆盖不完整/含重复/含日志中不存在的事件 seq。 */
  COVERAGE: 'ARCHIVE_COVERAGE',
  /** 范围内某轮尚未抽取完成（missing / pending / failed；只接受 done|skipped）。 */
  TURN_NOT_INDEXED: 'TURN_NOT_INDEXED',
  /** 替换区间起点或终点切断了 tool-call/tool-result 配对。 */
  TOOL_PAIRING: 'TOOL_PAIRING',
  /** 试图替换 surface 节点 0 的 system prompt。 */
  NODE0: 'NODE0',
  /** 会话日志里有未闭合的 compaction/start（内置压缩正在进行）。 */
  COMPACTION_LOCK: 'COMPACTION_LOCK',
  /** 旧归档 marker 未被折叠进本次替换（会造成 marker 堆积）。 */
  MARKER_FOLD: 'MARKER_FOLD'
})

/** `selectArchiveRange` 不可替换时的结构化原因。 */
export const ARCHIVE_SKIP_REASON = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  NO_TURNS: 'NO_TURNS',
  NO_NEW_TURNS: 'NO_NEW_TURNS',
  NOTHING_TO_ARCHIVE: 'NOTHING_TO_ARCHIVE',
  MARKER_IN_KEPT_RANGE: 'MARKER_IN_KEPT_RANGE',
  KEPT_TURN_NOT_ON_SURFACE: 'KEPT_TURN_NOT_ON_SURFACE'
})

/* -------------------------------------------------------------------------- */
/* 通用小工具                                                                  */
/* -------------------------------------------------------------------------- */

/** 是不是普通对象（排除数组/null）。 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 读取非负整数；非法/缺失返回 null。 */
function readNonNegativeInt(value) {
  let number = NaN
  if (typeof value === 'number') number = value
  else if (typeof value === 'string' && value.trim() !== '') number = Number(value)
  if (!Number.isFinite(number) || number < 0) return null
  return Math.round(number)
}

/** 读取整数（允许 0/负数，用于索引）；非法返回 null。 */
function readInteger(value) {
  let number = NaN
  if (typeof value === 'number') number = value
  else if (typeof value === 'string' && value.trim() !== '') number = Number(value)
  if (!Number.isFinite(number)) return null
  return Math.trunc(number)
}

/** 折叠空白并 trim。 */
function cleanInline(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/gu, ' ').trim()
}

/** 按 code point 截断（不加省略号）。 */
function truncateCodePoints(text, maxChars) {
  if (typeof text !== 'string' || text === '') return ''
  if (!Number.isFinite(maxChars) || maxChars <= 0) return ''
  const points = Array.from(text)
  return points.length <= maxChars ? text : points.slice(0, maxChars).join('')
}

/** 事件 seq（安全整数才算）。 */
function seqOf(event) {
  return isRecord(event) && Number.isSafeInteger(event.seq) && event.seq >= 0 ? event.seq : null
}

/** 事件类型（非字符串按空串）。 */
function typeOf(event) {
  return isRecord(event) && typeof event.type === 'string' ? event.type : ''
}

/** 读取消息内容块数组（user/message 直接在 data；assistant/tool 在 data.message）。 */
function contentBlocksOf(event) {
  if (!isRecord(event)) return []
  if (event.type === 'user/message') {
    return Array.isArray(event.data?.content) ? event.data.content : []
  }
  if (event.type === 'assistant/message' || event.type === 'tool/result') {
    return Array.isArray(event.data?.message?.content) ? event.data.message.content : []
  }
  return []
}

/** 一条消息里是否含非空文本块（用于判断轮次是否值得抽取/覆盖）。 */
function hasVisibleText(event) {
  const blocks = contentBlocksOf(event)
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== 'text') continue
    if (typeof block.text === 'string' && block.text.trim() !== '') return true
  }
  return false
}

/** 一条 assistant 消息里有几个 tool-call 块。 */
function countToolCalls(event) {
  if (!isRecord(event) || event.type !== 'assistant/message') return 0
  let count = 0
  for (const block of contentBlocksOf(event)) {
    if (isRecord(block) && block.type === 'tool-call') count += 1
  }
  return count
}

/** 事件对应的 turn 号（turn/start / turn/end 的 data.turn）。 */
function turnOfEvent(event) {
  if (!isRecord(event)) return null
  if (event.type !== 'turn/start' && event.type !== 'turn/end') return null
  return readNonNegativeInt(event.data?.turn)
}

/* -------------------------------------------------------------------------- */
/* 1) 轮次边界                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * 从会话事件数组解析 turn/start..turn/end 边界。
 *
 * 只把 `user/message` 且 `source.kind === 'user'` 记为真实用户消息（userSeqs），
 * 因此 context-manager 的占位/归档 marker/tool-result 注入不会误判为轮次起点。
 * 未闭合的轮次（进程中断/正在生成）以 `completed=false` 返回，调用方必须保留它们
 * 的 raw 上下文（不得归档）。
 *
 * @param {readonly object[]} events - `session.snapshotEvents()`（或测试等价数组）。
 * @returns {object[]} 轮次边界数组（按日志顺序）：
 *   `{turn,startIndex,endIndex,startSeq,endSeq,seqs,userSeqs,userIndexes,userCount,
 *     hasUser,hasAssistant,hasText,hasToolCalls,toolCallCount,hasToolResults,
 *     hasSystemMessage,completed,endReason}`。
 */
export function collectTurnBoundaries(events) {
  const turns = []
  if (!Array.isArray(events)) return turns

  let open = null
  /** 收尾当前打开的轮次并推入结果。 */
  const finalize = (endIndex, completed, endReason) => {
    if (open === null) return
    const turn = open
    open = null
    const lastIndex = Number.isFinite(endIndex) ? Math.max(turn.startIndex, Math.trunc(endIndex)) : events.length - 1
    const seqs = []
    for (let index = turn.startIndex; index <= lastIndex; index += 1) {
      const seq = seqOf(events[index])
      if (seq !== null) seqs.push(seq)
    }
    const startSeq = seqs.length > 0 ? seqs[0] : null
    const endSeq = seqs.length > 0 ? seqs[seqs.length - 1] : null
    turns.push({
      turn: turn.turn,
      startIndex: turn.startIndex,
      endIndex: lastIndex,
      startSeq,
      endSeq,
      seqs,
      userSeqs: [...turn.userSeqs],
      userIndexes: [...turn.userIndexes],
      userCount: turn.userSeqs.length,
      hasUser: turn.userSeqs.length > 0,
      hasAssistant: turn.hasAssistant,
      hasText: turn.hasText,
      hasToolCalls: turn.hasToolCalls,
      toolCallCount: turn.toolCallCount,
      hasToolResults: turn.hasToolResults,
      hasSystemMessage: turn.hasSystemMessage,
      completed: completed === true,
      endReason: endReason ?? null
    })
  }

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (!isRecord(event)) continue
    const type = typeOf(event)

    if (type === 'turn/start') {
      // 上一个轮次没有 turn/end（中断/损坏）：按未完成轮次保留，不参与归档。
      if (open !== null) finalize(index - 1, false, 'missing-turn-end')
      open = {
        turn: turnOfEvent(event) ?? 0,
        startIndex: index,
        userSeqs: [],
        userIndexes: [],
        hasAssistant: false,
        hasText: false,
        hasToolCalls: false,
        toolCallCount: 0,
        hasToolResults: false,
        hasSystemMessage: false
      }
      continue
    }

    if (type === 'turn/end') {
      const endTurn = turnOfEvent(event)
      if (open !== null && (endTurn === null || endTurn === open.turn)) {
        finalize(index, true, event.data?.reason ?? null)
        continue
      }
      if (open !== null) finalize(index - 1, false, 'missing-turn-end')
      // 孤立的 turn/end（没有匹配的 turn/start）：忽略。
      continue
    }

    if (open === null) continue
    const seq = seqOf(event)

    if (type === 'user/message') {
      const kind = event.data?.source?.kind
      if (kind === 'user') {
        open.hasUser = true
        if (seq !== null) open.userSeqs.push(seq)
        open.userIndexes.push(index)
      }
      if (hasVisibleText(event)) open.hasText = true
      continue
    }

    if (type === 'assistant/message') {
      open.hasAssistant = true
      const calls = countToolCalls(event)
      if (calls > 0) {
        open.hasToolCalls = true
        open.toolCallCount += calls
      }
      if (hasVisibleText(event)) open.hasText = true
      continue
    }

    if (type === 'tool/result') {
      open.hasToolResults = true
      continue
    }

    if (type === 'system/message') {
      open.hasSystemMessage = true
    }
  }

  // 日志末尾仍未闭合的轮次：保留 raw，不参与归档。
  if (open !== null) finalize(events.length - 1, false, 'missing-turn-end')
  return turns
}

/* -------------------------------------------------------------------------- */
/* 2) 归档标记识别/构建                                                         */
/* -------------------------------------------------------------------------- */

/** 解析 XML 风格属性串（只认固定属性名，值内不含引号）。 */
function parseAttributes(raw) {
  const attributes = {}
  const pattern = /([a-zA-Z][a-zA-Z0-9_-]*)="([^"]*)"/gu
  let match
  while ((match = pattern.exec(raw)) !== null) attributes[match[1]] = match[2]
  return attributes
}

/** 把属性值解析成整数（容忍 "turn 1" 这类前缀）。 */
function attributeInt(attributes, name) {
  const raw = attributes[name]
  if (typeof raw !== 'string' || raw.trim() === '') return null
  const direct = Number(raw)
  if (Number.isFinite(direct)) return Math.round(direct)
  const digits = raw.replace(/[^0-9-]+/gu, '')
  if (digits === '' || digits === '-') return null
  const parsed = Number(digits)
  return Number.isFinite(parsed) ? Math.round(parsed) : null
}

/**
 * 一条事件是否是本插件的归档 marker。
 *
 * 严格三重判定（避免普通用户消息正文里恰好引用标签造成误判）：
 * 1) `user/message`；2) `source.kind === 'context-manager'`；3) 第一个 text block
 *    以 `<context-archived` 开头。
 *
 * @param {object} event - 会话事件。
 * @returns {boolean} 是否归档 marker。
 */
export function isArchiveMarker(event) {
  if (!isRecord(event) || event.type !== 'user/message') return false
  const message = event.data
  if (!isRecord(message)) return false
  const source = message.source
  if (!isRecord(source) || source.kind !== ARCHIVE_SOURCE_KIND) return false
  const blocks = Array.isArray(message.content) ? message.content : []
  const first = blocks[0]
  if (!isRecord(first) || first.type !== 'text' || typeof first.text !== 'string') return false
  return first.text.trimStart().startsWith(`<${ARCHIVE_TAG}`)
}

/**
 * 解析归档 marker 的属性/文本；非 marker 返回 null。
 *
 * @param {object} event - 会话事件。
 * @returns {{fromTurn:number|null,throughTurn:number|null,facts:number|null,
 *   scopes:number|null,tokens:number|null,text:string}|null} 标记信息。
 */
export function archiveMarkerInfo(event) {
  if (!isArchiveMarker(event)) return null
  const blocks = Array.isArray(event.data?.content) ? event.data.content : []
  const first = blocks[0]
  const text = typeof first?.text === 'string' ? first.text : ''
  const match = new RegExp(`<${ARCHIVE_TAG}\\s+([^>]*?)\\/?>`).exec(text)
  const attributes = match === null ? {} : parseAttributes(match[1])
  return {
    fromTurn: attributeInt(attributes, 'from'),
    throughTurn: attributeInt(attributes, 'through'),
    facts: attributeInt(attributes, 'facts'),
    scopes: attributeInt(attributes, 'scopes'),
    tokens: attributeInt(attributes, 'tokens'),
    text
  }
}

/**
 * 当前 surface 上的全部归档 marker。
 *
 * @param {readonly object[]} events - 完整事件日志。
 * @param {readonly number[]} surface - `session.surface.nodes`。
 * @returns {{seq:number,surfaceIndex:number,info:object}[]} 按 surface 顺序。
 */
export function findArchiveMarkers(events, surface) {
  const markers = []
  if (!Array.isArray(events) || !Array.isArray(surface)) return markers
  const eventBySeq = new Map()
  for (const event of events) {
    const seq = seqOf(event)
    if (seq !== null && !eventBySeq.has(seq)) eventBySeq.set(seq, event)
  }
  for (let index = 0; index < surface.length; index += 1) {
    const seq = surface[index]
    const event = eventBySeq.get(seq)
    if (event === undefined) continue
    const info = archiveMarkerInfo(event)
    if (info === null) continue
    markers.push({ seq, surfaceIndex: index, info })
  }
  return markers
}

/**
 * 把 pinned 摘要归一化成 marker 内的文本块（去重/截断/总长上限）。
 *
 * @param {unknown} input - 字符串、字符串数组，或 `{text|snippet|line}` 数组。
 * @returns {string} 形如 `- 行1\n- 行2`（空串表示无摘要）。
 */
function normalizePinnedDigest(input) {
  const lines = []
  const seen = new Set()
  const pushLine = (value) => {
    const text = cleanInline(value)
    if (text === '') return
    const key = text.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    lines.push(`- ${truncateCodePoints(text, PINNED_LINE_MAX_CHARS)}`)
  }
  if (typeof input === 'string') {
    for (const line of input.split('\n')) pushLine(line.replace(/^[-*•]\s*/u, ''))
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') pushLine(item)
      else if (isRecord(item) && typeof item.text === 'string') pushLine(item.text)
      else if (isRecord(item) && typeof item.snippet === 'string') pushLine(item.snippet)
      else if (isRecord(item) && typeof item.line === 'string') pushLine(item.line)
    }
  }
  if (lines.length === 0) return ''
  let text = lines.slice(0, 12).join('\n')
  if (text.length > PINNED_MAX_CHARS) text = `${truncateCodePoints(text, PINNED_MAX_CHARS - 1)}…`
  return text
}

/**
 * 构建归档 marker 的模型可见文本（常量结构，仅数字变化）。
 *
 * 基础部分只含：属性（from/through/facts/tokens）+ 3 行固定指引，
 * 确保每次归档只改变数字，避免 marker 文本抖动带来的无谓 cache 失效。
 * 可选 pinned 摘要追加在 marker 之后（单独字符预算）。
 *
 * @param {object} [options] - 归档统计。
 * @param {number} [options.fromTurn] - 归档起始轮次（含）。
 * @param {number} [options.throughTurn] - 归档结束轮次（含）。
 * @param {number} [options.facts] - 已入图事实数。
 * @param {number} [options.archivedTokens] - 本次替换省下的 token 数。
 * @param {unknown} [options.pinnedDigest] - 可选的常驻/重要信息摘要（字符串或行数组）。
 * @returns {string} marker 文本（≤ MARKER_TOKEN_BUDGET 的固定结构；pinned 另算）。
 */
export function buildArchiveMarkerText(options = {}) {
  const source = isRecord(options) ? options : {}
  const fromTurn = readNonNegativeInt(source.fromTurn) ?? 0
  const throughTurn = Math.max(fromTurn, readNonNegativeInt(source.throughTurn) ?? fromTurn)
  const facts = readNonNegativeInt(source.facts) ?? 0
  const archivedTokens = readNonNegativeInt(source.archivedTokens) ?? 0
  const rounds = throughTurn - fromTurn + 1
  const base = [
    `<${ARCHIVE_TAG} from="${fromTurn}" through="${throughTurn}" facts="${facts}" tokens="${archivedTokens}">`,
    `更早的 ${rounds} 轮对话已归档为结构化信息库，原文仍在会话日志中，但不再放入本次上下文。`,
    '需要旧信息时按序调用：knowledge_index 看信息库目录 → knowledge_digest(scope) 看分节摘要 → knowledge_search 检索条目 → knowledge_evidence(ids) 取原文摘录。继续任务前可用 knowledge_read("__current__") 查看本会话当前状态。查过一次后复用结果，不要重复调用 knowledge_index。',
    '不要假定归档内容已在上下文中，也不要重复询问用户已提供过的信息。',
    `</${ARCHIVE_TAG}>`
  ].join('\n')
  const pinned = normalizePinnedDigest(source.pinnedDigest)
  if (pinned === '') return base
  return `${base}\n<context-pinned>\n${pinned}\n</context-pinned>`
}

/**
 * 生成宿主可校验的 message id。
 *
 * 2026-12-03 修复：`user/message` 的 message 必须带 `id`，否则宿主读取日志时
 * `assertMessageEventShape` 抛 `session event at seq N lacks an identified message`，
 * 整条会话被判 corrupt（宿主的会话读取/上下文加载会失败）。
 *
 * @returns {string} UUID（缺失 crypto 时退化为时间戳随机串）。
 */
function newMessageId() {
  const uuid = globalThis.crypto?.randomUUID
  if (typeof uuid === 'function') return uuid.call(globalThis.crypto)
  return `cm-marker-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`
}

/**
 * 构建归档 marker 的 `user/message` 载荷（供 `session.append` 直接使用）。
 *
 * @param {object} [options] - 同 {@link buildArchiveMarkerText}。
 * @returns {{id:string,role:'user',content:{type:'text',text:string}[],source:object}} 消息载荷。
 */
export function buildArchiveMarkerMessage(options = {}) {
  const source = isRecord(options) ? options : {}
  const fromTurn = readNonNegativeInt(source.fromTurn) ?? 0
  const throughTurn = Math.max(fromTurn, readNonNegativeInt(source.throughTurn) ?? fromTurn)
  return {
    id: newMessageId(),
    role: 'user',
    content: [{ type: 'text', text: buildArchiveMarkerText(source) }],
    source: {
      kind: ARCHIVE_SOURCE_KIND,
      form: ARCHIVE_NOTICE_FORM,
      summary: `已归档第 ${fromTurn}~${throughTurn} 轮上下文（信息库）`
    }
  }
}

/**
 * 按宿主 token-meter 的固定密度估算 marker 的启发式 token 数
 * （文本 4 字符/token + 一个 text block 4 + role 4）。
 *
 * @param {string} text - marker 文本。
 * @returns {number} 估算 token 数。
 */
export function estimateArchiveMarkerTokens(text) {
  if (typeof text !== 'string' || text === '') return 0
  return Math.ceil(text.length / 4) + 8
}

/* -------------------------------------------------------------------------- */
/* 3) 归档范围选择                                                              */
/* -------------------------------------------------------------------------- */

/** 把 keepCompletedTurns 钳制到合法范围（0~20；非法用默认 1）。 */
function resolveKeepCompletedTurns(value) {
  if (value === undefined || value === null) return DEFAULT_KEEP_COMPLETED_TURNS
  const number = readNonNegativeInt(value)
  if (number === null) return DEFAULT_KEEP_COMPLETED_TURNS
  return Math.min(20, number)
}

/** 构造不可替换时的统一返回（字段齐全，便于调用方直接透传）。 */
function skipResult(reason, partial) {
  const base = {
    replaceable: false,
    reason,
    fromIndex: null,
    toIndex: null,
    fromSeq: null,
    endSeq: null,
    shadowedSeqs: [],
    foldedMarkerSeqs: [],
    fromTurn: null,
    throughTurn: null,
    archivedTurns: [],
    requiredTurns: [],
    keptTurns: [],
    keepFromIndex: null,
    protectedHead: 0,
    surfaceNodeCount: 0,
    previousMarkers: [],
    newTurns: []
  }
  return { ...base, ...(isRecord(partial) ? partial : {}) }
}

/**
 * 选择需要归档的 surface 区间。
 *
 * 规则：
 * - 只归档**已完成**的轮次（未闭合轮次必须保留 raw）；
 * - 保留最近 `keepCompletedTurns` 个已完成轮次（默认 1 = 用户目标"最近一轮"）；
 * - `archivedThroughTurn` 之前的轮次不会重复参与（已归档内容已不在 surface，
 *   但其日志事件仍在；用该水位过滤避免重复计数）；
 * - 保护 surface 节点 0 的 system prompt（替换从节点 0 之后开始；节点 0 若
 *   不是 system/message 则从 0 开始也合法）；
 * - 上次归档 marker 若落在本次替换区间内会被一并替换（折叠，避免 marker 堆积）；
 * - 若 marker 落在"保留区"（会越过本次替换保留下来）或没有新轮次可归档，
 *   返回 `replaceable:false` + 结构化 reason，调用方不得写 surface。
 *
 * @param {object} options - 输入。
 * @param {readonly object[]} options.events - `session.snapshotEvents()`。
 * @param {readonly number[]} options.surface - `session.surface.nodes`。
 * @param {number} [options.keepCompletedTurns=1] - 保留的最近已完成轮数。
 * @param {number|null} [options.archivedThroughTurn=null] - 已归档水位（轮次号）。
 * @returns {object} 归档计划：
 *   `{replaceable,reason,fromIndex,toIndex,fromSeq,endSeq,shadowedSeqs,
 *     foldedMarkerSeqs,fromTurn,throughTurn,archivedTurns,requiredTurns,
 *     keptTurns,keepFromIndex,protectedHead,surfaceNodeCount,previousMarkers,newTurns}`。
 */
export function selectArchiveRange(options = {}) {
  const source = isRecord(options) ? options : {}
  const events = Array.isArray(source.events) ? source.events : []
  const rawSurface = Array.isArray(source.surface) ? source.surface : []
  const surface = []
  for (const seq of rawSurface) {
    if (Number.isSafeInteger(seq) && seq >= 0) surface.push(seq)
  }
  const keepCompletedTurns = resolveKeepCompletedTurns(source.keepCompletedTurns)
  const archivedThroughTurn = readNonNegativeInt(source.archivedThroughTurn)

  if (events.length === 0 || surface.length === 0) {
    return skipResult(ARCHIVE_SKIP_REASON.NO_TURNS, { surfaceNodeCount: surface.length })
  }

  const eventBySeq = new Map()
  for (const event of events) {
    const seq = seqOf(event)
    if (seq !== null && !eventBySeq.has(seq)) eventBySeq.set(seq, event)
  }
  const eventAt = (seq) => eventBySeq.get(seq)
  const protectedHead = typeOf(eventAt(surface[0])) === 'system/message' ? 1 : 0
  const surfaceIndexOf = new Map()
  for (let index = 0; index < surface.length; index += 1) surfaceIndexOf.set(surface[index], index)

  const boundaries = collectTurnBoundaries(events)
  const completedTurns = boundaries.filter(turn => turn.completed)
  const completedUserTurns = completedTurns.filter(turn => turn.hasUser)
  const markers = findArchiveMarkers(events, surface)
  const previousMarkers = markers.map(marker => ({
    seq: marker.seq,
    surfaceIndex: marker.surfaceIndex,
    fromTurn: marker.info.fromTurn,
    throughTurn: marker.info.throughTurn
  }))

  // 只考虑"尚未归档"的轮次；旧水位之前的轮次已不在 surface 上。
  const candidates = completedUserTurns
    .filter(turn => archivedThroughTurn === null || turn.turn > archivedThroughTurn)
    .sort((left, right) => left.turn - right.turn)
  if (candidates.length === 0) {
    const reason = archivedThroughTurn === null
      ? ARCHIVE_SKIP_REASON.NO_TURNS
      : ARCHIVE_SKIP_REASON.NO_NEW_TURNS
    return skipResult(reason, {
      protectedHead,
      surfaceNodeCount: surface.length,
      previousMarkers,
      keptTurns: completedUserTurns.map(turn => turn.turn)
    })
  }

  // 保留最近的 N 个已完成轮次；其余进入归档候选。
  const keptCount = Math.min(keepCompletedTurns, candidates.length)
  const keptBoundaries = keptCount > 0 ? candidates.slice(candidates.length - keptCount) : []
  const keptTurns = new Set(keptBoundaries.map(turn => turn.turn))
  const archiveCandidates = candidates.filter(turn => !keptTurns.has(turn.turn))

  /** 某轮在 surface 上最早出现的下标（没有 surface 内容返回 null）。 */
  const firstSurfaceIndex = (turn) => {
    let best = null
    for (const seq of turn.seqs) {
      const index = surfaceIndexOf.get(seq)
      if (index !== undefined && (best === null || index < best)) best = index
    }
    return best
  }

  // 保留区起点：最近 N 个已完成轮次中最早出现的 surface 位置；未闭合轮次一律保留。
  let keepFromIndex = surface.length
  for (const turn of keptBoundaries) {
    const index = firstSurfaceIndex(turn)
    if (index === null) continue
    if (index < keepFromIndex) keepFromIndex = index
  }
  for (const turn of boundaries) {
    if (turn.completed) continue
    const index = firstSurfaceIndex(turn)
    if (index !== null && index < keepFromIndex) keepFromIndex = index
  }
  if (keepFromIndex > surface.length) keepFromIndex = surface.length

  // marker 在保留区里（不会被本次替换收走）→ 无法安全追加新 marker。
  const markerInKeptRange = markers.filter(marker => marker.surfaceIndex >= keepFromIndex)
  if (markerInKeptRange.length > 0) {
    return skipResult(ARCHIVE_SKIP_REASON.MARKER_IN_KEPT_RANGE, {
      protectedHead,
      surfaceNodeCount: surface.length,
      previousMarkers,
      keepFromIndex,
      keptTurns: keptBoundaries.map(turn => turn.turn)
    })
  }

  if (archiveCandidates.length === 0) {
    return skipResult(ARCHIVE_SKIP_REASON.NO_NEW_TURNS, {
      protectedHead,
      surfaceNodeCount: surface.length,
      previousMarkers,
      keepFromIndex,
      keptTurns: keptBoundaries.map(turn => turn.turn)
    })
  }

  const fromIndex = protectedHead
  const toIndex = keepFromIndex - 1
  if (toIndex < fromIndex) {
    return skipResult(ARCHIVE_SKIP_REASON.NOTHING_TO_ARCHIVE, {
      protectedHead,
      surfaceNodeCount: surface.length,
      previousMarkers,
      keepFromIndex,
      keptTurns: keptBoundaries.map(turn => turn.turn)
    })
  }

  const shadowedSeqs = surface.slice(fromIndex, toIndex + 1)
  if (shadowedSeqs.length === 0) {
    return skipResult(ARCHIVE_SKIP_REASON.NOTHING_TO_ARCHIVE, {
      protectedHead,
      surfaceNodeCount: surface.length,
      previousMarkers,
      keepFromIndex,
      keptTurns: keptBoundaries.map(turn => turn.turn)
    })
  }

  const shadowedSet = new Set(shadowedSeqs)
  const rangeTurns = completedTurns
    .filter(turn => turn.seqs.some(seq => shadowedSet.has(seq)))
    .sort((left, right) => left.turn - right.turn)
  const archivedTurns = rangeTurns.map(turn => turn.turn)
  // 覆盖证明只要求"含可抽取文本"的轮次（与 extract 的输入口径一致）；
  // 纯工具/空文本轮次没有可抽取内容，不需要图谱覆盖。
  const requiredTurns = rangeTurns.filter(turn => turn.hasText && turn.hasUser).map(turn => turn.turn)
  const foldedMarkers = markers.filter(marker => marker.surfaceIndex >= fromIndex && marker.surfaceIndex <= toIndex)
  const foldedMarkerSeqs = foldedMarkers.map(marker => marker.seq)
  const previous = foldedMarkers.length > 0
    ? foldedMarkers.reduce((best, marker) => {
      if (best === null) return marker
      const bestThrough = best.info.throughTurn ?? -1
      const markerThrough = marker.info.throughTurn ?? -1
      return markerThrough >= bestThrough ? marker : best
    }, null)
    : null
  const firstArchivedTurn = rangeTurns.find(turn => turn.hasUser)?.turn ?? archiveCandidates[0]?.turn ?? null
  const fromTurn = readNonNegativeInt(previous?.info?.fromTurn) ?? firstArchivedTurn
  const throughCandidates = [
    rangeTurns.length > 0 ? Math.max(...rangeTurns.map(turn => turn.turn)) : null,
    archiveCandidates.length > 0 ? Math.max(...archiveCandidates.map(turn => turn.turn)) : null,
    readNonNegativeInt(previous?.info?.throughTurn)
  ].filter(value => value !== null)
  const throughTurn = throughCandidates.length > 0 ? Math.max(...throughCandidates) : null

  return {
    replaceable: true,
    reason: null,
    fromIndex,
    toIndex,
    fromSeq: shadowedSeqs[0],
    endSeq: shadowedSeqs[shadowedSeqs.length - 1],
    shadowedSeqs,
    foldedMarkerSeqs,
    fromTurn,
    throughTurn,
    archivedTurns,
    requiredTurns,
    keptTurns: keptBoundaries.map(turn => turn.turn),
    keepFromIndex,
    protectedHead,
    surfaceNodeCount: surface.length,
    previousMarkers,
    newTurns: archiveCandidates.map(turn => turn.turn)
  }
}

/* -------------------------------------------------------------------------- */
/* 4) 覆盖证明                                                                  */
/* -------------------------------------------------------------------------- */

/** 把 turnStatuses（对象/Map/数组）归一化成 `(turn)=>status|null`。 */
function statusResolver(turnStatuses) {
  const map = new Map()
  if (turnStatuses instanceof Map) {
    for (const [key, value] of turnStatuses.entries()) {
      const turn = readNonNegativeInt(key)
      if (turn !== null) map.set(turn, value)
    }
  } else if (Array.isArray(turnStatuses)) {
    for (const item of turnStatuses) {
      if (!isRecord(item)) continue
      const turn = readNonNegativeInt(item.turn)
      if (turn !== null) map.set(turn, item.status ?? item)
    }
  } else if (isRecord(turnStatuses)) {
    for (const [key, value] of Object.entries(turnStatuses)) {
      const turn = readNonNegativeInt(key)
      if (turn !== null) map.set(turn, value)
    }
  }
  return (turn) => {
    const value = map.get(turn)
    if (typeof value === 'string') return value
    if (isRecord(value) && typeof value.status === 'string') return value.status
    return null
  }
}

/** 计划要求的轮次列表（对象/数组/数字都接住）。 */
function normalizeTurnList(value) {
  const turns = []
  if (!Array.isArray(value)) return turns
  for (const item of value) {
    const turn = isRecord(item) ? readNonNegativeInt(item.turn) : readNonNegativeInt(item)
    if (turn !== null && !turns.includes(turn)) turns.push(turn)
  }
  return turns.sort((left, right) => left - right)
}

/**
 * 计算当前 surface 的 tool-call/result 配对平衡（每个切点是否平衡）。
 *
 * @param {readonly object[]} events - 事件日志。
 * @param {readonly number[]} surface - surface seq 列表。
 * @returns {{cutBalanced:boolean[],corrupt:boolean,finalBalanced:boolean}} 平衡信息。
 */
function surfaceToolPairing(events, surface) {
  const eventBySeq = new Map()
  for (const event of events) {
    const seq = seqOf(event)
    if (seq !== null && !eventBySeq.has(seq)) eventBySeq.set(seq, event)
  }
  const cutBalanced = new Array(surface.length + 1).fill(false)
  let open = 0
  cutBalanced[0] = true
  let corrupt = false
  for (let index = 0; index < surface.length; index += 1) {
    const event = eventBySeq.get(surface[index])
    if (event !== undefined) {
      open += countToolCalls(event)
      if (typeOf(event) === 'tool/result') open -= 1
      if (open < 0) {
        corrupt = true
        open = 0
      }
    }
    cutBalanced[index + 1] = open === 0
  }
  return { cutBalanced, corrupt, finalBalanced: open === 0 }
}

/** 未闭合的 compaction 事务（compaction/start 没有配对 compaction/end）。 */
function openCompactionLocks(events) {
  const open = new Set()
  for (const event of events) {
    if (!isRecord(event)) continue
    if (event.type === 'compaction/start') {
      const id = typeof event.data?.compactionId === 'string'
        ? event.data.compactionId
        : typeof event.data?.compactionId === 'number'
          ? String(event.data.compactionId)
          : `anonymous-${open.size}`
      open.add(id)
    } else if (event.type === 'compaction/end') {
      const id = typeof event.data?.compactionId === 'string'
        ? event.data.compactionId
        : typeof event.data?.compactionId === 'number'
          ? String(event.data.compactionId)
          : null
      if (id !== null) open.delete(id)
      else if (open.size > 0) {
        // 无 id 的 end：按最近一个 start 关闭（容错）。
        const last = [...open].pop()
        if (last !== undefined) open.delete(last)
      }
    }
  }
  return [...open]
}

/**
 * 六项覆盖证明：该归档计划是否安全可写。
 *
 * 校验项（每项失败给出结构化 code，见 {@link ARCHIVE_FAILURE}）：
 * 1) 连续 surface 区间（`ARCHIVE_NOT_CONTIGUOUS`）；
 * 2) shadowedSeqs 完整覆盖区间且都能在日志中找到（`ARCHIVE_COVERAGE`）；
 * 3) 范围内每个需覆盖轮次状态为 done/skipped（`TURN_NOT_INDEXED`）；
 * 4) 不替换 surface 节点 0 的 system prompt（`NODE0`）；
 * 5) 起点/终点的 tool-call/result 配对平衡（`TOOL_PAIRING`）；
 * 6) 无未闭合 compaction 锁（`COMPACTION_LOCK`）且旧 marker 被正确折叠（`MARKER_FOLD`）。
 *
 * @param {object} options - 输入。
 * @param {readonly object[]} options.events - 事件日志。
 * @param {readonly number[]} options.surface - surface seq 列表。
 * @param {object} options.plan - {@link selectArchiveRange} 的返回（或等价手写计划）。
 * @param {object|Map|Array} [options.turnStatuses] - turn → status（done/skipped/...）。
 * @returns {{ok:boolean,failures:{code:string,message:string}[],details:object}} 校验结果。
 */
export function validateArchivePlan(options = {}) {
  const source = isRecord(options) ? options : {}
  const events = Array.isArray(source.events) ? source.events : null
  const rawSurface = Array.isArray(source.surface) ? source.surface : null
  const plan = isRecord(source.plan) ? source.plan : null
  const failures = []
  /** 推入一条结构化失败。 */
  const fail = (code, message, extra) => {
    failures.push({ code, message, ...(isRecord(extra) ? extra : {}) })
  }

  if (events === null || rawSurface === null || plan === null) {
    fail(ARCHIVE_FAILURE.PLAN_INVALID, '归档计划缺少 events/surface/plan，无法校验')
    return { ok: false, failures, details: {} }
  }

  const surface = []
  for (const seq of rawSurface) {
    if (Number.isSafeInteger(seq) && seq >= 0) surface.push(seq)
  }
  if (surface.length === 0) {
    fail(ARCHIVE_FAILURE.PLAN_INVALID, 'surface 为空，没有可归档的历史')
    return { ok: false, failures, details: { surfaceNodeCount: 0 } }
  }

  const eventBySeq = new Map()
  for (const event of events) {
    const seq = seqOf(event)
    if (seq !== null && !eventBySeq.has(seq)) eventBySeq.set(seq, event)
  }

  const fromIndex = readInteger(plan.fromIndex)
  const toIndex = readInteger(plan.toIndex)
  const shadowedSeqs = []
  if (Array.isArray(plan.shadowedSeqs)) {
    for (const seq of plan.shadowedSeqs) {
      if (Number.isSafeInteger(seq) && seq >= 0) shadowedSeqs.push(seq)
      else fail(ARCHIVE_FAILURE.COVERAGE, `shadowedSeqs 含非法 seq：${String(seq)}`)
    }
  }
  if (fromIndex === null || toIndex === null || shadowedSeqs.length === 0) {
    fail(ARCHIVE_FAILURE.PLAN_INVALID, '计划缺少 fromIndex/toIndex/shadowedSeqs')
    return { ok: false, failures, details: { surfaceNodeCount: surface.length } }
  }

  // 4) node0 保护（先判，错误最直接）。
  const headEvent = eventBySeq.get(surface[0])
  const headIsSystem = typeOf(headEvent) === 'system/message'
  if (headIsSystem && (fromIndex <= 0 || shadowedSeqs.includes(surface[0]))) {
    fail(ARCHIVE_FAILURE.NODE0, '替换区间包含 surface 节点 0 的 system prompt（只允许从节点 0 之后开始）')
  }

  // 1) 连续区间。
  let contiguousOk = true
  if (fromIndex < 0 || toIndex < 0 || fromIndex >= surface.length || toIndex >= surface.length || fromIndex > toIndex) {
    contiguousOk = false
    fail(ARCHIVE_FAILURE.NOT_CONTIGUOUS, `替换区间 [${fromIndex}, ${toIndex}] 越界或起止颠倒（surface 长度 ${surface.length}）`)
  } else {
    const slice = surface.slice(fromIndex, toIndex + 1)
    if (slice.length !== shadowedSeqs.length) {
      contiguousOk = false
      fail(ARCHIVE_FAILURE.NOT_CONTIGUOUS, `shadowedSeqs 长度 ${shadowedSeqs.length} 与 surface 区间长度 ${slice.length} 不一致`)
    } else {
      for (let index = 0; index < slice.length; index += 1) {
        if (slice[index] !== shadowedSeqs[index]) {
          contiguousOk = false
          fail(ARCHIVE_FAILURE.NOT_CONTIGUOUS, `替换区间不是当前 surface 的连续切片（第 ${index} 项 ${slice[index]} ≠ ${shadowedSeqs[index]}）`)
          break
        }
      }
    }
  }

  // 2) 覆盖完整性：每个 shadowed seq 必须是日志中真实存在的事件、且不重复。
  const seen = new Set()
  for (const seq of shadowedSeqs) {
    if (seen.has(seq)) {
      fail(ARCHIVE_FAILURE.COVERAGE, `shadowedSeqs 含重复 seq ${seq}`)
      continue
    }
    seen.add(seq)
    if (!eventBySeq.has(seq)) fail(ARCHIVE_FAILURE.COVERAGE, `shadowed seq ${seq} 不存在于会话事件日志`)
  }
  if (contiguousOk && shadowedSeqs.length > 0) {
    const sliceSum = surface.slice(fromIndex, toIndex + 1).reduce((total, seq) => total + seq, 0)
    const shadowedSum = shadowedSeqs.reduce((total, seq) => total + seq, 0)
    if (sliceSum !== shadowedSum) fail(ARCHIVE_FAILURE.COVERAGE, 'shadowedSeqs 没有完整覆盖替换区间')
  }

  // 3) 轮次覆盖证明：done|skipped 才允许归档。
  const resolveStatus = statusResolver(source.turnStatuses)
  let requiredTurns = normalizeTurnList(plan.requiredTurns)
  if (requiredTurns.length === 0) requiredTurns = normalizeTurnList(plan.archivedTurns)
  if (requiredTurns.length === 0) {
    const shadowedSet = new Set(shadowedSeqs)
    const boundaries = collectTurnBoundaries(events)
    requiredTurns = boundaries
      .filter(turn => turn.completed && turn.hasText && turn.hasUser)
      .filter(turn => turn.seqs.some(seq => shadowedSet.has(seq)))
      .map(turn => turn.turn)
  }
  for (const turn of requiredTurns) {
    const status = resolveStatus(turn)
    if (status !== 'done' && status !== 'skipped') {
      fail(
        ARCHIVE_FAILURE.TURN_NOT_INDEXED,
        `第 ${turn} 轮尚未完成事实抽取（status=${status ?? 'missing'}；只允许 done/skipped）`,
        { turn, status }
      )
    }
  }

  // 5) tool 配对：替换区间两端都不能切断 tool-call/result。
  const pairing = surfaceToolPairing(events, surface)
  if (pairing.corrupt) {
    fail(ARCHIVE_FAILURE.TOOL_PAIRING, '当前 surface 的 tool-call/tool-result 配对已损坏（出现无调用的结果）')
  } else if (fromIndex >= 0 && toIndex >= fromIndex && toIndex < surface.length) {
    if (!pairing.cutBalanced[fromIndex]) {
      fail(ARCHIVE_FAILURE.TOOL_PAIRING, `替换区间起点（surface 下标 ${fromIndex}）切断了未完成的 tool-call/result 配对`)
    }
    if (!pairing.cutBalanced[toIndex + 1]) {
      fail(ARCHIVE_FAILURE.TOOL_PAIRING, `替换区间终点（surface 下标 ${toIndex}）切断了未完成的 tool-call/result 配对`)
    }
  }

  // 6a) marker 折叠：旧 marker 必须落在替换区间里一起替换，不能留在区间前或保留区。
  const markers = findArchiveMarkers(events, surface)
  const foldedActual = markers.filter(marker => marker.surfaceIndex >= fromIndex && marker.surfaceIndex <= toIndex)
  const leakedBefore = markers.filter(marker => marker.surfaceIndex < fromIndex)
  const leakedAfter = markers.filter(marker => marker.surfaceIndex > toIndex)
  if (leakedBefore.length > 0) {
    fail(ARCHIVE_FAILURE.MARKER_FOLD, `替换区间之前还有 ${leakedBefore.length} 个旧归档 marker，必须一并折叠替换`)
  }
  if (leakedAfter.length > 0) {
    fail(ARCHIVE_FAILURE.MARKER_FOLD, `保留区里有 ${leakedAfter.length} 个归档 marker（不会本次替换，后续会堆积）`)
  }
  if (Array.isArray(plan.foldedMarkerSeqs)) {
    const planned = new Set(plan.foldedMarkerSeqs.filter(seq => Number.isSafeInteger(seq)))
    const actual = new Set(foldedActual.map(marker => marker.seq))
    let mismatch = planned.size !== actual.size
    if (!mismatch) {
      for (const seq of actual) {
        if (!planned.has(seq)) {
          mismatch = true
          break
        }
      }
    }
    if (mismatch) {
      fail(ARCHIVE_FAILURE.MARKER_FOLD, '计划声明的 foldedMarkerSeqs 与 surface 上的旧 marker 不一致')
    }
  }

  // 6b) 内置压缩锁：未闭合的 compaction/start 存在时不允许改 surface。
  const locks = openCompactionLocks(events)
  if (locks.length > 0) {
    fail(ARCHIVE_FAILURE.COMPACTION_LOCK, `会话存在未闭合的 compaction 事务（${locks.slice(0, 3).join(', ')}）`)
  }

  return {
    ok: failures.length === 0,
    failures,
    details: {
      fromIndex,
      toIndex,
      shadowedCount: shadowedSeqs.length,
      foldedMarkers: foldedActual.map(marker => marker.seq),
      requiredTurns,
      locks,
      surfaceNodeCount: surface.length
    }
  }
}
