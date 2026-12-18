/**
 * context-manager — 业务事务层 v2：分组阶段卡、丢弃、固定重要信息、扫描、取回原文。
 *
 * 卡片 = 每轮 3~6 张“阶段卡”（由 lib/groups.js 确定性切分，AI 只补标题/分类/建议）。
 * 丢弃一张阶段卡 = 官方 surface 替换（`compaction/prune` 影子价格 + 一个极小的
 * `user/message` 占位替换覆盖该卡整段 surface 范围）：
 *   - 原始 append-origin 事件全部保留，人类对话记录不变；
 *   - 底部 contextPressure 投影立即下降；
 *   - 模型可用 context_recall 按分组 id 取回原文。
 *
 * 固定（重要信息）：被固定的分组不进入丢弃候选，状态里单独列出（pinned），
 * 始终保留在发给模型的上下文中。
 * @module context-manager/actions
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  buildStubContent,
  buildSurfaceModel,
  parseStubEvent,
  priceMapOf,
  renderEvents,
} from './segments.js'
import {
  DEFAULT_GROUP_CONFIG,
  groupAnchors,
  groupIdOf,
  groupStats,
  groupUnits,
  isGroupPinned,
  resolveGroupConfig,
  scanPreviewOfGroup,
} from './groups.js'
import { isTemporaryKind } from './memory-kinds.js'
import { AppError, codePointLength, errorText, truncateChars } from './util.js'

/** 插件默认配置（cordis.patch.yml 可覆盖；全部有安全默认值）。 */
export const DEFAULT_CONFIG = {
  /** 卡片预览字符数（状态接口 + 扫描 prompt 用）。 */
  previewChars: 480,
  /** 状态接口单次返回的最大卡片数（防超大会话把响应撑爆）。 */
  maxCards: 400,
  /** 状态接口单次返回的最大已丢弃卡片数。 */
  maxDropped: 200,
  /** 常驻（重要信息）卡片展示/自动固定上限，避免 AI 误判造成常驻区无限膨胀。 */
  maxPinned: 100,
  /** 自动分析启动阈值：会话累计消耗（input+cache+output）tokens。 */
  autoScanAfterTokens: 10_000_000,
  /** track() 时若存在未分析卡片，是否自动触发一次 AI 分析。 */
  autoScanOnOpen: true,
  /** 自动精简（用户零介入的设计核心）：AI 分析完成后，占用超过目标百分比就自动按重要度精简。 */
  autoPrune: true,
  /** 自动精简目标占用百分比（10~95）——对话活跃时的水位。 */
  autoPruneTargetPercent: 40,
  /** 空闲精简：最后一轮结束 N 毫秒后仍无新消息，就把占用压到空闲水位（0 表示关闭）。 */
  autoPruneIdleAfterMs: 300_000,
  /** 空闲水位（5~95）：用户长时间不对话时可以压得更低（用户不在，不会打扰）。 */
  autoPruneIdleTargetPercent: 25,
  /** AI 自动固定的“重要信息”上限（超过时按轮次/内容量挑选，避免常驻区膨胀）。 */
  autoPinMax: 5,
  /** turn/end 后延迟多久触发自动分析（合并连续事件）。 */
  autoScanDebounceMs: 2_500,
  /** context_recall 单卡返回字符上限。 */
  recallMaxCharsPerCard: 60_000,
  /** context_recall 单次调用返回字符上限。 */
  recallMaxCharsTotal: 200_000,
  /** context_recall 一次最多取回多少张卡片。 */
  recallMaxCards: 20,
  /** 扫描等待 agent 空闲的最长时间。 */
  scanIdleWaitMs: 300_000,
  /** 最近一轮（当前轮）的卡片默认保护，避免误删正在进行的需求/回复。 */
  protectLastTurn: true,
  /** 估算“占位替换”每条的成本（用于精简方案的预计节省/预计占用，不需要精确）。 */
  stubEstimateTokens: 24,
  /** 信息库（KG）长期记忆：是否启用事实抽取/工具（总开关）。 */
  kgEnabled: true,
  /** turn/end 后是否自动抽取事实（需会话已 track；失败不影响对话）。 */
  kgAutoExtract: true,
  /** 是否在每轮事实抽取完成后自动把"最近一轮之外"的旧轮次归档为图谱入口（用户目标：每轮结束上下文降到很低）。 */
  kgAutoArchive: true,
  /** 归档时保留最近多少个已完成轮次（1 = 只保留最近一轮 raw，其余进图谱）。 */
  kgKeepCompletedTurns: 1,
  /** 临时信息库条目超过多少轮未更新即兜底删除（AI 可更早判定移除）。 */
  kgTempKeepTurns: 8,
  /** 自动抽取防抖（合并连续事件）。 */
  kgExtractDebounceMs: 2_000,
  /** 小于该 token 数的轮次跳过抽取（仍然标记 skipped，便于未来重抽）。 */
  kgMinTurnTokens: 300,
  /** 单会话事实上限（淘汰低价值事实）。 */
  kgMaxFacts: 3_000,
  /** 交给 lib/extract.js 的抽取参数（单并发：与扫描共用同一会话模型网关）。 */
  kgExtract: {
    // 真实会话验证：4 轮/5000 字符的批会让输出 JSON 触达 maxTokens 被截断；
    // 改成更小的输入批次 + 更充足的输出预算，确保一次抽取能完整返回。
    batchSize: 4,
    maxTokens: 6_000,
    previewChars: 3_500,
    temperature: 0.1,
    timeoutMs: 90_000,
    maxConcurrentBatches: 1,
    retries: 2,
    retryDelayMs: 1_500,
  },
  /** 交给 lib/scan.js 的扫描参数（并发默认 1：opencode-go 同 session 头只允许单流）。 */
  scan: {
    batchSize: 12,
    // 分类输出是短 JSON；opencode-go 路由默认 reasoning=high，会吃掉输出预算导致截断，
    // 因此这里显式关掉 reasoning 并给足输出上限（见 README 配置说明）。
    maxTokens: 4096,
    previewChars: 700,
    temperature: 0.2,
    timeoutMs: 90_000,
    maxConcurrentBatches: 1,
    retries: 2,
    retryDelayMs: 1_500,
    maxCardsPerPass: 400,
    reasoningEffort: 'off',
  },
  /** 分组参数（每轮最多几张阶段卡）。 */
  group: { ...DEFAULT_GROUP_CONFIG },
}

/**
 * 合并用户配置与默认值（scan/group 浅合并，其余逐字段校验）。
 * @param {object} raw - cordis 行 config。
 * @returns {object} 解析后的配置。
 */
export function resolveConfig(raw) {
  const config = { ...DEFAULT_CONFIG, scan: { ...DEFAULT_CONFIG.scan }, group: { ...DEFAULT_CONFIG.group } }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return config
  for (const key of ['previewChars', 'maxCards', 'maxDropped', 'maxPinned', 'stubEstimateTokens', 'autoScanAfterTokens', 'autoScanDebounceMs', 'recallMaxCharsPerCard', 'recallMaxCharsTotal', 'recallMaxCards', 'scanIdleWaitMs', 'kgExtractDebounceMs', 'kgMaxFacts']) {
    const value = raw[key]
    if (Number.isFinite(value) && value > 0) config[key] = Math.trunc(value)
  }
  // 0 是合法值（关闭最小轮次 token 门槛），单独处理。
  if (Number.isFinite(raw.kgMinTurnTokens) && raw.kgMinTurnTokens >= 0) config.kgMinTurnTokens = Math.trunc(raw.kgMinTurnTokens)
  if (typeof raw.protectLastTurn === 'boolean') config.protectLastTurn = raw.protectLastTurn
  if (typeof raw.autoScanOnOpen === 'boolean') config.autoScanOnOpen = raw.autoScanOnOpen
  if (typeof raw.autoPrune === 'boolean') config.autoPrune = raw.autoPrune
  if (Number.isFinite(raw.autoPruneTargetPercent)) {
    config.autoPruneTargetPercent = Math.min(95, Math.max(10, Math.trunc(raw.autoPruneTargetPercent)))
  }
  if (Number.isFinite(raw.autoPruneIdleTargetPercent)) {
    config.autoPruneIdleTargetPercent = Math.min(95, Math.max(5, Math.trunc(raw.autoPruneIdleTargetPercent)))
  }
  if (Number.isFinite(raw.autoPruneIdleAfterMs) && raw.autoPruneIdleAfterMs >= 0) {
    config.autoPruneIdleAfterMs = Math.min(3_600_000, Math.trunc(raw.autoPruneIdleAfterMs))
  }
  if (typeof raw.autoPinMax === 'number' && Number.isFinite(raw.autoPinMax)) {
    config.autoPinMax = Math.min(50, Math.max(1, Math.trunc(raw.autoPinMax)))
  }
  for (const key of ['kgEnabled', 'kgAutoExtract', 'kgAutoArchive']) {
    if (typeof raw[key] === 'boolean') config[key] = raw[key]
  }
  if (typeof raw.kgKeepCompletedTurns === 'number' && Number.isFinite(raw.kgKeepCompletedTurns)) {
    config.kgKeepCompletedTurns = Math.min(5, Math.max(0, Math.trunc(raw.kgKeepCompletedTurns)))
  }
  if (typeof raw.kgTempKeepTurns === 'number' && Number.isFinite(raw.kgTempKeepTurns)) {
    config.kgTempKeepTurns = Math.min(50, Math.max(1, Math.trunc(raw.kgTempKeepTurns)))
  }
  if (raw.kgExtract !== null && typeof raw.kgExtract === 'object' && !Array.isArray(raw.kgExtract)) {
    config.kgExtract = { ...config.kgExtract, ...raw.kgExtract }
  }
  if (raw.scan !== null && typeof raw.scan === 'object' && !Array.isArray(raw.scan)) {
    config.scan = { ...config.scan, ...raw.scan }
  }
  if (raw.group !== null && typeof raw.group === 'object' && !Array.isArray(raw.group)) {
    config.group = resolveGroupConfig({ ...config.group, ...raw.group })
  }
  return config
}

/** 分组摘要（模型可见占位里只放极短提示）。 */
function summaryOfGroup(card) {
  const title = String(card.title ?? '').trim()
  return truncateChars(title.length > 0 ? `已精简：${title}` : '已精简的上下文片段', 120)
}

/** 延迟（受 signal 取消）。 */
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/**
 * 创建业务层。
 * @param {{
 *   ctx: import('@deepseek-ai/cordis').Context,
 *   store: import('./store.js').StateStore,
 *   scanner: { cardHash: Function, fallbackAnalysis: Function, scanCards: Function },
 *   config?: object,
 *   log?: { info?: Function, warn?: Function, error?: Function },
 * }} deps - 依赖。
 * @returns {object} 业务 API。
 */
