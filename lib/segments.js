/**
 * context-manager — 会话 surface → 卡片模型（纯计算，不做任何写操作）。
 *
 * 设计口径（与 DSH 的 session surface 对齐）：
 * - 模型可见历史 = `session.surface.nodes` 顺序的 message-producing 事件。
 * - 丢弃一张卡片 = 官方 `compaction/prune` 影子价格事件 + 一个极小的
 *   `user/message` 占位替换（surfaceOp.replace），原始 append-origin 事件仍完整
 *   留在日志里（人类对话记录、导出、fork 都不受影响）。
 * - 占位替换带 `<context-pruned card="..." title="..." tokens="..."/>` 标记，
 *   因此「哪些卡片处于已丢弃状态」完全可以从会话日志重建（插件状态文件只是缓存）。
 *
 * 本模块只读 session，不调用 append；写事务在 lib/actions.js。
 * @module context-manager/segments
 */

import { deriveEventMessage, isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session'
import { codePointLength, truncateChars } from './util.js'

/** 已丢弃卡片的占位标记（模型可见，语义=“这段被用户精简了”）。 */
export const STUB_TAG = 'context-pruned'
/** 恢复片段的标记（v1 仅用于让轨迹/详情可辨识，模型可见）。 */
export const RESTORED_TAG = 'context-restored'
/** 卡片预览默认截断（字符数）。 */
export const DEFAULT_PREVIEW_CHARS = 480

const STUB_PATTERN = new RegExp(`<${STUB_TAG}\\s+([^>]*?)\\/?>`)
const RESTORED_PATTERN = new RegExp(`<${RESTORED_TAG}\\s+([^>]*?)\\/?>`)

/** 解析 XML 风格属性串（card / title / tokens），只认我们写的这三个键。 */
function parseAttributes(raw) {
  const attributes = {}
  const pattern = /([a-zA-Z][a-zA-Z0-9_-]*)="([^"]*)"/g
  let match
  while ((match = pattern.exec(raw)) !== null) attributes[match[1]] = match[2]
  return attributes
}

/** 取一条消息里全部 text block 拼成的纯文本（不含推理）。 */
function messageText(message) {
  if (message === null || message === undefined || !Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * 把一条消息压成“人类可读的一行/多行预览”（tool-call、图片、文件都有占位）。
 * @param {object|null} message - 派生消息。
 * @param {number} [maxChars] - 截断字符数。
 * @returns {string} 预览文本。
 */
export function messagePreview(message, maxChars = DEFAULT_PREVIEW_CHARS) {
  if (message === null || message === undefined || !Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (block === null || typeof block !== 'object') continue
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string' && block.text.length > 0) parts.push(block.text)
        break
      case 'reasoning':
        break
      case 'tool-call':
        parts.push(`[调用 ${block.name ?? 'tool'}]\n${typeof block.arguments === 'string' ? block.arguments : ''}`)
        break
      case 'tool-addition':
        parts.push(`[新增工具 ${block.toolName ?? ''}]`)
        break
      case 'tool-removal':
        parts.push(`[移除工具 ${block.toolName ?? ''}]`)
        break
      case 'image':
        parts.push('[图片]')
        break
      case 'file':
        parts.push(`[文件 ${block.attachment?.name ?? ''}]`)
        break
      default:
        parts.push(`[${String(block.type)}]`)
    }
  }
  return truncateChars(parts.join('\n').trim(), maxChars)
}

/** 汇总一条消息里出现的工具名（去重保序）。 */
export function messageToolNames(message) {
  const names = []
  if (message === null || message === undefined || !Array.isArray(message.content)) return names
  for (const block of message.content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'tool-call' && typeof block.name === 'string') names.push(block.name)
    else if ((block.type === 'tool-addition' || block.type === 'tool-removal') && typeof block.toolName === 'string') names.push(block.toolName)
  }
  return [...new Set(names)]
}

/** 一条消息是否含图片 / 文件。 */
export function messageMedia(message) {
  let hasImage = false
  let hasFile = false
  if (message === null || message === undefined || !Array.isArray(message.content)) return { hasImage, hasFile }
  for (const block of message.content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'image') hasImage = true
    else if (block.type === 'file') hasFile = true
  }
  return { hasImage, hasFile }
}

