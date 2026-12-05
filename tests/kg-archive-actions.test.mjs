/**
 * context-manager — 归档执行链路（actions.manualArchive + POST /kg/archive）集成测试。
 *
 * 用**真实** cordis + SessionStore + token-meter + 真实 kg-store（临时 DSH_HOME）+ 真实
 * kg-archive 模块，端到端验证：
 * - dryRun 只预览、不写 surface/状态；
 * - 覆盖证明失败（TURN_NOT_INDEXED）→ ARCHIVE_BLOCKED，detail.failures 透传，surface 不变；
 * - 成功归档：originals 全保留、surface = system + marker + 最近一轮、token 记账精确、
 *   kg.archive 水位落盘、二次 preview/manualArchive 返回 NO_NEW_TURNS；
 * - 第二个 append 抛错：surface 不变、审计 kg-archive-failed、错误码 ARCHIVE_FAILED；
 * - 模块缺失/KG 关闭的错误码；
 * - POST /kg/archive 的 CSRF / confirm / dryRun / 错误映射 / 方法限制。
 *
 * 运行：node --test tests/kg-archive-actions.test.mjs
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'context-manager-kg-archive-actions-'))
process.env.DSH_HOME = HOME

const { Context } = await import('@deepseek-ai/cordis')
const sessionModule = await import('@deepseek-ai/dsh-session')
const projectionModule = await import('@deepseek-ai/dsh-session-projection')
const tokenMeterModule = await import('@deepseek-ai/dsh-token-meter')
const llm = await import('@deepseek-ai/dsh-llm')
const { createActions } = await import('../lib/actions.js')
const { StateStore, auditFile } = await import('../lib/store.js')
const kgStore = await import('../lib/kg-store.js')
const archiveModule = await import('../lib/kg-archive.js')
const { createRequestHandler, ROUTE_PREFIX } = await import('./support/api-handler.mjs')
const { AppError } = await import('../lib/util.js')

const { SessionId, canonicalHeader } = sessionModule
const quietLog = { info() {}, warn() {}, error() {} }

after(() => { rmSync(HOME, { recursive: true, force: true }) })

/* -------------------------------------------------------------------------- */
/* 最小宿主 + 造会话                                                           */
/* -------------------------------------------------------------------------- */

/** 建最小宿主：session-projection + token-meter + session store。 */
async function createHost() {
  const ctx = new Context()
  await ctx.plugin(projectionModule.default ?? projectionModule)
  await ctx.plugin(tokenMeterModule.default ?? tokenMeterModule)
  await ctx.plugin(sessionModule.default)
  return ctx
}

/** 假扫描器（归档链路不触发扫描，但 createActions 需要）。 */
const scanner = {
  cardHash: () => 'hash',
  fallbackAnalysis: () => ({ category: 'other', title: 't', summary: 's', importance: 'keep', source: 'fallback' }),
  async scanCards() {
    return { entries: {}, stats: { requested: 0, fromCache: 0, analyzed: 0, failed: 0, batches: 0, failedBatches: 0 }, lastError: null }
  }
}

/** 假 graph 模块：kgStatsOf 只需要 graphStats。 */
const graph = {
  graphStats(kg) {
    return {
      facts: kg?.facts !== null && typeof kg?.facts === 'object' ? Object.keys(kg.facts).length : 0,
      edges: Array.isArray(kg?.edges) ? kg.edges.length : 0,
      scopes: kg?.scopes !== null && typeof kg?.scopes === 'object' ? Object.keys(kg.scopes).length : 0
    }
  }
}

const TEST_CONFIG = {
  autoScanOnOpen: false,
  autoScan: false,
  kgEnabled: true,
  kgAutoExtract: false,
  kgAutoArchive: false,
  kgKeepCompletedTurns: 1
}

/** 构造 actions（默认真实 kg-store + archive 模块）。 */
function createTestActions(ctx, config = {}, deps = {}) {
  return createActions({
    ctx,
    store: new StateStore(quietLog),
    scanner,
    graph,
    extractor: {},
    kgStore,
    archive: archiveModule,
    config: { ...TEST_CONFIG, ...config },
    log: quietLog,
    ...deps
  })
}

/** 新会话（含 request header/context）。 */
function createSession(ctx, id) {
  const session = ctx.sessions.create(SessionId(id))
  session.append('request/header', {
    header: canonicalHeader({ config: { provider: 'mock', model: 'mock' } }),
    reason: 'initial'
  })
  session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: 200_000 })
  return session
}

