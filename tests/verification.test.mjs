/**
 * context-manager v2 — 独立验证与对抗测试（verifier 交付物，不是产品自带测试）。
 *
 * 立场：不信任产品模块的自述，只按任务书 v2 行为契约断言；全部用「真实」依赖：
 * 真实 cordis Context + SessionStore + session-projection + token-meter + 真实
 * lib/actions.js / groups.js / segments.js / store.js / recall.js / impl.js / scan.js。
 *
 * v2 关键口径：
 * - 卡片 = 每轮 3~6 张“阶段分组卡”（GroupCard），不是步骤单元；
 * - 丢弃 = 一张卡一次 compaction/prune（shadowedRange=首末 seq、shadowedSeqs=卡内全部
 *   seq、shadowedTokenCount=卡 tokens）+ 紧随的 user/message replace；
 * - 精确记账用 ctx.tokenMeter.measure(session).surfaceTokens 前后差 === 卡价 − 占位价
 *   （不用 contextPressure.projectedTokens：假 usage 可能让它触底为 0）；
 * - 固定区（system/message、落单 tool/result）不是可丢卡片；
 * - 固定（pins）按单元血统持久化；扫描要等 agent 空闲（beforeBatch）且只缓存 AI 结果。
 *
 * 覆盖：GroupCard 契约 / 分组规则与纯函数 / 批量与全量丢弃 /
 * 固定重要信息 / 丢弃后再增长 / 状态文件与日志重建 / 审计 / 扫描 / API 安全 / 信息泄露与
 * 限额 / 幂等与错误码 / impl 装配 / 自动分析 / 配置与规范化。
 *
 * 另有 2 个「P0 回归」用例（标 [P0]），断言（当前 lib 可能红的）关键不变量：
 *  - 固定区 system/message 夹在单元之间（真实 agent-loop in-history 形状）时分组不得跨固定区；
 *  - 恢复后的片段必须归回原 turn/表面顺序，不能被日志末尾 seq 重排。
 *
 * 运行：node --test tests/verification.test.mjs
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'

// 与产品测试隔离：DSH_HOME 指到临时目录，绝不写 ~/.dsh。
const HOME = mkdtempSync(join(tmpdir(), 'context-manager-v2-verification-'))
process.env.DSH_HOME = HOME
after(() => {
  rmSync(HOME, { recursive: true, force: true })
})

const { Context } = await import('@deepseek-ai/cordis')
const sessionModule = await import('@deepseek-ai/dsh-session')
const projectionModule = await import('@deepseek-ai/dsh-session-projection')
const tokenMeterModule = await import('@deepseek-ai/dsh-token-meter')
const llm = await import('@deepseek-ai/dsh-llm')
const { createActions, resolveConfig, DEFAULT_CONFIG } = await import('../lib/actions.js')
const storeModule = await import('../lib/store.js')
const {
  StateStore,
  stateFile,
  backupFile,
  auditFile,
  sessionsDir,
  STATE_VERSION,
  normalizeState,
  initialSessionState,
} = storeModule
const groupsModule = await import('../lib/groups.js')
const {
  groupUnits,
  groupStats,
  groupIdOf,
  DEFAULT_GROUP_CONFIG,
  resolveGroupConfig,
} = groupsModule
const segments = await import('../lib/segments.js')
const { AppError, RECALL_TOOL_NAME } = await import('../lib/util.js')
const scanModule = await import('../lib/scan.js')
const archiveModule = await import('../lib/kg-archive.js')

const { SessionId, canonicalHeader } = sessionModule
const quietLog = { info() {}, warn() {}, error() {} }

/* -------------------------------------------------------------------------- */
/* 测试基础设施                                                                */
/* -------------------------------------------------------------------------- */

/** 会话正文标记（断言 preview/审计不泄露、原文仍在日志里）。 */
const MARK = {
  system: 'SYSTEM_PROMPT_MARKER ',
  request: 'TURN1 REQUEST: 请实现上下文管理插件并跑通测试。',
  step: 'TURN1 STEP',
  final: 'TURN1 FINAL ANSWER',
  turn2: 'TURN2 REQUEST',
}

/** 真实宿主：SessionStore + session-projection + token-meter。 */
async function createHost() {
  const ctx = new Context()
  await ctx.plugin(projectionModule.default ?? projectionModule)
  await ctx.plugin(tokenMeterModule.default ?? tokenMeterModule)
  await ctx.plugin(sessionModule.default)
  return ctx
}

/** 纯文本 block。 */
function textBlock(text) {
  return { type: 'text', text }
}

/** 假扫描器（不触发 AI）：分组卡契约 + importance。 */
const fallbackScanner = {
  cardHash(card) {
    return createHash('sha1')
      .update(JSON.stringify({
        id: card.id,
        kind: card.kind,
        tokens: card.tokens,
        unitCount: card.unitCount ?? null,
        preview: card.preview ?? '',
      }))
      .digest('hex')
      .slice(0, 16)
  },
  fallbackAnalysis(card) {
    const first = String(card.preview ?? '').split('\n').find(line => line.trim().length > 0) ?? ''
    return {
      category: card.kind === 'group' ? 'goal' : 'other',
      title: (first.trim() || card.kind || '片段').slice(0, 14),
      summary: first.trim().slice(0, 48),
      importance: 'keep',
      source: 'fallback',
    }
  },
  async scanCards() {
    throw new Error('该测试不应触发扫描')
  },
}