/**
 * 从事件里读出我们的占位/恢复标记；普通事件返回 null。
 *
 * 严格三重判定，避免把「正文里恰好引用了占位标签」的普通用户消息误判成占位：
 * 1) 必须是 user/message；2) 必须是 surface **替换**（surfaceOp=replace），
 *    真正的占位/恢复永远是被 append 成替换节点的；3) 第一个 text block 必须以
 *    标记开头（我们生成的内容就是单块、以标记开头）。
 */
function markerOf(event, pattern) {
  if (event === null || event === undefined || event.type !== 'user/message') return null
  if (!isReplacementSurfaceEvent(event)) return null
  const message = event.data
  const blocks = Array.isArray(message?.content) ? message.content : []
  const first = blocks[0]
  if (first === null || typeof first !== 'object' || first.type !== 'text' || typeof first.text !== 'string') return null
  if (!first.text.trimStart().startsWith(`<${pattern === STUB_PATTERN ? STUB_TAG : RESTORED_TAG}`)) return null
  const match = pattern.exec(first.text)
  if (match === null) return null
  return parseAttributes(match[1])
}

/**
 * 一条事件是否是 context-manager 的丢弃占位替换。
 * @param {object} event - 会话事件。
 * @returns {{cardId:string,title:string,tokens:number}|null} 标记信息。
 */
export function parseStubEvent(event) {
  const attributes = markerOf(event, STUB_PATTERN)
  if (attributes === null) return null
  const cardId = typeof attributes.card === 'string' ? attributes.card : ''
  if (cardId.length === 0) return null
  const tokens = Number(attributes.tokens)
  return {
    cardId,
    title: typeof attributes.title === 'string' ? attributes.title : '',
    tokens: Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0,
  }
}

/** 一条事件是否是 context-manager 的恢复片段（用于详情/轨迹辨识）。 */
export function parseRestoredEvent(event) {
  const attributes = markerOf(event, RESTORED_PATTERN)
  if (attributes === null) return null
  const cardId = typeof attributes.card === 'string' ? attributes.card : ''
  if (cardId.length === 0) return null
  return { cardId, title: typeof attributes.title === 'string' ? attributes.title : '' }
}

/**
 * 结构判定：一条替换事件是否是我们对“占位节点”做的恢复替换。
 * 不依赖恢复文本里是否带标记，因此单节点 user/developer 的“原样恢复”也能识别。
 * @param {object} session - 实时 Session。
 * @param {object} event - 候选事件。
 * @returns {{cardId:string,title:string}|null} 被恢复的卡片信息。
 */
export function restoreMarkerOf(session, event) {
  if (event === null || event === undefined) return null
  if (event.type !== 'user/message' && event.type !== 'developer/message') return null
  const op = event.surfaceOp
  if (op === null || typeof op !== 'object' || op.op !== 'replace') return null
  const sources = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []
  if (sources.length !== 1) return null
  const source = session.eventAt(sources[0])
  if (source === undefined || source === null) return null
  const stub = parseStubEvent(source)
  if (stub === null) return null
  return { cardId: stub.cardId, title: stub.title }
}

/**
 * 用日志顺序建立 seq → turn 索引（turn/start 之后的表面事件归该轮）。
 * @param {readonly object[]} events - 完整会话日志（snapshotEvents()）。
 * @returns {Map<number, number>} seq → turn（找不到时调用方回退 0）。
 */
export function buildTurnIndex(events) {
  const index = new Map()
  let turn = 0
  for (const event of events) {
    if (event !== null && typeof event === 'object' && event.type === 'turn/start') {
      const value = Number(event.data?.turn)
      if (Number.isFinite(value)) turn = Math.max(0, Math.trunc(value))
    }
    if (event !== null && typeof event === 'object' && Number.isSafeInteger(event.seq)) index.set(event.seq, turn)
  }
  return index
}

/** 把 `ctx.tokenMeter.measure().nodes` 转成 seq → 价格表（影子价格必须用同一口径）。 */
export function priceMapOf(measurement) {
  const map = new Map()
  if (measurement === null || measurement === undefined || !Array.isArray(measurement.nodes)) return map
  for (const node of measurement.nodes) {
    if (node === null || typeof node !== 'object') continue
    map.set(node.seq, Number.isFinite(node.heuristicTokens) ? node.heuristicTokens : 0)
  }
  return map
}