/** node0 system prompt（turn1 step1 之前提交；surface 第一条消息）。 */
function appendHeadSystem(session) {
  session.append('system/message', {
    turn: 1,
    step: 1,
    message: llm.createSystemMessage('SYSTEM PROMPT FOR TEST. '.repeat(20))
  }, { surfaceOp: 'append' })
}

/** 追加一个完整 turn（可含 tool 步骤、轮内 system/message）。 */
function appendTurn(session, { turn, toolCalls = 0, systemText = null, answerText = null }) {
  session.append('turn/start', { turn })
  let step = 1
  session.append('step/start', { turn, step })
  session.append('user/message', llm.createUserMessage({
    content: [{ type: 'text', text: `REQUEST OF TURN ${turn}` }],
    source: { kind: 'user' }
  }), { surfaceOp: 'append' })
  if (systemText !== null) {
    session.append('system/message', {
      turn,
      step,
      message: llm.createSystemMessage(systemText)
    }, { surfaceOp: 'append' })
  }
  session.append('step/end', { turn, step })
  for (let index = 0; index < toolCalls; index += 1) {
    step += 1
    const callId = `call_${turn}_${index}`
    session.append('step/start', { turn, step })
    session.append('assistant/message', {
      turn,
      step,
      message: llm.createAssistantMessage({
        content: [
          { type: 'text', text: `TURN ${turn} TOOL STEP ${index}` },
          { type: 'tool-call', id: callId, name: 'read', arguments: JSON.stringify({ path: 'a.ts' }) }
        ],
        source: { provider: 'mock', model: 'mock' }
      }),
      stream: [],
      usage: { inputTokens: 100, outputTokens: 10 }
    }, { surfaceOp: 'append' })
    session.append('tool/result', {
      turn,
      step,
      message: llm.createToolResultMessage({
        callId,
        content: [{ type: 'text', text: `TOOL RESULT OF TURN ${turn} #${index}` }],
        isError: false
      })
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step })
  }
  step += 1
  session.append('step/start', { turn, step })
  session.append('assistant/message', {
    turn,
    step,
    message: llm.createAssistantMessage({
      content: [{ type: 'text', text: answerText ?? `ANSWER OF TURN ${turn}` }],
      source: { provider: 'mock', model: 'mock' }
    }),
    stream: [],
    usage: { inputTokens: 100, outputTokens: 10 }
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

/** seq → turn。 */
function turnIndexById(events) {
  const index = new Map()
  let turn = 0
  for (const event of events) {
    if (event.type === 'turn/start' && Number.isFinite(event.data?.turn)) turn = event.data.turn
    if (Number.isSafeInteger(event.seq)) index.set(event.seq, turn)
  }
  return index
}

/** 某轮在 surface 上第一个 seq（不存在返回 null）。 */
function firstSurfaceSeqOfTurn(session, turn) {
  const turnOf = turnIndexById(session.snapshotEvents())
  for (const seq of session.surface.nodes) {
    if (turnOf.get(seq) === turn) return seq
  }
  return null
}

/** 用官方协议把 surface[1..throughTurn] 折叠成旧归档 marker（模拟"历史已被归档过"）。 */
function archivePrefix(session, ctx, { fromTurn = 1, throughTurn }) {
  const turnOf = turnIndexById(session.snapshotEvents())
  const nodes = [...session.surface.nodes]
  let endIndex = -1
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    if (turnOf.get(nodes[index]) === throughTurn) {
      endIndex = index
      break
    }
  }
  assert.ok(endIndex > 1, '旧归档前缀至少需要 2 个 surface 节点')
  const shadowedSeqs = nodes.slice(1, endIndex + 1)
  const prices = new Map(ctx.tokenMeter.measure(session).nodes.map(node => [node.seq, node.heuristicTokens]))
  let archivedTokens = 0
  for (const seq of shadowedSeqs) archivedTokens += prices.get(seq) ?? 0
  const prune = session.append('compaction/prune', {
    shadowedRange: { start: shadowedSeqs[0], end: shadowedSeqs[shadowedSeqs.length - 1] },
    shadowedSeqs,
    shadowedTokenCount: archivedTokens
  })
  const message = archiveModule.buildArchiveMarkerMessage({ fromTurn, throughTurn, facts: 20, scopes: 3, archivedTokens })
  return session.append('user/message', message, {
    surfaceOp: { op: 'replace', startSeq: shadowedSeqs[0], endSeq: shadowedSeqs[shadowedSeqs.length - 1] },
    sourceEventSeqs: [prune.seq, ...shadowedSeqs]
  })
}

/** 标准 6 轮会话：turns 1~2 已被旧 marker 折叠，turns 3~6 在 marker 之后。 */
async function buildConversation(ctx, id) {
  const session = createSession(ctx, id)
  appendHeadSystem(session)
  appendTurn(session, { turn: 1, toolCalls: 2 })
  appendTurn(session, { turn: 2 })
  archivePrefix(session, ctx, { throughTurn: 2 })
  appendTurn(session, { turn: 3, systemText: 'IN-HISTORY SYSTEM OF TURN 3' })
  appendTurn(session, { turn: 4, toolCalls: 1 })
  appendTurn(session, { turn: 5, toolCalls: 1 })
  appendTurn(session, { turn: 6 })
  return session
}

/** 写入 pending 轮的抽取状态（默认 turns 3/4/5 都 done）。 */
function seedTurnStatuses(session, statuses = { 3: 'done', 4: 'done', 5: 'done' }) {
  const project = kgStore.projectKeyOf(session)
  const { state } = kgStore.loadKgState(project.key, project.label, { maxFacts: 3000 })
  for (const [turn, status] of Object.entries(statuses)) {
    kgStore.recordTurnResult(state, Number(turn), { status, hash: `h${turn}`, factIds: [] })
  }
  kgStore.saveKgState(project.key, state, { maxFacts: 3000 })
  return project
}

/** 读取项目图状态。 */
function loadKg(session) {
  const project = kgStore.projectKeyOf(session)
  return kgStore.loadKgState(project.key, project.label, { maxFacts: 3000 }).state
}

const surfaceTokens = (ctx, session) => ctx.tokenMeter.measure(session).surfaceTokens
const surfaceNodes = session => [...session.surface.nodes]

/** 最近写入的审计文本（读文件；不存在返回空串）。 */
function auditText() {
  try {
    return readFileSync(auditFile(), 'utf8')
  } catch {
    return ''
  }
}

/* -------------------------------------------------------------------------- */
/* HTTP 假 req/res                                                             */
/* -------------------------------------------------------------------------- */

class FakeRequest {
  constructor(method, url, headers = {}, body = null) {
    this.method = method
    this.url = url
    this.headers = headers
    this.body = body
  }

  async *[Symbol.asyncIterator]() {
    if (this.body !== null) yield Buffer.from(this.body)
  }
}

class FakeResponse {
  constructor() {
    this.statusCode = 200
    this.headers = {}
    this.chunks = []
    this.ended = false
  }

  setHeader(name, value) { this.headers[String(name).toLowerCase()] = value }
  end(chunk) {
    if (chunk !== undefined && chunk !== null) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    this.ended = true
  }

  get body() { return Buffer.concat(this.chunks).toString('utf8') }
  json() { return JSON.parse(this.body) }
}

const postHeaders = { 'x-context-manager': '1', 'content-type': 'application/json' }

/** 调用一次 HTTP handler。 */
async function call(handler, method, url, { headers = {}, body = null } = {}) {
  const req = new FakeRequest(method, url, headers, body)
  const res = new FakeResponse()
  await handler(req, res)
  return { status: res.statusCode, body: res.json(), response: res }
}

/* -------------------------------------------------------------------------- */
/* 1) dryRun 预览                                                               */
/* -------------------------------------------------------------------------- */

test('manualArchive(dryRun)：返回 preview、不写 surface/状态、价格与覆盖证明齐全', async (t) => {
  const ctx = await createHost()
  const session = await buildConversation(ctx, 'archive-actions-dryrun')
  seedTurnStatuses(session)
  const actions = createTestActions(ctx)
  t.after(() => { actions.dispose() })

  const beforeTokens = surfaceTokens(ctx, session)
  const beforeEvents = session.snapshotEvents().length
  const beforeNodes = surfaceNodes(session)

  const preview = actions.manualArchive(session.id, { dryRun: true })
  assert.equal(preview.ok, true)
  assert.equal(preview.dryRun, true)
  assert.equal(preview.replaced, false)
  assert.equal(preview.replaceable, true)
  assert.equal(preview.reason, null)
  assert.equal(preview.fromTurn, 1)
  assert.equal(preview.throughTurn, 5)
  assert.ok(preview.shadowedCount > 0)
  assert.ok(preview.shadowedTokens > 0)
  assert.ok(preview.markerTokens > 0)
  assert.equal(preview.validation.ok, true)
  assert.deepEqual(preview.validation.failures, [])
  assert.equal(preview.expectedSavedTokens, Math.max(0, preview.shadowedTokens - preview.markerTokens))

  // 只读：surface/事件数/token 全部不变；kg.archive 未写。
  assert.equal(session.snapshotEvents().length, beforeEvents)
  assert.deepEqual(surfaceNodes(session), beforeNodes)
  assert.equal(surfaceTokens(ctx, session), beforeTokens)
  assert.equal(loadKg(session).archive.archivedThroughTurn, null)
})

test('manualArchive：不可替换（无新轮次）时返回 preview 形状，不抛错、不写事件', async (t) => {
  const ctx = await createHost()
  const session = await buildConversation(ctx, 'archive-actions-nonew')
  seedTurnStatuses(session)
  const actions = createTestActions(ctx)
  t.after(() => { actions.dispose() })
  // 先手动把水位写到最新（模拟已经归档到 turn 6）。
  const project = kgStore.projectKeyOf(session)
  const { state } = kgStore.loadKgState(project.key, project.label, { maxFacts: 3000 })
  kgStore.setArchiveState(state, { archivedThroughTurn: 6 })
  kgStore.saveKgState(project.key, state, { maxFacts: 3000 })
  const beforeEvents = session.snapshotEvents().length

  const result = actions.manualArchive(session.id)
  assert.equal(result.ok, true)
  assert.equal(result.replaced, false)
  assert.equal(result.replaceable, false)
  assert.equal(result.reason, archiveModule.ARCHIVE_SKIP_REASON.NO_NEW_TURNS)
  assert.equal(session.snapshotEvents().length, beforeEvents)
})

/* -------------------------------------------------------------------------- */
/* 2) 覆盖证明失败 → ARCHIVE_BLOCKED                                             */
/* -------------------------------------------------------------------------- */

test('manualArchive：turn 未索引（pending）→ ARCHIVE_BLOCKED(409)，detail.failures 透传，surface 不变', async (t) => {
  const ctx = await createHost()
  const session = await buildConversation(ctx, 'archive-actions-blocked')
  seedTurnStatuses(session, { 3: 'done', 4: 'pending', 5: 'done' })
  const actions = createTestActions(ctx)
  t.after(() => { actions.dispose() })
  const beforeTokens = surfaceTokens(ctx, session)
  const beforeEvents = session.snapshotEvents().length
  const beforeNodes = surfaceNodes(session)

  assert.throws(
    () => actions.manualArchive(session.id),
    (error) => {
      assert.ok(error instanceof AppError)
      assert.equal(error.code, 'ARCHIVE_BLOCKED')
      assert.equal(error.status, 409)
      assert.ok(Array.isArray(error.detail?.failures))
      const failure = error.detail.failures.find(item => item.code === archiveModule.ARCHIVE_FAILURE.TURN_NOT_INDEXED)
      assert.ok(failure, 'detail.failures 必须包含 TURN_NOT_INDEXED')
      assert.equal(failure.turn, 4)
      assert.equal(failure.status, 'pending')
      return true
    }
  )
  // 失败不写 surface、不推进水位、不追加事件。
  assert.equal(session.snapshotEvents().length, beforeEvents)
  assert.deepEqual(surfaceNodes(session), beforeNodes)
  assert.equal(surfaceTokens(ctx, session), beforeTokens)
  assert.equal(loadKg(session).archive.archivedThroughTurn, null)
  assert.ok(auditText().includes('kg-archive-blocked'), '审计必须记录归档被拒')
})

/* -------------------------------------------------------------------------- */
/* 3) 成功归档（核心端到端）                                                     */
/* -------------------------------------------------------------------------- */

test('manualArchive：成功归档 → surface=system+marker+最近一轮，originals 保留，token 记账精确', async (t) => {
  const ctx = await createHost()
  const session = await buildConversation(ctx, 'archive-actions-success')
  seedTurnStatuses(session)
  const actions = createTestActions(ctx)
  t.after(() => { actions.dispose() })

  const beforeEvents = session.snapshotEvents().map(event => ({ seq: event.seq, type: event.type }))
  const beforeTokens = surfaceTokens(ctx, session)
  const beforeNodes = surfaceNodes(session)
  const keepFromSeq = firstSurfaceSeqOfTurn(session, 6)
  const keepFromIndex = beforeNodes.indexOf(keepFromSeq)
  assert.ok(keepFromIndex > 1)
  const expectedKeptNodes = beforeNodes.slice(keepFromIndex)

  const result = actions.manualArchive(session.id)
  assert.equal(result.ok, true)
  assert.equal(result.replaced, true)
  assert.equal(result.dryRun, false)
  assert.equal(result.fromTurn, 1)
  assert.equal(result.throughTurn, 5)
  assert.ok(result.shadowedCount > 0)
  assert.ok(result.shadowedTokens > 0)
  assert.ok(result.markerTokens > 0)
  assert.equal(result.savedTokens, Math.max(0, result.shadowedTokens - result.markerTokens))
  assert.ok(Number.isSafeInteger(result.markerSeq))
  assert.ok(Number.isSafeInteger(result.pruneSeq))

  // 1) surface = [system, marker, 最近一轮 turn6 的原始节点]
  const afterNodes = surfaceNodes(session)
  assert.equal(afterNodes.length, 2 + expectedKeptNodes.length)
  assert.equal(afterNodes[0], beforeNodes[0], 'node0 system prompt 必须保留')
  assert.deepEqual(afterNodes.slice(2), expectedKeptNodes, '最近一轮 raw 必须完整保留')
  const afterEvents = session.snapshotEvents()
  assert.equal(afterEvents[afterNodes[0]].type, 'system/message')
  const markerEvent = afterEvents[afterNodes[1]]
  assert.equal(archiveModule.isArchiveMarker(markerEvent), true, '第 2 个 surface 节点必须是归档 marker')
  assert.equal(archiveModule.archiveMarkerInfo(markerEvent).throughTurn, 5)
  assert.equal(afterNodes[1], result.markerSeq)
  assert.equal(afterEvents[result.pruneSeq].type, 'compaction/prune')

  // 2) originals 全保留（日志只追加 prune+marker 两条，前面完全一致）。
  assert.equal(afterEvents.length, beforeEvents.length + 2)
  for (let index = 0; index < beforeEvents.length; index += 1) {
    assert.equal(afterEvents[index].seq, beforeEvents[index].seq)
    assert.equal(afterEvents[index].type, beforeEvents[index].type)
  }

  // 3) token-meter 精确记账：下降 = shadowed − marker（±2 容差）。
  const afterTokens = surfaceTokens(ctx, session)
  const expectedDelta = result.shadowedTokens - result.markerTokens
  assert.ok(
    Math.abs((beforeTokens - afterTokens) - expectedDelta) <= 2,
    `surfaceTokens 下降 ${beforeTokens - afterTokens} 应≈ shadowed(${result.shadowedTokens}) - marker(${result.markerTokens})`
  )

  // 4) kg.archive 落盘（水位/替换 seq/shadowedSeqs/tokensSaved）。
  const kg = loadKg(session)
  assert.equal(kg.archive.archivedThroughTurn, 5)
  assert.equal(kg.archive.replacementSeq, result.markerSeq)
  assert.deepEqual(kg.archive.shadowedSeqs, beforeNodes.slice(1, keepFromIndex))
  assert.equal(kg.archive.tokensSaved, result.savedTokens)
  assert.equal(kg.archive.lastError, null)

  // 5) 审计。
  assert.ok(auditText().includes('kg-archive'), '审计必须记录 kg-archive')

  // 6) 二次执行：无新轮次可用。
  const again = actions.manualArchive(session.id)
  assert.equal(again.replaced, false)
  assert.equal(again.reason, archiveModule.ARCHIVE_SKIP_REASON.NO_NEW_TURNS)
})

/* -------------------------------------------------------------------------- */
/* 4) 写入失败 → ARCHIVE_FAILED（surface 不变、审计、状态不推进）                 */
/* -------------------------------------------------------------------------- */

test('manualArchive：第二个 append 抛错 → ARCHIVE_FAILED，surface 不变、审计 kg-archive-failed、水位不推进', async (t) => {
  const ctx = await createHost()
  const session = await buildConversation(ctx, 'archive-actions-write-fail')
  seedTurnStatuses(session)
  const actions = createTestActions(ctx)
  t.after(() => { actions.dispose() })

  const beforeNodes = surfaceNodes(session)
  const beforeTokens = surfaceTokens(ctx, session)
  const beforeEvents = session.snapshotEvents().length
  const beforeGeneration = session.surface.contentGeneration
  const originalAppend = session.append.bind(session)
  let appendCalls = 0
  Object.defineProperty(session, 'append', {
    configurable: true,
    writable: true,
    value: (...args) => {
      appendCalls += 1
      // 1 = compaction/prune；2 = user/message replace：模拟写入中途失败。
      if (appendCalls === 2) throw new Error('mock second append failure')
      return originalAppend(...args)
    }
  })
  t.after(() => { try { delete session.append } catch { /* ignore */ } })

  assert.throws(
    () => actions.manualArchive(session.id),
    (error) => {
      assert.ok(error instanceof AppError)
      assert.equal(error.code, 'ARCHIVE_FAILED')
      assert.equal(error.status, 500)
      assert.equal(error.detail?.orphanPrune, true)
      assert.ok(Number.isSafeInteger(error.detail?.pruneSeq))
      return true
    }
  )

  // prune 是 log-only：surface 节点与 token 占用完全不变；没有 marker replace 落盘。
  assert.deepEqual(surfaceNodes(session), beforeNodes)
  assert.equal(session.surface.contentGeneration, beforeGeneration)
  assert.equal(surfaceTokens(ctx, session), beforeTokens)
  // 日志只多了那条 prune（第二个 append 被 mock 拦下）。
  assert.equal(session.snapshotEvents().length, beforeEvents + 1)
  assert.equal(session.snapshotEvents().at(-1).type, 'compaction/prune')
  // 水位不推进、记录失败原因、审计。
  const kg = loadKg(session)
  assert.equal(kg.archive.archivedThroughTurn, null)
  assert.ok(typeof kg.archive.lastError === 'string' && kg.archive.lastError.includes('mock second append failure'))
  assert.ok(auditText().includes('kg-archive-failed'))
})

/* -------------------------------------------------------------------------- */
/* 5) 模块缺失 / 总开关关闭                                                     */
/* -------------------------------------------------------------------------- */

test('manualArchive：archive 模块缺失 → ARCHIVE_UNAVAILABLE；kgEnabled:false → KG_DISABLED', async (t) => {
  const ctx1 = await createHost()
  const session1 = await buildConversation(ctx1, 'archive-actions-unavailable')
  seedTurnStatuses(session1)
  const noArchive = createTestActions(ctx1, {}, { archive: undefined })
  t.after(() => { noArchive.dispose() })
  assert.throws(
    () => noArchive.manualArchive(session1.id, { dryRun: true }),
    error => error instanceof AppError && error.code === 'ARCHIVE_UNAVAILABLE' && error.status === 409
  )

  const ctx2 = await createHost()
  const session2 = await buildConversation(ctx2, 'archive-actions-disabled')
  const disabled = createTestActions(ctx2, { kgEnabled: false })
  t.after(() => { disabled.dispose() })
  assert.throws(
    () => disabled.manualArchive(session2.id, { dryRun: true }),
    error => error instanceof AppError && error.code === 'KG_DISABLED' && error.status === 409
  )
})

/* -------------------------------------------------------------------------- */
/* 6) HTTP API：POST /kg/archive                                                */
/* -------------------------------------------------------------------------- */

test('POST /kg/archive：CSRF 头 / confirm 语义 / dryRun / 成功 200', async (t) => {
  const ctx = await createHost()
  const session = await buildConversation(ctx, 'archive-actions-api')
  seedTurnStatuses(session)
  const actions = createTestActions(ctx)
  const handler = createRequestHandler(actions, quietLog)
  t.after(() => { actions.dispose() })

  // 缺 CSRF 头 → 403。
  const forbidden = await call(handler, 'POST', `${ROUTE_PREFIX}/kg/archive`, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: session.id, confirm: true })
  })
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.body.error.code, 'FORBIDDEN')

  // GET → 405。
  const get = await call(handler, 'GET', `${ROUTE_PREFIX}/kg/archive?sessionId=${session.id}`)
  assert.equal(get.status, 405)

  // 缺 confirm → 400 BAD_BODY。
  const noConfirm = await call(handler, 'POST', `${ROUTE_PREFIX}/kg/archive`, {
    headers: postHeaders,
    body: JSON.stringify({ sessionId: session.id })
  })
  assert.equal(noConfirm.status, 400)
  assert.equal(noConfirm.body.error.code, 'BAD_BODY')
  assert.ok(noConfirm.body.error.message.includes('confirm'))

  // dryRun=true → 200，只预览。
  const dryRun = await call(handler, 'POST', `${ROUTE_PREFIX}/kg/archive`, {
    headers: postHeaders,
    body: JSON.stringify({ sessionId: session.id, dryRun: true })
  })
  assert.equal(dryRun.status, 200)
  assert.equal(dryRun.body.ok, true)
  assert.equal(dryRun.body.result.dryRun, true)
  assert.equal(dryRun.body.result.replaced, false)
  assert.equal(dryRun.body.result.replaceable, true)
  assert.equal(loadKg(session).archive.archivedThroughTurn, null)

  // confirm=true → 200，真正归档。
  const confirm = await call(handler, 'POST', `${ROUTE_PREFIX}/kg/archive`, {
    headers: postHeaders,
    body: JSON.stringify({ sessionId: session.id, confirm: true })
  })
  assert.equal(confirm.status, 200)
  assert.equal(confirm.body.ok, true)
  assert.equal(confirm.body.result.replaced, true)
  assert.equal(confirm.body.result.throughTurn, 5)
  assert.equal(loadKg(session).archive.archivedThroughTurn, 5)

  // 归档后再次 confirm → 200（不可替换返回 preview 形状，而不是错误）。
  const again = await call(handler, 'POST', `${ROUTE_PREFIX}/kg/archive`, {
    headers: postHeaders,
    body: JSON.stringify({ sessionId: session.id, confirm: true })
  })
  assert.equal(again.status, 200)
  assert.equal(again.body.result.replaced, false)
  assert.equal(again.body.result.reason, archiveModule.ARCHIVE_SKIP_REASON.NO_NEW_TURNS)
})