/** 假 llm：从扫描 prompt 抠 group id 返回合法 JSON（importance 可定制）。 */
function makeFakeLlm({ importanceOf, kindOf, reasonOf, titleOf, summaryOf } = {}) {
  const state = { calls: 0, callTimes: [] }
  return {
    state,
    async *stream(options) {
      state.calls += 1
      state.callTimes.push(Date.now())
      const prompt = options?.messages?.[0]?.content?.[0]?.text ?? ''
      const ids = [...new Set(String(prompt).match(/g-[a-z]+-\d+/g) ?? [])]
      const payload = ids.map((id, index) => {
        const entry = {
          id,
          category: 'goal',
          title: typeof titleOf === 'function' ? String(titleOf(index, id)) : `AI-${id}`.slice(0, 14),
          summary: typeof summaryOf === 'function' ? String(summaryOf(index, id)) : 'AI 生成的简介',
          importance: importanceOf === undefined ? 'keep' : importanceOf(index, id),
        }
        if (typeof kindOf === 'function') {
          const kind = kindOf(index, id)
          if (kind !== undefined) entry.importanceKind = kind
        }
        if (typeof reasonOf === 'function') {
          const reason = reasonOf(index, id)
          if (reason !== undefined) entry.importanceReason = reason
        }
        return entry
      })
      yield { type: 'text-delta', index: 0, text: JSON.stringify(payload) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

/** 组装 actions（业务层）。 */
function makeActions(ctx, { scanner = fallbackScanner, config = {}, llmService, store, graph, extractor, kgStore, archive } = {}) {
  // v8：默认关闭「打开面板自动分析」，避免旧用例的 track/手动扫描被后台自动扫描干扰；
  // v8 自动分析行为由用例 45 用显式 autoScanOnOpen:true 覆盖。
  const effectiveConfig = { autoScanOnOpen: false, ...config }
  const stateStore = store ?? new StateStore(quietLog)
  const ctxView = {
    sessions: ctx.sessions,
    tokenMeter: ctx.tokenMeter,
    sessionProjections: ctx.sessionProjections,
    llm: llmService ?? { async *stream() { throw new Error('unexpected llm call') } },
    get: name => ctx.get(name),
  }
  return createActions({ ctx: ctxView, store: stateStore, scanner, graph, extractor, kgStore, archive, config: effectiveConfig, log: quietLog })
}

/** v15：KG 假模块（graph/extractor/kgStore），用于宿主层对抗验证（不依赖进行中的真实模块）。 */
function makeKgFakes(options = {}) {
  const clone = value => JSON.parse(JSON.stringify(value))
  const calls = { extract: [], save: [] }
  const state = {
    saved: clone(options.savedKg ?? { version: 1, facts: {}, edges: [], scopes: {}, turns: {}, stats: {} }),
    extractResult: clone(options.extractResult ?? { facts: [], stats: { extracted: 0, failed: 0, batches: 0 }, lastError: null }),
    extractError: options.extractError ?? null,
    extractGate: options.extractGate ?? null,
  }
  const graph = {
    graphStats(kg) {
      if (typeof options.graphStats === 'function') return options.graphStats(kg)
      const facts = kg?.facts !== null && typeof kg?.facts === 'object' ? kg.facts : {}
      return {
        facts: Object.keys(facts).length,
        edges: Array.isArray(kg?.edges) ? kg.edges.length : 0,
        scopes: kg?.scopes !== null && typeof kg?.scopes === 'object' ? Object.keys(kg.scopes).length : 0,
      }
    },
    serializeGraph(kg) {
      return {
        facts: clone(kg?.facts ?? {}),
        scopes: clone(kg?.scopes ?? {}),
        edges: clone(kg?.edges ?? {}),
      }
    },
    mergeFacts(kg, facts) {
      const next = clone(kg ?? {})
      next.facts = next.facts ?? {}
      for (const fact of Array.isArray(facts) ? facts : []) {
        if (fact !== null && typeof fact === 'object' && typeof fact.id === 'string') next.facts[fact.id] = clone(fact)
      }
      return next
    },
    computeEdges(kg) {
      return { graph: kg, edges: [] }
    },
    searchFacts(kg, query, opts = {}) {
      const facts = Object.values(kg?.facts ?? {})
      const needle = String(query).toLowerCase()
      let list = facts.filter(fact => String(fact?.statement ?? '').toLowerCase().includes(needle))
      if (Array.isArray(opts.kinds) && opts.kinds.length > 0) list = list.filter(fact => opts.kinds.includes(fact.kind))
      if (Array.isArray(opts.scopePath) && opts.scopePath.length > 0) {
        list = list.filter(fact => Array.isArray(fact.scopePath)
          && opts.scopePath.every((part, index) => fact.scopePath[index] === part))
      }
      const total = list.length
      const limit = Number.isFinite(opts.limit) ? opts.limit : 8
      return { facts: list.slice(0, limit).map(fact => ({ ...clone(fact), score: 1 })), total }
    },
    expandFacts(kg, ids, opts = {}) {
      const facts = Object.values(kg?.facts ?? {}).filter(fact => ids.includes(fact.id))
      return { facts: facts.map(fact => ({ ...clone(fact), distance: 0 })), edges: [], truncated: false }
    },
    listScopes(kg, opts = {}) {
      const scopes = kg?.scopes !== null && typeof kg?.scopes === 'object' ? kg.scopes : {}
      return Object.entries(scopes).map(([path, value]) => {
        const parts = path.split('/').filter(part => part !== '')
        return { path: parts, depth: Number.isFinite(value?.depth) ? value.depth : parts.length - 1, count: Number.isFinite(value?.count) ? value.count : 0 }
      })
    },
    scopeFacts(kg, path, opts = {}) {
      const facts = Object.values(kg?.facts ?? {})
      return facts.filter(fact => Array.isArray(fact.scopePath)
        && (path ?? []).every((part, index) => fact.scopePath[index] === part))
        .slice(0, Number.isFinite(opts.limit) ? opts.limit : 5)
    },
  }
  const extractor = {
    async extractFacts(args) {
      calls.extract.push(clone(args))
      if (state.extractGate !== null && state.extractGate !== undefined) await state.extractGate
      if (state.extractError !== null && state.extractError !== undefined) throw state.extractError
      return clone(state.extractResult)
    },
  }
  const kgStore = {
    projectKeyOf() {
      return { key: options.projectKey ?? 'proj-test', label: options.projectLabel ?? 'Test Project' }
    },
    loadKgState() {
      return { state: clone(state.saved), recovered: false }
    },
    setArchiveState(kg, patch) {
      kg.archive = { ...(kg.archive ?? {}), ...clone(patch ?? {}) }
      return kg
    },
    saveKgState(key, kg) {
      state.saved = clone(kg)
      calls.save.push({ key, kg: clone(kg) })
    },
  }
  return { graph, extractor, kgStore, calls, state }
}

/** v15：构造一条 KG 事实（extract 输出/持久化形状）。 */
function kgFact(id, overrides = {}) {
  return {
    id,
    statement: `事实 ${id}`,
    kind: 'decision',
    scopePath: ['proj'],
    confidence: 0.8,
    source: { turn: 1, cardId: `turn-1`, cardIds: [`turn-1`] },
    ...overrides,
  }
}

/** v3 起默认保护当前轮；需要丢弃末轮卡的 v2 回归用例显式关闭保护。 */
const FREE_PROTECT = { protectLastTurn: false }

/** 追加一个 assistant 步骤（可带工具调用/结果/usage）。 */
function appendStep(session, { turn, step, body, toolCallId, toolResult, usage }) {
  session.append('step/start', { turn, step })
  const content = [textBlock(body)]
  if (toolCallId !== undefined) {
    content.push({ type: 'tool-call', id: toolCallId, name: 'read', arguments: JSON.stringify({ path: 'a.ts' }) })
  }
  session.append('assistant/message', {
    turn,
    step,
    message: llm.createAssistantMessage({ content, source: { provider: 'mock', model: 'mock' } }),
    stream: [],
    usage,
  }, { surfaceOp: 'append' })
  if (toolCallId !== undefined) {
    session.append('tool/result', {
      turn,
      step,
      message: llm.createToolResultMessage({
        callId: toolCallId,
        content: [textBlock(toolResult)],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
  }
  session.append('step/end', { turn, step })
}

/**
 * 干净会话（单一 system/message 在 node 0）：
 * turn1 = 用户请求 + steps 个工具步 + 纯文本最终答复。
 * 默认 steps=8 / resultRepeat=900 → 默认 8K 预算下每轮 5 张阶段卡。
 */
function seedRich(ctx, id, { steps = 8, resultRepeat = 900 } = {}) {
  const session = ctx.sessions.create(SessionId(id))
  session.append('request/header', {
    header: canonicalHeader({ config: { provider: 'mock', model: 'mock' } }),
    reason: 'initial',
  })
  session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: 200_000 })

  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('system/message', {
    turn: 1,
    step: 1,
    message: llm.createSystemMessage(MARK.system.repeat(40)),
  }, { surfaceOp: 'append' })
  session.append('user/message', llm.createUserMessage({
    content: [textBlock(`${MARK.request} `.repeat(4))],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  for (let index = 0; index < steps; index += 1) {
    appendStep(session, {
      turn: 1,
      step: index + 2,
      body: `${MARK.step} ${index}：读取并修改文件。`.repeat(6),
      toolCallId: `call_${index}`,
      toolResult: `FILE CONTENT ${index} `.repeat(resultRepeat),
      usage: { inputTokens: 10_000 + index * 100, outputTokens: 200 },
    })
  }
  appendStep(session, {
    turn: 1,
    step: steps + 2,
    body: `${MARK.final}：插件已实现并通过全部测试。`.repeat(4),
    usage: { inputTokens: 12_000, outputTokens: 300 },
  })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return session
}

/** 超长输出会话：8 个超大 tool/result（最后一个尾部埋秘密标记），用于限额/泄露测试。 */


/** 追加一个简单轮次：user 请求 + 纯文本 assistant 最终答复（= 2 张卡）。 */
function appendSimpleTurn(session, turn) {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  if (turn === 1) {
    session.append('system/message', { turn, step: 1, message: llm.createSystemMessage('SYS '.repeat(20)) }, { surfaceOp: 'append' })
  }
  session.append('user/message', llm.createUserMessage({
    content: [textBlock(`${MARK.turn2} ${turn} `.repeat(20))],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  appendStep(session, {
    turn,
    step: 2,
    body: `TURN${turn} ANSWER：完成。`.repeat(10),
    usage: { inputTokens: 1_000, outputTokens: 20 },
  })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

/** 多轮简单会话（每轮 2 张卡，用于撤销栈上限等）。 */
function seedSimpleTurns(ctx, id, turns) {
  const session = ctx.sessions.create(SessionId(id))
  session.append('request/header', {
    header: canonicalHeader({ config: { provider: 'mock', model: 'mock' } }),
    reason: 'initial',
  })
  session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: 200_000 })
  for (let turn = 1; turn <= turns; turn += 1) appendSimpleTurn(session, turn)
  return session
}

/**
 * 真实形状会话：每个 step 前 append 一条变化的 system/message（agent-loop 对
 * in-history 模型的正常行为），用于 P0 回归「分组跨固定区节点」。
 */
function seedSystemUpdates(ctx, id, { steps = 4 } = {}) {
  const session = ctx.sessions.create(SessionId(id))
  session.append('request/header', {
    header: canonicalHeader({ config: { provider: 'mock', model: 'mock' } }),
    reason: 'initial',
  })
  session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: 200_000 })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('system/message', {
    turn: 1,
    step: 1,
    message: llm.createSystemMessage('SYS v0 '.repeat(20)),
  }, { surfaceOp: 'append' })
  session.append('user/message', llm.createUserMessage({
    content: [textBlock(MARK.request)],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  for (let index = 0; index < steps; index += 1) {
    session.append('step/start', { turn: 1, step: index + 2 })
    session.append('system/message', {
      turn: 1,
      step: index + 2,
      message: llm.createSystemMessage(`SYS v${index + 1} `.repeat(20)),
    }, { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step: index + 2,
      message: llm.createAssistantMessage({
        content: [
          textBlock(`${MARK.step} ${index} `.repeat(4)),
          { type: 'tool-call', id: `call_${index}`, name: 'read', arguments: '{"path":"a.ts"}' },
        ],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
      usage: { inputTokens: 1_000, outputTokens: 50 },
    }, { surfaceOp: 'append' })
    session.append('tool/result', {
      turn: 1,
      step: index + 2,
      message: llm.createToolResultMessage({
        callId: `call_${index}`,
        content: [textBlock(`FILE CONTENT ${index} `.repeat(40))],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: index + 2 })
  }
  session.append('step/start', { turn: 1, step: steps + 2 })
  session.append('system/message', {
    turn: 1,
    step: steps + 2,
    message: llm.createSystemMessage(`SYS v${steps + 1} `.repeat(20)),
  }, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1,
    step: steps + 2,
    message: llm.createAssistantMessage({
      content: [textBlock(MARK.final)],
      source: { provider: 'mock', model: 'mock' },
    }),
    stream: [],
    usage: { inputTokens: 900, outputTokens: 20 },
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: steps + 2 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return session
}

/* ------------------------------- 断言工具 -------------------------------- */

/** 错误断言：调用必须抛 AppError。 */
function expectAppError(fn, { code, status } = {}) {
  let error
  try {
    fn()
  } catch (thrown) {
    error = thrown
  }
  assert.ok(error !== undefined, '应抛出 AppError，但调用成功返回')
  assert.ok(error instanceof AppError, `应抛 AppError，实际 ${error?.name}: ${error?.message}`)
  if (code !== undefined) assert.equal(error.code, code, `错误码应为 ${code}，实际 ${error.code}（${error.message}）`)
  if (status !== undefined) assert.equal(error.status, status, `HTTP 状态应为 ${status}，实际 ${error.status}`)
  return error
}

/** 当前 surface 的 seq→启发式价格表。 */
function priceMapOf(ctx, session) {
  const map = new Map()
  for (const node of ctx.tokenMeter.measure(session).nodes) map.set(node.seq, node.heuristicTokens)
  return map
}

/** 当前 surface 的官方总价（精确记账基准）。 */
function surfaceTokensOf(ctx, session) {
  return ctx.tokenMeter.measure(session).surfaceTokens
}

/** v4：与服务端同口径的“占位替换节点”精确价格（token-meter 固定估算器）。 */


/** 用更大的 surface replace 把某张已丢弃卡的占位收走（模拟内置自动压缩）。 */


/** 一组 seq 的价格合计。 */
function sumOf(priceMap, seqs) {
  let total = 0
  for (const seq of seqs) total += priceMap.get(seq) ?? 0
  return total
}

/** append-origin（人类对话记录来源）事件数。 */
function appendOriginCount(session) {
  return session.snapshotEvents().filter(event => event.surfaceOp === 'append').length
}

/** 读审计文本（文件不存在返回空串，避免隔离运行时 ENOENT）。 */
function auditText() {
  try {
    return readFileSync(auditFile(), 'utf8')
  } catch {
    return ''
  }
}

/** 没有配对替换的孤儿 compaction/prune（事务失败污染日志的证据）。 */
function orphanPrunes(session, sinceSeq = 0) {
  const events = session.snapshotEvents()
  const orphans = []
  for (const event of events) {
    if (event.seq < sinceSeq) continue
    if (event.type !== 'compaction/prune') continue
    const next = events[event.seq + 1]
    if (next === undefined || next.surfaceOp === undefined
      || typeof next.surfaceOp !== 'object' || next.surfaceOp.op !== 'replace') {
      orphans.push(event.seq)
    }
  }
  return orphans
}

/** 断言分组卡的 range 是合法的连续 surface 切片（组内不得夹固定区节点/乱序）。 */
function assertContiguousCard(session, card) {
  const nodes = [...session.surface.nodes]
  const startIdx = nodes.indexOf(card.startSeq)
  const endIdx = nodes.indexOf(card.endSeq)
  assert.ok(startIdx >= 0, `卡片 ${card.id} 的 startSeq ${card.startSeq} 不在当前 surface 上`)
  assert.ok(endIdx >= 0, `卡片 ${card.id} 的 endSeq ${card.endSeq} 不在当前 surface 上`)
  assert.ok(startIdx <= endIdx,
    `卡片 ${card.id} 的 range 非法：startSeq ${card.startSeq} 在 surface 位置 ${startIdx}，`
    + `endSeq ${card.endSeq} 在位置 ${endIdx}（start 在 end 之后，通常是恢复片段按日志 seq 重排导致）`)
  const slice = nodes.slice(startIdx, endIdx + 1)
  assert.deepEqual([...card.seqs], slice,
    `卡片 ${card.id} 的 seqs 必须精确等于表面连续切片（中间夹固定区节点会导致 drop 事务失败）`)
}

/** 断言每个 compaction/prune 后都紧邻一个 surface replace（且 source/range 对得上）。 */
function assertPrunePairs(session, sinceSeq, expectedPairs) {
  const events = session.snapshotEvents()
  const prunes = events.filter(event => event.seq >= sinceSeq && event.type === 'compaction/prune')
  assert.equal(prunes.length, expectedPairs, `应有 ${expectedPairs} 对 prune/replace，实际 ${prunes.length} 个 prune`)
  for (const prune of prunes) {
    const next = events[prune.seq + 1]
    assert.ok(next !== undefined, `prune(seq=${prune.seq}) 后必须紧跟替换事件`)
    assert.equal(next.surfaceOp?.op, 'replace', `prune(seq=${prune.seq}) 的下一个事件必须是 surface replace`)
    assert.deepEqual(next.sourceEventSeqs, prune.data.shadowedSeqs)
    assert.equal(next.surfaceOp.startSeq, prune.data.shadowedRange.start)
    assert.equal(next.surfaceOp.endSeq, prune.data.shadowedRange.end)
  }
  assert.deepEqual(orphanPrunes(session, sinceSeq), [], '日志里不得存在没有配对替换的孤儿 prune')
}

/** 新实例读磁盘状态。 */
function readStateFromDisk(sessionId) {
  return new StateStore(quietLog).read(sessionId)
}

/** 等待条件成立。 */
async function waitFor(check, timeoutMs = 4_000, intervalMs = 10) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await check()) return true
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  return false
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 按轮次分桶。 */
function cardsByTurn(cards) {
  const map = new Map()
  for (const card of cards) {
    if (!map.has(card.turn)) map.set(card.turn, [])
    map.get(card.turn).push(card)
  }
  return map
}

/* -------------------------------------------------------------------------- */
/* 1. 卡片契约                                                                 */
/* -------------------------------------------------------------------------- */

test('1. GroupCard 契约：字段完整、counts 正确、每轮 ≤6、固定区单独列出', async () => {
  const ctx = await createHost()
  const session = seedRich(ctx, 'verify-v3-contract')
  appendSimpleTurn(session, 2) // 两轮：turn1 历史轮可丢、turn2 当前轮受保护
  const actions = makeActions(ctx)
  try {
    const status = actions.status(session.id)
    assert.equal(status.ok, true)
    assert.equal(status.session.id, session.id)

    // counts：units 是原始步骤单元数，groups 是阶段卡数，turns 是轮次数。
    assert.ok(status.counts !== undefined)
    assert.equal(status.counts.groups, status.cards.length + status.pinned.length)
    assert.equal(status.counts.dropped, status.dropped.length)
    assert.equal(status.counts.pinned, status.pinned.length)
    assert.ok(status.counts.units > status.counts.groups, '阶段卡应远少于步骤单元')
    assert.equal(status.counts.turns, 2)

    // 每轮 ≤6 张（默认 maxGroupsPerTurn=6，干净会话必须满足）。
    for (const [turn, cards] of cardsByTurn(status.cards)) {
      assert.ok(cards.length <= 6, `第 ${turn} 轮阶段卡应 ≤6，实际 ${cards.length}`)
    }
    assert.ok(status.cards.length >= 3, '长轮次至少应切成 3 张阶段卡')

    // GroupCard 字段契约 + 逐卡价格必须与 token-meter 官方口径一致。
    const priceMap = priceMapOf(ctx, session)
    for (const card of status.cards) {
      assertGroupCardShape(card)
      assert.equal(card.dropped, false)
      assert.equal(card.pinned, false)
      assert.equal(card.restorable, false)
      assert.ok(Object.hasOwn(card, 'protected'), 'GroupCard 应有 protected 字段')
      assert.ok(Object.hasOwn(card, 'protectedReason'))
      if (card.turn === status.maxTurn) {
        assert.equal(card.protected, true, '默认 protectLastTurn=true：当前轮卡必须 protected')
        assert.equal(card.droppable, false, '当前轮卡 droppable 必须为 false')
        assert.equal(typeof card.protectedReason, 'string')
        assert.ok(card.protectedReason.length > 0)
      } else {
        assert.equal(card.protected, false, '历史轮卡不应被保护')
        assert.equal(card.droppable, true)
        assert.equal(card.protectedReason, null)
      }
      assert.equal(card.analyzed, false)
      assert.equal(card.analysisSource, 'fallback')
      // v12：importanceKind/importanceReason/importanceSource/manual wire 契约 + 一致性。
      const IMPORTANT_KINDS = ['directive', 'constraint', 'architecture', 'decision', 'deliverable']
      const ALL_KINDS = [...IMPORTANT_KINDS, 'feedback', 'process', 'tool', 'noise']
      assert.ok(['manual', 'rule', 'ai', 'fallback'].includes(card.importanceSource),
        `importanceSource 非法：${card.importanceSource}`)
      assert.equal(typeof card.firstUserRequest, 'boolean')
      assert.equal(typeof card.hasUserRequest, 'boolean')
      assert.equal(typeof card.manual, 'boolean')
      assert.equal(card.manual, false)
      assert.ok(card.importanceKind === null || ALL_KINDS.includes(card.importanceKind),
        `importanceKind 非法：${card.importanceKind}`)
      if (card.importanceKind !== null) {
        if (IMPORTANT_KINDS.includes(card.importanceKind)) assert.equal(card.importance, 'important')
        else if (card.importanceKind === 'feedback') assert.notEqual(card.importance, 'noisy')
        else assert.notEqual(card.importance, 'important')
      }
      assert.ok(card.importanceReason === null
        || (typeof card.importanceReason === 'string' && card.importanceReason.length > 0 && card.importanceReason.length <= 80),
      `importanceReason 必须为 null 或 ≤80 字非空字符串：${card.importanceReason}`)
      assert.equal(typeof card.ruleReason === 'string' || card.ruleReason === null, true)
      if (card.firstUserRequest === true) {
        assert.equal(card.importance, 'important')
        assert.equal(card.importanceSource, 'rule')
        assert.equal(card.importanceKind, 'directive')
        assert.ok(String(card.ruleReason).includes('项目整体指示'), `ruleReason 应说明项目整体指示：${card.ruleReason}`)
        assert.equal(card.hasUserRequest, true)
      } else {
        // test 1 用轻量 fallbackScanner（无 kind/reason），非首条卡应为 fallback keep。
        assert.equal(card.importance, 'keep')
        assert.equal(card.importanceSource, 'fallback')
        assert.equal(card.ruleReason, null)
      }
      assert.ok(Object.hasOwn(card, 'pinSource'), 'GroupCard 应有 pinSource 字段（未固定为 null）')
      assert.equal(card.pinSource, null)
      assert.ok(card.tokens > 0)
      assert.equal(card.keptTokens, card.tokens)
      assert.equal(card.droppedTokens, 0)
      assert.equal(card.unitCount, card.units.length)
      assert.equal(card.keptUnitCount, card.unitCount)
      assert.equal(card.droppedUnitCount, 0)
      assert.equal(card.tokens, card.units.reduce((total, unit) => total + unit.tokens, 0))
      assert.equal(card.tokens, sumOf(priceMap, card.seqs), '卡片 tokens 必须等于官方逐节点价格和')
      assert.equal(card.startSeq, card.seqs[0])
      assert.equal(card.endSeq, card.seqs[card.seqs.length - 1])
      assert.equal(card.id, `g-${card.units[0].lineage}`, 'groupIdOf = g-<首单元 lineage>')
      assert.equal(card.lineage, card.id)
      for (const unit of card.units) {
        assert.equal(typeof unit.id, 'string')
        assert.equal(typeof unit.lineage, 'string')
        assert.equal(typeof unit.kind, 'string')
        assert.equal(typeof unit.role, 'string')
        assert.ok(Number.isFinite(unit.tokens))
        assert.equal(typeof unit.title, 'string')
      }
      assertContiguousCard(session, card)
    }

    // v3 新增：settings / maxTurn / limits.maxPinned。
    assert.deepEqual(status.settings, {
      protectLastTurn: true,
      autoScanEnabled: true,
      stubEstimateTokens: DEFAULT_CONFIG.stubEstimateTokens,
      maxPinned: DEFAULT_CONFIG.maxPinned,
      maxGroupsPerTurn: DEFAULT_CONFIG.group.maxGroupsPerTurn,
      autoScanAfterTokens: DEFAULT_CONFIG.autoScanAfterTokens,
      autoScanOnOpen: false,
      autoPinMax: DEFAULT_CONFIG.autoPinMax,
      defaults: {
        protectLastTurn: DEFAULT_CONFIG.protectLastTurn,
        autoScanAfterTokens: DEFAULT_CONFIG.autoScanAfterTokens,
        maxGroupsPerTurn: DEFAULT_CONFIG.group.maxGroupsPerTurn,
        maxPinned: DEFAULT_CONFIG.maxPinned,
        autoPinMax: DEFAULT_CONFIG.autoPinMax,
      },
    })
    assert.equal(status.maxTurn, 2)
    assert.equal(status.limits.maxPinned, DEFAULT_CONFIG.maxPinned)
    assert.equal(status.limits.pinnedTruncated, false)
    const turn1Count = status.cards.filter(card => card.turn === 1).length
    assert.ok(turn1Count >= 3 && turn1Count <= 6, `turn1 阶段卡应 3~6 张，实际 ${turn1Count}`)
    assert.equal(status.cards.length, turn1Count + 2, 'turn2（当前轮）应有 2 张卡')

    // 固定区：system 提示词不是可丢卡片，单独列出且仍在 node 0。
    assert.equal(status.fixed.systemCards.length, 1)
    assert.equal(status.fixed.systemCards[0].droppable, false)
    assert.deepEqual([...session.surface.nodes][0], status.fixed.systemCards[0].startSeq)
    assert.equal(session.eventAt(status.fixed.systemCards[0].startSeq).type, 'system/message')

    // 空态：托盘/固定/收益/限额/占用。
    assert.deepEqual(status.dropped, [])
    assert.deepEqual(status.pinned, [])
    assert.equal(status.savings.droppedCards, 0)
    assert.equal(status.limits.truncated, false)
    assert.ok(status.occupancy !== null && status.occupancy.usedTokens > 0)
    assert.equal(status.occupancy.contextWindow, 200_000)
  } finally {
    actions.dispose()
  }
})

/* -------------------------------------------------------------------------- */
/* 1b. 死代码清理后的 API 面（撤销/恢复/前端专用 status 字段不再暴露）            */
/* -------------------------------------------------------------------------- */

test('1b. API 面收敛：撤销/恢复/人工操作入口与 status 前端专用字段已删除，后台自动化是唯一路径', async () => {
  const ctx = await createHost()
  const session = seedRich(ctx, 'verify-api-surface')
  const actions = makeActions(ctx)
  try {
    for (const name of ['undo', 'restoreCards', 'restoreGroup', 'pinGroup', 'setImportance', 'setSetting']) {
      assert.equal(actions[name], undefined, `已删除的人工/撤销入口不应再暴露：${name}`)
    }
    const status = actions.status(session.id)
    for (const field of ['undo', 'forecast', 'warning']) {
      assert.equal(Object.hasOwn(status, field), false, `status 不应再包含前端专用字段：${field}`)
    }
    // 后台自动化入口必须保留。
    for (const name of ['status', 'dropCards', 'planPruneToTarget', 'pruneToTarget', 'scanNow', 'startScan', 'recall', 'handleTurnEnd', 'dispose']) {
      assert.equal(typeof actions[name], 'function', `后台自动化/取回原文入口必须保留：${name}`)
    }
    for (const name of ['kbIndex', 'kbDigest', 'kbRead', 'kbSearch', 'kgEvidence', 'manualArchive']) {
      assert.equal(typeof actions[name], 'function', `信息库/归档入口必须保留：${name}`)
    }
    assert.equal(typeof actions.config.autoPrune, 'boolean')
    assert.equal(typeof actions.config.autoPruneTargetPercent, 'number')
  } finally {
    actions.dispose()
  }
})

/** GroupCard wire 契约断言。 */
function assertGroupCardShape(card) {
  const required = [
    'id', 'lineage', 'kind', 'role', 'turn', 'title', 'summary', 'category', 'importance',
    'analyzed', 'analysisSource', 'tokens', 'keptTokens', 'droppedTokens', 'unitCount',
    'keptUnitCount', 'droppedUnitCount', 'startSeq', 'endSeq', 'seqs', 'time', 'toolNames',
    'hasImage', 'hasFile', 'droppable', 'dropped', 'restorable', 'pinned', 'preview', 'units',
  ]
  // v11 新字段只在活卡片（status.cards/pinned）的 wire 契约里；dropped 卡不要求。
  const activeOnly = ['importanceSource', 'ruleReason', 'firstUserRequest', 'hasUserRequest',
    'importanceKind', 'importanceReason', 'manual']
  if (card.dropped !== true) {
    for (const key of activeOnly) assert.ok(Object.hasOwn(card, key), `GroupCard 缺少字段 ${key}（card=${card.id}）`)
  }
  for (const key of required) assert.ok(Object.hasOwn(card, key), `GroupCard 缺少字段 ${key}（card=${card.id}）`)
  assert.equal(card.kind, 'group')
  assert.equal(card.role, 'mixed')
  assert.match(card.id, /^g-[a-z]+-\d+$/)
  assert.ok(Array.isArray(card.seqs) && card.seqs.length >= 1)
  assert.ok(Array.isArray(card.units) && card.units.length >= 1)
  assert.ok(Array.isArray(card.toolNames))
  assert.equal(typeof card.preview, 'string')
  assert.equal(typeof card.title, 'string')
  assert.equal(typeof card.summary, 'string')
}

/* -------------------------------------------------------------------------- */
/* 2. 分组规则（status 级）                                                     */
/* -------------------------------------------------------------------------- */

test('2. 分组规则：leading 用户请求合并、final answer 独立、中间按预算、按轮分组、确定性', async () => {
  const ctx = await createHost()
  const session = seedRich(ctx, 'verify-v2-grouping')
  const actions = makeActions(ctx)
  try {
    const status = actions.status(session.id)
    const groups = cardsByTurn(status.cards).get(1)
    assert.ok(Array.isArray(groups))

    // leading：第一张卡必须是用户请求（开头连续 user 单元合并），且不含中间步骤。
    const leading = groups[0]
    assert.ok(leading.units.length >= 1)
    assert.ok(leading.units.every(unit => unit.kind === 'user'), 'leading 组只应包含开头连续 user 单元')
    assert.ok(leading.preview.includes(MARK.request.slice(0, 12)))
    assert.equal(leading.startSeq, status.cards[0].startSeq)

    // final answer：最后一张卡必须是独立的最终答复（纯文本 assistant 单元）。
    const final = groups[groups.length - 1]
    assert.equal(final.units.length, 1)
    assert.equal(final.units[0].kind, 'assistant')
    assert.ok(final.preview.includes(MARK.final))

    // 中间组只包含非 user 单元，且按 surface 顺序排列。
    for (const middle of groups.slice(1, -1)) {
      assert.ok(middle.units.every(unit => unit.kind !== 'user'))
      assert.equal(middle.unitCount, middle.units.length)
    }
    const starts = status.cards.map(card => card.startSeq)
    assert.deepEqual(starts, [...starts].sort((left, right) => left - right))
    for (const card of status.cards) assertContiguousCard(session, card)

    // 确定性：同一会话连续两次 status 分组完全一致（不依赖 AI/缓存）。
    const again = actions.status(session.id)
    assert.deepEqual(
      again.cards.map(card => [card.id, card.startSeq, card.endSeq, card.unitCount, card.tokens]),
      status.cards.map(card => [card.id, card.startSeq, card.endSeq, card.unitCount, card.tokens]),
    )
  } finally {
    actions.dispose()
  }
})

/* -------------------------------------------------------------------------- */
/* 3. groups 纯函数                                                            */
/* -------------------------------------------------------------------------- */

test('3. groups 纯函数：确定性/不丢单元/≤max/groupIdOf/小段合并/多轮与单单元', () => {
  const unit = (index, overrides = {}) => ({
    id: `a-${index}`,
    lineage: `a-${index}`,
    kind: 'assistant',
    role: 'assistant',
    turn: 1,
    tokens: 1_000,
    startSeq: index,
    endSeq: index,
    seqs: [index],
    chars: 10,
    time: 1,
    toolNames: [],
    hasImage: false,
    hasFile: false,
    preview: `preview ${index}`,
    isFinalAnswer: false,
    ...overrides,
  })

  const cases = {
    single: [unit(1, { kind: 'user', role: 'user' })],
    allUser: [unit(1, { kind: 'user', role: 'user' }), unit(2, { kind: 'user', role: 'user' })],
    multiTurn: [unit(1, { kind: 'user', role: 'user' }), unit(2, { turn: 2 }), unit(3, { turn: 2 })],
    allAssistant: [unit(1), unit(2)],
  }
  for (const [name, units] of Object.entries(cases)) {
    const first = groupUnits(units, DEFAULT_GROUP_CONFIG)
    const second = groupUnits(units, DEFAULT_GROUP_CONFIG)
    assert.deepEqual(
      first.map(group => [groupIdOf(group), group.units.map(item => item.id)]),
      second.map(group => [groupIdOf(group), group.units.map(item => item.id)]),
      `${name}: 相同输入两次分组必须完全一致`,
    )
    const flat = first.flatMap(group => group.units.map(item => item.id))
    assert.deepEqual(flat, units.map(item => item.id), `${name}: 分组不得丢失/重排单元`)
    for (const group of first) {
      assert.equal(group.turn, group.units[0].turn)
      assert.equal(groupIdOf(group), `g-${group.units[0].lineage}`)
      const stats = groupStats(group)
      assert.equal(stats.unitCount, group.units.length)
      assert.equal(stats.tokens, group.units.reduce((total, item) => total + item.tokens, 0))
      assert.equal(stats.startSeq, group.units[0].startSeq)
      assert.equal(stats.endSeq, group.units[group.units.length - 1].endSeq)
    }
  }

  // 每轮 ≤ maxGroupsPerTurn（max=4 时，多中间单元必须被合并到 4 张）。
  const manyUnits = [
    unit(1, { kind: 'user', role: 'user' }),
    ...Array.from({ length: 8 }, (_, index) => unit(index + 2, { tokens: 5_000 })),
    unit(10, { isFinalAnswer: true }),
  ]
  const capped = groupUnits(manyUnits, { ...DEFAULT_GROUP_CONFIG, maxGroupsPerTurn: 4 })
  assert.ok(capped.length <= 4, `maxGroupsPerTurn=4 时实际分组 ${capped.length}`)
  assert.equal(capped.flatMap(group => group.units).length, manyUnits.length)

  // 小碎段合并：minGroupTokens 很大时，中间碎段必须合并成一张。
  const merged = groupUnits(manyUnits, {
    ...DEFAULT_GROUP_CONFIG,
    maxGroupsPerTurn: 6,
    minGroupTokens: 100_000,
  })
  const middleGroups = merged.filter(group => group.units[0].kind !== 'user' && !group.units.some(item => item.isFinalAnswer))
  assert.equal(middleGroups.length, 1, '小于 minGroupTokens 的碎段应合并进相邻段')
  assert.equal(merged[0].units[0].kind, 'user', 'leading 用户组必须保持第一张')
  assert.equal(merged[merged.length - 1].units[0].isFinalAnswer, true, 'final answer 必须保持最后一张')

  // 全部 user 的一轮 → 合并成 1 张。
  const allUser = groupUnits([unit(1, { kind: 'user', role: 'user' }), unit(2, { kind: 'user', role: 'user' })])
  assert.equal(allUser.length, 1)
  assert.equal(allUser[0].units.length, 2)

  // resolveGroupConfig：非法值回落默认。
  const resolved = resolveGroupConfig({ maxGroupsPerTurn: 0, groupTokenBudget: -5, minGroupTokens: 2.9, previewChars: 1 })
  assert.equal(resolved.maxGroupsPerTurn, DEFAULT_GROUP_CONFIG.maxGroupsPerTurn)
  assert.equal(resolved.groupTokenBudget, DEFAULT_GROUP_CONFIG.groupTokenBudget)
  assert.equal(resolved.minGroupTokens, 2)
  assert.equal(resolved.previewChars, 1)
  assert.equal(resolveGroupConfig(null).maxGroupsPerTurn, DEFAULT_GROUP_CONFIG.maxGroupsPerTurn)
  assert.equal(resolveGroupConfig({ maxGroupsPerTurn: 2 }).maxGroupsPerTurn, 3, 'maxGroupsPerTurn 必须 clamp 到 ≥3')
})

/* -------------------------------------------------------------------------- */
/* 4. 批量丢弃精确记账                                                          */
/* -------------------------------------------------------------------------- */

test('4. 批量丢弃：一张卡一次 prune+replace、逐对相邻、ΔsurfaceTokens === Σ卡价−Σ占位价', async () => {
  const ctx = await createHost()
  const session = seedRich(ctx, 'verify-v2-batch-drop')
  const actions = makeActions(ctx, { config: { protectLastTurn: false } })
  try {
    const before = actions.status(session.id)
    const targets = [before.cards[0], before.cards[1]]
    assert.equal(targets[0].unitCount, 1)
    assert.ok(targets[1].unitCount > 1)
    const priceBefore = priceMapOf(ctx, session)
    const surfaceBefore = surfaceTokensOf(ctx, session)
    const nodesBefore = [...session.surface.nodes]
    const eventsBefore = session.snapshotEvents().length
    const appendBefore = appendOriginCount(session)
    for (const card of targets) assert.equal(card.tokens, sumOf(priceBefore, card.seqs))

    const after = actions.dropCards(session.id, targets.map(card => card.id))
    assert.equal(session.snapshotEvents().length - eventsBefore, 2 * targets.length, '每张卡一次 prune + 一次 replace')
    assertPrunePairs(session, eventsBefore, targets.length)

    // range/seqs/tokenCount/sourceEventSeqs 逐项精确。
    const events = session.snapshotEvents()
    const prunes = events.filter(event => event.seq >= eventsBefore && event.type === 'compaction/prune')
    for (const [index, prune] of prunes.entries()) {
      const target = targets[index]
      const replacement = events[prune.seq + 1]
      assert.deepEqual(prune.data.shadowedRange, { start: target.startSeq, end: target.endSeq })
      assert.deepEqual(prune.data.shadowedSeqs, target.seqs)
      assert.equal(prune.data.shadowedTokenCount, target.tokens)
      assert.equal(replacement.type, 'user/message', '占位替换必须是 user/message')
      assert.deepEqual(replacement.surfaceOp, { op: 'replace', startSeq: target.startSeq, endSeq: target.endSeq })
      assert.deepEqual(replacement.sourceEventSeqs, target.seqs)
      const stub = segments.parseStubEvent(replacement)
      assert.ok(stub !== null, '替换内容必须是 <context-pruned> 占位')
      assert.equal(stub.cardId, target.id)
      assert.equal(stub.tokens, target.tokens)
    }

    // surface 节点数：每张卡被替换成 1 个占位节点；system 仍在 node 0；append-origin 不变。
    const expectedNodes = nodesBefore.length - targets.reduce((total, card) => total + card.seqs.length - 1, 0)
    assert.equal(session.surface.nodes.length, expectedNodes)
    assert.equal(session.surface.nodes[0], nodesBefore[0])
    assert.equal(appendOriginCount(session), appendBefore)

    // 精确记账：ΔsurfaceTokens === Σ卡价 − Σ占位节点价。
    const priceAfter = priceMapOf(ctx, session)
    const surfaceAfter = surfaceTokensOf(ctx, session)
    const stubPrices = prunes.map(prune => priceAfter.get(prune.seq + 1) ?? 0)
    const expectedDrop = targets.reduce((total, card) => total + card.tokens, 0)
      - stubPrices.reduce((total, price) => total + price, 0)
    assert.equal(surfaceBefore - surfaceAfter, expectedDrop,
      `ΔsurfaceTokens 应为 ${expectedDrop}，实际 ${surfaceBefore - surfaceAfter}`)
    assert.ok(surfaceAfter < surfaceBefore)

    // 状态/收益。
    assert.equal(after.cards.some(card => targets.some(target => target.id === card.id)), false)
    assert.deepEqual(after.dropped.map(card => card.id), targets.map(card => card.id))
    for (const droppedCard of after.dropped) {
      assertGroupCardShape(droppedCard)
      assert.equal(droppedCard.dropped, true)
      assert.equal(droppedCard.restorable, true)
      assert.equal(droppedCard.keptTokens, 0)
      assert.equal(droppedCard.keptUnitCount, 0)
      assert.equal(droppedCard.droppedTokens, droppedCard.tokens)
      assert.equal(droppedCard.droppedUnitCount, droppedCard.unitCount)
      assert.ok(droppedCard.units.length >= 1)
      assert.ok(Number.isFinite(droppedCard.stubSeq))
    }
    const sumStub = stubPrices.reduce((total, price) => total + price, 0)
    assert.equal(after.savings.droppedCards, targets.length)
    assert.equal(after.savings.droppedTokens, expectedDrop + sumStub)
    assert.equal(after.savings.stubTokens, sumStub)
    assert.equal(after.savings.savedTokens, expectedDrop)
    assert.equal(after.savings.restorableSavedTokens, expectedDrop)
    assert.equal(after.savings.archivedSavedTokens, 0)
    assert.equal(after.counts.dropped, targets.length)

    // derived 历史：占位为 user 占位，节点数=消息数，system 仍首条。
    const derived = session.deriveMessages()
    assert.equal(derived.length, session.surface.nodes.length)
    assert.ok(derived.some(message => message.content.some(block => block.type === 'text'
      && block.text.includes(segments.STUB_TAG))))
    assert.equal(derived[0].role, 'system')
    assert.deepEqual(orphanPrunes(session, 0), [])
  } finally {
    actions.dispose()
  }
})

/* -------------------------------------------------------------------------- */
/* 4b. [P1 回归] 批量丢弃原子性                                                 */
/* -------------------------------------------------------------------------- */

test('4b. 批量丢弃必须原子：一次 drop 多张节点数不同的卡时全部成功（或失败时 0 写入），不得部分写入', async () => {
  const ctx = await createHost()
  const session = seedRich(ctx, 'verify-v2-batch-atomic')
  const actions = makeActions(ctx, { config: { protectLastTurn: false } })
  try {
    const status = actions.status(session.id)
    const targets = status.cards.filter(card => card.seqs.length > 1).slice(0, 2)
    assert.equal(targets.length, 2, 'fixture 应至少有两张多节点阶段卡')
    const eventsBefore = session.snapshotEvents().length
    const surfaceBefore = surfaceTokensOf(ctx, session)
    let result
    try {
      result = actions.dropCards(session.id, targets.map(card => card.id))
    } catch (error) {
      const written = session.snapshotEvents().length - eventsBefore
      assert.fail(`批量丢弃未原子成功：${error.code} ${error.message}；`
        + `已写入 ${written} 条事件（期望 4，或失败时 0）、`
        + `status.counts.dropped=${actions.status(session.id).counts.dropped}`)
    }
    assert.equal(session.snapshotEvents().length - eventsBefore, 2 * targets.length)
    assert.equal(result.counts.dropped, targets.length)
    assertPrunePairs(session, eventsBefore, targets.length)
    const priceAfter = priceMapOf(ctx, session)
    const stubPrices = session.snapshotEvents().slice(eventsBefore)
      .filter(event => event.type === 'compaction/prune')
      .map(prune => priceAfter.get(prune.seq + 1) ?? 0)
    const expectedDrop = targets.reduce((sum, card) => sum + card.tokens, 0)
      - stubPrices.reduce((sum, price) => sum + price, 0)
    assert.equal(surfaceBefore - surfaceTokensOf(ctx, session), expectedDrop)
    assert.deepEqual(result.dropped.map(card => card.id).sort(), targets.map(card => card.id).sort())
    assert.deepEqual(orphanPrunes(session, 0), [])
  } finally {
    actions.dispose()
  }
})

/* -------------------------------------------------------------------------- */
/* 5. 全部丢弃 + 全部恢复                                                       */
/* -------------------------------------------------------------------------- */

test('9. [P0] 固定区 system/message 夹在单元之间（真实 in-history 形状）：分组切片合法、组可丢弃、记账含 system 价、无孤儿 prune', async () => {
  const ctx = await createHost()
  const session = seedSystemUpdates(ctx, 'verify-v2-system-updates', { steps: 4 })
  const actions = makeActions(ctx, { config: { protectLastTurn: false } })
  try {
    const status = actions.status(session.id)
    const systemSeqs = status.fixed.systemCards.map(card => card.startSeq)
    assert.ok(systemSeqs.length >= 2, '该形状会话应有多个固定 system/message 节点')

    // 每张卡的 seqs 必须等于表面连续切片（允许切片内包含 system/message，它们随组一起精简）。
    const priceMap = priceMapOf(ctx, session)
    let cardsSpanningSystem = 0
    for (const card of status.cards) {
      assertContiguousCard(session, card)
      assert.equal(card.tokens, sumOf(priceMap, card.seqs), '卡片 tokens 必须是整段切片价格和（含 system 节点）')
      if (card.seqs.some(seq => systemSeqs.includes(seq))) cardsSpanningSystem += 1
    }
    assert.ok(cardsSpanningSystem > 0, '该 fixture 必须至少有一张卡跨越 in-history system/message（否则用例没覆盖到 P0-1）')

    // 所有阶段卡都必须可丢弃；prune 的 shadowedSeqs/range/tokenCount 必须与整段切片逐项相等。
    const surfaceBefore = surfaceTokensOf(ctx, session)
    const expectedCards = status.cards.length
    let droppedCount = 0
    while (true) {
      const current = actions.status(session.id)
      if (current.cards.length === 0) break
      const card = current.cards[0]
      assertContiguousCard(session, card)
      const priceBefore = priceMapOf(ctx, session)
      const surfaceBeforeStep = surfaceTokensOf(ctx, session)
      const eventsBefore = session.snapshotEvents().length
      const dropped = actions.dropCards(session.id, [card.id])
      assert.equal(session.snapshotEvents().length - eventsBefore, 2, '一次丢弃 = prune + replace')
      const prune = session.snapshotEvents()[eventsBefore]
      const replacement = session.snapshotEvents()[eventsBefore + 1]
      assert.equal(prune.type, 'compaction/prune')
      assert.deepEqual(prune.data.shadowedSeqs, card.seqs, 'shadowedSeqs 必须等于整段切片（含中间 system 节点）')
      assert.deepEqual(prune.data.shadowedRange, { start: card.startSeq, end: card.endSeq })
      assert.equal(prune.data.shadowedTokenCount, card.tokens)
      assert.deepEqual(replacement.sourceEventSeqs, card.seqs)
      const droppedCard = dropped.dropped.find(candidate => candidate.id === card.id)
      assert.ok(droppedCard && droppedCard.restorable === true)
      const stubPrice = priceMapOf(ctx, session).get(droppedCard.stubSeq) ?? 0
      assert.equal(surfaceBeforeStep - surfaceTokensOf(ctx, session), droppedCard.tokens - stubPrice)
      assert.equal(droppedCard.tokens, sumOf(priceBefore, card.seqs))
      droppedCount += 1
      assert.ok(droppedCount <= expectedCards + 2, '丢弃循环不应超过初始阶段卡数量过多')
    }
    assert.ok(droppedCount > 0)
    assert.equal(actions.status(session.id).counts.dropped, droppedCount)
    assert.equal(actions.status(session.id).counts.groups, 0)
    assert.ok(surfaceTokensOf(ctx, session) < surfaceBefore)
    assert.deepEqual(orphanPrunes(session, 0), [], '不得留下孤儿 prune')
    assertPrunePairs(session, 0, droppedCount)
  } finally {
    actions.dispose()
  }
})

/* -------------------------------------------------------------------------- */
/* 10. [P0] 恢复后的重组                                                       */
/* -------------------------------------------------------------------------- */

test('11. 丢弃后继续增长：新轮阶段卡/托盘/占用增量正确，新卡可丢弃', async () => {
  const ctx = await createHost()
  const session = seedRich(ctx, 'verify-v2-grow', { steps: 6, resultRepeat: 300 })
  const actions = makeActions(ctx, { config: { protectLastTurn: false } })
  try {
    const initial = actions.status(session.id)
    const target = initial.cards.find(card => card.unitCount > 1 && !card.preview.includes(MARK.final))
    actions.dropCards(session.id, [target.id])
    const afterDrop = actions.status(session.id)
    const surfaceAfterDrop = surfaceTokensOf(ctx, session)
    const droppedId = afterDrop.dropped[0].id

    // 追加一个完整 turn。
    session.append('turn/start', { turn: 2 })
    session.append('step/start', { turn: 2, step: 1 })
    const userEvent = session.append('user/message', llm.createUserMessage({
      content: [textBlock(`${MARK.turn2} 请继续。`.repeat(10))],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const assistant = session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: llm.createAssistantMessage({
        content: [textBlock('TURN2 FINAL：好的。')],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
      usage: { inputTokens: 1_200, outputTokens: 30 },
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 2, step: 1 })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    const afterGrowth = actions.status(session.id)
    assert.deepEqual(afterGrowth.dropped.map(card => card.id), [droppedId])
    assert.equal(afterGrowth.dropped[0].restorable, true)
    const turn2 = cardsByTurn(afterGrowth.cards).get(2)
    assert.ok(turn2 !== undefined && turn2.length >= 2)
    assert.ok(turn2[0].units.every(unit => unit.kind === 'user'))
    assert.equal(turn2.at(-1).units[0].kind, 'assistant')
    assert.ok(turn2[0].preview.includes(MARK.turn2))
    assert.equal(turn2.at(-1).endSeq, assistant.seq)
    const starts = afterGrowth.cards.map(card => card.startSeq)
    assert.deepEqual(starts, [...starts].sort((left, right) => left - right))
    for (const card of afterGrowth.cards) assertContiguousCard(session, card)

    // 占用增量 = 新增两条 append 节点的官方价格。
    const priceAfterGrowth = priceMapOf(ctx, session)
    const exactGrowth = (priceAfterGrowth.get(userEvent.seq) ?? 0) + (priceAfterGrowth.get(assistant.seq) ?? 0)
    assert.ok(exactGrowth > 0)
    assert.equal(surfaceTokensOf(ctx, session) - surfaceAfterDrop, exactGrowth,
      `新增 turn 的 surfaceTokens 增量应为 ${exactGrowth}`)

    // 新卡可正常丢弃并精确记账。
    const newTarget = turn2[0]
    const beforeDrop = surfaceTokensOf(ctx, session)
    const eventsBefore = session.snapshotEvents().length
    const droppedNew = actions.dropCards(session.id, [newTarget.id])
    assert.equal(session.snapshotEvents().length - eventsBefore, 2)
    const newDropped = droppedNew.dropped.find(card => card.id === newTarget.id)
    assert.ok(newDropped)
    const stubPrice = priceMapOf(ctx, session).get(newDropped.stubSeq) ?? 0
    assert.equal(beforeDrop - surfaceTokensOf(ctx, session), newDropped.tokens - stubPrice)
    assert.deepEqual(orphanPrunes(session, 0), [])
  } finally {
    actions.dispose()
  }
})

/* -------------------------------------------------------------------------- */
/* 12. 状态文件 + 日志重建                                                      */
/* -------------------------------------------------------------------------- */

test('14. 扫描：选项契约、beforeBatch 等 agent 空闲后才调模型、importance 透出、只持久化 AI、二次命中缓存', async () => {
  const ctx = await createHost()
  const session = seedRich(ctx, 'verify-v2-scan', { steps: 5, resultRepeat: 60 })
  const store = new StateStore(quietLog)
  const spy = { options: null }
  const spyScanner = {
    ...scanModule,
    cardHash: scanModule.cardHash,
    fallbackAnalysis: scanModule.fallbackAnalysis,
    async scanCards(options) {
      spy.options = options
      return scanModule.scanCards(options)
    },
  }
  const fakeLlm = makeFakeLlm({ importanceOf: index => (index === 0 ? 'important' : index === 1 ? 'noisy' : 'keep') })
  const agent = { status: 'running' }
  const fakeAgents = { get: sessionId => (sessionId === session.id ? agent : undefined) }
  const ctxView = {
    sessions: ctx.sessions,
    tokenMeter: ctx.tokenMeter,
    sessionProjections: ctx.sessionProjections,
    llm: fakeLlm,
    get: name => (name === 'agents' ? fakeAgents : ctx.get(name)),
  }
  const actions = createActions({
    ctx: ctxView,
    store,
    scanner: spyScanner,
    config: { protectLastTurn: false, autoScanOnOpen: false, scanIdleWaitMs: 5_000, scan: { batchSize: 20, maxConcurrentBatches: 1, retries: 0, retryDelayMs: 1 } },
    log: quietLog,
  })
  try {
    actions.track(session.id)
    const startedAt = Date.now()
    const promise = actions.scanNow(session.id, { manual: true })
    // 等待 agent 空闲期间，status.scan.waitingForIdle 必须为 true。
    const sawWaiting = await waitFor(() => actions.status(session.id).scan.waitingForIdle === true, 2_000, 10)
    assert.equal(sawWaiting, true, '等待 agent 空闲期间 status.scan.waitingForIdle 应为 true')
    const idleAt = Date.now()
    agent.status = 'idle'
    const result = await promise
    assert.ok(result.analyzed > 0)
    assert.ok(fakeLlm.state.calls > 0)
    assert.ok(fakeLlm.state.callTimes[0] >= idleAt, '模型调用必须发生在 agent 变为 idle 之后')
    assert.ok(Date.now() - startedAt >= 500, 'beforeBatch 应真正等待轮询后才发请求')
    assert.equal(actions.status(session.id).scan.waitingForIdle, false)

    // 选项契约：cards/cache/model/llm/config/sessionId/signal/beforeBatch/onProgress。
    const options = spy.options
    assert.ok(options !== null)
    for (const key of ['cards', 'cache', 'model', 'llm', 'config', 'sessionId', 'signal', 'beforeBatch', 'onProgress']) {
      assert.ok(Object.hasOwn(options, key), `scanCards 选项缺少 ${key}`)
    }
    assert.ok(Array.isArray(options.cards) && options.cards.length > 0)
    for (const card of options.cards) {
      assert.equal(card.kind, 'group')
      assert.equal(card.role, 'mixed')
      assert.match(card.id, /^g-[a-z]+-\d+$/)
      assert.ok(Number.isFinite(card.unitCount) && card.unitCount >= 1)
      assert.ok(Number.isFinite(card.tokens))
    }
    assert.equal(options.model.provider, 'mock')
    assert.equal(options.model.model, 'mock')
    assert.equal(options.sessionId, session.id)
    assert.ok(options.signal instanceof AbortSignal)
    assert.equal(typeof options.beforeBatch, 'function')
    assert.equal(typeof options.onProgress, 'function')
    assert.equal(options.llm, fakeLlm)
    assert.ok(options.cache !== null && typeof options.cache === 'object')
    assert.ok(Number.isFinite(options.config.batchSize) && options.config.batchSize > 0)

    // importance 透出；AI 分析标记；importance=important 的 AI 卡自动进入 pinned（pinSource=auto）。
    const status = actions.status(session.id)
    assert.ok(status.cards.every(card => card.analyzed === true && card.analysisSource === 'ai'))
    assert.ok(status.cards.every(card => card.title.startsWith('AI-')))
    const autoPinned = status.pinned.filter(card => card.pinSource === 'auto')
    assert.ok(autoPinned.length > 0, 'AI 判为 important 的卡应自动固定进常驻区')
    const importantCard = autoPinned.find(card => card.importance === 'important')
    assert.ok(importantCard, 'status.pinned 里应有 importance=important 的自动固定卡')
    assert.equal(importantCard.pinned, true)
    assert.equal(importantCard.droppable, false)
    assert.equal(status.cards.some(card => card.id === importantCard.id), false)
    assert.equal(importantCard.analyzed, true)
    assert.equal(importantCard.analysisSource, 'ai')
    assert.ok(status.pinned.every(card => card.analyzed === true && card.analysisSource === 'ai'))
    assert.ok(status.cards.some(card => card.importance === 'noisy'))
    assert.equal(status.scan.model, 'mock/mock')
    assert.ok(status.scan.lastAt > 0)
    // 自动固定只影响 droppable，不影响丢弃接口的错误码。
    const eventsBeforeDropPinned = session.snapshotEvents().length
    expectAppError(() => actions.dropCards(session.id, [importantCard.id]), { code: 'PINNED', status: 400 })
    assert.equal(session.snapshotEvents().length, eventsBeforeDropPinned)

    // 只持久化 source='ai' 的条目。
    const persisted = readStateFromDisk(session.id).state
    assert.ok(Object.keys(persisted.analysis).length > 0)
    assert.ok(Object.values(persisted.analysis).every(entry => entry.source === 'ai'))

    // 第二次扫描命中缓存：不再调用模型。
    const callsBefore = fakeLlm.state.calls
    const second = await actions.scanNow(session.id, { manual: true })
    assert.equal(second.analyzed, 0)
    assert.ok(second.fromCache > 0)
    assert.equal(fakeLlm.state.calls, callsBefore, '缓存命中不应再次调用模型')
  } finally {
    actions.dispose()
  }
})

/* -------------------------------------------------------------------------- */
/* 15. 扫描健壮性                                                              */
/* -------------------------------------------------------------------------- */

test('15. 扫描健壮性：fallback 不落缓存（下次可重试）、abort 抛出且不写 analysis、agent 长期 busy → BUSY 409', async () => {
  // ---- fallback 不落缓存 ----
  {
    const ctx = await createHost()
    const session = seedRich(ctx, 'verify-v2-scan-fallback', { steps: 4, resultRepeat: 40 })
    const store = new StateStore(quietLog)
    let badCalls = 0
    const badLlm = {
      async *stream() {
        badCalls += 1
        yield { type: 'text-delta', index: 0, text: '这不是 JSON' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const ctxView = {
      sessions: ctx.sessions,
      tokenMeter: ctx.tokenMeter,
      sessionProjections: ctx.sessionProjections,
      llm: badLlm,
      get: name => ctx.get(name),
    }
    const actions = createActions({
      ctx: ctxView,
      store,
      scanner: scanModule,
      config: { autoScanOnOpen: false, scan: { retries: 0, retryDelayMs: 1, batchSize: 20, maxConcurrentBatches: 1 } },
      log: quietLog,
    })
    try {
      actions.track(session.id)
      const result = await actions.scanNow(session.id, { manual: true })
      assert.equal(result.analyzed, 0)
      assert.ok(result.failed > 0)
      const persisted = readStateFromDisk(session.id).state
      assert.deepEqual(persisted.analysis, {}, 'fallback 结果不得写入缓存（否则会永久掩盖失败）')
      assert.equal(actions.status(session.id).cards.every(card => card.analyzed === false), true)
      assert.equal(actions.status(session.id).cards.every(card => card.analysisSource === 'fallback'), true)

      // 换成正常模型（新 actions 实例，共享持久状态）→ 必须重新请求并成功。
      const goodLlm = makeFakeLlm()
      const goodActions = createActions({
        ctx: { ...ctxView, llm: goodLlm },
        store: new StateStore(quietLog),
        scanner: scanModule,
        config: { scan: { retries: 0, retryDelayMs: 1 } },
        log: quietLog,
      })
      const second = await goodActions.scanNow(session.id, { manual: true })
      assert.ok(second.analyzed > 0, 'fallback 未落缓存，换好模型后重试应成功')
      assert.ok(goodLlm.state.calls > 0)
      assert.equal(badCalls, 1)
      goodActions.dispose()
    } finally {
      actions.dispose()
    }
  }

  // ---- abort：抛出且不写 analysis ----
  {
    const ctx = await createHost()
    const session = seedRich(ctx, 'verify-v2-scan-abort', { steps: 4, resultRepeat: 40 })
    const store = new StateStore(quietLog)
    const hangingLlm = {
      async *stream(options) {
        yield { type: 'text-delta', index: 0, text: '[{"id":' }
        await new Promise(resolve => {
          options.signal?.addEventListener('abort', resolve, { once: true })
        })
        if (options.signal?.aborted) throw options.signal.reason ?? new Error('aborted')
      },
    }
    const ctxView = {
      sessions: ctx.sessions,
      tokenMeter: ctx.tokenMeter,
      sessionProjections: ctx.sessionProjections,
      llm: hangingLlm,
      get: name => ctx.get(name),
    }
    const actions = createActions({ ctx: ctxView, store, scanner: scanModule, config: { autoScanOnOpen: false }, log: quietLog })
    try {
      actions.track(session.id)
      const controller = new AbortController()
      const promise = actions.scanNow(session.id, { manual: true, signal: controller.signal })
        .then(() => ({ resolved: true }), error => ({ error }))
      await sleep(50)
      controller.abort(new Error('test abort'))
      const outcome = await promise
      assert.ok(outcome.error !== undefined, 'abort 后 scanNow 必须抛出')
      assert.ok(outcome.error.name === 'AbortError' || /abort/i.test(String(outcome.error.message)),
        `abort 错误应是 AbortError/取消错误，实际 ${outcome.error.name}: ${outcome.error.message}`)
      const persisted = readStateFromDisk(session.id).state
      assert.deepEqual(persisted.analysis, {}, 'abort 不得写入 analysis')
      assert.equal(persisted.scan.lastAt, null)
      assert.equal(persisted.scan.lastError, null, '调用方主动 abort 不应记成扫描失败')
    } finally {
      actions.dispose()
    }
  }

  // ---- agent 长期 busy → BUSY 409（不调模型、不写 analysis）----
  {
    const ctx = await createHost()
    const session = seedRich(ctx, 'verify-v2-scan-busy', { steps: 3, resultRepeat: 20 })
    const store = new StateStore(quietLog)
    const ctxView = {
      sessions: ctx.sessions,
      tokenMeter: ctx.tokenMeter,
      sessionProjections: ctx.sessionProjections,
      llm: { async *stream() { throw new Error('busy 时不应调用模型') } },
      get: name => (name === 'agents' ? { get: () => ({ status: 'running' }) } : ctx.get(name)),
    }
    const actions = createActions({
      ctx: ctxView,
      store,
      scanner: scanModule,
      config: { autoScanOnOpen: false, scanIdleWaitMs: 1 },
      log: quietLog,
    })
    try {
      actions.track(session.id)
      const outcome = await actions.scanNow(session.id, { manual: true })
        .then(() => ({ resolved: true }), error => ({ error }))
      assert.ok(outcome.error !== undefined)
      assert.ok(outcome.error instanceof AppError)
      assert.equal(outcome.error.code, 'BUSY')
      assert.equal(outcome.error.status, 409)
      assert.deepEqual(readStateFromDisk(session.id).state.analysis, {})
    } finally {
      actions.dispose()
    }
  }
})

/* -------------------------------------------------------------------------- */
/* 16. API 安全与 /pin                                                         */
/* -------------------------------------------------------------------------- */

test('20. impl 装配：工具/session 监听/effects、dispose 清理 timer、自动分析', async () => {
  const realCtx = await createHost()
  const session = seedRich(realCtx, 'verify-v2-impl', { steps: 4, resultRepeat: 300 })
  const fakeLlm = makeFakeLlm()
  const makeFakeCtx = () => {
    const routes = []
    const tools = []
    const listeners = []
    const effects = []
    const warnings = []
    const idleAgents = { get: () => ({ status: 'idle' }) }
    return {
      routes,
      tools,
      listeners,
      effects,
      warnings,
      ctx: {
        logger: () => ({ info() {}, warn: message => warnings.push(message), error() {} }),
        get: name => (name === 'agents' ? idleAgents : realCtx.get(name)),
        on: (event, listener) => {
          listeners.push({ event, listener })
          return () => {}
        },
        effect: (fn) => {
          const disposer = fn()
          effects.push(disposer)
          return () => {
            if (typeof disposer === 'function') disposer()
          }
        },
        webServer: {
          register: route => {
            routes.push(route)
            return () => {}
          },
        },
        tools: {
          register: tool => {
            tools.push(tool)
            return () => {}
          },
        },
        sessions: realCtx.sessions,
        tokenMeter: realCtx.tokenMeter,
        sessionProjections: realCtx.sessionProjections,
        llm: fakeLlm,
      },
    }
  }

  const first = makeFakeCtx()
  const { apply } = await import('../lib/impl.js')
  try {
    await apply(first.ctx, { autoScanAfterTokens: 1, autoScanDebounceMs: 60, previewChars: 200, protectLastTurn: false, autoScanOnOpen: false })
    // 界面已删除：生产不再注册 HTTP 路由。
    assert.equal(first.routes.length, 0)
    // 结构化信息库：context_recall + 5 个信息库工具。
    const KG_TOOL_NAMES = ['knowledge_index', 'knowledge_digest', 'knowledge_read', 'knowledge_search', 'knowledge_evidence']
    assert.equal(first.tools.length, 6)
    assert.equal(first.tools[0].name, RECALL_TOOL_NAME)
    assert.equal(first.tools[0].parameters.type, 'object')
    assert.equal(first.tools[0].parameters.properties.cardIds.type, 'array')
    const toolNames = first.tools.map(tool => tool.name)
    for (const name of KG_TOOL_NAMES) assert.ok(toolNames.includes(name), `缺少 KG 工具 ${name}`)
    for (const tool of first.tools.slice(1)) {
      assert.equal(tool.parameters.type, 'object')
      assert.ok(typeof tool.description === 'string' && tool.description.length > 0)
    }
    assert.deepEqual(first.listeners.map(entry => entry.event), ['session/event'])
    // recall 工具 + 信息库工具 + dispose；fakeCtx 无 systemPrompt → 静态说明 section 跳过。
    assert.equal(first.effects.length, 3)

    // dispose：清除已排队未触发的自动分析 timer。
    const listener = first.listeners[0].listener
    const callsBefore = fakeLlm.state.calls
    listener(session, { type: 'turn/end', seq: 999, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
    // effects 顺序：0=recall 工具, 1=信息库工具, 2=actions.dispose()。
    first.effects[2]()
    await sleep(300)
    assert.equal(fakeLlm.state.calls, callsBefore, 'dispose 后不得再执行自动分析')

    // 另一套未 dispose 的装配：能真实触发自动分析并写入 analysis。
    const second = makeFakeCtx()
    try {
      await apply(second.ctx, { autoScanAfterTokens: 1, autoScanDebounceMs: 20, protectLastTurn: false, autoScanOnOpen: false })
      second.listeners[0].listener(session, { type: 'turn/end', seq: 999, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      const fired = await waitFor(() => Object.keys(readStateFromDisk(session.id).state.analysis).length > 0, 4_000)
      assert.equal(fired, true, 'impl 装配的 session/event 监听应能触发自动分析')
      assert.ok(fakeLlm.state.calls > callsBefore)
    } finally {
      for (const disposer of second.effects) if (typeof disposer === 'function') disposer()
    }
  } finally {
    for (const disposer of first.effects) if (typeof disposer === 'function') disposer()
  }
})

/* -------------------------------------------------------------------------- */
/* 21. 自动分析                                                                */
/* -------------------------------------------------------------------------- */

test('22. 配置归一化与状态规范化：scan/group 浅合并、非法值回落、STATE_VERSION、normalizeState', () => {
  const resolved = resolveConfig({
    previewChars: 0,
    maxCards: 3.9,
    autoScanAfterTokens: -1,
    recallMaxCards: 2.9,
    scan: { batchSize: 5 },
    group: { maxGroupsPerTurn: 4, groupTokenBudget: 1234.9 },
    unknownKey: 'ignored',
  })
  assert.equal(resolved.previewChars, DEFAULT_CONFIG.previewChars)
  assert.equal(resolved.maxCards, 3)
  assert.equal(resolved.autoScanAfterTokens, DEFAULT_CONFIG.autoScanAfterTokens)
  assert.equal(resolved.recallMaxCards, 2)
  assert.equal(resolved.scan.batchSize, 5)
  assert.equal(resolved.scan.maxConcurrentBatches, DEFAULT_CONFIG.scan.maxConcurrentBatches)
  assert.equal(resolved.scan.retries, DEFAULT_CONFIG.scan.retries)
  assert.equal(resolved.group.maxGroupsPerTurn, 4)
  assert.equal(resolved.group.groupTokenBudget, 1234)
  assert.equal(resolved.group.minGroupTokens, DEFAULT_GROUP_CONFIG.minGroupTokens)
  assert.equal(Object.hasOwn(resolved, 'unknownKey'), false)
  assert.equal(resolveConfig(null).previewChars, DEFAULT_CONFIG.previewChars)
  assert.equal(resolveConfig([]).group.maxGroupsPerTurn, DEFAULT_GROUP_CONFIG.maxGroupsPerTurn)
  assert.ok(DEFAULT_CONFIG.scanIdleWaitMs > 0)

  // v16.2：自动归档默认契约（用户目标：每轮完成即入图谱，只保留最近一轮 raw）。
  assert.equal(DEFAULT_CONFIG.kgAutoArchive, true)
  assert.equal(DEFAULT_CONFIG.kgKeepCompletedTurns, 1)
  assert.equal(resolveConfig({}).kgAutoArchive, true)
  assert.equal(resolveConfig({}).kgKeepCompletedTurns, 1)
  assert.equal(resolveConfig({ kgAutoArchive: false }).kgAutoArchive, false)
  assert.equal(resolveConfig({ kgKeepCompletedTurns: 0 }).kgKeepCompletedTurns, 0)
  assert.equal(resolveConfig({ kgKeepCompletedTurns: 9 }).kgKeepCompletedTurns, 5)

  assert.equal(STATE_VERSION, 2)

  const fresh = initialSessionState('s-1')
  assert.equal(fresh.version, STATE_VERSION)
  assert.deepEqual(fresh.pins, [])
  assert.deepEqual(fresh.dropped, {})
  const normalized = normalizeState('s-1', {
    ...fresh,
    tracked: true,
    autoScan: false,
    analysis: { 'g-u-1': { hash: 'h', title: 't', source: 'ai' } },
    pins: ['u-1', 'u-1', 42, ''],
    autoPins: ['auto-1', 'auto-1', 7],
    dismissedPins: ['dismissed-1', '', null],
    dropped: { 'g-u-1': { groupId: 'g-u-1', tokens: 10 } },
    // 旧版本落盘的 undo 栈：撤销体系已删除，normalizeState 必须直接丢弃该字段。
    undo: Array.from({ length: 30 }, () => ({ kind: 'drop' })),
    stats: { scans: 2, drops: 3, restores: 4 },
  })
  assert.equal(normalized.tracked, true)
  assert.equal(normalized.autoScan, false)
  assert.deepEqual(normalized.pins, ['u-1'], 'pins 必须去重且只保留非空字符串')
  assert.deepEqual(normalized.autoPins, ['auto-1'])
  assert.deepEqual(normalized.dismissedPins, ['dismissed-1'])
  assert.ok(Object.hasOwn(normalized.dropped, 'g-u-1'))
  assert.equal(Object.hasOwn(normalized, 'undo'), false, '旧状态里的 undo 字段应被 normalizeState 丢弃')
  // 旧状态里的 restores 计数器已随撤销体系删除，normalizeState 只保留 scans/drops。
  assert.deepEqual(normalized.stats, { scans: 2, drops: 3 })
  assert.equal(normalizeState('s-1', { version: 999, sessionId: 's-1' }).tracked, false)
  assert.equal(normalizeState('s-1', { ...fresh, sessionId: 'other' }).sessionId, 's-1')
  assert.equal(normalizeState('s-1', null).sessionId, 's-1')
  assert.equal(normalizeState('s-1', 'garbage').sessionId, 's-1')
})

/* -------------------------------------------------------------------------- */
/* 23. AI 重要信息自动常驻（autoPin / dismissedPins）                            */
/* -------------------------------------------------------------------------- */

test('26. v12 当前轮语义：当前轮不出现 noisy（保护 + kind 一致性）；历史轮 process/tool/noise 保持 noisy；旧缓存 noisy 展示层按 kind/保护修正；关闭保护后 process/tool 卡恢复 noisy', async () => {
  const ctx = await createHost()
  const session = seedRich(ctx, 'verify-v3-noisy', { steps: 4, resultRepeat: 100 })
  appendSimpleTurn(session, 2)
  // 追加第 3 轮：用户请求 + 工具步骤（process/tool 类，便于验证“关闭保护后恢复 noisy”）。
  session.append('turn/start', { turn: 3 })
  session.append('step/start', { turn: 3, step: 1 })
  session.append('user/message', llm.createUserMessage({
    content: [textBlock('TURN3 REQUEST 检查工具输出')],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/end', { turn: 3, step: 1 })
  appendStep(session, {
    turn: 3,
    step: 2,
    body: 'TURN3 TOOL STEP 读取文件内容',
    toolCallId: 'tc-26',
    toolResult: 'TOOL_RESULT_MARKER 文件内容',
    usage: { inputTokens: 400, outputTokens: 10 },
  })
  session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })

  const IMPORTANT_KINDS = ['directive', 'constraint', 'architecture', 'decision', 'deliverable']
  const actions = makeActions(ctx, { scanner: scanModule, llmService: makeFakeLlm({ importanceOf: () => 'noisy' }) })
  try {
    actions.track(session.id)
    await actions.scanNow(session.id, { manual: true })
    const status = actions.status(session.id)
    assert.equal(status.maxTurn, 3)
    const currentTurnCards = status.cards.filter(card => card.turn === 3)
    assert.ok(currentTurnCards.length >= 2, '第 3 轮应有用户请求卡与工具步骤卡')
    // 当前轮不得出现 noisy（当前轮保护 + kind 一致性双保险）。
    assert.ok(currentTurnCards.every(card => card.importance !== 'noisy'),
      '当前轮卡不得出现 noisy（避免诱导用户精简正在进行的内容）')
    for (const card of currentTurnCards) {
      if (IMPORTANT_KINDS.includes(card.importanceKind)) assert.equal(card.importance, 'important')
      else if (card.importanceKind === 'feedback') assert.equal(card.importance, 'keep')
      else assert.equal(card.importance, 'keep', `当前轮 process/tool 卡应 keep：${card.id}`)
    }
    // 当前轮里应有 process/tool 类卡（关闭保护后可恢复 noisy 的样本）。
    const currentTurnToolCard = currentTurnCards.find(card => ['process', 'tool', 'noise'].includes(card.importanceKind))
    assert.ok(currentTurnToolCard, 'fixture 当前轮应有工具/过程卡')

    // 历史轮里 process/tool/noise 类保持 AI noisy；重要种类按 kind 一致性升为 important。
    const historyCards = status.cards.filter(card => card.turn < 3 && card.importanceSource !== 'rule')
    const historyNoisy = historyCards.filter(card => ['process', 'tool', 'noise'].includes(card.importanceKind))
    assert.ok(historyNoisy.length > 0, '历史轮应有 process/tool/noise 卡')
    assert.ok(historyNoisy.every(card => card.importance === 'noisy'), '历史轮 noisy 必须保持 noisy')
    assert.ok(historyNoisy.every(card => card.importanceSource === 'ai'))
    const historyImportant = historyCards.filter(card => IMPORTANT_KINDS.includes(card.importanceKind))
    assert.ok(historyImportant.every(card => card.importance === 'important'), 'kind 属重要类的历史卡必为 important')

    // 持久化缓存：当前轮 entries 不应是 noisy；历史 noisy 条目保持 noisy。
    const persisted = readStateFromDisk(session.id).state
    for (const card of currentTurnCards) {
      assert.notEqual(persisted.analysis[card.id]?.importance, 'noisy', `当前轮缓存不应 noisy：${card.id}`)
    }
    for (const card of historyNoisy) assert.equal(persisted.analysis[card.id]?.importance, 'noisy')

    // 模拟旧缓存：把当前轮“工具卡”缓存改回 noisy（hash 不变）。
    const tampered = readStateFromDisk(session.id).state
    tampered.analysis[currentTurnToolCard.id] = {
      ...tampered.analysis[currentTurnToolCard.id],
      importance: 'noisy',
    }
    new StateStore(quietLog).save(session.id, tampered)

    // 保护开启时：展示层仍把当前轮 noisy 修正为 keep。
    const rereadActions = makeActions(ctx, { store: new StateStore(quietLog), scanner: scanModule })
    const reread = rereadActions.status(session.id)
    const rereadTool = [...reread.cards, ...reread.pinned].find(card => card.id === currentTurnToolCard.id)
    assert.ok(rereadTool !== undefined)
    assert.equal(rereadTool.importance, 'keep', '保护开启时当前轮旧缓存 noisy 必须展示为 keep')
    assert.equal(rereadTool.protected, true)
    rereadActions.dispose()

    // 关闭当前轮保护：同一缓存下 process/tool 卡恢复 noisy；用户请求卡仍受规则保护（keep）。
    const freeActions = makeActions(ctx, {
      store: new StateStore(quietLog),
      scanner: scanModule,
      config: { protectLastTurn: false },
    })
    const freeStatus = freeActions.status(session.id)
    const freeTool = [...freeStatus.cards, ...freeStatus.pinned].find(card => card.id === currentTurnToolCard.id)
    assert.ok(freeTool !== undefined)
    assert.equal(freeTool.importance, 'noisy', '关闭当前轮保护后 process/tool 卡应恢复 noisy')
    assert.equal(freeTool.importanceSource, 'ai')
    assert.ok(freeStatus.cards.filter(card => card.hasUserRequest === true && card.firstUserRequest !== true)
      .every(card => card.importance !== 'noisy'), '包含用户请求的卡仍不得 noisy（规则降级）')
    freeActions.dispose()
  } finally {
    actions.dispose()
  }
})

/* -------------------------------------------------------------------------- */
/* 27. 批量混合：pinned / protected / 未知                                      */
/* -------------------------------------------------------------------------- */

test('29. 扫描采样：默认 700 预算下大卡预览也保留首段/中间省略/末段，2000 预算同样保留，且每行单行受总预算约束', async () => {
  const ctx = await createHost()
  const session = seedRich(ctx, 'verify-v3-scan-sampling', { steps: 12, resultRepeat: 300 })
  const makeSpy = () => {
    const spy = { options: null }
    return {
      spy,
      scanner: {
        ...scanModule,
        async scanCards(options) {
          spy.options = options
          return scanModule.scanCards(options)
        },
      },
    }
  }
  const scanConfig = { batchSize: 20, maxConcurrentBatches: 1, retries: 0, retryDelayMs: 1 }
  const first = makeSpy()
  const actions = makeActions(ctx, {
    scanner: first.scanner,
    llmService: makeFakeLlm(),
    config: { group: { groupTokenBudget: 10_000_000 }, scan: { ...scanConfig } }, // 默认 previewChars=700
  })
  try {
    actions.track(session.id)
    const result = await actions.scanNow(session.id, { manual: true })
    assert.ok(result.analyzed > 0)
    const cards = first.spy.options.cards
    const bigCard = cards.find(card => card.unitCount >= 12)
    assert.ok(bigCard, '预算拉满后应有包含 12 段的大卡')

    // 默认 700：tail 与中间省略标记必须保留（先预留预算再分给 head）。
    const preview = bigCard.preview
    assert.ok(Array.from(preview).length <= 700, `默认预览必须 ≤700，实际 ${Array.from(preview).length}`)
    assert.ok(preview.includes('TURN1 STEP 0'), '默认预览必须包含首段内容')
    assert.ok(preview.includes('中间还有 2 段'), '12 段卡必须标注中间省略 2 段（默认 700 预算下也要保留）')
    assert.ok(preview.includes('[last:'), '默认预览必须包含末段采样')
    assert.ok(preview.includes('TURN1 STEP 11'), '末段采样应包含最后一段内容')

    // 每行都是单行；head 行长度受“总预算/段数”约束（不是固定 90 字符）。
    const lines = preview.split('\n')
    assert.equal(lines.some(line => line.includes('\n')), false)
    const headLines = lines.filter(line => line.startsWith('[') && !line.startsWith('[last:') && !line.startsWith('…'))
    assert.ok(headLines.length >= 10, `默认预览应采样前 10 段，实际 ${headLines.length} 行`)
    const perLineBound = Math.ceil(700 / 10) + 12
    for (const line of headLines) {
      assert.ok(Array.from(line).length <= perLineBound,
        `head 采样行长度应受总预算/段数约束（≤${perLineBound}），实际 ${Array.from(line).length}：${line}`)
    }

    // previewChars=2000：同样保留三者，且长度受新预算约束。
    const second = makeSpy()
    const actions2 = makeActions(ctx, {
      scanner: second.scanner,
      llmService: makeFakeLlm(),
      config: {
        group: { groupTokenBudget: 10_000_000 },
        scan: { ...scanConfig, previewChars: 2_000 },
      },
    })
    try {
      actions2.track(session.id)
      await actions2.scanNow(session.id, { manual: true })
      const big2 = second.spy.options.cards.find(card => card.unitCount >= 12)
      assert.ok(big2)
      assert.ok(Array.from(big2.preview).length <= 2_000)
      assert.ok(big2.preview.includes('TURN1 STEP 0'))
      assert.ok(big2.preview.includes('中间还有 2 段'))
      assert.ok(big2.preview.includes('[last:'))
      assert.ok(big2.preview.includes('TURN1 STEP 11'))
    } finally {
      actions2.dispose()
    }
  } finally {
    actions.dispose()
  }
})

/* -------------------------------------------------------------------------- */
/* 30. 常驻上限 maxPinned                                                      */
/* -------------------------------------------------------------------------- */

test('51. v11 扫描输入透传 firstUserRequest/hasUserRequest 且 hash 稳定；二次扫描命中缓存不再调用模型', async () => {
  const ctx = await createHost()
  const session = seedRich(ctx, 'verify-v11-scan-flags', { steps: 4, resultRepeat: 60 })
  appendSimpleTurn(session, 2)
  const seen = []
  const spyScanner = {
    ...scanModule,
    async scanCards(options) {
      seen.push(options.cards.map(card => ({
        ...card,
        hash: scanModule.cardHash(card),
      })))
      return scanModule.scanCards(options)
    },
  }
  const fakeLlm = makeFakeLlm()
  const actions = makeActions(ctx, { scanner: spyScanner, llmService: fakeLlm })
  try {
    actions.track(session.id)
    const first = await actions.scanNow(session.id, { manual: true })
    assert.ok(first.analyzed > 0)
    assert.equal(seen.length, 1)
    const inputs = seen[0]
    const firstCard = inputs.find(card => card.firstUserRequest === true)
    assert.ok(firstCard, '扫描输入应标记首条用户请求')
    assert.equal(firstCard.hasUserRequest, true)
    const otherUserCards = inputs.filter(card => card.hasUserRequest === true && card.firstUserRequest !== true)
    assert.ok(otherUserCards.length >= 1, '其它用户请求卡应带 hasUserRequest')
    const nonUserCards = inputs.filter(card => card.hasUserRequest !== true)
    assert.ok(nonUserCards.length >= 1)
    assert.ok(nonUserCards.every(card => card.firstUserRequest === false))
    // hash 确定性：同一输入两次 cardHash 结果一致，且已包含规则标志。
    for (const card of inputs) {
      assert.equal(scanModule.cardHash(card), card.hash, 'cardHash 必须稳定')
    }
    // 二次扫描：输入 flags/hash 不变 + 命中缓存（不调用模型）。
    const callsBefore = fakeLlm.state.calls
    const second = await actions.scanNow(session.id, { manual: true })
    assert.equal(fakeLlm.state.calls, callsBefore, '二次扫描应全部命中缓存，不再调用模型')
    assert.ok(second.fromCache > 0)
    assert.equal(seen.length, 2)
    assert.deepEqual(
      seen[1].map(card => [card.id, card.firstUserRequest, card.hasUserRequest, card.hash]),
      seen[0].map(card => [card.id, card.firstUserRequest, card.hasUserRequest, card.hash]),
      '二次扫描的输入标志与 hash 必须完全一致',
    )
  } finally {
    actions.dispose()
  }
})

/* -------------------------------------------------------------------------- */
/* 52. v11 fallback（无 AI 扫描）：首条用户请求 important/rule，其它用户请求不升级  */
/* -------------------------------------------------------------------------- */

test('52. v11 fallback 规则：未扫描时首条用户请求立即 important/rule；其它用户请求 hasUserRequest=true 但不因“长用户消息”升级 important', async () => {
  const ctx = await createHost()
  const session = seedRich(ctx, 'verify-v11-fallback-rule', { steps: 4, resultRepeat: 60 })
  appendSimpleTurn(session, 2)
  const actions = makeActions(ctx)
  try {
    const status = actions.status(session.id)
    assert.equal(status.counts.pinned, 0, '未扫描/未设置时不产生 autoPin')
    const all = [...status.cards, ...status.pinned]
    const leading = all.find(card => card.firstUserRequest === true)
    assert.ok(leading)
    assert.equal(leading.importance, 'important')
    assert.equal(leading.importanceSource, 'rule')
    assert.ok(String(leading.ruleReason).includes('项目整体指示'))
    assert.equal(leading.analyzed, false)
    assert.equal(leading.analysisSource, 'fallback')
    const otherUser = all.filter(card => card.hasUserRequest === true && card.firstUserRequest !== true)
    assert.ok(otherUser.length >= 1)
    assert.ok(otherUser.every(card => card.importance === 'keep'), '规则不再因长用户消息把其它用户请求升级 important')
    assert.ok(otherUser.every(card => card.importanceSource === 'fallback'))
    assert.ok(otherUser.every(card => card.ruleReason === null))
    const nonUser = all.filter(card => card.hasUserRequest !== true)
    assert.ok(nonUser.length >= 1)
    assert.ok(nonUser.every(card => card.firstUserRequest === false))
    assert.ok(nonUser.every(card => card.importance === 'keep'))
  } finally {
    actions.dispose()
  }
})

test('53. v12 一致性硬规则：AI 输出 process+important→keep、directive+keep→important、feedback+noisy→keep、非法 kind 回落合法值、reason 归一化', async () => {
  const ctx = await createHost()
  const IMPORTANT_KINDS = ['directive', 'constraint', 'architecture', 'decision', 'deliverable']
  const ALL_KINDS = [...IMPORTANT_KINDS, 'feedback', 'process', 'tool', 'noise']
  const assertConsistency = (card, label) => {
    assert.ok(ALL_KINDS.includes(card.importanceKind), `${label} kind 非法：${card.importanceKind}`)
    if (IMPORTANT_KINDS.includes(card.importanceKind)) assert.equal(card.importance, 'important', `${label} 重要种类必须 important`)
    else if (card.importanceKind === 'feedback') assert.notEqual(card.importance, 'noisy', `${label} feedback 不得 noisy`)
    else assert.notEqual(card.importance, 'important', `${label} process/tool/noise 不得 important`)
    assert.ok(typeof card.importanceReason === 'string' && card.importanceReason.length > 0,
      `${label} importanceReason 不应为空`)
    assert.ok(card.importanceReason.length <= 80, `${label} importanceReason 超过 80 字`)
    assert.ok(!/\s{2,}/u.test(card.importanceReason), `${label} importanceReason 应折叠空白`)
  }
  const runScenario = async (id, { importance, kind, reason }) => {
    const session = seedRich(ctx, id, { steps: 3, resultRepeat: 40 })
    const actions = makeActions(ctx, {
      scanner: scanModule,
      llmService: makeFakeLlm({
        importanceOf: () => importance,
        kindOf: kind === undefined ? undefined : () => kind,
        reasonOf: reason === undefined ? undefined : () => reason,
      }),
      config: { protectLastTurn: false, autoPinMax: 1 },
    })
    try {
      actions.track(session.id)
      await actions.scanNow(session.id, { manual: true })
      const status = actions.status(session.id)
      const cards = [...status.cards, ...status.pinned]
      assert.ok(cards.length >= 2)
      for (const card of cards) assertConsistency(card, id)
      return cards
    } finally {
      actions.dispose()
    }
  }

  // process + important：普通卡降级 keep/process；首条用户请求卡由规则升级为 important/directive。
  for (const card of await runScenario('verify-v12-cons-process', { importance: 'important', kind: 'process' })) {
    if (card.firstUserRequest === true) {
      assert.equal(card.importanceKind, 'directive')
      assert.equal(card.importance, 'important')
      // P3 修复：kind 被规则强制为 directive 时 importanceReason 同步为规则理由（不保留旧 AI 文案）。
      assert.equal(card.importanceReason, card.ruleReason)
      assert.ok(String(card.importanceReason).includes('项目整体指示'))
    } else {
      assert.equal(card.importanceKind, 'process')
      assert.equal(card.importance, 'keep')
    }
  }
  // directive + keep → 必须 important（所有卡）。
  for (const card of await runScenario('verify-v12-cons-directive', { importance: 'keep', kind: 'directive' })) {
    assert.equal(card.importanceKind, 'directive')
    assert.equal(card.importance, 'important')
  }
  // feedback + noisy → 普通卡不得 noisy（降级 keep）；首条用户请求卡按规则升级 important/directive。
  for (const card of await runScenario('verify-v12-cons-feedback', { importance: 'noisy', kind: 'feedback' })) {
    if (card.firstUserRequest === true) {
      assert.equal(card.importanceKind, 'directive')
      assert.equal(card.importance, 'important')
    } else {
      assert.equal(card.importanceKind, 'feedback')
      assert.equal(card.importance, 'keep')
    }
  }
  // decision + noisy → 重要种类必须 important。
  for (const card of await runScenario('verify-v12-cons-decision', { importance: 'noisy', kind: 'decision' })) {
    assert.equal(card.importanceKind, 'decision')
    assert.equal(card.importance, 'important')
  }
  // 非法 kind 'bogus' → scan 层回落为合法推断值（不得把非法值透传到 wire）。
  for (const card of await runScenario('verify-v12-cons-bogus', { importance: 'noisy', kind: 'bogus' })) {
    assert.equal(ALL_KINDS.includes(card.importanceKind), true)
  }
  // 大小写/空格 + 超长多空白 reason → kind 归一化、reason 折叠空白并截断 80 字。
  const cleaned = await runScenario('verify-v12-cons-reason', {
    importance: 'keep',
    kind: '  PROCESS ',
    reason: '  这是   一个    很长的    理由   '.repeat(30),
  })
  for (const card of cleaned) {
    if (card.firstUserRequest === true) {
      assert.equal(card.importanceKind, 'directive')
      assert.equal(card.importance, 'important')
      assert.equal(card.importanceReason, card.ruleReason, '规则强制 kind 时 reason 应同步，不保留旧 AI 长理由')
    } else {
      assert.equal(card.importanceKind, 'process')
      assert.equal(card.importance, 'keep')
    }
  }
  // reason 非法类型（数字）→ 用 kind 默认理由补齐。
  const fallbackReason = await runScenario('verify-v12-cons-badreason', {
    importance: 'important',
    kind: 'directive',
    reason: 42,
  })
  for (const card of fallbackReason) {
    assert.equal(card.importanceKind, 'directive')
    assert.equal(card.importance, 'important')
    assert.ok(typeof card.importanceReason === 'string' && card.importanceReason.length > 0)
  }
})

/* -------------------------------------------------------------------------- */
/* 54. v12 人工纠正（manual override）                                          */
/* -------------------------------------------------------------------------- */

test('56. v12 真实语义 eval：scan fallback 对 directive/constraint/architecture/decision/deliverable 与 process/tool/noise 的分类合理且一致；PROMPT_VERSION=v4.1', async () => {
  const IMPORTANT_KINDS = ['directive', 'constraint', 'architecture', 'decision', 'deliverable']
  assert.equal(scanModule.PROMPT_VERSION, 'v4.1', 'prompt 版本应为 v4.1（hash namespace 随版本失效）')
  const base = {
    id: 'g-eval-1',
    kind: 'group',
    role: 'mixed',
    tokens: 1_200,
    toolNames: [],
    preview: '',
    hasImage: false,
    hasFile: false,
    firstUserRequest: false,
    hasUserRequest: false,
  }
  const samples = [
    ['directive', { ...base, firstUserRequest: true, hasUserRequest: true, preview: '请实现一个上下文管理页面，支持卡片墙与拖拽精简；这是整个项目的整体指示。' }],
    ['constraint', { ...base, preview: '约束：历史记录不能丢，必须随时可恢复；禁止直接修改原始会话日志。' }],
    ['architecture', { ...base, preview: '项目结构：lib/segments.js 负责 surface 模型，actions.js 负责事务，scan.js 负责分类三段。' }],
    ['decision', { ...base, preview: '决策：采用分组卡方案，放弃逐步骤卡片；权衡后选择按轮次聚合。' }],
    ['deliverable', { ...base, preview: '交付：v12 已验收，全部测试通过，最终结论是可上线。' }],
    ['process', { ...base, preview: '步骤：读取相关文件并运行测试，然后整理结果。' }],
    ['tool', { ...base, toolNames: ['read_file', 'write_file'], preview: '读取文件内容并写入新文件。' }],
    // 纯确认短句（fallback 对较长寒暄串会判 process，短句才是 noise）。
    ['noise', { ...base, preview: '好的' }],
  ]
  for (const [expectedKind, card] of samples) {
    const analysis = scanModule.fallbackAnalysis(card)
    assert.equal(analysis.importanceKind, expectedKind,
      `fallback 对样本的 kind 应为 ${expectedKind}，实际 ${analysis.importanceKind}（preview=${card.preview.slice(0, 20)}）`)
    assert.equal(analysis.source, 'fallback')
    assert.ok(typeof analysis.importanceReason === 'string' && analysis.importanceReason.length > 0)
    assert.ok(analysis.importanceReason.length <= 24)
    if (IMPORTANT_KINDS.includes(analysis.importanceKind)) {
      assert.equal(analysis.importance, 'important')
    } else if (analysis.importanceKind === 'feedback') {
      assert.notEqual(analysis.importance, 'noisy')
    } else {
      assert.notEqual(analysis.importance, 'important')
    }
  }
  // cardHash 确定性 + 纳入 PROMPT 版本命名空间（同输入稳定、不同内容不同）。
  const hashA = scanModule.cardHash(base)
  const hashB = scanModule.cardHash({ ...base })
  const hashC = scanModule.cardHash({ ...base, preview: 'different content' })
  assert.equal(hashA, hashB)
  assert.notEqual(hashA, hashC)

  // v13.3：fallbackAnalysis 也必须走交付/过程后处理（模型不可用时同样有区分度）。
  const fallbackBase = { kind: 'group', role: 'mixed', tokens: 900, unitCount: 6, toolNames: [] }
  const deliverablePreviews = [
    'task-24 验证全绿报告：所有验证全部通过，测试全绿，报告已归档。',
    'v8 已安装生效：依赖已安装生效，运行正常。',
    'v11 交付说明：重要度功能已交付，完成汇报。',
    '验收报告：全部测试通过，可以上线。',
  ]
  for (const preview of deliverablePreviews) {
    const analysis = scanModule.fallbackAnalysis({ ...fallbackBase, id: 'fallback-d', preview })
    assert.equal(analysis.source, 'fallback')
    assert.equal(analysis.importanceKind, 'deliverable', `${preview} fallback 应为 deliverable`)
    assert.equal(analysis.importance, 'important')
    assert.ok(String(analysis.importanceReason).startsWith('交付结论：'), analysis.importanceReason)
    assert.ok(Array.from(analysis.importanceReason).length <= 24)
  }
  const processPreviews = [
    '等待子代理返回结果，继续推进任务。',
    '正在读取相关文件并修改代码，调度团队任务。',
    '检索相关代码并探索实现路径。',
  ]
  for (const preview of processPreviews) {
    const analysis = scanModule.fallbackAnalysis({ ...fallbackBase, id: 'fallback-p', preview })
    assert.equal(analysis.importanceKind, 'process', `${preview} fallback 应为 process`)
    assert.equal(analysis.importance, 'keep')
    assert.ok(String(analysis.importanceReason).startsWith('实现过程：'), analysis.importanceReason)
  }
  // 双特征（等待 + 交付）→ 过程优先，不得误升 deliverable。
  const ambiguous = scanModule.fallbackAnalysis({
    ...fallbackBase, id: 'fallback-a', preview: '等待交付结果：当前仍在等待，尚未交付。',
  })
  assert.equal(ambiguous.importanceKind, 'process')
  assert.equal(ambiguous.importance, 'keep')
  // 集成路径：模型不可用（llm=null）时 scanCards 的 fallback entries 同样后处理。
  const noAi = await scanModule.scanCards({
    cards: [
      { ...fallbackBase, id: 'noai-deliver', preview: deliverablePreviews[0] },
      { ...fallbackBase, id: 'noai-process', preview: processPreviews[0] },
    ],
    model: { provider: 'mock', model: 'mock' },
    llm: null,
  })
  assert.equal(noAi.entries['noai-deliver'].source, 'fallback')
  assert.equal(noAi.entries['noai-deliver'].importanceKind, 'deliverable')
  assert.equal(noAi.entries['noai-deliver'].importance, 'important')
  assert.ok(String(noAi.entries['noai-deliver'].importanceReason).startsWith('交付结论：'))
  assert.equal(noAi.entries['noai-process'].importanceKind, 'process')
  assert.equal(noAi.entries['noai-process'].importance, 'keep')
  // PROMPT_VERSION v4.1 黄金 hash（scan-dev 黄金值）：版本内稳定、id 不参与。
  const goldenCard = {
    id: 'golden', kind: 'group', role: 'mixed', turn: 1, tokens: 1200, unitCount: 8,
    toolNames: [], preview: '这是分组卡 golden 涵盖的一个语义阶段的对话内容，包含若干步骤。',
  }
  assert.equal(scanModule.cardHash(goldenCard), 'b5f0dfbf21798b30', 'v4.1 黄金 hash 必须保持不变')
  assert.equal(scanModule.cardHash({ ...goldenCard, id: 'another' }), 'b5f0dfbf21798b30')
})

/* -------------------------------------------------------------------------- */
/* 57. scan v4.1 后处理 +/- 边界                                                */
/* -------------------------------------------------------------------------- */

test('57. scan v4.1 后处理边界：强交付特征→deliverable/important、过程特征→process/keep、双特征过程优先、超长/空白/case、通用 reason 具体化、缓存缺字段补齐', async () => {
  const ctx = await createHost()
  const runInspect = async (id, opts, assertion) => {
    const session = seedRich(ctx, id, { steps: 2, resultRepeat: 30 })
    const fakeLlm = makeFakeLlm({
      importanceOf: () => opts.importance,
      kindOf: () => opts.kind,
      reasonOf: opts.reason === undefined ? undefined : () => opts.reason,
      titleOf: () => opts.title,
      summaryOf: () => (opts.summary === undefined ? 'AI 生成的简介' : opts.summary),
    })
    const actions = makeActions(ctx, {
      scanner: scanModule,
      llmService: fakeLlm,
      config: { protectLastTurn: false, autoPinMax: 1 },
    })
    try {
      actions.track(session.id)
      await actions.scanNow(session.id, { manual: true })
      const status = actions.status(session.id)
      const cards = [...status.cards, ...status.pinned].filter(card => card.firstUserRequest !== true)
      assert.ok(cards.length >= 1, 'fixture 应至少有一张非首条用户请求卡')
      for (const card of cards) assertion(card)
      return { cards, persisted: readStateFromDisk(session.id).state, llm: fakeLlm, session }
    } finally {
      actions.dispose()
    }
  }

  // a) 强交付特征 + kind=process → deliverable/important + reason「交付结论：{title}」。
  await runInspect('verify-v131-deliverable', {
    title: 'task-24 验证全绿报告', kind: 'process', importance: 'keep',
  }, card => {
    assert.equal(card.importanceKind, 'deliverable')
    assert.equal(card.importance, 'important')
    assert.ok(String(card.importanceReason).startsWith('交付结论：'), card.importanceReason)
    assert.ok(Array.from(card.importanceReason).length <= 24)
  })

  // b) 过程强特征 + kind=deliverable → process/keep + reason「实现过程：{title}」。
  await runInspect('verify-v131-process', {
    title: '等待子代理返回结果', kind: 'deliverable', importance: 'important',
  }, card => {
    assert.equal(card.importanceKind, 'process')
    assert.equal(card.importance, 'keep')
    assert.ok(String(card.importanceReason).startsWith('实现过程：'), card.importanceReason)
  })

  // c) 双特征（交付 + 过程）→ 过程优先。
  await runInspect('verify-v131-both', {
    title: '任务全绿，等待子代理验收', kind: 'process', importance: 'keep',
  }, card => {
    assert.equal(card.importanceKind, 'process', '双特征应过程优先')
    assert.equal(card.importance, 'keep')
    assert.ok(!String(card.importanceReason).startsWith('交付结论：'))
  })

  // d) 超长 title：reason 只取前 16 code point，总长 ≤24。
  const longTitle = `验收${'很长的标题'.repeat(20)}`
  await runInspect('verify-v131-longtitle', {
    title: longTitle, kind: 'process', importance: 'keep',
  }, card => {
    assert.equal(card.importanceKind, 'deliverable')
    assert.equal(card.importance, 'important')
    assert.ok(String(card.importanceReason).startsWith('交付结论：'))
    assert.ok(Array.from(card.importanceReason).length <= 24, `reason 超长：${card.importanceReason}`)
    const subject = Array.from(card.importanceReason).slice('交付结论：'.length)
    assert.ok(subject.length <= 16, `reason 主语应 ≤16 code point：${subject.length}`)
  })

  // e) 空白/大小写/标点：仍命中强交付特征，reason 折叠空白。
  await runInspect('verify-v131-whitespace', {
    title: '  验收   报告：全部通过  ', kind: 'tool', importance: 'keep',
  }, card => {
    assert.equal(card.importanceKind, 'deliverable')
    assert.equal(card.importance, 'important')
    assert.ok(String(card.importanceReason).startsWith('交付结论：'))
    assert.ok(!/\s{2,}/u.test(card.importanceReason))
  })

  // f) 通用模板 reason → 具体化「实现过程：{title}」。
  await runInspect('verify-v131-generic', {
    title: '修改代码并运行测试', kind: 'process', importance: 'keep', reason: '实现过程，可精简',
  }, card => {
    assert.equal(card.importanceKind, 'process')
    assert.equal(card.importance, 'keep')
    assert.ok(String(card.importanceReason).startsWith('实现过程：'), card.importanceReason)
    assert.ok(String(card.importanceReason).includes('修改代码'))
  })

  // g) 旧缓存缺 importanceKind/Reason：copyCachedEntry 补齐，wire 不为空且一致；不重复调用模型。
  {
    const session = seedRich(ctx, 'verify-v131-cache-fill', { steps: 2, resultRepeat: 30 })
    const firstLlm = makeFakeLlm({ importanceOf: () => 'keep', kindOf: () => 'process' })
    const first = makeActions(ctx, { config: { protectLastTurn: false } })
    const firstWithLlm = makeActions(ctx, { scanner: scanModule, llmService: firstLlm, config: { protectLastTurn: false } })
    try {
      firstWithLlm.track(session.id)
      await firstWithLlm.scanNow(session.id, { manual: true })
    } finally {
      firstWithLlm.dispose()
      first.dispose()
    }
    const tampered = readStateFromDisk(session.id).state
    for (const entry of Object.values(tampered.analysis)) {
      delete entry.importanceKind
      delete entry.importanceReason
    }
    new StateStore(quietLog).save(session.id, tampered)
    const secondLlm = makeFakeLlm({ importanceOf: () => 'keep', kindOf: () => 'process' })
    const reread = makeActions(ctx, { scanner: scanModule, llmService: secondLlm, config: { protectLastTurn: false } })
    try {
      reread.track(session.id)
      const result = await reread.scanNow(session.id, { manual: true })
      assert.ok(result.fromCache > 0, '缺字段的缓存条目仍应按 hash 命中')
      assert.equal(secondLlm.state.calls, 0, '缓存命中不应调用模型')
      const status = reread.status(session.id)
      for (const card of [...status.cards, ...status.pinned]) {
        assert.ok(card.importanceKind === null || typeof card.importanceKind === 'string')
        assert.ok(card.importanceKind !== null, '旧缓存缺 kind 时应补齐')
        assert.ok(typeof card.importanceReason === 'string' && card.importanceReason.length > 0,
          '旧缓存缺 reason 时应补齐')
      }
    } finally {
      reread.dispose()
    }
  }
})

/* -------------------------------------------------------------------------- */
/* 58. scan v4.1 真实样本 fixture + hash 一次性失效/稳定命中                     */
/* -------------------------------------------------------------------------- */

test('58. scan v4.1 真实样本：交付类提升/过程类降级/用户继续不 noisy；PROMPT_VERSION=v4.1；hash 一次性失效后稳定命中缓存', async () => {
  const ctx = await createHost()
  const samples = [
    { title: 'task-24 验证全绿报告', kind: 'process', importance: 'keep', expectKind: 'deliverable', important: true },
    { title: 'v8 自动分析已生效', kind: 'tool', importance: 'keep', expectKind: 'deliverable', important: true },
    { title: 'v11 交付说明', kind: 'process', importance: 'keep', expectKind: 'deliverable', important: true },
    { title: 'v12 交付总结与验收报告', kind: 'tool', importance: 'keep', expectKind: 'deliverable', important: true },
    { title: '派发任务给子代理并等待结果', kind: 'deliverable', importance: 'important', expectKind: 'process', important: false },
    { title: '修改代码并运行测试', kind: 'process', importance: 'keep', expectKind: 'process', important: false },
    { title: '等待子代理返回', kind: 'deliverable', importance: 'important', expectKind: 'process', important: false },
    { title: '检索项目结构', kind: 'process', importance: 'keep', expectKind: 'process', important: false },
    { title: '用户继续下一步指示', kind: 'process', importance: 'noisy', expectKind: 'process', important: false, notNoisyForUserCard: true },
  ]
  const sampleOf = id => {
    const match = String(id).match(/(\d+)$/u)
    const n = match === null ? 0 : Number(match[1])
    return samples[n % samples.length]
  }
  const session = seedSimpleTurns(ctx, 'verify-v13-samples', 6) // 12 张卡
  const fakeLlm = makeFakeLlm({
    titleOf: (index, id) => sampleOf(id).title,
    importanceOf: (index, id) => sampleOf(id).importance,
    kindOf: (index, id) => sampleOf(id).kind,
  })
  const actions = makeActions(ctx, { scanner: scanModule, llmService: fakeLlm, config: { protectLastTurn: false } })
  try {
    assert.equal(scanModule.PROMPT_VERSION, 'v4.1')
    actions.track(session.id)
    const first = await actions.scanNow(session.id, { manual: true })
    assert.ok(first.analyzed > 0)
    const status = actions.status(session.id)
    const allCards = [...status.cards, ...status.pinned]
    assert.ok(allCards.length >= 9)
    for (const card of allCards) {
      // 首条用户请求卡由规则强制 directive/important（优先于 AI/后处理），单独断言。
      if (card.firstUserRequest === true) {
        assert.equal(card.importanceKind, 'directive')
        assert.equal(card.importance, 'important')
        assert.equal(card.importanceSource, 'rule')
        continue
      }
      const sample = sampleOf(card.id)
      assert.equal(card.importanceKind, sample.expectKind,
        `${card.id}（${sample.title}）kind 应为 ${sample.expectKind}，实际 ${card.importanceKind}`)
      if (sample.important) assert.equal(card.importance, 'important')
      else assert.notEqual(card.importance, 'important')
      assert.ok(typeof card.importanceReason === 'string' && card.importanceReason.length > 0)
      assert.ok(Array.from(card.importanceReason).length <= 24)
      if (sample.notNoisyForUserCard === true && card.hasUserRequest === true) {
        assert.notEqual(card.importance, 'noisy', '用户继续类卡片不得标 noisy')
      }
    }

    // 二次扫描：全部命中缓存，不再调用模型。
    const callsAfterFirst = fakeLlm.state.calls
    const second = await actions.scanNow(session.id, { manual: true })
    assert.ok(second.fromCache > 0)
    assert.equal(fakeLlm.state.calls, callsAfterFirst, '二次扫描应命中缓存不再调用模型')

    // 模拟旧命名空间缓存（hash 失配）：一次性重新分析，之后恢复稳定命中。
    const tampered = readStateFromDisk(session.id).state
    const ids = Object.keys(tampered.analysis)
    assert.ok(ids.length > 0)
    tampered.analysis[ids[0]] = { ...tampered.analysis[ids[0]], hash: 'stale-v4-hash' }
    new StateStore(quietLog).save(session.id, tampered)
    // 用新 actions/StateStore 读取篡改后的状态（模拟进程重启/缓存失效）。
    const reread = makeActions(ctx, { scanner: scanModule, llmService: fakeLlm, config: { protectLastTurn: false } })
    try {
      const callsBeforeInvalidate = fakeLlm.state.calls
      const third = await reread.scanNow(session.id, { manual: true })
      assert.ok(third.analyzed > 0, 'hash 失配的卡片应重新分析一次')
      assert.ok(fakeLlm.state.calls > callsBeforeInvalidate, 'hash 失配应触发模型调用')
      const callsAfterInvalidate = fakeLlm.state.calls
      const fourth = await reread.scanNow(session.id, { manual: true })
      assert.ok(fourth.fromCache > 0)
      assert.equal(fakeLlm.state.calls, callsAfterInvalidate, '重新分析后应恢复稳定缓存命中')
    } finally {
      reread.dispose()
    }
  } finally {
    actions.dispose()
  }
})

/* -------------------------------------------------------------------------- */
/* 59. dropped 七字段 wire + drop→restore→setImportance + 旧 state 兼容          */
/* -------------------------------------------------------------------------- */

test('71. 自动精简：扫描完成后自动检查并记录状态；关闭 autoPrune 时不执行', async () => {
  const ctx = await createHost()
  const idleAgents = { get: () => ({ status: 'idle' }) }
  const makeAutoActions = (config = {}) => {
    const fakeLlm = makeFakeLlm()
    const ctxView = {
      sessions: ctx.sessions,
      tokenMeter: ctx.tokenMeter,
      sessionProjections: ctx.sessionProjections,
      llm: fakeLlm,
      get: name => (name === 'agents' ? idleAgents : ctx.get(name)),
    }
    const actions = createActions({
      ctx: ctxView,
      store: new StateStore(quietLog),
      scanner: scanModule,
      config: { autoScanOnOpen: false, ...config },
      log: quietLog,
    })
    return { actions, fakeLlm }
  }

  // 默认开启：扫描完成后自动检查占用并记录时间（低占用时 cards=0，不丢任何卡）。
  {
    const session = seedRich(ctx, 'verify-autoprune-basic', { steps: 4, resultRepeat: 40 })
    const { actions } = makeAutoActions({ autoScanAfterTokens: 1, autoScanDebounceMs: 10 })
    try {
      actions.track(session.id)
      appendSimpleTurn(session, 2)
      const before = actions.status(session.id)
      assert.equal(before.autoPrune.enabled, true, '自动精简默认开启')
      assert.equal(before.autoPrune.targetPercent, 40)
      actions.handleTurnEnd(session)
      const fired = await waitFor(() => actions.status(session.id).scan.lastAt !== null, 4_000)
      assert.equal(fired, true, '应完成一次自动扫描')
      const after = actions.status(session.id)
      assert.ok(after.autoPrune.lastAt !== null, '扫描完成后应记录自动精简检查时间')
      assert.equal(after.autoPrune.error, null)
    } finally {
      actions.dispose()
    }
  }

  // 关闭：autoPrune=false 时完全不执行自动精简检查。
  {
    const session = seedRich(ctx, 'verify-autoprune-off', { steps: 4, resultRepeat: 40 })
    const { actions } = makeAutoActions({ autoScanAfterTokens: 1, autoScanDebounceMs: 10, autoPrune: false })
    try {
      actions.track(session.id)
      appendSimpleTurn(session, 2)
      assert.equal(actions.status(session.id).autoPrune.enabled, false)
      actions.handleTurnEnd(session)
      await waitFor(() => actions.status(session.id).scan.lastAt !== null, 4_000)
      assert.equal(actions.status(session.id).autoPrune.lastAt, null, '关闭时不应记录自动精简')
    } finally {
      actions.dispose()
    }
  }
})

test('72. 每轮结束自动精简：低于目标/阈值也会执行一次精简评估（零 LLM 调用）', async () => {
  const ctx = await createHost()
  const idleAgents = { get: () => ({ status: 'idle' }) }
  const fakeLlm = makeFakeLlm()
  const ctxView = {
    sessions: ctx.sessions,
    tokenMeter: ctx.tokenMeter,
    sessionProjections: ctx.sessionProjections,
    llm: fakeLlm,
    get: name => (name === 'agents' ? idleAgents : ctx.get(name)),
  }
  const actions = createActions({
    ctx: ctxView,
    store: new StateStore(quietLog),
    scanner: scanModule,
    // 目标放到 95%、阈值放到 10 亿：确保「低于目标且未超阈值」。
    config: { autoScanOnOpen: false, autoPrune: true, autoPruneTargetPercent: 95, autoScanAfterTokens: 1_000_000_000, autoScanDebounceMs: 10 },
    log: quietLog,
  })
  try {
    const session = seedRich(ctx, 'verify-autoprune-every-turn', { steps: 3, resultRepeat: 20 })
    assert.equal(actions.status(session.id).autoPrune.lastAt, null)
    actions.handleTurnEnd(session)
    const fired = await waitFor(() => actions.status(session.id).autoPrune.lastAt !== null, 3_000)
    assert.equal(fired, true, '每轮结束都应执行一次自动精简评估')
    assert.equal(fakeLlm.state.calls, 0, '低于目标且未超阈值时不应触发 LLM 分析')
  } finally {
    actions.dispose()
  }
})

test('73. 空闲精简：轮末 N 毫秒后无新消息时压到更低空闲水位（配置生效）', async () => {
  const ctx = await createHost()
  const idleAgents = { get: () => ({ status: 'idle' }) }
  const fakeLlm = makeFakeLlm()
  const ctxView = {
    sessions: ctx.sessions,
    tokenMeter: ctx.tokenMeter,
    sessionProjections: ctx.sessionProjections,
    llm: fakeLlm,
    get: name => (name === 'agents' ? idleAgents : ctx.get(name)),
  }
  const actions = createActions({
    ctx: ctxView,
    store: new StateStore(quietLog),
    scanner: scanModule,
    config: {
      autoScanOnOpen: false,
      autoPrune: true,
      autoPruneTargetPercent: 95,      // 活跃水位放高：轮末不精简
      autoPruneIdleAfterMs: 1_000,     // 1 秒后触发空闲精简
      autoPruneIdleTargetPercent: 5,   // 空闲水位 5%
      autoScanAfterTokens: 1_000_000_000,
      autoScanDebounceMs: 10,
      scanIdleWaitMs: 1_000,
    },
    log: quietLog,
  })
  try {
    const session = seedRich(ctx, 'verify-idle-prune', { steps: 4, resultRepeat: 40 })
    actions.handleTurnEnd(session)
    const fired = await waitFor(() => actions.status(session.id).autoPrune.idle === true, 4_000)
    assert.equal(fired, true, '空闲触发后应记录 idle 标记')
    const auto = actions.status(session.id).autoPrune
    assert.equal(auto.idleTargetPercent, 5)
    assert.equal(auto.idleAfterMs, 1_000)
    assert.equal(auto.enabled, true)
  } finally {
    actions.dispose()
  }
})

test('74. 丢卡后 KG 补抽：数据源是原始事件，被精简轮次仍能抽取入库', async () => {
  const ctx = await createHost()
  const session = seedSimpleTurns(ctx, 'verify-kg-after-drop', 3)
  const facts = [
    kgFact('fact-drop-1', { statement: '被精简轮次的信息仍进入图谱', source: { turn: 1, cardId: 'turn-1', cardIds: ['turn-1'] } }),
  ]
  const fakes = makeKgFakes({ extractResult: { facts, stats: { extracted: 1, failed: 0, batches: 1 }, lastError: null } })
  const actions = makeActions(ctx, {
    graph: fakes.graph,
    extractor: fakes.extractor,
    kgStore: fakes.kgStore,
    config: { kgExtractDebounceMs: 10, kgMinTurnTokens: 0 },
  })
  try {
    actions.track(session.id)
    const before = actions.status(session.id)
    const maxTurn = before.cards.reduce((max, card) => Math.max(max, card.turn ?? 0), 0)
    const target = before.cards.find(card => card.droppable === true && card.protected !== true && (card.turn ?? 0) < maxTurn)
    assert.ok(target !== undefined, '应存在可丢弃的非当前轮卡片')

    actions.dropCards(session.id, [target.id])

    const called = await waitFor(() => fakes.calls.extract.length >= 1, 3_000)
    assert.equal(called, true, '丢卡后应触发 KG 补抽')
    const inputs = fakes.calls.extract[0].cards.map(card => card.id)
    assert.ok(inputs.some(id => id === `turn-${target.turn}`), '被丢弃轮次仍应出现在抽取输入里（抽取读原始事件，不读 surface 卡片）')
    // status.kg 概览字段已随前端删除；这里直接断言图谱持久化被调用（事实入库）。
    const indexed = await waitFor(() => fakes.calls.save.length >= 1, 3_000)
    assert.equal(indexed, true, '事实应写入知识图谱（kgStore.save 被调用）')
  } finally {
    actions.dispose()
  }
})