/** 一组 seq 的价格合计（缺价按 0）。 */
export function sumPrices(priceMap, seqs) {
  let total = 0
  for (const seq of seqs) total += priceMap.get(seq) ?? 0
  return total
}

/** 卡片 id 的前缀（用于从 id 判断类别）。 */
const CARD_ID_PREFIX = { user: 'u', assistant: 'a', developer: 'd', system: 's', context: 'x' }

/** 卡片 id：`<前缀>-<起始事件 seq>`，天然稳定且可从日志重建。 */
export function cardIdOf(kind, seq) {
  return `${CARD_ID_PREFIX[kind] ?? 'x'}-${seq}`
}

/** 构造一张普通（未丢弃）卡片。 */
function makeCard({ id, kind, role, seqs, events, messages, priceMap, turn, step, surfaceStart, surfaceEnd, droppable, previewChars }) {
  const texts = []
  const toolNames = []
  let hasImage = false
  let hasFile = false
  let chars = 0
  for (let i = 0; i < seqs.length; i += 1) {
    const message = messages[i]
    const preview = messagePreview(message, Number.MAX_SAFE_INTEGER)
    if (preview.length > 0) texts.push(preview)
    for (const name of messageToolNames(message)) if (!toolNames.includes(name)) toolNames.push(name)
    const media = messageMedia(message)
    hasImage = hasImage || media.hasImage
    hasFile = hasFile || media.hasFile
    chars += codePointLength(messageText(message))
  }
  const first = events[0]
  return {
    id,
    lineage: id,
    kind,
    role,
    turn: Number.isFinite(turn) ? turn : 0,
    step: Number.isFinite(step) ? step : null,
    startSeq: seqs[0],
    endSeq: seqs[seqs.length - 1],
    // 在 surface.nodes 里的位置区间（surface 顺序）；分组/丢弃范围一律按它计算，
    // 不能按 seq 数值排序（替换事件的 seq 在日志末尾，但 surface 位置可能在前面）。
    surfaceStart: Number.isFinite(surfaceStart) ? surfaceStart : null,
    surfaceEnd: Number.isFinite(surfaceEnd) ? surfaceEnd : null,
    seqs: [...seqs],
    tokens: sumPrices(priceMap, seqs),
    chars,
    toolNames,
    hasImage,
    hasFile,
    time: Number.isFinite(first.time) ? first.time : Date.now(),
    preview: truncateChars(texts.join('\n'), previewChars),
    // 是否是“本轮的最终答复”（纯文本 assistant 单元）：分组时单独成卡，方便用户保留/丢弃。
    isFinalAnswer: kind === 'assistant' && toolNames.length === 0 && !hasImage && !hasFile
      && texts.length > 0,
    droppable,
    dropped: false,
    restorable: false,
    stubSeq: null,
    originalSeqs: null,
    restoredFrom: null,
  }
}

/** 构造一张“已丢弃”卡片（占位替换在 surface 上，或已被后续压缩收走）。 */
function makeDroppedCard({ marker, stubEvent, session, turn, onSurface, previewChars, surfaceIndex }) {
  const originalSeqs = Array.isArray(stubEvent.sourceEventSeqs) ? stubEvent.sourceEventSeqs : []
  const previews = []
  let chars = 0
  for (const seq of originalSeqs) {
    const event = session.eventAt(seq)
    if (event === undefined || event === null) continue
    const message = deriveEventMessage(event)
    const preview = messagePreview(message, DEFAULT_PREVIEW_CHARS)
    if (preview.length > 0) previews.push(preview)
    chars += codePointLength(messageText(message))
  }
  return {
    id: marker.cardId,
    lineage: marker.cardId,
    kind: 'dropped',
    role: 'user',
    turn: Number.isFinite(turn) ? turn : 0,
    step: null,
    surfaceStart: Number.isFinite(surfaceIndex) ? surfaceIndex : null,
    surfaceEnd: Number.isFinite(surfaceIndex) ? surfaceIndex : null,
    startSeq: originalSeqs[0] ?? stubEvent.seq,
    endSeq: originalSeqs[originalSeqs.length - 1] ?? stubEvent.seq,
    seqs: [...originalSeqs],
    tokens: marker.tokens,
    chars,
    toolNames: [],
    hasImage: false,
    hasFile: false,
    time: Number.isFinite(stubEvent.time) ? stubEvent.time : Date.now(),
    preview: truncateChars(previews.join('\n'), previewChars),
    droppable: false,
    dropped: true,
    restorable: onSurface,
    stubSeq: stubEvent.seq,
    originalSeqs: [...originalSeqs],
    restoredFrom: null,
  }
}