export function createActions({ ctx, store, scanner, graph: graphModule, extractor: extractorModule, kgStore: kgStoreModule, archive: archiveModule, stateCard: stateCardModule, tempMemory: tempMemoryModule, kb: kbModule, config: rawConfig, log }) {
  const config = resolveConfig(rawConfig)
  const logger = log ?? {}
  /** sessionId -> 正在进行的扫描 */
  const scans = new Map()
  /** sessionId -> 自动分析防抖 timer */
  const timers = new Map()
  /** sessionId -> 空闲精简 timer（轮末后 N 分钟无新消息触发）。 */
  const idleTimers = new Map()
  /** sessionId -> 信息库事实抽取防抖 timer。 */
  const kgTimers = new Map()
  /** sessionId -> 正在进行的图谱抽取（含 AbortController）。 */
  const kgRuns = new Map()
  /** sessionId -> LLM 串行队列尾：扫描与图谱抽取共用同一会话模型网关，必须互斥。 */
  const llmQueues = new Map()
  /** sessionId -> 最近一次 status 结果（轮询很频繁，日志/状态没变就直接复用）。 */
  const statusCache = new Map()
  let disposed = false

  /** 取实时 Session；不存在则 409（只能操作当前进程里打开的会话）。 */
  function requireSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new AppError('BAD_SESSION', '缺少 sessionId', 400)
    }
    const session = ctx.sessions.get(sessionId)
    if (session === undefined) {
      throw new AppError('NO_SESSION', '该会话当前没有在本进程中运行；请先在侧栏打开它，再使用上下文管理', 409)
    }
    return session
  }

  /** 当前 surface 的逐节点价格表（token-meter 官方口径）。 */
  function priceMapOfSession(session) {
    return priceMapOf(ctx.tokenMeter.measure(session))
  }

  /** 读取 surface 单元模型 + 价格表。 */
  function readUnits(session) {
    const priceMap = priceMapOfSession(session)
    const model = buildSurfaceModel(session, { priceMap, previewChars: config.previewChars })
    return { model, priceMap }
  }

  /**
   * 活跃单元 → 阶段分组。
   *
   * 分组时把「非单元节点」当边界：相邻单元之间如果夹着非 system/message 的节点
   * （占位替身、落单工具结果等），就切开，避免一个分组覆盖到别的语义节点。
   * 夹着 system/message（in-history 路由每步追加的提示词版本）时允许合并：
   * 丢弃时把整段 surface 一起替换是合法的（内置压缩也这么做）。
   */
  function activeGroups(model, groupConfig) {
    const effectiveGroupConfig = groupConfig === undefined || groupConfig === null ? config.group : groupConfig
    const systemSeqs = new Set(model.fixed
      .filter(card => card.kind === 'system')
      .map(card => card.seqs[0]))
    const units = []
    let segment = 0
    for (let index = 0; index < model.active.length; index += 1) {
      const unit = model.active[index]
      if (index > 0) {
        const previous = model.active[index - 1]
        let joinable = Number.isFinite(previous.surfaceEnd) && Number.isFinite(unit.surfaceStart)
        if (joinable) {
          if (unit.surfaceStart <= previous.surfaceEnd) joinable = false
          else {
            for (let nodeIndex = previous.surfaceEnd + 1; nodeIndex < unit.surfaceStart; nodeIndex += 1) {
              if (!systemSeqs.has(model.nodes[nodeIndex])) { joinable = false; break }
            }
          }
        }
        if (!joinable) segment += 1
      }
      units.push({ ...unit, segment })
    }
    return groupUnits(units, effectiveGroupConfig)
  }

  /**
   * 分组对应的 surface 切片：从首单元 surfaceStart 到末单元 surfaceEnd。
   * 切片里可能包含夹在中间的 system/message（固定区节点）；丢弃时它们会一起被
   * 替换（和内置压缩一致），因此 token 价必须按整段切片计算。
   */
  function sliceOfGroup(model, priceMap, group) {
    const first = group.units[0]
    const last = group.units[group.units.length - 1]
    const startIdx = first.surfaceStart
    const endIdx = last.surfaceEnd
    if (Number.isFinite(startIdx) && Number.isFinite(endIdx) && startIdx <= endIdx) {
      const seqs = [...model.nodes.slice(startIdx, endIdx + 1)]
      let tokens = 0
      for (const seq of seqs) tokens += priceMap.get(seq) ?? 0
      return { seqs, tokens, startSeq: seqs[0], endSeq: seqs[seqs.length - 1], startIdx, endIdx }
    }
    // 兜底（无 surface 元信息的老单元）：按单元 seqs 拼接。
    const seqs = []
    for (const unit of group.units) for (const seq of unit.seqs) seqs.push(seq)
    let tokens = 0
    for (const seq of seqs) tokens += priceMap.get(seq) ?? 0
    return { seqs, tokens, startSeq: seqs[0], endSeq: seqs[seqs.length - 1], startIdx: null, endIdx: null }
  }

  /** 扫描输入（分组卡）：稳定、可哈希。 */
  /** 找出会话里“最早的一条用户请求”（用于识别项目的整体指示）。 */
  function firstUserUnitOf(model) {
    // 取 surface 顺序里最早的用户请求（model.active 本身就是 surface 顺序；
    // 历史恢复片段也在其真实位置上，比 lineage 编号更可靠）。
    for (let index = 0; index < model.active.length; index += 1) {
      const unit = model.active[index]
      if (unit.kind === 'user' && unit.role === 'user') return { unit, order: index }
    }
    return null
  }

  /**
   * 规则型重要度（不依赖 AI，确定性）：
   * - 会话里最早的用户请求（通常是“这个项目要做什么”的整体指示）→ important；
   * - 单条超过 200 字符的用户长需求/约束 → important；
   * - 其它包含用户真实请求的卡片：至少不允许 noisy（降级 keep）。
   * @param {object} group - 阶段分组。
   * @param {{ unit: object, order: number } | null} firstUser - 最早用户请求。
   * @returns {{ important: boolean, keep: boolean, firstUserRequest: boolean, hasUserRequest: boolean, reason: string | null }}
   */
  function ruleImportanceOf(group, firstUser) {
    const userUnits = group.units.filter(unit => unit.kind === 'user' && unit.role === 'user')
    if (userUnits.length === 0) {
      return { important: false, keep: false, firstUserRequest: false, hasUserRequest: false, reason: null }
    }
    const firstLineage = firstUser === null || firstUser === undefined ? null : (firstUser.unit.lineage ?? firstUser.unit.id)
    const firstUserRequest = firstLineage !== null && userUnits.some(unit => (unit.lineage ?? unit.id) === firstLineage)
    // 只有“会话里最早的用户请求”才由规则强制 important（通常就是项目整体指示），
    // 保证“重要”足够稀缺、区分度足够强；其它用户请求只保证不被建议丢弃（keep），
    // 是否重要交给 AI 按内容判断。
    if (firstUserRequest && firstUser.unit.chars >= 12) {
      return { important: true, keep: true, firstUserRequest: true, hasUserRequest: true, reason: '项目整体指示（会话里最早的用户请求）' }
    }
    return { important: false, keep: true, firstUserRequest, hasUserRequest: true, reason: null }
  }

  /** 重要度种类词表（与 scan.js 的 IMPORTANCE_KINDS 对齐）。 */
  const IMPORTANCE_KINDS = [
    'directive', 'constraint', 'architecture', 'decision', 'deliverable',
    'feedback', 'process', 'tool', 'noise',
  ]
  const IMPORTANCE_KIND_SET = new Set(IMPORTANCE_KINDS)
  /** 这些种类必须 important；process/tool/noise 明确不属于重要信息。 */
  const IMPORTANT_KINDS = new Set(['directive', 'constraint', 'architecture', 'decision', 'deliverable'])
  const KIND_REASON = {
    directive: '项目整体指示', constraint: '关键约束', architecture: '项目结构',
    decision: '关键决策', deliverable: '交付结论', feedback: '用户需求',
    process: '实现过程', tool: '工具过程', noise: '噪音',
  }

  /** 归一化 importanceKind（非法/缺失 → null）。 */
  function normalizeImportanceKind(value) {
    if (typeof value !== 'string') return null
    const kind = value.trim().toLowerCase()
    return IMPORTANCE_KIND_SET.has(kind) ? kind : null
  }

  /** 归一化 importanceReason（折叠空白 + 截断 80 字；空 → null）。 */
  function normalizeImportanceReason(value) {
    if (typeof value !== 'string') return null
    const text = value.replace(/\s+/gu, ' ').trim()
    if (text === '') return null
    return truncateChars(text, 80)
  }

  /** 读取人工重要度纠正（按分组血统；优先于 AI/规则）。 */
  function importanceOverrideOf(state, lineage) {
    const map = state === null || state === undefined ? null : state.importanceOverrides
    if (map === null || map === undefined || typeof map !== 'object') return null
    const entry = map[String(lineage)]
    if (entry === null || entry === undefined) return null
    if (entry.value !== 'important' && entry.value !== 'not-important') return null
    return entry
  }

  function groupScanSource(group, slice, rule) {
    const stats = groupStats(group, config.group)
    return {
      id: groupIdOf(group),
      kind: 'group',
      role: 'mixed',
      turn: group.turn,
      tokens: slice.tokens,
      unitCount: stats.unitCount,
      toolNames: stats.toolNames,
      preview: scanPreviewOfGroup(group, config.scan.previewChars ?? 700),
      // 规则提示：包含最早用户请求的卡必须 important；包含用户请求的卡不允许 noisy。
      firstUserRequest: rule.firstUserRequest === true,
      hasUserRequest: rule.hasUserRequest === true,
    }
  }

  /** 给分组卡叠加 AI 分析 + 固定状态 + 展示字段。 */
  function enrichGroup(group, state, slice, protectInfo, firstUser) {
    const stats = groupStats(group, config.group)
    const id = groupIdOf(group)
    const rule = ruleImportanceOf(group, firstUser === undefined ? null : firstUser)
    const scanSource = groupScanSource(group, slice, rule)
    const hash = scanner.cardHash(scanSource)
    const entry = state.analysis[id]
    const analyzed = entry !== undefined && entry !== null && entry.hash === hash
    const analysis = analyzed ? entry : scanner.fallbackAnalysis(scanSource)
    const manualSet = new Set(Array.isArray(state.pins) ? state.pins : [])
    const autoSet = new Set(Array.isArray(state.autoPins) ? state.autoPins : [])
    const pinSet = new Set([...manualSet, ...autoSet])
    const pinned = isGroupPinned(group, pinSet)
    const pinnedByManual = pinned && isGroupPinned(group, manualSet)
    const pinnedByAuto = pinned && !pinnedByManual && isGroupPinned(group, autoSet)
    let importance = analysis.importance === 'important' || analysis.importance === 'noisy'
      ? analysis.importance
      : (analysis.importance === 'keep' ? 'keep' : null)
    let importanceSource = analysis.source === 'ai' ? 'ai' : 'fallback'
    let ruleReason = null
    let importanceKind = normalizeImportanceKind(analysis.importanceKind)
    let importanceReason = normalizeImportanceReason(analysis.importanceReason)
    // 规则型重要度优先于 AI：会话最早用户请求（项目整体指示）必须 important。
    if (rule.important === true) {
      importance = 'important'
      importanceSource = 'rule'
      ruleReason = rule.reason
      if (importanceKind === null || !IMPORTANT_KINDS.has(importanceKind)) {
        importanceKind = 'directive'
        importanceReason = rule.reason
      }
      if (importanceReason === null) importanceReason = rule.reason
    } else if (rule.keep === true && importance === 'noisy') {
      // 包含真实用户请求的卡片不允许被建议丢弃（AI 误判时降级为 keep）。
      importance = 'keep'
      importanceSource = 'rule'
      ruleReason = '包含用户请求（不允许建议丢弃）'
    } else if (rule.keep === true && rule.firstUserRequest !== true && importance === 'keep' && analysis.source === 'ai') {
      // AI 判 keep 的用户请求卡：展示层也标记为“用户请求”来源，便于区分。
      importanceSource = 'rule'
      ruleReason = '包含用户请求（不允许建议丢弃）'
    }
    // 人工纠正优先级最高：用户说了算，重扫/规则/AI 都不能覆盖。
    const override = importanceOverrideOf(state, id)
    if (override !== null) {
      importance = override.value === 'important' ? 'important' : 'noisy'
      importanceSource = 'manual'
      ruleReason = override.value === 'important' ? '手动标记为重要' : '手动标记为不重要'
      // 人工标记是最高优先级：理由始终用“手动标记…”，不让 AI/规则的旧理由滞后。
      importanceReason = ruleReason
      // 同步种类，保证 wire 自洽（manual important → 重要类；manual 不重要 → 非重要类）。
      if (importance === 'important' && (importanceKind === null || !IMPORTANT_KINDS.has(importanceKind))) {
        importanceKind = 'directive'
      } else if (importance !== 'important' && importanceKind !== null
        && (IMPORTANT_KINDS.has(importanceKind) || importanceKind === 'feedback')) {
        importanceKind = 'process'
      }
    }
    // 当前轮保护卡永远不应被建议丢弃（手动标记不重要是用户明确意图，不覆盖）。
    const isCurrentTurn = protectInfo !== undefined && protectInfo !== null && protectInfo.turn === (Number.isFinite(group.turn) ? group.turn : 0)
    if (isCurrentTurn && importance === 'noisy' && importanceSource !== 'manual') importance = 'keep'
    // 最终一致性归一化（在所有覆盖之后）：wire 上「重要种类 ↔ importance」必须自洽。
    // 人工覆盖优先：manual 重要但内容种类不属于重要类 → 记为 directive；manual 不重要但
    // 种类属于重要类 → 记为 process。非 manual 则按种类纠正 importance。
    if (importanceKind !== null) {
      if (importanceSource === 'manual') {
        if (importance === 'important' && !IMPORTANT_KINDS.has(importanceKind)) importanceKind = 'directive'
        if (importance !== 'important' && IMPORTANT_KINDS.has(importanceKind)) importanceKind = 'process'
      } else if (IMPORTANT_KINDS.has(importanceKind)) {
        importance = 'important'
      } else if (importanceKind === 'feedback') {
        if (importance === 'noisy') importance = 'keep'
      } else if (importance === 'important') {
        importance = 'keep'
      }
    } else if (importanceSource === 'manual' && importance === 'important') {
      importanceKind = 'directive'
    }
    if (importanceReason === null && importanceKind !== null) importanceReason = KIND_REASON[importanceKind] ?? null
    return {
      id,
      lineage: id,
      kind: 'group',
      role: 'mixed',
      turn: Number.isFinite(group.turn) ? group.turn : 0,
      step: null,
      title: String(analysis.title ?? ''),
      summary: String(analysis.summary ?? ''),
      category: String(analysis.category ?? 'other'),
      importance,
      importanceSource,
      ruleReason,
      importanceKind,
      importanceReason,
      manual: override !== null,
      firstUserRequest: rule.firstUserRequest === true,
      hasUserRequest: rule.hasUserRequest === true,
      analyzed,
      analysisSource: analysis.source === 'ai' ? 'ai' : 'fallback',
      tokens: slice.tokens,
      keptTokens: slice.tokens,
      droppedTokens: 0,
      unitCount: stats.unitCount,
      keptUnitCount: stats.unitCount,
      droppedUnitCount: 0,
      startSeq: slice.startSeq,
      endSeq: slice.endSeq,
      seqs: slice.seqs,
      time: stats.time,
      toolNames: stats.toolNames,
      hasImage: stats.hasImage,
      hasFile: stats.hasFile,
      droppable: !pinned,
      dropped: false,
      restorable: false,
      pinned,
      pinSource: pinnedByManual ? 'manual' : (pinnedByAuto ? 'auto' : null),
      // 当前轮保护：最近一轮的卡片默认不可丢，避免用户误删正在进行的需求/回复。
      protected: protectInfo !== undefined && protectInfo !== null && protectInfo.turn === (Number.isFinite(group.turn) ? group.turn : 0),
      protectedReason: protectInfo !== undefined && protectInfo !== null && protectInfo.turn === (Number.isFinite(group.turn) ? group.turn : 0)
        ? '当前轮保护（避免误删正在进行的需求/回复）'
        : null,
      preview: stats.preview,
      // 扫描用预览（多段采样）与展示预览不同；内部用于 hash 一致，wire 前会剥掉。
      scanPreview: scanSource.preview,
      units: group.units.map(unit => ({
        id: unit.id,
        lineage: unit.lineage ?? unit.id,
        kind: unit.kind,
        role: unit.role,
        tokens: unit.tokens,
        title: truncateChars(String(unit.preview ?? '').split('\n')[0] ?? '', 28),
      })),
      hash,
    }
  }

  /** 一次性算出当前全部阶段卡（带 surface 切片、wire 卡、当前轮保护信息）。 */
  /** 生效的“当前轮保护”开关：会话级覆盖优先，其次插件配置。 */
  function protectLastTurnOf(state) {
    if (state !== null && state !== undefined && typeof state.protectLastTurnOverride === 'boolean') {
      return state.protectLastTurnOverride
    }
    return config.protectLastTurn === true
  }

  /** 会话级设置覆盖的合法范围。 */
  const SETTING_RANGES = {
    autoScanAfterTokens: [1_000, 1_000_000_000],
    maxGroupsPerTurn: [3, 12],
    maxPinned: [1, 500],
    autoPinMax: [1, 50],
  }

  /** 生效设置：会话级覆盖优先，其次插件配置。 */
  function effectiveSettings(state) {
    const overrides = state !== null && state !== undefined
      && state.settingsOverrides !== null && typeof state.settingsOverrides === 'object'
      ? state.settingsOverrides
      : {}
    const pick = (key, fallback) => {
      const value = overrides[key]
      if (!Number.isFinite(value)) return fallback
      const [min, max] = SETTING_RANGES[key]
      return Math.min(max, Math.max(min, Math.trunc(value)))
    }
    return {
      protectLastTurn: protectLastTurnOf(state) === true,
      autoScan: state === null || state === undefined || state.autoScan !== false,
      autoScanAfterTokens: pick('autoScanAfterTokens', config.autoScanAfterTokens),
      maxGroupsPerTurn: pick('maxGroupsPerTurn', config.group.maxGroupsPerTurn),
      maxPinned: pick('maxPinned', config.maxPinned),
      autoPinMax: pick('autoPinMax', config.autoPinMax),
    }
  }

  function groupCardsOf(model, priceMap, state) {
    const settings = effectiveSettings(state)
    const groups = activeGroups(model, { ...config.group, maxGroupsPerTurn: settings.maxGroupsPerTurn })
    const firstUser = firstUserUnitOf(model)
    let maxTurn = 0
    for (const group of groups) {
      if (Number.isFinite(group.turn) && group.turn > maxTurn) maxTurn = group.turn
    }
    const protectInfo = protectLastTurnOf(state) === true ? { turn: maxTurn } : null
    const cards = groups.map(group => {
      const slice = sliceOfGroup(model, priceMap, group)
      const card = enrichGroup(group, state, slice, protectInfo, firstUser)
      if (card.protected === true) {
        card.droppable = false
      }
      return { group, slice, card }
    })
    return { cards, maxTurn }
  }

  /** 卡片的内部字段（不进入对外 JSON）。 */
  const WIRE_INTERNAL_FIELDS = ['hash', 'scanPreview', 'droppedStubTokens', 'stubTokens', 'surfaceStart', 'surfaceEnd']

  /** 把卡片整理成对外 JSON（去掉内部字段）。 */
  function toWireCard(card) {
    const wire = { ...card }
    for (const field of WIRE_INTERNAL_FIELDS) delete wire[field]
    return wire
  }

  /** 读取投影（contextPressure / contextBreakdown / tokenUsage）。 */
  function projectionValues(session) {
    try {
      return ctx.sessionProjections.snapshot(session).values ?? {}
    } catch {
      return {}
    }
  }

  /** 占用数据（与底部占用环同一口径；投影缺失时退回 measure）。 */
  function occupancyOf(session) {
    const values = projectionValues(session)
    const pressure = values.contextPressure
    const fromProjection = pressure !== undefined && pressure !== null && pressure.projectedTokens !== undefined
    let usedTokens
    let contextWindow
    if (fromProjection) {
      usedTokens = pressure.projectedTokens
      contextWindow = pressure.contextWindow
    } else {
      contextWindow = session.requestContext()?.contextWindow
      try {
        usedTokens = ctx.tokenMeter.measure(session).totalTokens
      } catch {
        usedTokens = undefined
      }
    }
    if (!Number.isFinite(usedTokens) || !Number.isFinite(contextWindow) || contextWindow <= 0) return null
    return {
      percent: Math.min(100, Math.round((usedTokens / contextWindow) * 100)),
      usedTokens: Math.round(usedTokens),
      contextWindow: Math.round(contextWindow),
    }
  }

  /** 上下文构成（系统/工具/消息）。 */
  function breakdownOf(session) {
    const breakdown = projectionValues(session).contextBreakdown
    if (breakdown === undefined || breakdown === null) return null
    return {
      systemTokens: Number.isFinite(breakdown.systemTokens) ? Math.round(breakdown.systemTokens) : 0,
      toolsTokens: Number.isFinite(breakdown.toolsTokens) ? Math.round(breakdown.toolsTokens) : 0,
      messageTokens: Number.isFinite(breakdown.messageTokens) ? Math.round(breakdown.messageTokens) : 0,
    }
  }

  /** 会话累计 token 消耗（input + cacheRead + cacheWrite + output）。 */
  function cumulativeTokensOf(session) {
    const usage = projectionValues(session).tokenUsage
    if (usage !== undefined && usage !== null) {
      const total = (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0)
        + (usage.cacheWriteTokens ?? 0) + (usage.outputTokens ?? 0)
      if (Number.isFinite(total)) return Math.round(total)
    }
    let total = 0
    try {
      for (const event of session.snapshotEvents()) {
        if (event.type !== 'assistant/message') continue
        const value = event.data?.usage
        if (value === undefined || value === null) continue
        total += (value.inputTokens ?? 0) + (value.cacheReadTokens ?? 0)
          + (value.cacheWriteTokens ?? 0) + (value.outputTokens ?? 0)
      }
    } catch {
      /* 读日志失败按 0 */
    }
    return Math.round(total)
  }

  /** 会话标题。 */
  function titleOf(session) {
    try {
      const events = session.snapshotEvents()
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (event.type !== 'session/title') continue
        const title = event.data?.title
        if (typeof title === 'string' && title.length > 0) return title
      }
    } catch {
      /* 标题只是展示信息 */
    }
    return null
  }

  /** 日志里所有仍在 surface 上的占位（状态文件缺失时重建已丢弃状态）。 */
  function logStubs(session) {
    const nodes = new Set(session.surface.nodes)
    const restoredSeqs = new Set()
    const events = session.snapshotEvents()
    for (const event of events) {
      const op = event.surfaceOp
      if (op === null || typeof op !== 'object' || op.op !== 'replace') continue
      const shadowed = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []
      let restoresStub = shadowed.length > 0
      for (const seq of shadowed) {
        const source = session.eventAt(seq)
        if (source === undefined || source === null || parseStubEvent(source) === null) {
          restoresStub = false
          break
        }
      }
      if (restoresStub) for (const seq of shadowed) restoredSeqs.add(seq)
    }
    const stubs = []
    for (const event of events) {
      const marker = parseStubEvent(event)
      if (marker === null) continue
      if (restoredSeqs.has(event.seq)) continue
      stubs.push({
        marker,
        seq: event.seq,
        onSurface: nodes.has(event.seq),
        time: Number.isFinite(event.time) ? event.time : Date.now(),
        sourceEventSeqs: Array.isArray(event.sourceEventSeqs) ? [...event.sourceEventSeqs] : [],
      })
    }
    const latest = new Map()
    for (const stub of stubs) {
      const previous = latest.get(stub.marker.cardId)
      if (previous === undefined || stub.seq > previous.seq) latest.set(stub.marker.cardId, stub)
    }
    return [...latest.values()]
  }

  /** 一个已丢弃分组的展示卡（状态查询与 context_recall 共用）。 */
  function droppedCardOf(record, stubs) {
    const stub = stubs.get(record.groupId)
    const restorable = stub !== undefined && stub.onSurface === true
    const units = Array.isArray(record.units) ? record.units : []
    return {
      id: record.groupId,
      lineage: record.groupId,
      kind: 'group',
      role: 'mixed',
      turn: Number.isFinite(record.turn) ? record.turn : 0,
      step: null,
      title: String(record.title ?? '已精简的上下文片段'),
      summary: String(record.summary ?? ''),
      category: String(record.category ?? 'other'),
      importance: record.importance ?? null,
      importanceKind: record.importanceKind ?? null,
      importanceReason: record.importanceReason ?? null,
      importanceSource: record.importanceSource ?? null,
      manual: record.manual === true,
      ruleReason: record.ruleReason ?? null,
      firstUserRequest: record.firstUserRequest === true,
      hasUserRequest: record.hasUserRequest === true,
      analyzed: record.analyzed === true,
      analysisSource: record.analysisSource ?? 'fallback',
      tokens: Number.isFinite(record.tokens) ? record.tokens : 0,
      keptTokens: 0,
      droppedTokens: Number.isFinite(record.tokens) ? record.tokens : 0,
      unitCount: Number.isFinite(record.unitCount) ? record.unitCount : units.length,
      keptUnitCount: 0,
      droppedUnitCount: Number.isFinite(record.unitCount) ? record.unitCount : units.length,
      startSeq: Number.isFinite(record.startSeq) ? record.startSeq : (units[0]?.startSeq ?? 0),
      endSeq: Number.isFinite(record.endSeq) ? record.endSeq : (units[units.length - 1]?.endSeq ?? 0),
      seqs: Array.isArray(record.seqs) ? record.seqs : [],
      time: Number.isFinite(record.droppedAt) ? record.droppedAt : Date.now(),
      toolNames: Array.isArray(record.toolNames) ? record.toolNames : [],
      hasImage: record.hasImage === true,
      hasFile: record.hasFile === true,
      droppable: false,
      dropped: true,
      restorable,
      pinned: false,
      pinSource: null,
      protected: false,
      protectedReason: null,
      preview: String(record.preview ?? ''),
      units,
      droppedAt: Number.isFinite(record.droppedAt) ? record.droppedAt : null,
      stubSeq: record.stubSeq ?? (stub === undefined ? null : stub.seq),
    }
  }

  /** 组装当前会话的“已丢弃分组表”：状态文件为准，缺失时从日志重建。 */
  function droppedRecordsOf(session, state) {
    const records = new Map()
    const stubs = new Map()
    for (const stub of logStubs(session)) stubs.set(stub.marker.cardId, stub)
    if (state.dropped !== null && typeof state.dropped === 'object') {
      for (const [groupId, record] of Object.entries(state.dropped)) {
        if (record === null || typeof record !== 'object') continue
        records.set(groupId, { ...record, groupId })
      }
    }
    for (const [groupId, stub] of stubs) {
      if (records.has(groupId)) continue
      records.set(groupId, {
        groupId,
        turn: 0,
        title: stub.marker.title.length > 0 ? stub.marker.title : '已精简的上下文片段',
        summary: '',
        category: 'other',
        importance: null,
        analyzed: false,
        analysisSource: 'fallback',
        tokens: stub.marker.tokens,
        unitCount: 0,
        units: [],
        seqs: stub.sourceEventSeqs,
        startSeq: stub.sourceEventSeqs[0] ?? stub.seq,
        endSeq: stub.sourceEventSeqs[stub.sourceEventSeqs.length - 1] ?? stub.seq,
        preview: '',
        toolNames: [],
        stubSeq: stub.seq,
        droppedAt: stub.time,
      })
    }
    return { records, stubs }
  }

  /** 扫描信息。 */
  function scanInfoOf(sessionId, state, pendingCards) {
    const running = scans.get(sessionId)
    return {
      scanning: running !== undefined,
      progressDone: running?.done ?? 0,
      progressTotal: running?.total ?? 0,
      waitingForIdle: running?.waitingForIdle === true,
      lastAt: state.scan.lastAt ?? null,
      model: state.scan.model ?? null,
      analyzedCards: Object.keys(state.analysis).length,
      pendingCards,
      lastError: running?.lastError ?? state.scan.lastError ?? null,
    }
  }

  /** 自动分析状态。 */
  function autoScanInfo(state, session) {
    const settings = effectiveSettings(state)
    const cumulativeTokens = cumulativeTokensOf(session)
    const enabled = settings.autoScan
    const active = state.tracked === true && enabled && cumulativeTokens > settings.autoScanAfterTokens
    return {
      tracked: state.tracked === true,
      enabled,
      active,
      cumulativeTokens,
      thresholdTokens: settings.autoScanAfterTokens,
    }
  }

  /**
   * 自动精简的对外状态：只需要「是否在自动管理 + 上次省了多少」。
   * @param {object} state - 会话状态。
   * @returns {object} 自动精简状态。
   */
  function autoPruneInfo(state) {
    const last = state.autoPrune !== null && state.autoPrune !== undefined
      && typeof state.autoPrune === 'object' && !Array.isArray(state.autoPrune)
      ? state.autoPrune
      : null
    return {
      enabled: config.autoPrune === true,
      targetPercent: config.autoPruneTargetPercent,
      lastAt: last === null || !Number.isFinite(last.lastAt) ? null : last.lastAt,
      savedTokens: last === null || !Number.isFinite(last.savedTokens) ? 0 : last.savedTokens,
      cards: last === null || !Number.isFinite(last.cards) ? 0 : last.cards,
      beforePercent: last === null || !Number.isFinite(last.beforePercent) ? null : last.beforePercent,
      afterPercent: last === null || !Number.isFinite(last.afterPercent) ? null : last.afterPercent,
      error: last === null || typeof last.error !== 'string' || last.error === '' ? null : last.error,
      /** 上一次评估是否因「用户正在生成」而延后到下一轮。 */
      deferred: last !== null && last.deferred === true,
      /** 上一次评估是否来自「空闲精简」（用户停 N 分钟后压到更低水位）。 */
      idle: last !== null && last.idle === true,
      /** 空闲水位与触发间隔（给状态观测用）。 */
      idleTargetPercent: config.autoPruneIdleTargetPercent,
      idleAfterMs: config.autoPruneIdleAfterMs,
    }
  }

  /** 精简收益统计（占位节点价格由调用方从价格表补齐）。 */
  function savingsOf(droppedCards, priceMap) {
    let droppedTokens = 0
    let stubTokens = 0
    let restorableSavedTokens = 0
    let archivedSavedTokens = 0
    for (const card of droppedCards) {
      droppedTokens += card.tokens
      const stubPrice = card.stubSeq !== null && priceMap.has(card.stubSeq) ? (priceMap.get(card.stubSeq) ?? 0) : 0
      if (card.restorable === true) {
        stubTokens += stubPrice
        restorableSavedTokens += card.tokens - stubPrice
      } else {
        archivedSavedTokens += card.tokens
      }
    }
    return {
      droppedCards: droppedCards.length,
      droppedTokens: Math.round(droppedTokens),
      stubTokens: Math.round(stubTokens),
      savedTokens: Math.round(droppedTokens - stubTokens),
      restorableSavedTokens: Math.round(restorableSavedTokens),
      archivedSavedTokens: Math.round(archivedSavedTokens),
    }
  }

  /** 完整状态快照（后台自动化排障与测试观测用；插件已无界面）。 */
  function status(sessionId) {
    const session = requireSession(sessionId)
    const { state } = store.read(sessionId)
    const settings = effectiveSettings(state)
    // 轮询优化：日志/投影/插件状态都没变时直接返回上一次结果（不重新遍历 surface）。
    // 注意扫描进行中的动态字段（scanning/waitingForIdle/progress）不落日志也不落状态文件，
    // 必须把运行中扫描的摘要拼进 key，否则调用方在整个扫描期间都看不到“正在分析”。
    const runningScan = scans.get(sessionId)
    const scanKey = runningScan === undefined
      ? 'idle'
      : `${runningScan.done}/${runningScan.total}/${runningScan.waitingForIdle === true ? 1 : 0}`
    // revision 是 StateStore 每次 save 单调 +1 的持久化计数（同一毫秒内连续 save 也不会撞 key）。
    // 信息库抽取进行中不写状态文件（revision 不变），必须把运行态并入缓存键，
    // 否则 status.kg.extracting 会一直命中抽取开始前的旧值（同 v8 scanKey 修复）。
    const kgKey = kgRuns.has(sessionId) ? 'kg-run' : 'kg-idle'
    const cacheKey = `${session.seq}:${session.surface.contentGeneration}:${state.revision ?? 0}:${scanKey}:${kgKey}`
    const cached = statusCache.get(sessionId)
    if (cached !== undefined && cached.key === cacheKey) return cached.value
    const { model, priceMap } = readUnits(session)
    const grouped = groupCardsOf(model, priceMap, state)
    const allCards = grouped.cards.map(item => item.card)
    const maxTurn = grouped.maxTurn
    const pinned = allCards.filter(card => card.pinned === true)
    const cards = allCards.filter(card => card.pinned !== true)
    const { records, stubs } = droppedRecordsOf(session, state)
    const dropped = [...records.values()].map(record => droppedCardOf(record, stubs))
      .sort((left, right) => left.time - right.time)
    const pendingCards = [...allCards, ...dropped].filter(card => card.analyzed !== true).length
    const header = session.requestHeader()
    const tools = Array.isArray(header?.tools) ? header.tools : []
    const activeLimit = cards.slice(0, config.maxCards)
    const droppedLimit = dropped.slice(0, config.maxDropped)
    const pinnedLimit = pinned.slice(0, settings.maxPinned)
    const turns = new Set(allCards.map(card => card.turn))
    const breakdown = breakdownOf(session)
    const occupancy = occupancyOf(session)
    const result = {
      ok: true,
      session: { id: sessionId, title: titleOf(session) },
      occupancy,
      fixed: {
        toolsCount: tools.length,
        toolsTokens: breakdown?.toolsTokens ?? 0,
        systemCards: model.fixed.map(card => ({
          id: card.id,
          lineage: card.lineage ?? card.id,
          kind: card.kind,
          role: card.role,
          turn: card.turn ?? 0,
          step: card.step ?? null,
          title: truncateChars(String(card.preview ?? '').split('\n')[0] ?? '', 24),
          summary: '',
          category: 'other',
          importance: null,
          analyzed: false,
          analysisSource: 'fallback',
          tokens: card.tokens,
          keptTokens: card.tokens,
          droppedTokens: 0,
          unitCount: 1,
          keptUnitCount: 1,
          droppedUnitCount: 0,
          startSeq: card.startSeq,
          endSeq: card.endSeq,
          seqs: card.seqs,
          time: card.time,
          toolNames: [],
          hasImage: false,
          hasFile: false,
          droppable: false,
          dropped: false,
          restorable: false,
          pinned: false,
          pinSource: null,
          protected: false,
          protectedReason: null,
          preview: card.preview,
          units: [],
        })).slice(0, 20),
        systemCardsTotal: model.fixed.length,
      },
      cards: activeLimit.map(toWireCard),
      pinned: pinnedLimit.map(toWireCard),
      dropped: droppedLimit.map(toWireCard),
      counts: {
        units: model.active.length,
        groups: allCards.length,
        pinned: pinned.length,
        dropped: dropped.length,
        turns: turns.size,
      },
      scan: scanInfoOf(sessionId, state, pendingCards),
      autoScan: autoScanInfo(state, session),
      autoPrune: autoPruneInfo(state),
      savings: savingsOf(dropped, priceMap),
      settings: {
        protectLastTurn: settings.protectLastTurn,
        autoScanEnabled: settings.autoScan,
        stubEstimateTokens: config.stubEstimateTokens,
        maxPinned: settings.maxPinned,
        maxGroupsPerTurn: settings.maxGroupsPerTurn,
        autoScanAfterTokens: settings.autoScanAfterTokens,
        autoScanOnOpen: config.autoScanOnOpen === true,
        autoPinMax: settings.autoPinMax,
        defaults: {
          protectLastTurn: config.protectLastTurn === true,
          autoScanAfterTokens: config.autoScanAfterTokens,
          maxGroupsPerTurn: config.group.maxGroupsPerTurn,
          maxPinned: config.maxPinned,
          autoPinMax: config.autoPinMax,
        },
      },
      maxTurn,
      limits: {
        maxCards: config.maxCards,
        maxDropped: config.maxDropped,
        maxPinned: settings.maxPinned,
        truncated: cards.length > activeLimit.length
          || dropped.length > droppedLimit.length
          || pinned.length > pinnedLimit.length,
        pinnedTruncated: pinned.length > pinnedLimit.length,
      },
    }
    statusCache.set(sessionId, { key: cacheKey, value: result })
    return result
  }

  /**
   * 计算“精简到目标占用”的方案：按卡片 token 从大到小挑可丢卡（排除常驻/当前轮保护），
   * 直到预计占用 ≤ targetPercent。只读、不写任何事件。
   * @param {string} sessionId - 会话 id。
   * @param {number} targetPercent - 目标占用百分比（1~99）。
   * @returns {{ plan: Array<{id:string,tokens:number,title:string}>, cards:number, savedTokens:number, beforePercent:number, afterPercent:number, targetPercent:number, already:boolean }}
   */
  function planPruneToTarget(sessionId, targetPercent) {
    const session = requireSession(sessionId)
    if (typeof targetPercent !== 'number' || !Number.isFinite(targetPercent)) {
      throw new AppError('BAD_TARGET', 'targetPercent 必须是 1~99 的数字', 400)
    }
    const target = Math.round(targetPercent)
    if (target < 1 || target > 99) {
      throw new AppError('BAD_TARGET', 'targetPercent 必须是 1~99 的数字', 400)
    }
    const { state } = store.read(sessionId)
    const { model, priceMap } = readUnits(session)
    const occupancy = occupancyOf(session)
    if (occupancy === null) throw new AppError('NO_OCCUPANCY', '当前会话还没有可用的上下文占用数据（先发送一条消息再试）', 409)
    const grouped = groupCardsOf(model, priceMap, state)
    // 候选排序交给 AI 判定：noisy（噪音）先丢 → keep/未分析 → important 最后。
    // 同层再按 tokens 从大到小（同样可丢时优先丢大的，收益最高）。
    // 这是「决策交给 AI」的落点：不是机械地丢大卡，而是 AI 判定的重要度决定顺序。
    const importanceRank = card => {
      if (card.importance === 'noisy') return 0
      if (card.importance === 'important') return 2
      return 1
    }
    const candidates = grouped.cards
      .filter(item => item.card.droppable === true && item.card.pinned !== true && item.card.protected !== true)
      .sort((left, right) => importanceRank(left.card) - importanceRank(right.card)
        || right.card.tokens - left.card.tokens)
    const used = occupancy.usedTokens
    const window = occupancy.contextWindow
    const percentOf = tokens => Math.min(100, Math.max(0, Math.round((tokens / window) * 100)))
    const beforePercent = occupancy.percent
    if (beforePercent <= target) {
      return {
        plan: [], cards: 0, savedTokens: 0, beforePercent, afterPercent: beforePercent, targetPercent: target, already: true,
      }
    }
    const plan = []
    let savedTokens = 0
    let projected = used
    for (const item of candidates) {
      // 单次 drop 上限 200 张（与 dropCards 一致），保证一次操作完成。
      if (plan.length >= 200) break
      const net = item.card.tokens - stubPriceOf(item.card)
      if (net <= 0) continue
      plan.push({ id: item.card.id, tokens: item.card.tokens, title: item.card.title })
      savedTokens += net
      projected = used - savedTokens
      if (percentOf(projected) <= target) break
    }
    const afterPercent = percentOf(Math.max(0, projected))
    if (afterPercent > target) {
      const overflowNote = used > window ? '；当前上下文已超出窗口，已按 100% 计' : ''
      throw new AppError('TARGET_UNREACHABLE',
        `受常驻/当前轮保护限制，最多只能压到约 ${afterPercent}%（当前 ${beforePercent}%${overflowNote}，目标 ${target}%）`,
        409,
        { afterPercent, beforePercent, targetPercent: target })
    }
    return {
      plan,
      cards: plan.length,
      savedTokens: Math.round(savedTokens),
      beforePercent,
      afterPercent,
      targetPercent: target,
      already: false,
    }
  }

  /**
   * 精简到目标占用：dryRun 只返回方案；否则按方案一次性批量丢弃。
   * @param {string} sessionId - 会话 id。
   * @param {number} targetPercent - 目标占用百分比。
   * @param {{dryRun?: boolean}} [options] - dryRun 只预览。
   * @returns {object} 方案或 { plan, status }。
   */
  function pruneToTarget(sessionId, targetPercent, options) {
    const dryRun = options !== null && typeof options === 'object' && options.dryRun === true
    const plan = planPruneToTarget(sessionId, targetPercent)
    if (dryRun === true) return { ok: true, plan }
    if (plan.already === true || plan.cards === 0) {
      return { ok: true, plan, status: status(sessionId) }
    }
    const next = dropCards(sessionId, plan.plan.map(item => item.id))
    store.audit('prune-to-target', sessionId,
      `target=${plan.targetPercent}% before=${plan.beforePercent}% after=${plan.afterPercent}% cards=${plan.cards}`)
    return { ok: true, plan, status: next }
  }

  /**
   * 扫描完成后的自动精简 —— 用户零介入设计的核心。
   *
   * 占用超过 `autoPruneTargetPercent` 时，把「可丢 + 非常驻 + 非当前轮保护」的卡片
   * 按 tokens 从大到小丢弃，直到占用回到目标；失败（常驻/当前轮保护导致压不到目标）
   * 只记录状态与日志，绝不打扰用户、也不影响对话。
   * @param {string} sessionId - 会话 id。
   * @returns {object|null} pruneToTarget 结果；无需精简或不可执行时为 null。
   */
  /** 记录一次自动精简结果到 state.autoPrune（合并式写入）。 */
  function recordAutoPrune(sessionId, patch) {
    const latest = store.read(sessionId).state
    store.save(sessionId, { ...latest, autoPrune: { ...(latest.autoPrune ?? {}), ...patch } })
  }

  /**
   * 空闲精简：用户停 N 分钟后把占用压到「空闲水位」（比活跃水位更低）。
   * 用户不在对话，可以放心压缩；模型需要旧信息时用 context_recall / knowledge_* 找回。
   * @param {string} sessionId - 会话 id。
   * @returns {object|null} pruneToTarget 结果；不满足条件时为 null。
   */
  function autoPruneIdle(sessionId) {
    if (config.autoPrune !== true || config.autoPruneIdleAfterMs <= 0) return null
    const session = ctx.sessions.get(sessionId)
    if (session === undefined || session === null) return null
    // 用户又开始生成：本次空闲精简放弃（请求优先）。
    if (agentRunning(sessionId)) return null
    let occupancy = null
    try { occupancy = occupancyOf(session) } catch { return null }
    if (occupancy === null) return null
    const target = Math.max(5, Math.min(config.autoPruneIdleTargetPercent, config.autoPruneTargetPercent))
    const base = { lastAt: Date.now(), idle: true, targetPercent: target, beforePercent: occupancy.percent }
    if (occupancy.percent <= target) {
      recordAutoPrune(sessionId, { ...base, savedTokens: 0, cards: 0, afterPercent: occupancy.percent, error: null, deferred: false })
      return null
    }
    try {
      const result = pruneToTarget(sessionId, target)
      const plan = result.plan ?? {}
      recordAutoPrune(sessionId, {
        ...base,
        savedTokens: Number.isFinite(plan.savedTokens) ? plan.savedTokens : 0,
        cards: Number.isFinite(plan.cards) ? plan.cards : 0,
        afterPercent: Number.isFinite(plan.afterPercent) ? plan.afterPercent : null,
        error: null, deferred: false,
      })
      if ((plan.cards ?? 0) > 0) {
        logger.info?.(`空闲精简 ${plan.cards} 张卡：占用 ${plan.beforePercent}% → ${plan.afterPercent}%（空闲目标 ${target}%）`)
      }
      return result
    } catch (error) {
      recordAutoPrune(sessionId, {
        ...base, savedTokens: 0, cards: 0, afterPercent: null,
        error: truncateChars(errorText(error), 200), deferred: false,
      })
      logger.warn?.(`空闲精简未达目标：${errorText(error)}`)
      return null
    }
  }

  /** 安排空闲精简：轮末后 N 分钟无新活动时把占用压到空闲水位（重复调度会重置）。 */
  function scheduleIdlePrune(sessionId) {
    if (config.autoPrune !== true || config.autoPruneIdleAfterMs <= 0) return
    const previous = idleTimers.get(sessionId)
    if (previous !== undefined) clearTimeout(previous)
    const timer = setTimeout(() => {
      idleTimers.delete(sessionId)
      if (disposed) return
      try { autoPruneIdle(sessionId) } catch (error) { logger.warn?.(`空闲自动精简失败：${errorText(error)}`) }
    }, config.autoPruneIdleAfterMs)
    if (typeof timer.unref === 'function') timer.unref()
    idleTimers.set(sessionId, timer)
  }

  function autoPruneAfterScan(sessionId) {
    if (config.autoPrune !== true) return null
    const session = ctx.sessions.get(sessionId)
    if (session === undefined || session === null) return null
    let occupancy = null
    try { occupancy = occupancyOf(session) } catch { return null }
    if (occupancy === null) return null
    const record = patch => recordAutoPrune(sessionId, patch)
    if (occupancy.percent <= config.autoPruneTargetPercent) {
      record({
        lastAt: Date.now(), savedTokens: 0, cards: 0,
        beforePercent: occupancy.percent, afterPercent: occupancy.percent, error: null, deferred: false,
      })
      return null
    }
    // 并发保护：用户可能刚好发出新消息、agent 正在生成。此时 drop 会与进行中的
    // 请求争抢 surface（请求优先），所以本轮跳过、留到下一轮轮末，绝不打扰用户。
    if (agentRunning(sessionId)) {
      record({
        lastAt: Date.now(), savedTokens: 0, cards: 0,
        beforePercent: occupancy.percent, afterPercent: occupancy.percent, error: null, deferred: true,
      })
      return null
    }
    try {
      const result = pruneToTarget(sessionId, config.autoPruneTargetPercent)
      const plan = result.plan ?? {}
      record({
        lastAt: Date.now(),
        savedTokens: Number.isFinite(plan.savedTokens) ? plan.savedTokens : 0,
        cards: Number.isFinite(plan.cards) ? plan.cards : 0,
        beforePercent: Number.isFinite(plan.beforePercent) ? plan.beforePercent : occupancy.percent,
        afterPercent: Number.isFinite(plan.afterPercent) ? plan.afterPercent : null,
        error: null, deferred: false,
      })
      if ((plan.cards ?? 0) > 0) {
        logger.info?.(`自动精简 ${plan.cards} 张卡：占用 ${plan.beforePercent}% → ${plan.afterPercent}%（目标 ${config.autoPruneTargetPercent}%）`)
      }
      return result
    } catch (error) {
      record({
        lastAt: Date.now(), savedTokens: 0, cards: 0,
        beforePercent: occupancy.percent, afterPercent: null,
        error: truncateChars(errorText(error), 200), deferred: false,
      })
      logger.warn?.(`自动精简未达目标：${errorText(error)}`)
      return null
    }
  }

  /** 标记会话跟踪（之后才允许自动分析；每轮结束也会自动 track）。 */
  function track(sessionId, patch) {
    requireSession(sessionId)
    const { state } = store.read(sessionId)
    const next = { ...state, tracked: true }
    if (patch !== null && typeof patch === 'object' && typeof patch.autoScan === 'boolean') next.autoScan = patch.autoScan
    store.save(sessionId, next)
    logger.info?.(`tracked session ${sessionId}`)
    const result = status(sessionId)
    // track 时自动补分析：有未分析卡片且没有正在运行的扫描时后台触发一次（不阻塞本次响应）。
    if (config.autoScanOnOpen === true
      && result.autoScan.enabled === true
      && result.scan.scanning !== true
      && result.scan.pendingCards > 0) {
      try {
        const started = startScan(sessionId, { manual: false })
        if (started.started === true) {
          // 返回的 status 要体现“已在扫描”，否则调用方不会进入扫描进度轮询。
          return { ...result, scan: { ...result.scan, scanning: true } }
        }
      } catch (error) {
        logger.warn?.(`track 自动补分析失败：${errorText(error)}`)
      }
    }
    return result
  }

  /**
   * 纯校验：一张阶段卡的 surface 切片必须仍是当前 surface 的连续区间，且区间内
   * 除本卡的单元外只允许 system/message（in-history 提示词版本）——绝不能把
   * 占位替身、落单工具结果等一起 shadow。校验通过前**绝不写任何事件**，
   * 避免 replace 被 session 拒绝后留下孤儿 prune（破坏影子价格契约）。
   */
  function assertDropSlice(session, group, card) {
    // 必须按 seq 现查 surface 位置：同一批里前一张卡写入后节点索引会整体前移，
    // 缓存下来的 surfaceStart/End 对后续卡片不再有效（但 seq 成员资格不变）。
    const nodes = [...session.surface.nodes]
    const startIdx = nodes.indexOf(card.startSeq)
    const endIdx = nodes.indexOf(card.endSeq)
    if (startIdx < 0 || endIdx < 0 || startIdx > endIdx) {
      throw new AppError('CARD_STALE', `卡片 ${card.id} 的位置已变化，请刷新后重试`, 409)
    }
    const slice = nodes.slice(startIdx, endIdx + 1)
    if (slice.length !== card.seqs.length || slice.some((seq, index) => seq !== card.seqs[index])) {
      throw new AppError('CARD_STALE', `卡片 ${card.id} 的内容已变化，请刷新后重试`, 409)
    }
    const unitSeqs = new Set()
    for (const unit of group.units) for (const seq of unit.seqs) unitSeqs.add(seq)
    for (const seq of slice) {
      if (unitSeqs.has(seq)) continue
      const event = session.eventAt(seq)
      if (event === undefined || event === null || event.type !== 'system/message') {
        throw new AppError('CARD_STALE', `卡片 ${card.id} 的范围里含有不能一并精简的节点，请刷新后重试`, 409)
      }
    }
  }

  /**
   * 一张卡丢弃后“占位替换节点”的真实价格（token-meter 固定估算器口径）。
   * 比配置里的常数估算更精确，planPruneToTarget 用它计算净收益。
   * @param {object} card - 阶段卡（wire 形状即可：id/title/tokens）。
   * @returns {number} 占位节点 token 价格。
   */
  function stubPriceOf(card) {
    try {
      const message = createUserMessage({
        content: buildStubContent({ id: card.id, lineage: card.id, title: card.title, tokens: card.tokens }),
        source: { kind: 'context-manager', form: 'notice', summary: summaryOfGroup(card) },
      })
      const price = ctx.tokenMeter.estimateMessage(message)
      return Number.isFinite(price) && price >= 0 ? price : config.stubEstimateTokens
    } catch {
      return config.stubEstimateTokens
    }
  }

  /** 把一个阶段卡落成一次官方 surface 丢弃（prune 影子价格 + 占位替换）。 */
  function dropGroupUnits(session, group, card, priceMap) {
    const seqs = card.seqs
    if (!Array.isArray(seqs) || seqs.length === 0) throw new AppError('CARD_STALE', `卡片 ${card.id} 的内容已变化，请刷新后重试`, 409)
    assertDropSlice(session, group, card)
    let price = 0
    for (const seq of seqs) price += priceMap.get(seq) ?? 0
    session.append('compaction/prune', {
      shadowedRange: { start: seqs[0], end: seqs[seqs.length - 1] },
      shadowedSeqs: [...seqs],
      shadowedTokenCount: price,
    })
    const message = createUserMessage({
      content: buildStubContent({ id: card.id, lineage: card.id, title: card.title, tokens: card.tokens }),
      source: { kind: 'context-manager', form: 'notice', summary: summaryOfGroup(card) },
    })
    return session.append('user/message', message, {
      surfaceOp: { op: 'replace', startSeq: seqs[0], endSeq: seqs[seqs.length - 1] },
      sourceEventSeqs: [...seqs],
    }).seq
  }

  /** 把分组保存进 state.dropped（供状态查询与 context_recall 使用）。 */
  function recordDroppedGroup(state, card, group, slice, stubSeq) {
    const stats = groupStats(group, config.group)
    state.dropped = state.dropped !== null && typeof state.dropped === 'object' ? state.dropped : {}
    state.dropped[card.id] = {
      groupId: card.id,
      turn: card.turn,
      title: card.title,
      summary: card.summary,
      category: card.category,
      importance: card.importance,
      importanceKind: card.importanceKind ?? null,
      importanceReason: card.importanceReason ?? null,
      importanceSource: card.importanceSource ?? null,
      manual: card.manual === true,
      ruleReason: card.ruleReason ?? null,
      firstUserRequest: card.firstUserRequest === true,
      hasUserRequest: card.hasUserRequest === true,
      analyzed: card.analyzed,
      analysisSource: card.analysisSource,
      tokens: slice.tokens,
      unitCount: stats.unitCount,
      units: group.units.map(unit => ({
        id: unit.id,
        lineage: unit.lineage ?? unit.id,
        kind: unit.kind,
        role: unit.role,
        tokens: unit.tokens,
        startSeq: unit.startSeq,
        endSeq: unit.endSeq,
        seqs: unit.seqs,
      })),
      seqs: [...slice.seqs],
      startSeq: slice.startSeq,
      endSeq: slice.endSeq,
      preview: stats.preview,
      toolNames: stats.toolNames,
      hasImage: stats.hasImage,
      hasFile: stats.hasFile,
      stubSeq,
      droppedAt: Date.now(),
    }
    return stats
  }

  /** 记录是否已经处在丢弃态（用于旧单元 id 的幂等判断）。 */
  function isAlreadyDropped(state, cardId) {
    const records = state.dropped !== null && typeof state.dropped === 'object' ? state.dropped : {}
    if (records[cardId] !== undefined) return true
    if (records[`g-${cardId}`] !== undefined) return true
    for (const record of Object.values(records)) {
      if (Array.isArray(record?.units) && record.units.some(unit => String(unit.lineage ?? unit.id) === String(cardId))) return true
    }
    return false
  }

  /**
   * 丢弃分组卡（一次操作可丢多张：先全部纯校验，再写入）。
   * @param {string} sessionId - 会话 id。
   * @param {string[]} groupIds - 分组卡 id。
   * @returns {object} 新状态。
   */
  function dropCards(sessionId, groupIds, options) {
    const session = requireSession(sessionId)
    if (!Array.isArray(groupIds) || groupIds.length === 0) throw new AppError('BAD_CARDS', '请提供要丢弃的卡片 id', 400)
    if (groupIds.length > 200) throw new AppError('BAD_CARDS', '一次最多丢弃 200 张卡片', 400)
    const force = options !== null && typeof options === 'object' && options.force === true
    const { state } = store.read(sessionId)
    const requested = [...new Set(groupIds.map(id => String(id)))]
    const { model, priceMap } = readUnits(session)
    const grouped = groupCardsOf(model, priceMap, state)
    const cards = grouped.cards
    const maxTurn = grouped.maxTurn
    const byId = new Map(cards.map(item => [item.card.id, item]))
    const unitsById = new Map(model.active.map(unit => [unit.id, unit]))
    const targets = []
    for (const groupId of requested) {
      const found = byId.get(groupId)
      if (found !== undefined) {
        if (found.card.pinned === true) throw new AppError('PINNED', `卡片 ${groupId} 已被固定为重要信息，不能丢弃（可先取消固定）`, 400)
        if (found.card.protected === true && force !== true) {
          throw new AppError('PROTECTED', `卡片 ${groupId} 属于当前轮保护内容，不能丢弃（避免误删正在进行的需求/回复）；如确需精简请使用“强制丢弃”`, 409)
        }
        targets.push(found)
        continue
      }
      const unit = unitsById.get(groupId)
      if (unit !== undefined) {
        if (protectLastTurnOf(state) === true && force !== true && Number.isFinite(unit.turn) && unit.turn === maxTurn) {
          throw new AppError('PROTECTED', `单元 ${groupId} 属于当前轮保护内容，不能丢弃；如确需精简请使用“强制丢弃”`, 409)
        }
        const groupLike = { turn: unit.turn, units: [unit] }
        const slice = sliceOfGroup(model, priceMap, groupLike)
        targets.push({ group: groupLike, slice, card: enrichGroup(groupLike, state, slice) })
        continue
      }
      if (isAlreadyDropped(state, groupId)) continue
      throw new AppError('CARD_NOT_FOUND', `卡片 ${groupId} 不存在或已变化，请刷新后重试`, 409)
    }
    if (targets.length === 0) return status(sessionId)
    // 先对所有目标做纯校验（不写事件）。
    for (const { group, card } of targets) assertDropSlice(session, group, card)
    targets.sort((left, right) => left.slice.startIdx - right.slice.startIdx)

    const items = []
    try {
      for (const { group, slice, card } of targets) {
        const stubSeq = dropGroupUnits(session, group, card, priceMap)
        const stats = recordDroppedGroup(state, card, group, slice, stubSeq)
        items.push({ groupId: card.id, stubSeq, tokens: slice.tokens, unitCount: stats.unitCount, title: card.title })
      }
    } catch (error) {
      logger.warn?.(`丢弃事务中途失败（已落地 ${items.length} 张）：${errorText(error)}`)
      if (items.length > 0) store.save(sessionId, state)
      if (error instanceof AppError) throw error
      throw new AppError('CARD_STALE', `丢弃失败：${errorText(error)}`, 409)
    }

    state.stats.drops += 1
    store.save(sessionId, state)
    store.audit('drop', sessionId, items.map(item => item.groupId).join(','))
    // 被精简的轮次立即补抽图谱（AI 识别 → 写图谱 → 自动归档），信息不因丢卡而丢失。
    triggerKgBackfill(sessionId)
    return status(sessionId)
  }

  /** 按关键词搜索已丢弃/现有卡片（context_recall 的 query 模式）。 */
  function searchRecall(sessionId, query) {
    const session = requireSession(sessionId)
    const { state } = store.read(sessionId)
    const { records, stubs } = droppedRecordsOf(session, state)
    const { model, priceMap } = readUnits(session)
    const groups = groupCardsOf(model, priceMap, state).cards
    const needle = String(query ?? '').trim().toLowerCase()
    if (needle.length === 0) return '请提供搜索关键词（query），或传 cardIds 取回指定卡片。'
    const terms = needle.split(/\s+/u).filter(term => term.length > 0)
    const haystackOf = (card, extra) => {
      const parts = [card.id, card.title, card.summary, card.preview]
      for (const unit of card.units ?? []) parts.push(unit.title)
      if (extra !== undefined) parts.push(extra)
      return parts.filter(part => typeof part === 'string').join(' ').toLowerCase()
    }
    const matches = []
    for (const record of records.values()) {
      const card = droppedCardOf(record, stubs)
      const haystack = haystackOf(card, record.units?.map(unit => unit.kind).join(' '))
      const score = terms.filter(term => haystack.includes(term)).length
      if (score > 0) matches.push({ card, dropped: true, score })
    }
    for (const item of groups) {
      const card = item.card
      const haystack = haystackOf(card)
      const score = terms.filter(term => haystack.includes(term)).length
      if (score > 0) matches.push({ card, dropped: false, score })
    }
    matches.sort((left, right) => {
      if (left.dropped !== right.dropped) return left.dropped ? -1 : 1
      return right.score - left.score
    })
    const top = matches.slice(0, config.recallMaxCards)
    if (top.length === 0) return `没有匹配关键词「${String(query).slice(0, 60)}」的上下文卡片。`
    const lines = top.map(({ card, dropped }) =>
      `${card.id}\t~${card.tokens} tokens\t${card.unitCount} 步\t${dropped ? '已精简' : '当前保留'}\t${card.title || '（未命名）'}\t${truncateChars(card.summary ?? '', 80)}`)
    return `匹配「${String(query).slice(0, 60)}」的卡片（共 ${matches.length} 张，显示前 ${top.length} 张；传 cardIds 可取回原文）：\n${lines.join('\n')}`
  }

  /** context_recall：按分组卡 id（或旧单元 id）取回原文；也支持 query 关键词搜索。 */
  function recall(sessionId, cardIds, options) {
    const session = requireSession(sessionId)
    const { state } = store.read(sessionId)
    const { records, stubs } = droppedRecordsOf(session, state)
    const query = options !== null && typeof options === 'object' ? options.query : undefined
    if ((!Array.isArray(cardIds) || cardIds.length === 0) && typeof query === 'string' && query.trim() !== '') {
      return searchRecall(sessionId, query)
    }
    if (!Array.isArray(cardIds) || cardIds.length === 0) {
      const list = [...records.values()].slice(0, config.recallMaxCards).map(record => {
        const card = droppedCardOf(record, stubs)
        return `${record.groupId}\t~${card.tokens} tokens\t${card.unitCount} 步\t${card.title || '（未命名）'}\t${truncateChars(card.summary, 60)}`
      })
      return list.length === 0
        ? '当前会话没有已精简的上下文卡片。'
        : `当前有 ${records.size} 张已精简卡片（可用 context_recall 传 cardIds 取回原文）：\n${list.join('\n')}`
    }
    const ids = [...new Set(cardIds.map(id => String(id)))].slice(0, config.recallMaxCards)
    const chunks = []
    let totalChars = 0
    const { model, priceMap } = readUnits(session)
    const groupCards = groupCardsOf(model, priceMap, state).cards
    for (const cardId of ids) {
      const record = records.get(cardId)
      if (record !== undefined) {
        const card = droppedCardOf(record, stubs)
        const parts = []
        for (const unit of record.units ?? []) {
          const nodes = renderEvents(session, Array.isArray(unit.seqs) ? unit.seqs : [])
          const body = nodes.filter(node => node.text.trim().length > 0).map(node => `[${node.role}]\n${node.text}`).join('\n\n')
          if (body.length > 0) parts.push(body)
        }
        const body = truncateChars(parts.join('\n\n'), config.recallMaxCharsPerCard)
        chunks.push(`## ${cardId} · ${card.title || '（未命名）'} · 约 ${card.tokens} tokens · ${card.unitCount} 步（已被用户精简）\n${body}`)
        totalChars += codePointLength(body)
        if (totalChars >= config.recallMaxCharsTotal) break
        continue
      }
      const foundCard = groupCards.find(item => item.card.id === cardId)
      const group = foundCard === undefined ? undefined : foundCard.group
      if (group !== undefined) {
        const card = foundCard.card
        const parts = []
        for (const member of group.units) {
          const nodes = renderEvents(session, member.seqs)
          const body = nodes.filter(node => node.text.trim().length > 0).map(node => `[${node.role}]\n${node.text}`).join('\n\n')
          if (body.length > 0) parts.push(body)
        }
        const body = truncateChars(parts.join('\n\n'), config.recallMaxCharsPerCard)
        chunks.push(`## ${cardId} · ${card.title || '（未命名）'} · 约 ${card.tokens} tokens · ${card.unitCount} 步\n${body}`)
        totalChars += codePointLength(body)
        if (totalChars >= config.recallMaxCharsTotal) break
        continue
      }
      const unit = model.active.find(candidate => candidate.id === cardId)
      if (unit !== undefined) {
        const nodes = renderEvents(session, unit.seqs)
        const body = truncateChars(nodes.map(node => `[${node.role}]\n${node.text}`).join('\n\n'), config.recallMaxCharsPerCard)
        chunks.push(`## ${cardId} · 单步 · 约 ${unit.tokens} tokens\n${body}`)
        totalChars += codePointLength(body)
        if (totalChars >= config.recallMaxCharsTotal) break
        continue
      }
      chunks.push(`卡片 ${cardId}：不存在（可能已被自动压缩收走，或会话已变化）。`)
    }
    return truncateChars(chunks.join('\n\n'), config.recallMaxCharsTotal)
  }

  /** 解析扫描模型：跟随当前对话模型，其次默认模型。 */
  function resolveScanModel(session) {
    const header = session.requestHeader()
    const configOfHeader = header?.config
    if (typeof configOfHeader?.provider === 'string' && configOfHeader.provider.length > 0
      && typeof configOfHeader?.model === 'string' && configOfHeader.model.length > 0) {
      return { provider: configOfHeader.provider, model: configOfHeader.model }
    }
    try {
      const selection = ctx.get('agentDefaultModel')?.currentSelection()
      if (selection !== undefined && typeof selection.provider === 'string' && typeof selection.model === 'string') {
        return { provider: selection.provider, model: selection.model }
      }
    } catch {
      /* 可选服务缺失 */
    }
    return null
  }

  /** agent 是否正在生成（opencode-go 同 session 头只允许单流，扫描要避让）。 */
  function agentRunning(sessionId) {
    try {
      const agent = ctx.get('agents')?.get?.(sessionId)
      return agent?.status === 'running'
    } catch {
      return false
    }
  }

  /** 等待 agent 空闲（带超时 + 取消）。 */
  async function waitForAgentIdle(sessionId, signal) {
    const deadline = Date.now() + config.scanIdleWaitMs
    while (agentRunning(sessionId)) {
      if (disposed) throw new AppError('DISPOSED', '插件已卸载', 409)
      if (signal?.aborted === true) throw signal.reason ?? new Error('aborted')
      if (Date.now() > deadline) throw new AppError('BUSY', '当前会话持续生成回复，暂时无法分析上下文，请稍后再试', 409)
      await delay(600, signal)
    }
  }

  /** 执行一次扫描（内部）。 */
  /**
   * 计算“AI 自动常驻”的锚点集合：只挑 important 且 AI 分析、非手动固定/非 dismissed/
   * 非当前轮保护、非已固定的卡，按 turn 降序 + tokens 降序，最多 autoPinMax 张。
   * @param {object} model - surface 模型。
   * @param {Map<number, number>} priceMap - 价格表。
   * @param {object} state - 状态（含 analysis/pins/autoPins/dismissedPins）。
   * @returns {string[]} 单元血统锚点数组。
   */
  function computeAutoPins(model, priceMap, state) {
    const cardsNow = groupCardsOf(model, priceMap, state).cards
    const settings = effectiveSettings(state)
    const manualAnchors = new Set(Array.isArray(state.pins) ? state.pins : [])
    const dismissedAnchors = new Set(Array.isArray(state.dismissedPins) ? state.dismissedPins : [])
    const manualPinnedCount = cardsNow.filter(item => item.card.pinSource === 'manual').length
    const autoBudget = Math.max(0, Math.min(settings.autoPinMax, settings.maxPinned - manualPinnedCount))
    // 注意：不能排除“当前已固定”的卡——自动固定的旧集合就在其中；整体替换 autoPins
    // 时若提前排除，会导致候选只剩落选卡，重扫/改设置后 autoPins 反复翻转。
    // 手动固定卡由 manualAnchors 排除，autoBudget 也已扣掉手动固定数量。
    const candidates = cardsNow
      .filter(item => item.card.protected !== true)
      .filter(item => item.card.importance === 'important')
      .filter(item => item.card.importanceSource === 'manual'
        || item.card.importanceSource === 'rule'
        || item.card.manual !== true && item.card.analyzed === true && item.card.analysisSource === 'ai')
      .filter(item => {
        const anchors = groupAnchors(item.group)
        return !anchors.some(anchor => manualAnchors.has(anchor) || dismissedAnchors.has(anchor))
      })
      .sort((left, right) => {
        // 人工标记 > 规则型（项目整体指示）> AI 判断，同级再按新近 + 内容量。
        const rankOf = card => (card.importanceSource === 'manual' ? 3 : card.importanceSource === 'rule' ? 2 : 1)
        const rankDiff = rankOf(right.card) - rankOf(left.card)
        if (rankDiff !== 0) return rankDiff
        const turnDiff = (right.card.turn ?? 0) - (left.card.turn ?? 0)
        if (turnDiff !== 0) return turnDiff
        return (right.card.tokens ?? 0) - (left.card.tokens ?? 0)
      })
      .slice(0, autoBudget)
    const autoAnchors = new Set()
    for (const item of candidates) {
      for (const anchor of groupAnchors(item.group)) autoAnchors.add(anchor)
    }
    return [...autoAnchors].slice(0, 2000)
  }

  async function scanNow(sessionId, { manual = false, signal } = {}) {
    const session = requireSession(sessionId)
    const { state } = store.read(sessionId)
    const { model, priceMap } = readUnits(session)
    const { records } = droppedRecordsOf(session, state)
    const grouped = groupCardsOf(model, priceMap, state)
    const maxTurn = grouped.maxTurn
    const targets = [
      ...grouped.cards.map(item => ({ group: item.group, card: item.card, slice: item.slice })),
      ...[...records.values()].map(record => ({ record, card: droppedCardOf(record, new Map()) })),
    ]
    if (targets.length === 0) return { analyzed: 0, fromCache: 0, failed: 0, batches: 0 }
    const target = resolveScanModel(session)
    if (target === null) {
      state.scan = { ...state.scan, lastError: '没有可用的模型路由（会话尚未发起过请求，也没有默认模型）' }
      store.save(sessionId, state)
      throw new AppError('NO_MODEL', '没有可用的模型路由，无法进行 AI 分类；先发送一条消息后再试', 409)
    }
    if (scans.has(sessionId)) return { analyzed: 0, fromCache: 0, failed: 0, batches: 0, alreadyRunning: true }
    const scanCardsInput = targets.map(({ record, card }) => (record !== undefined
      ? {
        id: record.groupId,
        kind: 'group',
        role: 'mixed',
        turn: card.turn,
        tokens: card.tokens,
        unitCount: card.unitCount,
        toolNames: card.toolNames,
        preview: card.preview,
      }
      : {
        id: card.id,
        kind: 'group',
        role: 'mixed',
        turn: card.turn,
        tokens: card.tokens,
        unitCount: card.unitCount,
        toolNames: card.toolNames,
        preview: card.scanPreview === undefined ? card.preview : card.scanPreview,
        firstUserRequest: card.firstUserRequest === true,
        hasUserRequest: card.hasUserRequest === true,
      }))
    const controller = new AbortController()
    const holder = { done: 0, total: 0, lastError: null, waitingForIdle: false, controller }
    scans.set(sessionId, holder)
    const forwardAbort = () => controller.abort(signal?.reason)
    if (signal !== undefined) {
      if (signal.aborted) controller.abort(signal.reason)
      else signal.addEventListener('abort', forwardAbort, { once: true })
    }
    try {
      const result = await withLlmLock(sessionId, () => scanner.scanCards({
        cards: scanCardsInput,
        cache: state.analysis,
        model: target,
        llm: ctx.llm,
        config: config.scan,
        sessionId,
        signal: controller.signal,
        beforeBatch: async (batchSignal) => {
          holder.waitingForIdle = true
          try {
            await waitForAgentIdle(sessionId, batchSignal)
          } finally {
            holder.waitingForIdle = false
          }
        },
        onProgress: (progress) => {
          holder.done = progress.done
          holder.total = progress.total
        },
      }))
      if (disposed) return { analyzed: 0, fromCache: 0, failed: 0, batches: 0 }
      const merged = { ...state.analysis }
      for (const [id, entry] of Object.entries(result.entries)) {
        if (entry !== null && entry !== undefined && entry.source === 'ai') merged[id] = entry
        else delete merged[id]
      }
      // 兜底修正：当前轮（最近一轮）的卡片不能被建议丢弃——即使模型判了 noisy，
      // 也降级为 keep（用户正在进行的任务上下文不应被诱导精简）。
      if (protectLastTurnOf(state) === true) {
        const currentTurnIds = new Set()
        for (const item of grouped.cards) {
          if (Number.isFinite(item.card.turn) && item.card.turn === maxTurn) currentTurnIds.add(item.card.id)
        }
        for (const id of currentTurnIds) {
          const entry = merged[id]
          if (entry !== undefined && entry !== null && entry.importance === 'noisy') {
            merged[id] = { ...entry, importance: 'keep' }
          }
        }
      }
      const alive = new Set(scanCardsInput.map(card => card.id))
      for (const key of Object.keys(merged)) if (!alive.has(key)) delete merged[key]
      const next = {
        ...state,
        tracked: true,
        analysis: merged,
        scan: {
          lastAt: Date.now(),
          model: `${target.provider}/${target.model}`,
          lastError: result.lastError === null ? null : `${result.lastError.message}`.slice(0, 500),
        },
        stats: { ...state.stats, scans: state.stats.scans + 1 },
      }
      // AI 判定为“重要”的分组自动进入常驻区（手动固定优先；重扫时自动校正）。
      try {
        const refreshed = readUnits(session)
        const autoPins = computeAutoPins(refreshed.model, refreshed.priceMap, next)
        next.autoPins = autoPins
        state.autoPins = autoPins
      } catch (error) {
        logger.warn?.(`自动固定重要信息失败：${errorText(error)}`)
      }
      // 并发保护：KG 抽取可能在本扫描期间写入 graph/lastExtractAt，整份旧 state 保存会覆盖它；
      // 写前重读最新 state，只合并本扫描拥有的字段（analysis/scan/stats/autoPins）。
      {
        const latestState = store.read(sessionId).state
        const mergedState = {
          ...latestState,
          analysis: merged,
          scan: { ...latestState.scan, lastAt: next.scan.lastAt, model: next.scan.model, lastError: next.scan.lastError },
          stats: { ...latestState.stats, scans: (Number.isFinite(latestState.stats?.scans) ? latestState.stats.scans : 0) + 1 },
          autoPins: next.autoPins ?? latestState.autoPins,
        }
        store.save(sessionId, mergedState)
      }
      store.audit('scan', sessionId, `manual=${manual} analyzed=${result.stats.analyzed} failed=${result.stats.failed}`)
      // 用户零介入：扫描一完成就检查占用，超目标立即精简（不再等用户点按钮）。
      try { autoPruneAfterScan(sessionId) } catch (error) { logger.warn?.(`自动精简失败：${errorText(error)}`) }
      return {
        analyzed: result.stats.analyzed,
        fromCache: result.stats.fromCache,
        failed: result.stats.failed,
        batches: result.stats.batches,
      }
    } catch (error) {
      const aborted = controller.signal.aborted || error?.name === 'AbortError'
      if (!aborted) {
        const latestState = store.read(sessionId).state
        store.save(sessionId, {
          ...latestState,
          scan: { ...latestState.scan, lastError: truncateChars(errorText(error), 500) },
        })
        logger.warn?.(`扫描失败：${errorText(error)}`)
      }
      throw error
    } finally {
      if (signal !== undefined) signal.removeEventListener?.('abort', forwardAbort)
      scans.delete(sessionId)
    }
  }

  /** 手动触发扫描（异步启动，立即返回；UI 轮询 status.scan）。 */
  function startScan(sessionId, options) {
    requireSession(sessionId)
    if (scans.has(sessionId)) return { started: false, scanning: true }
    const manual = options !== null && typeof options === 'object' && options.manual === true
    const { state } = store.read(sessionId)
    if (state.tracked !== true) store.save(sessionId, { ...state, tracked: true })
    const promise = scanNow(sessionId, { manual }).catch((error) => {
      logger.warn?.(`${manual ? '手动' : '自动'}扫描失败：${errorText(error)}`)
    })
    return { started: true, scanning: true, promise }
  }

  /* ------------------------------------------------------------------ */
  /* 信息库（KG）长期记忆：事实抽取、检索、状态（P0 shadow 模式）        */
  /* ------------------------------------------------------------------ */

  /** KG 相关可选模块是否都已装配（单测可只测宿主功能，不传这些模块）。 */
  function kgReady() {
    return graphModule !== undefined && graphModule !== null
      && extractorModule !== undefined && extractorModule !== null
      && kgStoreModule !== undefined && kgStoreModule !== null
  }

  /** 会话级 KG 开关（null=跟随插件配置）。 */
  function kgEffectiveOf(state) {
    const g = state !== null && state !== undefined && state.graph !== null && state.graph !== undefined ? state.graph : {}
    return {
      enabled: config.kgEnabled === true,
      autoExtract: g.autoExtract === null || g.autoExtract === undefined ? config.kgAutoExtract === true : g.autoExtract === true,
      autoArchive: g.autoArchive === null || g.autoArchive === undefined ? config.kgAutoArchive === true : g.autoArchive === true,
    }
  }

  function kgProjectOf(session) {
    return kgStoreModule.projectKeyOf(session)
  }

  function kgLoadFor(session) {
    const project = kgProjectOf(session)
    const options = { maxFacts: config.kgMaxFacts }
    const loaded = kgStoreModule.loadKgState(project.key, project.label, options)
    if (loaded.warning) logger.warn?.(`信息库文件恢复/隔离：${loaded.warning}`)
    return { project, kg: loaded.state, recovered: loaded.recovered === true }
  }

  function kgStatsOf(kg) {
    try {
      if (kgReady() && typeof graphModule.graphStats === 'function') return graphModule.graphStats(kg)
    } catch {
      /* 统计失败按空图处理 */
    }
    const facts = kg !== null && kg !== undefined && kg.facts !== null && typeof kg.facts === 'object' ? kg.facts : {}
    return { facts: Object.keys(facts).length }
  }



  /** 从模型消息对象里取纯文本（跳过 reasoning/tool 块）。 */
  function kgMessageTextOf(message) {
    const blocks = message !== null && message !== undefined && Array.isArray(message.content) ? message.content : []
    const parts = []
    for (const block of blocks) {
      if (block === null || block === undefined) continue
      if (block.type !== 'text' || typeof block.text !== 'string') continue
      const text = block.text.trim()
      if (text !== '') parts.push(text)
    }
    return parts.join('\n')
  }

  /**
   * 构造已完成轮次的抽取输入（直接读会话日志，而不是当前 surface）。
   * 这样即使旧轮次已被手工精简/归档出 surface，事实仍能从原始事件里抽取，
   * 不会再出现“turn status missing 导致归档永久被覆盖证明卡住”的问题。
   */
  function kgTurnInputsOf(session) {
    let events
    try { events = session.snapshotEvents() } catch { return [] }
    const completed = new Set()
    for (const event of events) {
      if (event.type === 'turn/end' && Number.isFinite(event.data?.turn)) completed.add(event.data.turn)
    }
    const eventTextOf = event => {
      try { return kgMessageTextOf(session.deriveEventMessage(event)) } catch { return kgMessageTextOf(event.data?.message) }
    }
    const byTurn = new Map()
    const calls = new Map()
    let currentTurn = null
    for (const event of events) {
      if (event.type === 'turn/start') {
        if (Number.isFinite(event.data?.turn)) currentTurn = event.data.turn
        continue
      }
      if (event.type === 'turn/end') { currentTurn = null; continue }
      const turn = Number.isFinite(event.data?.turn) ? event.data.turn : currentTurn
      if (!Number.isFinite(turn)) continue
      if (event.type === 'tool/call') {
        calls.set(event.data?.callId, {
          name: typeof event.data?.name === 'string' ? event.data.name : '',
          args: typeof event.data?.arguments === 'string' ? truncateChars(event.data.arguments.replace(/\s+/gu, ' '), 300) : '',
        })
        continue
      }
      if (event.type === 'tool/result') {
        const call = calls.get(event.data?.callId) ?? { name: '', args: '' }
        const result = truncateChars(eventTextOf(event), 500)
        const isError = event.data?.error !== undefined && event.data?.error !== null
          ? true
          : (event.data?.message?.isError === true || /^\s*(error|错误)/iu.test(result))
        const bucket = byTurn.get(turn) ?? { user: [], assistant: [], tools: [] }
        bucket.tools.push({ name: call.name, args: call.args, result, isError })
        byTurn.set(turn, bucket)
        continue
      }
      if (event.type === 'user/message') {
        const source = event.data?.source
        if (source === null || typeof source !== 'object' || source.kind !== 'user') continue
        const text = eventTextOf(event)
        if (text.trim() === '') continue
        const bucket = byTurn.get(turn) ?? { user: [], assistant: [], tools: [] }
        bucket.user.push(text)
        byTurn.set(turn, bucket)
        continue
      }
      if (event.type === 'assistant/message') {
        const text = eventTextOf(event)
        if (text.trim() === '') continue
        const bucket = byTurn.get(turn) ?? { user: [], assistant: [], tools: [] }
        bucket.assistant.push(text)
        byTurn.set(turn, bucket)
      }
    }
    const out = []
    for (const [turn, bucket] of byTurn) {
      if (!completed.has(turn)) continue
      const userText = truncateChars(bucket.user.join('\n'), 1_200)
      const answerText = truncateChars(bucket.assistant.length === 0 ? '' : bucket.assistant[bucket.assistant.length - 1], 1_200)
      const tools = bucket.tools.slice(0, 16)
      const toolLines = tools.map(tool => {
        const args = tool.args === '' ? '' : `(${truncateChars(tool.args, 160)})`
        const outcome = tool.isError ? '错误' : '结果'
        return `- ${tool.name === '' ? '工具' : tool.name}${args} → ${outcome}：${truncateChars(tool.result, 360) || '（无文本）'}`
      })
      const toolText = truncateChars(toolLines.join('\n'), 1_800)
      const text = [
        userText === '' ? '' : `用户：${userText}`,
        toolText === '' ? '' : `工具调用与结果：\n${toolText}`,
        answerText === '' ? '' : `助手：${answerText}`,
      ].filter(part => part !== '').join('\n\n')
      if (text.trim() === '') continue
      const tokens = Math.ceil((userText.length + toolText.length + answerText.length) / 4)
      out.push({
        turn,
        text,
        title: truncateChars((userText.split('\n')[0] ?? '').trim() || `第 ${turn} 轮`, 60),
        tokens,
        tools,
        userText,
        answerText,
      })
    }
    out.sort((left, right) => left.turn - right.turn)
    return out
  }

  /** 对会话中尚未建立图谱的已完成轮次做一次事实抽取（单飞；失败不阻塞对话）。 */
  /**
   * 同一会话的 LLM 调用串行化（opencode-go 同 session 头只允许单流）。
   * 扫描与图谱抽取各自有 idle 等待，但仍可能同时发请求；用队列尾互斥。
   * @param {string} sessionId - 会话 id。
   * @param {() => Promise<T>} run - 需要独占模型的异步任务。
   * @returns {Promise<T>} 任务结果。
   * @template T
   */
  function withLlmLock(sessionId, run) {
    const previous = llmQueues.get(sessionId)
    if (previous === undefined) {
      let result
      try {
        result = run()
      } catch (error) {
        result = Promise.reject(error)
      }
      const tail = Promise.resolve(result).catch(() => {})
      llmQueues.set(sessionId, tail)
      tail.then(() => {
        if (llmQueues.get(sessionId) === tail) llmQueues.delete(sessionId)
      })
      return result
    }
    const next = previous.catch(() => {}).then(run)
    const tail = next.catch(() => {})
    llmQueues.set(sessionId, tail)
    tail.then(() => {
      if (llmQueues.get(sessionId) === tail) llmQueues.delete(sessionId)
    })
    return next
  }

  /** 把 graph.js 内部事实表转成 kg-store 的扁平持久化形状（信息库条目数组）。 */
  function kgPersistShape(graphInternal, previousKg, turns, stats, extras = {}) {
    let facts = graphInternal !== null && graphInternal !== undefined ? graphInternal.facts : {}
    try {
      if (kgReady() && typeof graphModule.serializeGraph === 'function') {
        const serialized = graphModule.serializeGraph(graphInternal)
        const list = Array.isArray(serialized.facts) ? serialized.facts : Object.values(serialized.facts ?? {})
        const factsObj = {}
        for (const fact of list) factsObj[fact.id] = fact
        facts = factsObj
      }
    } catch (error) {
      logger.warn?.(`信息库序列化失败：${errorText(error)}`)
    }
    return {
      ...(previousKg ?? {}),
      version: 1,
      facts,
      turns: turns ?? previousKg?.turns ?? {},
      stats: stats ?? previousKg?.stats ?? {},
      current: extras.current ?? previousKg?.current ?? {},
      lifecycle: extras.lifecycle ?? previousKg?.lifecycle ?? [],
    }
  }

  /** 会话里“已完成”的轮次集合（来自日志 turn/end；不依赖卡片是否仍 raw）。 */
  function kgCompletedTurnSetOf(session) {
    const completed = new Set()
    try {
      for (const event of session.snapshotEvents()) {
        if (event.type === 'turn/end' && Number.isFinite(event.data?.turn)) completed.add(event.data.turn)
      }
    } catch {
      /* 读日志失败返回空集合 */
    }
    return completed
  }

  /** 自动归档（抽取成功后/无新可抽取轮次时调用；fail-open，任何失败只记录）。 */
  function autoArchiveIfEnabled(sessionId, state) {
    try {
      const eff = kgEffectiveOf(state)
      const autoArchive = state.graph?.autoArchive === null || state.graph?.autoArchive === undefined
        ? config.kgAutoArchive === true
        : state.graph.autoArchive === true
      if (!autoArchive || !eff.enabled || archiveModule === undefined || archiveModule === null) return
      const archiveResult = manualArchive(sessionId, { dryRun: false })
      if (archiveResult?.replaced === true) {
        logger.info?.(`自动归档完成：第 ${archiveResult.fromTurn}-${archiveResult.throughTurn} 轮，省 ~${archiveResult.savedTokens} tokens`)
      }
    } catch (error) {
      logger.warn?.(`自动归档失败（不影响对话）：${errorText(error)}`)
      try {
        const latest = store.read(sessionId).state
        store.save(sessionId, { ...latest, graph: { ...(latest.graph ?? {}), lastError: truncateChars(`自动归档失败：${errorText(error)}`, 300) } })
      } catch { /* ignore */ }
    }
  }

  /* ── 状态卡（kg.current，独立于 facts）与临时条目生命周期 ─────────────── */

  /** 从本轮输入生成状态卡校验信号（用户文本 / 工具错误 / 产物路径）。 */
  function turnSignalsOf(input) {
    const tools = Array.isArray(input?.tools) ? input.tools : []
    const toolErrors = []
    const artifacts = []
    const pathPattern = /(?:[A-Za-z]:)?(?:[\w.-]+\/)+[\w.-]+\.(?:ts|tsx|js|jsx|mjs|json|md|py|go|rs|java|css|html|yml|yaml|sh|txt)/gu
    const collect = text => {
      if (typeof text !== 'string' || text === '') return
      for (const match of text.matchAll(pathPattern)) {
        const value = match[0]
        if (value.length <= 120 && !artifacts.includes(value)) artifacts.push(value)
      }
    }
    for (const tool of tools) {
      if (tool?.isError === true) {
        const text = truncateChars(String(tool.result ?? '').trim() || `${tool.name ?? '工具'} 执行失败`, 200)
        if (toolErrors.length < 8) toolErrors.push(text)
      }
      collect(tool?.args)
      collect(tool?.result)
    }
    const userText = typeof input?.userText === 'string' ? input.userText.trim() : ''
    return {
      hasUserText: userText !== '',
      hasToolError: toolErrors.length > 0,
      toolErrors,
      artifacts: artifacts.slice(0, 8),
      lastUserText: userText,
      sourceCardId: `turn-${input?.turn}`,
    }
  }

  /** 临时条目构造器：显式会话归属 + 最近观察轮次（方案 A 生命周期字段）。 */
  function tempFactOf({ id, kind, statement, sessionId, projectKey, sourceCardId, turn, confidence = 'medium' }) {
    const text = truncateChars(statement, 80)
    if (text === '') return null
    const now = Date.now()
    return {
      id,
      statement: text,
      kind,
      scopePath: [],
      entities: [],
      confidence,
      source: {
        cardId: sourceCardId ?? `turn-${turn}`,
        turn: Number.isFinite(turn) ? turn : null,
        at: now,
        sessionId,
        projectId: projectKey,
      },
      status: 'active',
      projectId: projectKey,
      validFrom: now,
      createdAt: now,
      updatedAt: now,
      hitCount: 0,
      temporary: true,
      ownerSessionId: sessionId,
      lastSeenTurn: Number.isFinite(turn) ? turn : null,
    }
  }

  /** 兜底时把工具错误/产物落成临时条目，完整状态卡在 kg.current 里不会截断。 */
  function fallbackTempFactsOf(sessionId, projectKey, signals, turn) {
    const facts = []
    signals.toolErrors?.forEach((error, index) => {
      const fact = tempFactOf({
        id: `tmp-${sessionId}-${turn}-error-${index}`,
        kind: 'error',
        statement: `工具错误：${error}`,
        sessionId,
        projectKey,
        sourceCardId: signals.sourceCardId,
        turn,
      })
      if (fact !== null) facts.push(fact)
    })
    if (signals.artifacts?.length > 0) {
      const fact = tempFactOf({
        id: `tmp-${sessionId}-${turn}-artifacts`,
        kind: 'active',
        statement: `涉及文件：${signals.artifacts.slice(0, 4).join('、')}`,
        sessionId,
        projectKey,
        sourceCardId: signals.sourceCardId,
        turn,
      })
      if (fact !== null) facts.push(fact)
    }
    return facts
  }

  /** 生成 kg.current 的完整状态记录（不截断；覆盖写，不经过 mergeFacts）。 */
  function currentRecordOf({ sessionId, card, source, validation, turn, fallback }) {
    return {
      currentTask: card.currentTask ?? '',
      pending: Array.isArray(card.pending) ? card.pending : [],
      lastError: card.lastError ?? '',
      artifacts: Array.isArray(card.artifacts) ? card.artifacts : [],
      sourceCardId: card.sourceCardId ?? `turn-${turn}`,
      sessionId,
      turn: Number.isFinite(turn) ? turn : null,
      updatedAt: Date.now(),
      source: source === 'repair' || source === 'fallback' ? source : 'ai',
      fallback: fallback === true || card.fallback === true,
      validation: {
        ok: validation?.ok === true,
        missing: Array.isArray(validation?.missing) ? validation.missing.slice(0, 8) : [],
      },
    }
  }

  /** 校验抽取器返回的状态卡；不合格先带缺口补抽一次（retries=0）；仍不合格用确定性兜底卡。 */
  async function resolveStateCard({ sessionId, projectKey, input, extracted, target, signal }) {
    if (stateCardModule === undefined || stateCardModule === null) return { card: null, source: 'unavailable', signals: null, validation: null }
    const signals = turnSignalsOf(input)
    let card = extracted === null || extracted === undefined ? null : stateCardModule.normalizeStateCard(extracted)
    let validation = stateCardModule.validateStateCard(card, signals)
    let source = validation.ok ? 'ai' : 'missing'
    if (!validation.ok && target !== null && target !== undefined) {
      try {
        const repair = await extractorModule.extractFacts({
          cards: [{
            id: `turn-${input.turn}`,
            turn: input.turn,
            title: input.title,
            summary: '',
            preview: input.text,
            tokens: input.tokens,
          }],
          llm: ctx.llm,
          model: target,
          sessionId,
          projectId: projectKey,
          config: { ...config.kgExtract, batchSize: 1, maxTokens: 2_000, retries: 0 },
          signal,
          stateOnly: true,
          repairMissing: validation.missing,
          repairDraft: card,
        })
        const repaired = repair?.stateCard === null || repair?.stateCard === undefined
          ? null
          : stateCardModule.normalizeStateCard(repair.stateCard)
        if (repaired !== null) {
          const repairedValidation = stateCardModule.validateStateCard(repaired, signals)
          if (repairedValidation.ok) {
            card = repaired
            validation = repairedValidation
            source = 'repair'
          }
        }
      } catch (error) {
        if (signal?.aborted === true) throw signal.reason ?? error
        /* 修复失败走确定性兜底 */
      }
    }
    if (!validation.ok) {
      card = stateCardModule.buildFallbackStateCard(signals)
      card.sourceCardId = signals.sourceCardId
      validation = { ok: true, missing: [] }
      source = 'fallback'
    }
    if (typeof card.sourceCardId !== 'string' || card.sourceCardId === '') card.sourceCardId = signals.sourceCardId
    return { card, source, signals, validation }
  }

  async function kgIndexPending(sessionId, options = {}) {
    const session = requireSession(sessionId)
    const { state } = store.read(sessionId)
    // 插件配置 kgEnabled 是总开关：关闭时手动抽取也拒绝（避免隐藏计费/意外行为）。
    if (config.kgEnabled !== true) throw new AppError('KG_DISABLED', '信息库功能已在插件配置中关闭', 409)
    const eff = kgEffectiveOf(state)
    if (!kgReady()) throw new AppError('KG_UNAVAILABLE', '信息库模块未装配（缺少 graph/extract/kg-store）', 409)
    if (kgRuns.has(sessionId)) return { skipped: true, reason: 'running' }
    const inputs = kgTurnInputsOf(session)
    const { project, kg } = kgLoadFor(session)
    // 覆盖证明要求归档范围内每个 turn 都有 done/skipped 状态；但有些旧轮次的 raw 文本
    // 已被此前手工精简成占位（没有可抽取文本），永远不会出现在 inputs 里。把它们标为
    // skipped，否则归档会永久被 TURN_NOT_INDEXED 卡住。
    const completedTurns = kgCompletedTurnSetOf(session)
    const inputTurns = new Set(inputs.map(item => item.turn))
    kg.turns = kg.turns ?? {}
    let markedSkipped = 0
    for (const turn of completedTurns) {
      if (inputTurns.has(turn)) continue
      const record = kg.turns[turn]
      if (record !== null && typeof record === 'object' && (record.status === 'done' || record.status === 'skipped')) continue
      kg.turns[turn] = { status: 'skipped', reason: 'no-extractable-text', hash: null, factIds: [], at: Date.now(), model: null }
      markedSkipped += 1
    }
    if (markedSkipped > 0) {
      try { kgStoreModule.saveKgState(project.key, kg, { maxFacts: config.kgMaxFacts }) } catch { /* ignore */ }
    }
    if (inputs.length === 0) {
      autoArchiveIfEnabled(sessionId, state)
      return { turns: 0, facts: 0, cached: true, markedSkipped }
    }
    const pending = inputs.filter(item => {
      const record = kg.turns?.[item.turn]
      if (record !== undefined && record !== null && (record.status === 'done' || record.status === 'skipped')) return false
      if (record !== undefined && record !== null && record.status === 'failed' && options.retryFailed !== true) return false
      if (item.tokens < config.kgMinTurnTokens && options.manual !== true) {
        kg.turns = kg.turns ?? {}
        kg.turns[item.turn] = { status: 'skipped', hash: String(item.text.length), factIds: [], at: Date.now(), model: null }
        return false
      }
      return true
    })
    if (pending.length === 0) {
      if (Object.keys(kg.turns ?? {}).length > 0) {
        try { kgStoreModule.saveKgState(project.key, kg, { maxFacts: config.kgMaxFacts }) } catch { /* 忽略 */ }
      }
      autoArchiveIfEnabled(sessionId, state)
      return { turns: 0, facts: 0, cached: true, markedSkipped }
    }
    const controller = new AbortController()
    kgRuns.set(sessionId, { controller, startedAt: Date.now() })
    try {
      // 模型路由解析放进 try：NO_MODEL 也要写入 lastError/审计，让状态/工具能显示失败原因。
      const target = resolveScanModel(session)
      if (target === null) throw new AppError('NO_MODEL', '没有可用的模型路由，无法抽取信息库事实；先发送一条消息后再试', 409)
      await waitForAgentIdle(sessionId, controller.signal)
      const latestInput = pending[pending.length - 1]
      const currentTurn = Math.max(...pending.map(item => item.turn))
      const existingTemp = tempMemoryModule !== undefined && tempMemoryModule !== null
        && typeof tempMemoryModule.summarizeTempEntries === 'function'
        ? tempMemoryModule.summarizeTempEntries(kg.facts ?? {}, { sessionId, limit: 40 })
        : undefined
      const result = await withLlmLock(sessionId, async () => {
        const first = await extractorModule.extractFacts({
          cards: pending.map(item => ({
            id: `turn-${item.turn}`,
            turn: item.turn,
            title: item.title,
            summary: '',
            preview: item.text,
            tokens: item.tokens,
          })),
          llm: ctx.llm,
          model: target,
          sessionId,
          projectId: project.key,
          config: config.kgExtract,
          signal: controller.signal,
          existingTemp,
        })
        if (stateCardModule === undefined || stateCardModule === null) {
          return { ...first, stateResult: { card: null, source: 'unavailable', signals: null, validation: null } }
        }
        const resolved = await resolveStateCard({
          sessionId,
          projectKey: project.key,
          input: latestInput,
          extracted: first?.stateCard,
          target,
          signal: controller.signal,
        })
        return { ...first, stateResult: resolved }
      })
      const facts = Array.isArray(result?.facts) ? result.facts : []
      const factsToAdd = []
      for (const fact of facts) {
        if (fact === null || typeof fact !== 'object') continue
        if (isTemporaryKind(fact.kind)) {
          factsToAdd.push({
            ...fact,
            temporary: true,
            ownerSessionId: sessionId,
            lastSeenTurn: currentTurn,
          })
        } else {
          factsToAdd.push(fact)
        }
      }
      const stateResult = result?.stateResult ?? null
      if (stateResult?.source === 'fallback' && stateResult.card !== null) {
        factsToAdd.push(...fallbackTempFactsOf(sessionId, project.key, stateResult.signals ?? turnSignalsOf(latestInput), latestInput.turn))
      }
      const mergedOut = graphModule.mergeFacts(kg, factsToAdd, { maxFacts: config.kgMaxFacts })
      let nextKg = mergedOut !== null && typeof mergedOut === 'object' && mergedOut.graph !== undefined ? mergedOut.graph : (mergedOut ?? kg)
      // graph.mergeFacts 只返回 {facts, meta}；项目级其余段显式回挂，不能丢旧 turns。
      nextKg = {
        ...nextKg,
        turns: kg.turns ?? {},
        stats: kg.stats ?? {},
        current: kg.current ?? {},
        lifecycle: Array.isArray(kg.lifecycle) ? [...kg.lifecycle] : [],
        archive: kg.archive ?? {},
      }
      // 状态卡独立覆盖写（不经过 mergeFacts、不占 facts）。
      if (stateResult?.card !== null && stateResult?.card !== undefined) {
        nextKg.current = {
          ...(nextKg.current ?? {}),
          [sessionId]: currentRecordOf({
            sessionId,
            card: stateResult.card,
            source: stateResult.source,
            validation: stateResult.validation,
            turn: latestInput.turn,
            fallback: stateResult.source === 'fallback',
          }),
        }
      }
      let applied = { facts: nextKg.facts, removed: [], removedFacts: [] }
      if (tempMemoryModule !== undefined && tempMemoryModule !== null && typeof tempMemoryModule.applyTempLifecycle === 'function') {
        applied = tempMemoryModule.applyTempLifecycle(nextKg.facts ?? {}, {
          removedIds: Array.isArray(result?.removed) ? result.removed : [],
          currentTurn,
          keepTurns: config.kgTempKeepTurns,
          sessionId,
        })
        nextKg.facts = applied.facts
        if (applied.removedFacts.length > 0) {
          const aiRemoved = new Set(Array.isArray(result?.removed) ? result.removed : [])
          const now = Date.now()
          const tombstones = applied.removedFacts.map(fact => ({
            id: fact.id,
            kind: fact.kind,
            statement: fact.statement,
            ownerSessionId: fact.ownerSessionId ?? fact.source?.sessionId ?? '',
            reason: aiRemoved.has(fact.id) ? 'ai-remove' : (fact.kind === 'state' ? 'legacy-state' : 'ttl'),
            at: now,
            actor: 'context-manager',
            source: fact.source && typeof fact.source === 'object' ? {
              cardId: fact.source.cardId ?? '',
              turn: Number.isFinite(fact.source.turn) ? fact.source.turn : null,
              at: Number.isFinite(fact.source.at) ? fact.source.at : 0,
              sessionId: fact.source.sessionId ?? '',
            } : undefined,
          }))
          nextKg.lifecycle = [...(nextKg.lifecycle ?? []), ...tombstones].slice(-500)
        }
      }
      nextKg.turns = nextKg.turns ?? {}
      const factsByCard = new Map()
      for (const fact of factsToAdd) {
        const cardId = fact?.source?.cardId
        if (typeof cardId !== 'string' || cardId.length === 0) continue
        const bucket = factsByCard.get(cardId) ?? []
        bucket.push(fact.id)
        factsByCard.set(cardId, bucket)
      }
      for (const item of pending) {
        const factIds = factsByCard.get(`turn-${item.turn}`) ?? []
        nextKg.turns[item.turn] = {
          status: factIds.length > 0 ? 'done' : 'skipped',
          hash: String(item.text.length),
          factIds,
          at: Date.now(),
          model: `${target.provider}/${target.model}`,
          ...(item.turn === latestInput.turn && stateResult?.source !== undefined && stateResult.source !== 'unavailable'
            ? { stateSource: stateResult.source }
            : {}),
        }
      }
      if (applied.removed.length > 0 && tempMemoryModule !== undefined && tempMemoryModule !== null
        && typeof tempMemoryModule.pruneTurnFactRefs === 'function') {
        nextKg.turns = tempMemoryModule.pruneTurnFactRefs(nextKg.turns, applied.removed)
      }
      nextKg.stats = nextKg.stats ?? {}
      nextKg.stats.extractions = (Number.isFinite(nextKg.stats.extractions) ? nextKg.stats.extractions : 0) + 1
      if (result?.stats?.failed > 0) nextKg.stats.failures = (Number.isFinite(nextKg.stats.failures) ? nextKg.stats.failures : 0) + result.stats.failed
      const persisted = kgPersistShape(nextKg, kg, nextKg.turns, nextKg.stats, { current: nextKg.current, lifecycle: nextKg.lifecycle })
      try { kgStoreModule.saveKgState(project.key, persisted, { maxFacts: config.kgMaxFacts }) } catch (error) { logger.warn?.(`信息库保存失败：${errorText(error)}`) }
      const lastErrorText = result?.lastError === null || result?.lastError === undefined
        ? null
        : truncateChars(String(result.lastError.message ?? result.lastError), 300)
      {
        // 并发保护：扫描可能同时写入 analysis/scan，写前重读最新 state 再合并 graph。
        const latestState = store.read(sessionId).state
        store.save(sessionId, {
          ...latestState,
          graph: {
            ...(latestState.graph ?? {}),
            autoExtract: latestState.graph?.autoExtract ?? null,
            autoArchive: latestState.graph?.autoArchive ?? null,
            lastExtractAt: Date.now(),
            lastError: lastErrorText,
          },
        })
      }
      store.audit('kg-extract', sessionId, `turns=${pending.map(item => item.turn).join(',')} facts=${facts.length} removed=${applied.removed.length} state=${stateResult?.source ?? 'none'} failed=${result?.stats?.failed ?? 0}`)
      autoArchiveIfEnabled(sessionId, state)
      return {
        turns: pending.length,
        facts: facts.length,
        extracted: Number.isFinite(result?.stats?.extracted) ? result.stats.extracted : facts.length,
        failed: Number.isFinite(result?.stats?.failed) ? result.stats.failed : 0,
        batches: Number.isFinite(result?.stats?.batches) ? result.stats.batches : 0,
        lastError: lastErrorText,
      }
    } catch (error) {
      const message = truncateChars(errorText(error), 300)
      try {
        const latestState = store.read(sessionId).state
        store.save(sessionId, {
          ...latestState,
          graph: {
            ...(latestState.graph ?? {}),
            autoExtract: latestState.graph?.autoExtract ?? null,
            autoArchive: latestState.graph?.autoArchive ?? null,
            lastExtractAt: latestState.graph?.lastExtractAt ?? null,
            lastError: message,
          },
        })
        store.audit('kg-extract-failed', sessionId, message.slice(0, 200))
      } catch {
        /* 状态保存失败不影响原错误 */
      }
      throw error
    } finally {
      kgRuns.delete(sessionId)
    }
  }

  /** turn/end 后延迟触发图谱抽取（合并连续事件；不阻塞对话）。 */
  function scheduleKgExtract(session) {
    if (disposed || session === null || session === undefined) return
    const sessionId = session.id
    let state
    try { state = store.read(sessionId).state } catch { return }
    if (state.tracked !== true) return
    const eff = kgEffectiveOf(state)
    if (!eff.enabled || !eff.autoExtract) return
    if (kgRuns.has(sessionId)) return
    const existing = kgTimers.get(sessionId)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      kgTimers.delete(sessionId)
      if (disposed) return
      const live = ctx.sessions.get(sessionId)
      if (live === undefined) return
      const latest = store.read(sessionId).state
      if (latest.tracked !== true) return
      const latestEff = kgEffectiveOf(latest)
      if (!latestEff.enabled || !latestEff.autoExtract) return
      kgIndexPending(sessionId, { manual: false }).catch(error => {
        logger.warn?.(`自动抽取信息库事实失败：${errorText(error)}`)
      })
    }, config.kgExtractDebounceMs)
    if (typeof timer.unref === 'function') timer.unref()
    kgTimers.set(sessionId, timer)
  }

  /**
   * 丢卡/精简后的信息库补抽钩子 —— 「代码作为事件启动 → AI 识别 → 执行操作」。
   *
   * 为什么安全：KG 抽取的数据源是**原始会话事件**（kgTurnInputsOf → session.snapshotEvents），
   * 不是 surface 卡片；被 drop 的卡只是从后续请求里消失，原始事件完整保留。
   * 因此这里在丢卡后主动再调度一次抽取：未抽取的轮次会由 AI 提炼为持久事实、
   * 写入图谱并自动归档旧轮 —— 信息不会因为被精简而从长期记忆里消失。
   * @param {string} sessionId - 会话 id。
   */
  function triggerKgBackfill(sessionId) {
    try {
      if (config.kgEnabled !== true) return
      const session = ctx.sessions.get(sessionId)
      if (session === undefined || session === null) return
      scheduleKgExtract(session)
    } catch (error) {
      logger.warn?.(`丢卡后补抽图谱失败（不影响对话）：${errorText(error)}`)
    }
  }

  /** KG 状态（状态/工具共用）。 */

  /**
   * 重要信息摘要（自动归档 marker 的 pinned 摘要来源）。
   * 取固定卡与 AI 判为 important 的卡片，输出有界 snippet。
   * @param {string} sessionId - 会话 id。
   * @returns {{facts: {snippet: string, groupId: string, turn: number|null}[], count: number}}
   */
  function importantDigest(sessionId) {
    const session = requireSession(sessionId)
    const { state } = store.read(sessionId)
    const { model, priceMap } = readUnits(session)
    const grouped = groupCardsOf(model, priceMap, state)
    const facts = grouped.cards
      .filter(item => item.card.pinned === true || item.card.importance === 'important')
      .map(item => ({
        snippet: truncateChars(String(item.card.summary ?? item.card.title ?? '').trim(), 120),
        groupId: item.card.id,
        turn: Number.isFinite(item.card.turn) ? item.card.turn : null,
      }))
      .filter(fact => fact.snippet !== '')
    return { facts, count: facts.length }
  }

  /** 归档 marker 的 pinned 摘要（重要信息常驻内容；最多 12 条 snippet）。 */
  function archivePinnedDigest(sessionId) {
    try {
      const digest = importantDigest(sessionId)
      const facts = Array.isArray(digest?.facts) ? digest.facts : []
      return facts
        .slice(0, 12)
        .map(fact => (typeof fact?.snippet === 'string' ? fact.snippet : ''))
        .filter(text => text.trim() !== '')
    } catch {
      return []
    }
  }

  /** 用宿主 token-meter 口径估算 marker 消息价格（缺失时退回 archive 模块估算）。 */
  function archiveMarkerTokensOf(markerMessage, markerText) {
    try {
      if (ctx.tokenMeter !== undefined && ctx.tokenMeter !== null && typeof ctx.tokenMeter.estimateMessage === 'function') {
        const price = ctx.tokenMeter.estimateMessage(markerMessage)
        if (Number.isFinite(price) && price >= 0) return Math.round(price)
      }
    } catch {
      /* 退回固定估算 */
    }
    try {
      return archiveModule.estimateArchiveMarkerTokens(markerText)
    } catch {
      return config.stubEstimateTokens
    }
  }

  /**
   * 归档预览（只读）：计算 plan 是否可替换、覆盖证明、预计节省。
   * 不写 surface/状态；dry-run 与手动执行共用同一套口径。
   * @param {object} session - 实时 Session。
   * @param {object} kg - 项目图状态。
   * @param {object} plan - selectArchiveRange 的返回。
   * @returns {object} preview 形状（含 validation/价格）。
   */
  function archivePlanView(session, kg, plan) {
    const stats = kgStatsOf(kg)
    const base = {
      ok: true,
      replaceable: plan.replaceable === true,
      reason: plan.reason ?? null,
      fromTurn: plan.fromTurn ?? null,
      throughTurn: plan.throughTurn ?? null,
      keptTurns: plan.keptTurns ?? null,
      shadowedCount: Array.isArray(plan.shadowedSeqs) ? plan.shadowedSeqs.length : 0,
      facts: Number.isFinite(stats.facts) ? stats.facts : 0,
    }
    if (plan.replaceable !== true) return base
    const events = session.snapshotEvents()
    const surface = Array.isArray(session.surface?.nodes) ? session.surface.nodes : []
    const validation = archiveModule.validateArchivePlan({ events, surface, plan, turnStatuses: kg.turns ?? {} })
    let shadowedTokens = 0
    try {
      const priceMap = priceMapOfSession(session)
      for (const seq of plan.shadowedSeqs) shadowedTokens += priceMap.get(seq) ?? 0
    } catch {
      shadowedTokens = 0
    }
    let markerTokens = config.stubEstimateTokens
    try {
      const pinnedDigest = archivePinnedDigest(session.id)
      const markerMessage = archiveModule.buildArchiveMarkerMessage({
        fromTurn: plan.fromTurn,
        throughTurn: plan.throughTurn,
        facts: base.facts,
        archivedTokens: Math.round(shadowedTokens),
        pinnedDigest,
      })
      const markerText = Array.isArray(markerMessage?.content) && markerMessage.content[0]?.type === 'text'
        ? markerMessage.content[0].text
        : ''
      markerTokens = archiveMarkerTokensOf(markerMessage, markerText)
    } catch {
      markerTokens = config.stubEstimateTokens
    }
    return {
      ...base,
      validation: { ok: validation.ok === true, failures: Array.isArray(validation.failures) ? validation.failures : [] },
      shadowedTokens: Math.round(shadowedTokens),
      markerTokens,
      expectedSavedTokens: Math.max(0, Math.round(shadowedTokens) - markerTokens),
    }
  }

  /** surface 当前是否仍与 plan 的 shadowedSeqs 对齐（写前最后一道防呆）。 */
  function surfaceStillMatchesPlan(session, plan) {
    if (!Array.isArray(plan?.shadowedSeqs) || plan.shadowedSeqs.length === 0) return false
    const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : []
    if (!Number.isFinite(plan.fromIndex) || plan.fromIndex < 0) return false
    if (nodes.length < plan.fromIndex + plan.shadowedSeqs.length) return false
    for (let index = 0; index < plan.shadowedSeqs.length; index += 1) {
      if (nodes[plan.fromIndex + index] !== plan.shadowedSeqs[index]) return false
    }
    return true
  }

  /**
   * 手动执行归档（P1 surface 接管）：把"最近一轮之外"的旧轮次折叠成一条信息库 marker。
   *
   * 顺序（不可交换）：先 select + 六项覆盖证明 → 再 tokenMeter 精确计价 → 再**同步**
   * append `compaction/prune` + `user/message` replace（两者之间没有 await，避免孤儿 prune）
   * → 最后持久化 kg.archive 与会话状态/审计。
   *
   * 失败语义：
   * - 不可替换（没有新轮次等）：dryRun 与执行都返回 preview 形状（含 reason），不抛错；
   * - 覆盖证明失败：抛 `ARCHIVE_BLOCKED`（409，detail.failures 透传），不写 surface；
   * - tokenMeter 缺价/surface 变化：抛 `ARCHIVE_STALE/ARCHIVE_PRICING`（409），不写 surface；
   * - 写 surface 时第二个 append 失败：surface 保持不变，记录 lastError + 审计，抛 `ARCHIVE_FAILED`。
   *
   * @param {string} sessionId - 会话 id。
   * @param {{dryRun?: boolean}} [options] - dryRun=true 只返回 preview。
   * @returns {object} 执行结果或 preview 形状。
   */
  function manualArchive(sessionId, options) {
    const session = requireSession(sessionId)
    if (!kgReady() || archiveModule === undefined || archiveModule === null) {
      throw new AppError('ARCHIVE_UNAVAILABLE', '归档模块未装配', 409)
    }
    if (config.kgEnabled !== true) throw new AppError('KG_DISABLED', '信息库功能已在插件配置中关闭', 409)
    const dryRun = options !== null && typeof options === 'object' && options.dryRun === true
    const { kg, project } = kgLoadFor(session)
    const events = session.snapshotEvents()
    const surface = Array.isArray(session.surface?.nodes) ? [...session.surface.nodes] : []
    const plan = archiveModule.selectArchiveRange({
      events,
      surface,
      keepCompletedTurns: config.kgKeepCompletedTurns,
      archivedThroughTurn: kg.archive?.archivedThroughTurn ?? null,
    })

    // 不可替换 / dryRun：统一返回 preview 形状（不抛错），让 UI 直接展示原因。
    if (plan.replaceable !== true || dryRun) {
      const view = archivePlanView(session, kg, plan)
      if (!dryRun) store.audit('kg-archive-skip', sessionId, String(plan.reason ?? 'unreplaceable'))
      return { ...view, dryRun, replaced: false }
    }

    // 1) 六项覆盖证明（先全部校验，再写任何事件）。
    const validation = archiveModule.validateArchivePlan({ events, surface, plan, turnStatuses: kg.turns ?? {} })
    if (validation.ok !== true) {
      const failures = Array.isArray(validation.failures) ? validation.failures : []
      const codes = failures.map(failure => failure.code).join(',')
      store.audit('kg-archive-blocked', sessionId, codes.slice(0, 200))
      throw new AppError(
        'ARCHIVE_BLOCKED',
        `归档被覆盖证明拒绝：${failures.length > 0 ? failures.map(failure => failure.message).join('；') : '未知原因'}`,
        409,
        { failures }
      )
    }

    // 2) 精确计价（token-meter 官方口径；缺价直接拒绝，避免影子价格失真）。
    let priceMap
    let shadowedTokenCount = 0
    try {
      priceMap = priceMapOfSession(session)
      for (const seq of plan.shadowedSeqs) {
        const price = priceMap.get(seq)
        if (!Number.isFinite(price)) throw new AppError('ARCHIVE_PRICING', `tokenMeter 未给 surface seq ${seq} 定价`, 409)
        shadowedTokenCount += price
      }
    } catch (error) {
      if (error instanceof AppError) throw error
      throw new AppError('ARCHIVE_PRICING', `无法为归档区间计价：${errorText(error)}`, 409)
    }
    const shadowedTokens = Math.round(shadowedTokenCount)
    const stats = kgStatsOf(kg)
    const pinnedDigest = archivePinnedDigest(sessionId)
    let markerMessage
    let markerText = ''
    try {
      markerMessage = archiveModule.buildArchiveMarkerMessage({
        fromTurn: plan.fromTurn,
        throughTurn: plan.throughTurn,
        facts: Number.isFinite(stats.facts) ? stats.facts : 0,
        archivedTokens: shadowedTokens,
        pinnedDigest,
      })
      markerText = Array.isArray(markerMessage?.content) && markerMessage.content[0]?.type === 'text'
        ? markerMessage.content[0].text
        : ''
    } catch (error) {
      throw new AppError('ARCHIVE_MARKER', `构造归档标记失败：${errorText(error)}`, 500)
    }
    const markerTokens = archiveMarkerTokensOf(markerMessage, markerText)

    // 3) 写前最后防呆：surface 必须仍与 plan 完全对齐（本函数内没有 await，正常不会变）。
    if (!surfaceStillMatchesPlan(session, plan)) {
      throw new AppError('ARCHIVE_STALE', '归档区间已变化（会话 surface 被更新），请刷新预览后重试', 409)
    }

    // 4) 同步写：prune 与 replace 紧邻，中间没有 await；任何异常只记录不破坏 surface。
    let prune = null
    let marker = null
    try {
      prune = session.append('compaction/prune', {
        shadowedRange: { start: plan.fromSeq, end: plan.endSeq },
        shadowedSeqs: [...plan.shadowedSeqs],
        shadowedTokenCount: shadowedTokens,
      })
      marker = session.append('user/message', markerMessage, {
        surfaceOp: { op: 'replace', startSeq: plan.fromSeq, endSeq: plan.endSeq },
        sourceEventSeqs: [prune.seq, ...plan.shadowedSeqs],
      })
    } catch (error) {
      const message = truncateChars(errorText(error), 300)
      try {
        kgStoreModule.setArchiveState(kg, { lastError: message })
        kgStoreModule.saveKgState(project.key, kg, { maxFacts: config.kgMaxFacts })
      } catch {
        /* 失败记录本身失败不覆盖原错误 */
      }
      try {
        const { state } = store.read(sessionId)
        store.save(sessionId, {
          ...state,
          graph: { ...(state.graph ?? {}), lastError: message },
        })
      } catch {
        /* 会话状态写失败不覆盖原错误 */
      }
      store.audit('kg-archive-failed', sessionId, message.slice(0, 200))
      throw new AppError('ARCHIVE_FAILED', `归档写入失败：${message}`, 500, {
        pruneSeq: prune === null ? null : prune.seq,
        orphanPrune: prune !== null && marker === null
      })
    }

    // 5) 成功后持久化 archive 状态与统计数据；持久化失败不回滚 surface，但要在结果里提示。
    const savedTokens = Math.max(0, shadowedTokens - markerTokens)
    let warning = null
    try {
      kgStoreModule.setArchiveState(kg, {
        archivedThroughTurn: plan.throughTurn,
        replacementSeq: marker.seq,
        shadowedSeqs: [...plan.shadowedSeqs],
        tokensSaved: savedTokens,
        at: Date.now(),
        lastError: null
      })
      kgStoreModule.saveKgState(project.key, kg, { maxFacts: config.kgMaxFacts })
    } catch (error) {
      warning = `归档已生效但图谱状态持久化失败：${truncateChars(errorText(error), 160)}`
      logger.warn?.(`信息库归档状态保存失败：${errorText(error)}`)
    }
    try {
      const { state } = store.read(sessionId)
      store.save(sessionId, {
        ...state,
        graph: {
          ...(state.graph ?? {}),
          autoExtract: state.graph?.autoExtract ?? null,
          autoArchive: state.graph?.autoArchive ?? null,
          lastExtractAt: state.graph?.lastExtractAt ?? null,
          lastError: null
        }
      })
    } catch (error) {
      logger.warn?.(`归档后会话状态保存失败：${errorText(error)}`)
    }
    store.audit('kg-archive', sessionId, `turns=${plan.fromTurn}-${plan.throughTurn} shadowed=${plan.shadowedSeqs.length} saved=${savedTokens}`)

    return {
      ok: true,
      replaced: true,
      dryRun: false,
      fromTurn: plan.fromTurn,
      throughTurn: plan.throughTurn,
      shadowedCount: plan.shadowedSeqs.length,
      shadowedTokens,
      markerTokens,
      savedTokens,
      markerSeq: marker.seq,
      pruneSeq: prune.seq,
      archivedThroughTurn: plan.throughTurn,
      ...(warning === null ? {} : { warning })
    }
  }

  /** 同步读取当前会话的图谱（工具用；图谱不可用返回空图）。 */
  function kgReadForTools(session) {
    if (config.kgEnabled !== true) throw new AppError('KG_DISABLED', '信息库功能已在插件配置中关闭', 409)
    if (!kgReady()) throw new AppError('KG_UNAVAILABLE', '信息库模块未装配', 409)
    return kgLoadFor(session)
  }

  /* ── 结构化信息库（kb.js 视图层，替代图遍历；见 docs/structured-kb-notes.md） ── */

  /** 信息库目录（hub）：每页一行 + 计数。 */
  function kbIndex(sessionId) {
    const session = requireSession(sessionId)
    const { kg } = kgReadForTools(session)
    if (kbModule === undefined || kbModule === null || typeof kbModule.kbIndexOf !== 'function') {
      return { ok: true, pages: [], totals: { pages: 0, entries: 0 } }
    }
    return { ok: true, ...kbModule.kbIndexOf(kg, { sessionId }) }
  }

  /** 某页分节摘要。 */
  function kbDigest(sessionId, args = {}) {
    const session = requireSession(sessionId)
    const { kg } = kgReadForTools(session)
    if (kbModule === undefined || kbModule === null || typeof kbModule.kbDigestOf !== 'function') return { ok: false }
    const digest = kbModule.kbDigestOf(kg, args.scope ?? args.path ?? args.id ?? '', { sessionId })
    return digest === null ? { ok: false } : { ok: true, ...digest }
  }

  /** 读完整页面。 */
  function kbRead(sessionId, args = {}) {
    const session = requireSession(sessionId)
    const { kg } = kgReadForTools(session)
    if (kbModule === undefined || kbModule === null || typeof kbModule.kbReadPage !== 'function') return { ok: false }
    const page = kbModule.kbReadPage(kg, typeof args.id === 'string' ? args.id : '', { sessionId })
    return page === null ? { ok: false } : { ok: true, ...page }
  }

  /** 关键词检索信息库条目（工具后端；kb.js 返回数组，这里包成 {ok, query, hits}）。 */
  function kbSearch(sessionId, args = {}) {
    const session = requireSession(sessionId)
    const { kg } = kgReadForTools(session)
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    if (query === '') throw new AppError('BAD_QUERY', '缺少 query 关键词', 400)
    const limit = Number.isFinite(args.limit) ? Math.min(50, Math.max(1, Math.trunc(args.limit))) : 8
    if (kbModule === undefined || kbModule === null || typeof kbModule.kbSearch !== 'function') {
      return { ok: true, query, hits: [] }
    }
    return { ok: true, query, hits: kbModule.kbSearch(kg, query, { limit, sessionId }) }
  }

  /** 有界原文证据（工具后端）：按 source.turn 从日志渲染用户/工具/助手摘录；支持当前状态页与删除墓碑。 */
  function kgEvidence(sessionId, args = {}) {
    const session = requireSession(sessionId)
    const { kg } = kgReadForTools(session)
    const ids = Array.isArray(args.ids) ? args.ids.filter(id => typeof id === 'string' && id.length > 0).slice(0, 5) : []
    if (ids.length === 0) throw new AppError('BAD_IDS', '缺少 ids', 400)
    const maxChars = Number.isFinite(args.maxChars) ? Math.min(2000, Math.max(200, Math.trunc(args.maxChars))) : 800
    const facts = kg.facts !== null && typeof kg.facts === 'object' ? kg.facts : {}
    const events = session.snapshotEvents()
    const currentCard = kg.current !== null && typeof kg.current === 'object' ? kg.current[sessionId] : null
    const lifecycles = Array.isArray(kg.lifecycle) ? kg.lifecycle : []
    const textOfEvent = event => {
      try {
        const message = session.deriveEventMessage(event)
        return kgMessageTextOf(message)
      } catch {
        return kgMessageTextOf(event?.data?.message)
      }
    }
    const items = []
    for (const id of ids) {
      let statement = null
      let turn = null
      let cardIds = []
      let kind = ''
      let scopePath = []
      let deleted = null
      if (id.startsWith('current:')) {
        if (currentCard === null || currentCard === undefined) {
          items.push({ id, statement: null, excerpt: '（当前会话没有状态卡）', turn: null, cardIds: [] })
          continue
        }
        const field = id.slice('current:'.length)
        const values = field === 'task'
          ? [currentCard.currentTask ?? '']
          : field === 'pending'
            ? (Array.isArray(currentCard.pending) ? currentCard.pending : [])
            : field === 'error'
              ? [currentCard.lastError ?? '']
              : field === 'artifacts'
                ? (Array.isArray(currentCard.artifacts) ? currentCard.artifacts : [])
                : []
        statement = values.filter(value => typeof value === 'string' && value !== '').join('；')
        if (statement === '') {
          items.push({ id, statement: null, excerpt: '（状态卡该字段为空）', turn: null, cardIds: [] })
          continue
        }
        turn = Number.isFinite(currentCard.turn) ? currentCard.turn : null
        cardIds = typeof currentCard.sourceCardId === 'string' && currentCard.sourceCardId !== '' ? [currentCard.sourceCardId] : []
        kind = `current:${field}`
      } else {
        let fact = facts[id]
        if (fact === undefined || fact === null) {
          const tomb = [...lifecycles].reverse().find(entry => entry?.id === id)
          if (tomb === undefined) {
            items.push({ id, statement: null, excerpt: '（事实不存在或已被淘汰）', turn: null, cardIds: [] })
            continue
          }
          fact = tomb
          deleted = tomb.reason ?? 'expired'
        }
        statement = fact.statement
        kind = fact.kind
        scopePath = Array.isArray(fact.scopePath) ? fact.scopePath : []
        turn = Number.isFinite(fact.source?.turn) ? fact.source.turn : null
        cardIds = Array.isArray(fact.source?.cardIds) ? fact.source.cardIds : (fact.source?.cardId === undefined ? [] : [fact.source.cardId])
      }
      let userText = ''
      let answerText = ''
      const toolLines = []
      if (turn !== null) {
        let current = null
        for (const event of events) {
          if (event.type === 'turn/start' && Number.isFinite(event.data?.turn)) current = event.data.turn
          if (current !== turn) continue
          if (event.type === 'user/message' || event.type === 'assistant/message') {
            const text = textOfEvent(event)
            if (text === '') continue
            if (event.type === 'user/message') userText = text
            else answerText = text
            continue
          }
          if (event.type === 'tool/call') {
            const name = typeof event.data?.name === 'string' ? event.data.name : '工具'
            const argsText = typeof event.data?.arguments === 'string' ? truncateChars(event.data.arguments.replace(/\s+/gu, ' '), 200) : ''
            if (toolLines.length < 8) toolLines.push(`工具调用：${name}${argsText === '' ? '' : `(${argsText})`}`)
            continue
          }
          if (event.type === 'tool/result') {
            const text = textOfEvent(event)
            const isError = event.data?.error !== undefined || event.data?.message?.isError === true
            if (toolLines.length < 8) toolLines.push(`工具结果${isError ? '（错误）' : ''}：${truncateChars(text || '（无文本）', 240)}`)
          }
        }
      }
      const excerpt = truncateChars([
        userText === '' ? '' : `用户：${userText}`,
        toolLines.length === 0 ? '' : toolLines.join('\n'),
        answerText === '' ? '' : `助手：${answerText}`,
      ].filter(part => part !== '').join('\n\n'), maxChars)
      items.push({
        id,
        statement,
        kind,
        scopePath,
        turn,
        cardIds,
        ...(deleted === null ? {} : { deleted: true, deletedReason: deleted }),
        excerpt: excerpt === '' ? '（该轮原文不可用，可能已被内置压缩收走；可用 context_recall 尝试取回卡片）' : excerpt,
      })
    }
    return { ok: true, items, truncated: ids.length >= 5 }
  }

  /** turn/end 后自动分析调度。 */
  function handleTurnEnd(session) {
    if (disposed || session === null || session === undefined) return
    // 信息库事实抽取与扫描解耦：即使未到自动分析阈值，也按 KG 配置收集事实。
    try { scheduleKgExtract(session) } catch (error) { logger.warn?.(`自动图谱抽取调度失败：${errorText(error)}`) }
    const sessionId = session.id
    let { state } = store.read(sessionId)
    // 用户零介入：旧设计要「打开过面板」才 tracked，导致装上插件却从不自动管理。
    // 这里在第一次轮末自动跟踪该会话（只写一次），后台自动化随即接管。
    if (state.tracked !== true) {
      state = { ...state, tracked: true }
      store.save(sessionId, state)
    }
    if (state.autoScan === false) return
    if (scans.has(sessionId)) return
    let cumulative = 0
    try {
      cumulative = cumulativeTokensOf(session)
    } catch {
      return
    }
    // 触发条件（用户零介入，2026-12-02 定稿）：
    // ① 一轮结束 → 每轮结束都执行一次自动精简评估（autoPruneAfterScan，零 LLM 成本：
    //    占用超目标就按重要度压回，低于目标则只记录检查时间）；
    // ② 占用超过 autoPruneTargetPercent → 同时触发 AI 分析，分析完成后再精简到目标；
    // ③ 兼容旧语义：累计用量越过 autoScanAfterTokens 也触发一次 AI 分析（兜底）。
    let overPressure = false
    if (config.autoPrune === true) {
      try {
        const occupancy = occupancyOf(session)
        overPressure = occupancy !== null && occupancy.percent > config.autoPruneTargetPercent
      } catch { overPressure = false }
    }
    const needsScan = overPressure || cumulative > effectiveSettings(state).autoScanAfterTokens
    // 「一轮结束自动精简」：轮末无条件安排一次维护（不再因低于阈值提前 return）。
    const existing = timers.get(sessionId)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      timers.delete(sessionId)
      if (disposed) return
      const live = ctx.sessions.get(sessionId)
      if (live === undefined) return
      const latest = store.read(sessionId).state
      if (latest.tracked !== true) return
      // ① 每轮结束：先用现有分析做一次零成本的自动精简（超目标立即压回）。
      try { autoPruneAfterScan(sessionId) } catch (error) { logger.warn?.(`每轮自动精简失败：${errorText(error)}`) }
      // ②/③ 需要 AI 分析时再扫描；扫描完成会再精简一次（含本轮新卡的重要度）。
      if (needsScan && latest.autoScan !== false) {
        scanNow(sessionId, { manual: false }).catch(error => {
          logger.warn?.(`自动分析失败：${errorText(error)}`)
        })
      }
      // ④ 空闲精简：本轮结束后 N 分钟仍无新消息，把占用压到更低的空闲水位。
      scheduleIdlePrune(sessionId)
    }, config.autoScanDebounceMs)
    if (typeof timer.unref === 'function') timer.unref()
    timers.set(sessionId, timer)
  }

  /** 卸载：清 timer、取消进行中的扫描。 */
  function dispose() {
    disposed = true
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    for (const timer of idleTimers.values()) clearTimeout(timer)
    idleTimers.clear()
    for (const timer of kgTimers.values()) clearTimeout(timer)
    kgTimers.clear()
    for (const run of kgRuns.values()) {
      try { run.controller?.abort('plugin disposed') } catch { /* ignore */ }
    }
    kgRuns.clear()
    for (const running of scans.values()) {
      try {
        running.controller?.abort('plugin disposed')
      } catch {
        /* ignore */
      }
    }
    scans.clear()
  }

  return {
    config,
    status,
    track,
    manualArchive,
    kbIndex,
    kbDigest,
    kbRead,
    kbSearch,
    kgEvidence,
    dropCards,
    planPruneToTarget,
    pruneToTarget,
    recall,
    startScan,
    scanNow,
    handleTurnEnd,
    dispose,
    internals: { requireSession, readUnits, activeGroups, enrichGroup, occupancyOf, cumulativeTokensOf, resolveScanModel, kgIndexPending, resolveStateCard },
  }
}