test('POST /kg/archive：dryRun/confirm 类型校验、未索引轮 409 ARCHIVE_BLOCKED detail.failures 透传', async (t) => {
  const ctx = await createHost()
  const session = await buildConversation(ctx, 'archive-actions-api-blocked')
  seedTurnStatuses(session, { 3: 'done', 4: 'failed', 5: 'done' })
  const actions = createTestActions(ctx)
  const handler = createRequestHandler(actions, quietLog)
  t.after(() => { actions.dispose() })

  const badType = await call(handler, 'POST', `${ROUTE_PREFIX}/kg/archive`, {
    headers: postHeaders,
    body: JSON.stringify({ sessionId: session.id, dryRun: 'yes' })
  })
  assert.equal(badType.status, 400)
  assert.equal(badType.body.error.code, 'BAD_BODY')

  const blocked = await call(handler, 'POST', `${ROUTE_PREFIX}/kg/archive`, {
    headers: postHeaders,
    body: JSON.stringify({ sessionId: session.id, confirm: true })
  })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.error.code, 'ARCHIVE_BLOCKED')
  assert.ok(Array.isArray(blocked.body.error.detail.failures))
  assert.ok(blocked.body.error.detail.failures.some(failure => failure.code === archiveModule.ARCHIVE_FAILURE.TURN_NOT_INDEXED))
  assert.equal(loadKg(session).archive.archivedThroughTurn, null)
})

test('POST /kg/archive：未知 sessionId → 409、未知路由 → 404、错误体形状统一', async (t) => {
  const ctx = await createHost()
  const actions = createTestActions(ctx)
  const handler = createRequestHandler(actions, quietLog)
  t.after(() => { actions.dispose() })

  const missing = await call(handler, 'POST', `${ROUTE_PREFIX}/kg/archive`, {
    headers: postHeaders,
    body: JSON.stringify({ sessionId: 'no-such-session', confirm: true })
  })
  assert.equal(missing.status, 409)
  assert.equal(missing.body.ok, false)
  assert.equal(typeof missing.body.error.code, 'string')
  assert.equal(typeof missing.body.error.message, 'string')

  const unknown = await call(handler, 'POST', `${ROUTE_PREFIX}/kg/nope`, {
    headers: postHeaders,
    body: JSON.stringify({ sessionId: 'x' })
  })
  assert.equal(unknown.status, 404)
  assert.equal(unknown.body.error.code, 'NOT_FOUND')
})