/**
 * 读取当前 surface 并切分卡片。
 *
 * 切分规则（步骤级）：
 * - `system/message` → 固定区（不可丢）。
 * - `user/message` → 一张卡片（注入上下文同样是一张卡）。
 * - `assistant/message` → 一张卡片，并把紧随其后的连续 `tool/result` 并入同一张卡
 *   （工具调用与结果永远同生共死，保证 provider 侧 tool pairing 合法）。
 * - `developer/message` → 一张卡片（工具能力变更通知）。
 * - 落单的 `tool/result`（异常历史）→ 不可丢的上下文卡片。
 *
 * @param {object} session - 实时 Session 对象（只读使用）。
 * @param {{ priceMap: Map<number, number>, previewChars?: number }} options
 * @returns {{
 *   active: object[], dropped: object[], fixed: object[],
 *   all: object[], byId: Map<string, object>,
 *   nodes: readonly number[], turns: Map<number, number>
 * }}
 */
export function buildSurfaceModel(session, { priceMap, previewChars = DEFAULT_PREVIEW_CHARS }) {
  const events = session.snapshotEvents()
  const turns = buildTurnIndex(events)
  const nodes = [...session.surface.nodes]
  // 替换事件的 seq 在日志末尾，但 surface 位置在原处；它的 turn/step 必须从
  // 被它 shadow 的原始事件继承，否则恢复出来的片段会被误归到最后一轮、
  // 分组顺序也会错乱（用户丢弃→恢复→再丢会直接 500）。
  const turnCache = new Map()
  const turnOf = (event) => {
    if (event === undefined || event === null) return 0
    if (turnCache.has(event.seq)) return turnCache.get(event.seq)
    turnCache.set(event.seq, 0) // 防环占位
    let value = turns.get(event.seq) ?? 0
    const op = event.surfaceOp
    if (typeof op === 'object' && op !== null && op.op === 'replace') {
      let best = null
      for (const sourceSeq of Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []) {
        const source = session.eventAt(sourceSeq)
        if (source === undefined || source === null) continue
        const candidate = turnOf(source)
        if (best === null || candidate < best) best = candidate
      }
      if (best !== null) value = best
    }
    turnCache.set(event.seq, value)
    return value
  }
  const stepOf = (event) => {
    if (event === undefined || event === null) return null
    if (Number.isFinite(event.data?.step)) return Math.trunc(event.data.step)
    const op = event.surfaceOp
    if (typeof op === 'object' && op !== null && op.op === 'replace') {
      for (const sourceSeq of Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []) {
        const source = session.eventAt(sourceSeq)
        if (source !== undefined && source !== null && Number.isFinite(source.data?.step)) return Math.trunc(source.data.step)
      }
    }
    return null
  }
  const nodeSet = new Set(nodes)
  const active = []
  const dropped = []
  const fixed = []
  const allStubs = []
  let index = 0
  while (index < nodes.length) {
    const seq = nodes[index]
    const event = session.eventAt(seq)
    if (event === undefined || event === null) {
      index += 1
      continue
    }
    if (event.type === 'user/message') {
      const stub = parseStubEvent(event)
      if (stub !== null) {
        allStubs.push({ marker: stub, event })
        dropped.push(makeDroppedCard({
          marker: stub, stubEvent: event, session, turn: turnOf(event), onSurface: true, previewChars, surfaceIndex: index,
        }))
        index += 1
        continue
      }
      const message = session.deriveEventMessage(event)
      const card = makeCard({
        id: cardIdOf('user', seq),
        kind: 'user',
        role: 'user',
        seqs: [seq],
        events: [event],
        messages: [message],
        priceMap,
        turn: turnOf(event),
        step: stepOf(event),
        surfaceStart: index,
        surfaceEnd: index,
        droppable: true,
        previewChars,
      })
      const restored = restoreMarkerOf(session, event) ?? parseRestoredEvent(event)
      if (restored !== null) {
        card.restoredFrom = restored.cardId
        // 恢复片段的稳定血统 = 最初被丢弃卡片的 id（重丢时占位仍写这个 id），
        // 这样历史恢复片段不会因为 surface 节点换了新 seq 而丢失分组血统。
        card.lineage = restored.cardId
      }
      active.push(card)
      index += 1
      continue
    }
    if (event.type === 'assistant/message') {
      const seqs = [seq]
      const eventsOfCard = [event]
      const messages = [session.deriveEventMessage(event)]
      let next = index + 1
      while (next < nodes.length) {
        const nextEvent = session.eventAt(nodes[next])
        if (nextEvent === undefined || nextEvent === null || nextEvent.type !== 'tool/result') break
        seqs.push(nodes[next])
        eventsOfCard.push(nextEvent)
        messages.push(session.deriveEventMessage(nextEvent))
        next += 1
      }
      active.push(makeCard({
        id: cardIdOf('assistant', seq),
        kind: 'assistant',
        role: 'assistant',
        seqs,
        events: eventsOfCard,
        messages,
        priceMap,
        turn: turnOf(event),
        step: stepOf(event),
        surfaceStart: index,
        surfaceEnd: next - 1,
        droppable: true,
        previewChars,
      }))
      index = next
      continue
    }
    if (event.type === 'developer/message') {
      const card = makeCard({
        id: cardIdOf('developer', seq),
        kind: 'developer',
        role: 'developer',
        seqs: [seq],
        events: [event],
        messages: [session.deriveEventMessage(event)],
        priceMap,
        turn: turnOf(event),
        step: stepOf(event),
        surfaceStart: index,
        surfaceEnd: index,
        droppable: true,
        previewChars,
      })
      const restored = restoreMarkerOf(session, event) ?? parseRestoredEvent(event)
      if (restored !== null) {
        card.restoredFrom = restored.cardId
        card.lineage = restored.cardId
      }
      active.push(card)
      index += 1
      continue
    }
    if (event.type === 'system/message') {
      fixed.push(makeCard({
        id: cardIdOf('system', seq),
        kind: 'system',
        role: 'system',
        seqs: [seq],
        events: [event],
        messages: [session.deriveEventMessage(event)],
        priceMap,
        turn: turnOf(event),
        step: stepOf(event),
        surfaceStart: index,
        surfaceEnd: index,
        droppable: false,
        previewChars,
      }))
      index += 1
      continue
    }
    if (event.type === 'tool/result') {
      fixed.push(makeCard({
        id: cardIdOf('context', seq),
        kind: 'context',
        role: 'tool',
        seqs: [seq],
        events: [event],
        messages: [session.deriveEventMessage(event)],
        priceMap,
        turn: turnOf(event),
        step: stepOf(event),
        surfaceStart: index,
        surfaceEnd: index,
        droppable: false,
        previewChars,
      }))
      index += 1
      continue
    }
    index += 1
  }

  // 日志里存在、但已不在当前 surface 上的占位：可能被我们自己的恢复替换收走，
  // 也可能被内置自动压缩收走。前者不算“已丢弃”，后者展示为“已丢弃 · 无法恢复”。
  const restoredStubSeqs = new Set()
  for (const event of events) {
    const op = event.surfaceOp
    if (op === null || typeof op !== 'object' || op.op !== 'replace') continue
    const shadowed = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []
    let restoresStub = shadowed.length > 0
    for (const seq of shadowed) {
      const source = session.eventAt(seq)
      if (source === undefined || source === null || parseStubEvent(source) === null) { restoresStub = false; break }
    }
    if (restoresStub) for (const seq of shadowed) restoredStubSeqs.add(seq)
  }
  const latestStubByCard = new Map()
  for (const event of events) {
    const marker = parseStubEvent(event)
    if (marker === null) continue
    const previous = latestStubByCard.get(marker.cardId)
    if (previous === undefined || event.seq > previous.seq) latestStubByCard.set(marker.cardId, event)
  }
  for (const [cardId, stubEvent] of latestStubByCard) {
    if (nodeSet.has(stubEvent.seq)) continue // 已在上面按 surface 占位加入
    if (restoredStubSeqs.has(stubEvent.seq)) continue // 已被恢复
    if (dropped.some(card => card.id === cardId)) continue
    const marker = parseStubEvent(stubEvent)
    if (marker === null) continue
    dropped.push(makeDroppedCard({
      marker, stubEvent, session, turn: turnOf(stubEvent), onSurface: false, previewChars,
    }))
  }

  const byId = new Map()
  for (const card of [...fixed, ...active, ...dropped]) byId.set(card.id, card)
  return { active, dropped, fixed, all: [...fixed, ...active, ...dropped], byId, nodes, turns }
}

/**
 * 内容 block → 展示文本（不截断）。
 * @param {Array<object>} blocks - 消息内容块。
 * @returns {string[]} 文本片段。
 */
function renderBlocks(blocks) {
  const parts = []
  if (!Array.isArray(blocks)) return parts
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string' && block.text.length > 0) parts.push(block.text)
        break
      case 'reasoning':
        if (typeof block.text === 'string' && block.text.length > 0) parts.push(`[思考]\n${block.text}`)
        break
      case 'tool-call':
        parts.push(`[调用工具 ${block.name ?? ''}]\n${typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {})}`)
        break
      case 'tool-addition':
        parts.push(`[新增工具] ${block.toolName ?? ''}`)
        break
      case 'tool-removal':
        parts.push(`[移除工具] ${block.toolName ?? ''}`)
        break
      case 'image':
        parts.push('[图片]')
        break
      case 'file':
        parts.push(`[文件] ${block.attachment?.name ?? ''}`)
        break
      default:
        parts.push(`[${String(block.type)}]`)
    }
  }
  return parts
}

/**
 * 渲染一组事件为可读文本节点（供 context_recall / KG 抽取等内部逻辑使用）。
 * @param {object} session - 实时 Session。
 * @param {readonly number[]} seqs - 事件 seq。
 * @returns {Array<{seq:number,type:string,role:string,text:string}>} 文本节点。
 */
export function renderEvents(session, seqs) {
  const nodes = []
  for (const seq of seqs) {
    const event = session.eventAt(seq)
    if (event === undefined || event === null) continue
    const stub = parseStubEvent(event)
    if (stub !== null) {
      nodes.push({
        seq,
        type: 'stub',
        role: 'system',
        text: `⟪已精简卡片 ${stub.cardId}${stub.title.length > 0 ? ` · ${stub.title}` : ''}（原文仍保存在会话日志中，可恢复或由模型用 context_recall 取回）⟫`,
      })
      continue
    }
    const restored = parseRestoredEvent(event)
    if (restored !== null) {
      const message = session.deriveEventMessage(event)
      nodes.push({
        seq,
        type: 'restored',
        role: 'user',
        text: renderBlocks(message?.content).join('\n\n'),
      })
      continue
    }
    const message = session.deriveEventMessage(event)
    const role = message?.role ?? (event.type === 'tool/result' ? 'tool' : 'system')
    nodes.push({
      seq,
      type: String(event.type),
      role,
      text: renderBlocks(message?.content).join('\n\n'),
    })
  }
  return nodes
}

/**
 * 生成“丢弃”占位替换的 content（模型可见，必须极简）。
 * @param {{id:string,title:string,tokens:number}} card - 卡片。
 * @returns {Array<{type:'text',text:string}>} 内容块。
 */
export function buildStubContent(card) {
  const cardId = typeof card.lineage === 'string' && card.lineage.length > 0 ? card.lineage : card.id
  const tokens = Number.isFinite(card.tokens) && card.tokens > 0 ? Math.round(card.tokens) : 0
  const attributes = [`card="${cardId}"`]
  // 占位内容会跟着每一次请求重发：只有足够大的卡片才值得附带标题提示，
  // 小卡片保持极简（否则“精简一张 10 tokens 的小卡”反而会净增占用）。
  if (tokens >= 150) {
    const title = truncateChars(String(card.title ?? '').trim(), 24)
    if (title.length > 0) attributes.push(`title="${title.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}"`)
  }
  if (tokens > 0) attributes.push(`tokens="${tokens}"`)
  return [{ type: 'text', text: `<${STUB_TAG} ${attributes.join(' ')}/>` }]
}
