/**
 * context-manager — 知识图谱归档模块（lib/kg-archive.js）的独立测试。
 *
 * 用**真实** cordis + SessionStore + token-meter 构造 5~6 轮会话（含 tool call/result、
 * 轮内 system/message、已有旧归档 marker、node0 system prompt），验证：
 * - 轮次边界识别（只认 source.kind==='user'、未闭合轮次、turn/end 缺失容错）；
 * - 范围选择（保留最近 N 轮、保护 node0、旧 marker 折叠、已有水位、无新轮次）；
 * - 六项覆盖证明及每类结构化 failure code；
 * - marker 文本预算/稳定性/折叠/属性解析/pinned 摘要；
 * - 纯函数确定性与"计划可直接按官方协议落盘"的契约。
 *
 * 运行：node --test tests/kg-archive.test.mjs
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'context-manager-kg-archive-'))
process.env.DSH_HOME = HOME

const { Context } = await import('@deepseek-ai/cordis')
const { buildSessionHeader } = await import('@deepseek-ai/dsh-session')
const { brandString } = await import('@deepseek-ai/dsh-brand')
const sessionStoreModule = await import('@deepseek-ai/dsh-session-store')
const sessionDataModule = await import('@deepseek-ai/dsh-session-data-persisted')
const projectionModule = await import('@deepseek-ai/dsh-session-projection')
const tokenMeterModule = await import('@deepseek-ai/dsh-token-meter')
const llm = await import('@deepseek-ai/dsh-llm')
const {
  ARCHIVE_FAILURE,
  ARCHIVE_SKIP_REASON,
  ARCHIVE_SOURCE_KIND,
  MARKER_MAX_CHARS,
  MARKER_TOKEN_BUDGET,
  PINNED_MAX_CHARS,
  archiveMarkerInfo,
  buildArchiveMarkerMessage,
  buildArchiveMarkerText,
  collectTurnBoundaries,
  estimateArchiveMarkerTokens,
  findArchiveMarkers,
  isArchiveMarker,
  selectArchiveRange,
  validateArchivePlan
} = await import('../lib/kg-archive.js')

const { canonicalHeader } = sessionStoreModule

after(() => { rmSync(HOME, { recursive: true, force: true }) })

/* -------------------------------------------------------------------------- */
/* 测试环境与造会话工具                                                        */
/* -------------------------------------------------------------------------- */

/** 建一个只含 session/token-meter/projection 的最小宿主。 */
async function createHost() {
  const ctx = new Context()
  await ctx.plugin(projectionModule.default ?? projectionModule)
  await ctx.plugin(tokenMeterModule.default ?? tokenMeterModule)
  await ctx.plugin(sessionDataModule.default ?? sessionDataModule)
  await ctx.plugin(sessionStoreModule.default)
  return ctx
}

/** 创建并发布一个实时 Session（当前 DSH 的 prepare/enter/announce 流程）。 */
async function createSession(ctx, id) {
  const data = await ctx.sessionData.create(buildSessionHeader(brandString(id)))
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  await data.flush()
  ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return session
}

/** 新会话：request header/context + 一个 node0 system prompt（turn 0 里提交）。 */
async function openSession(ctx, id) {
  const session = await createSession(ctx, id)
  session.append('request/header', {
    header: canonicalHeader({ config: { provider: 'mock', model: 'mock' } }),
    reason: 'initial'
  })
  session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: 200_000 })
  return session
}

/** 在会话里登记 node0 system prompt（turn1 的 step1；模拟真实首轮提交顺序）。 */
function appendHeadSystem(session, turn = 1, step = 1) {
  session.append('system/message', {
    turn,
    step,
    message: llm.createSystemMessage('SYSTEM PROMPT FOR TEST. '.repeat(20))
  }, { surfaceOp: 'append' })
}

/** 追加一个完整 turn（可含 tool 步骤、轮内 system/message）。 */
function appendTurn(session, options) {
  const {
    turn,
    userText,
    answerText = `ANSWER OF TURN ${turn}`,
    toolCalls = 0,
    systemText = null,
    finalStepText = null
  } = options
  session.append('turn/start', { turn })
  let step = 1
  session.append('step/start', { turn, step })
  session.append('user/message', llm.createUserMessage({
    content: [{ type: 'text', text: userText ?? `REQUEST OF TURN ${turn}` }],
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

  if (answerText !== null) {
    step += 1
    session.append('step/start', { turn, step })
    session.append('assistant/message', {
      turn,
      step,
      message: llm.createAssistantMessage({
        content: [{ type: 'text', text: finalStepText ?? answerText }],
        source: { provider: 'mock', model: 'mock' }
      }),
      stream: [],
      usage: { inputTokens: 100, outputTokens: 10 }
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step })
  }

  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

/** 当前 surface（可变副本）。 */
const surfaceOf = session => [...session.surface.nodes]
/** 当前完整日志。 */
const eventsOf = session => session.snapshotEvents()

/** seq → turn（用 turn/start 扫一遍）。 */
function turnIndexById(events) {
  const index = new Map()
  let turn = 0
  for (const event of events) {
    if (event.type === 'turn/start' && Number.isFinite(event.data?.turn)) turn = event.data.turn
    if (Number.isSafeInteger(event.seq)) index.set(event.seq, turn)
  }
  return index
}

/** 某轮在 surface 上最后一个 seq（不存在返回 null）。 */
function lastSurfaceSeqOfTurn(session, turn) {
  const events = eventsOf(session)
  const turnOf = turnIndexById(events)
  const nodes = surfaceOf(session)
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const seq = nodes[index]
    if (turnOf.get(seq) === turn) return seq
  }
  return null
}

/** 某轮在 surface 上第一个 seq（不存在返回 null）。 */
function firstSurfaceSeqOfTurn(session, turn) {
  const events = eventsOf(session)
  const turnOf = turnIndexById(events)
  for (const seq of surfaceOf(session)) {
    if (turnOf.get(seq) === turn) return seq
  }
  return null
}

/**
 * 用官方协议把 surface[1..throughTurn] 折叠成一条旧归档 marker
 * （模拟"上一轮已经归档过 turns 1..N"的会话状态）。
 */
function archivePrefix(session, ctx, { fromTurn = 1, throughTurn, facts = 10, scopes = 2 }) {
  const endSeq = lastSurfaceSeqOfTurn(session, throughTurn)
  assert.ok(endSeq !== null, `throughTurn=${throughTurn} 在 surface 上没有内容`)
  const nodes = surfaceOf(session)
  const startIndex = 1 // node0 是 system prompt，保留
  const endIndex = nodes.indexOf(endSeq)
  assert.ok(endIndex > startIndex, '归档前缀至少需要 2 个 surface 节点')
  const shadowedSeqs = nodes.slice(startIndex, endIndex + 1)
  const measure = ctx.tokenMeter.measure(session)
  const prices = new Map(measure.nodes.map(node => [node.seq, node.heuristicTokens]))
  let archivedTokens = 0
  for (const seq of shadowedSeqs) archivedTokens += prices.get(seq) ?? 0
  const prune = session.append('compaction/prune', {
    shadowedRange: { start: shadowedSeqs[0], end: shadowedSeqs[shadowedSeqs.length - 1] },
    shadowedSeqs,
    shadowedTokenCount: archivedTokens
  })
  const message = buildArchiveMarkerMessage({ fromTurn, throughTurn, facts, scopes, archivedTokens })
  return session.append('user/message', message, {
    surfaceOp: { op: 'replace', startSeq: shadowedSeqs[0], endSeq: shadowedSeqs[shadowedSeqs.length - 1] },
    sourceEventSeqs: [prune.seq, ...shadowedSeqs]
  })
}

/** 按 selectArchiveRange 的返回，把计划真正落盘（用于验证"计划可写"契约）。 */
function applyArchivePlan(session, ctx, plan, markerOptions = {}) {
  const measure = ctx.tokenMeter.measure(session)
  const prices = new Map(measure.nodes.map(node => [node.seq, node.heuristicTokens]))
  let archivedTokens = 0
  for (const seq of plan.shadowedSeqs) archivedTokens += prices.get(seq) ?? 0
  const prune = session.append('compaction/prune', {
    shadowedRange: { start: plan.fromSeq, end: plan.endSeq },
    shadowedSeqs: [...plan.shadowedSeqs],
    shadowedTokenCount: archivedTokens
  })
  const message = buildArchiveMarkerMessage({
    fromTurn: plan.fromTurn,
    throughTurn: plan.throughTurn,
    facts: markerOptions.facts ?? 42,
    scopes: markerOptions.scopes ?? 3,
    archivedTokens
  })
  const replacement = session.append('user/message', message, {
    surfaceOp: { op: 'replace', startSeq: plan.fromSeq, endSeq: plan.endSeq },
    sourceEventSeqs: [prune.seq, ...plan.shadowedSeqs]
  })
  return { replacementSeq: replacement.seq, archivedTokens }
}

/** 标准 6 轮会话：turns 1~2 已被旧 marker 折叠，turns 3~6 在 marker 之后。 */
async function createArchivedConversation(id) {
  const ctx = await createHost()
  const session = await openSession(ctx, id)
  appendHeadSystem(session)
  appendTurn(session, { turn: 1, toolCalls: 2 })
  appendTurn(session, { turn: 2 })
  const oldMarker = archivePrefix(session, ctx, { throughTurn: 2, facts: 20, scopes: 3 })
  appendTurn(session, { turn: 3, systemText: 'IN-HISTORY SYSTEM MESSAGE OF TURN 3' })
  appendTurn(session, { turn: 4, toolCalls: 1 })
  appendTurn(session, { turn: 5, toolCalls: 1 })
  appendTurn(session, { turn: 6 })
  return { ctx, session, oldMarker }
}

/** 正例 plan 的 turn 状态表（与 select 的 requiredTurns 对齐后再用）。 */
const statusesFor = (turns, status = 'done') => {
  const map = {}
  for (const turn of turns) map[turn] = status
  return map
}

/** 断言某 code 出现在 failures。 */
const hasFailure = (result, code) => result.failures.some(failure => failure.code === code)

/* -------------------------------------------------------------------------- */
/* 1) 轮次边界                                                                  */
/* -------------------------------------------------------------------------- */

test('collectTurnBoundaries：识别 6 轮、用户消息 seq、tool 步骤、轮内 system 与结束原因', async () => {
  const { session } = await createArchivedConversation('boundaries')
  const turns = collectTurnBoundaries(eventsOf(session))
  // turns 1..6 已完成；旧 marker 是 turn 之外的 user/message，不应算作新轮次。
  assert.equal(turns.length, 6)
  assert.deepEqual(turns.map(turn => turn.turn), [1, 2, 3, 4, 5, 6])
  for (const turn of turns) {
    assert.equal(turn.completed, true)
    assert.equal(turn.hasUser, true)
    assert.ok(turn.userCount >= 1)
    assert.ok(turn.userSeqs.length >= 1)
    assert.ok(turn.seqs.length > 0)
    assert.deepEqual(turn.endReason, { kind: 'completed' })
    assert.equal(turn.startIndex <= turn.endIndex, true)
    assert.ok(turn.startSeq <= turn.endSeq)
  }
  assert.equal(turns[0].hasToolCalls, true)
  assert.equal(turns[0].toolCallCount, 2)
  assert.equal(turns[1].hasToolCalls, false)
  assert.equal(turns[2].hasSystemMessage, true)
  assert.equal(turns[3].hasToolCalls, true)
  assert.equal(turns[4].hasToolCalls, true)
  assert.equal(turns[5].hasToolCalls, false)
  // 每一轮的 seqs 必须覆盖 turn/start..turn/end 的完整区间。
  for (const turn of turns) {
    const slice = eventsOf(session).slice(turn.startIndex, turn.endIndex + 1)
    assert.deepEqual(turn.seqs, slice.map(event => event.seq))
  }
})

test('collectTurnBoundaries：排除 context-manager 注入、容错未闭合/缺失 turn/end', () => {
  const events = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: 'REAL USER' }], source: { kind: 'user' } } },
    { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: '<context-pruned card="g-u-1"/>' }], source: { kind: 'context-manager', form: 'notice' } } },
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: 'ANSWER' }] } } },
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    // 第二轮：没有 turn/end（模拟进程中断/正在生成）。
    { type: 'turn/start', seq: 5, data: { turn: 2 } },
    { type: 'user/message', seq: 6, data: { content: [{ type: 'text', text: 'OPEN TURN' }], source: { kind: 'user' } } },
    // 第三轮：turn/start 后直接又一个 turn/start（缺少 end）。
    { type: 'turn/start', seq: 7, data: { turn: 3 } },
    { type: 'user/message', seq: 8, data: { content: [{ type: 'text', text: 'TURN3' }], source: { kind: 'user' } } },
    { type: 'turn/end', seq: 9, data: { turn: 3, reason: { kind: 'max-tokens' } } },
    // 孤立 turn/end：忽略。
    { type: 'turn/end', seq: 10, data: { turn: 4, reason: { kind: 'completed' } } }
  ]
  const turns = collectTurnBoundaries(events)
  assert.equal(turns.length, 3)
  assert.equal(turns[0].turn, 1)
  assert.equal(turns[0].completed, true)
  assert.deepEqual(turns[0].userSeqs, [1], 'context-manager notice 不能算作用户消息')
  assert.equal(turns[0].userCount, 1)
  assert.deepEqual(turns[0].endReason, { kind: 'completed' })

  assert.equal(turns[1].turn, 2)
  assert.equal(turns[1].completed, false)
  assert.deepEqual(turns[1].endReason, 'missing-turn-end')

  assert.equal(turns[2].turn, 3)
  assert.equal(turns[2].completed, true)
  assert.deepEqual(turns[2].endReason, { kind: 'max-tokens' })
  // 非数组/空输入安全。
  assert.deepEqual(collectTurnBoundaries(null), [])
  assert.deepEqual(collectTurnBoundaries([]), [])
})

/* -------------------------------------------------------------------------- */
/* 2) 范围选择                                                                  */
/* -------------------------------------------------------------------------- */

test('selectArchiveRange：默认保留最近 1 个已完成轮，node0 受保护、旧 marker 被折叠', async () => {
  const { ctx, session, oldMarker } = await createArchivedConversation('select-default')
  const plan = selectArchiveRange({
    events: eventsOf(session),
    surface: surfaceOf(session),
    keepCompletedTurns: 1,
    archivedThroughTurn: 2
  })

  assert.equal(plan.replaceable, true)
  assert.equal(plan.reason, null)
  assert.equal(plan.protectedHead, 1, 'node0 system prompt 必须受保护')
  assert.equal(plan.fromIndex, 1)
  assert.equal(plan.keptTurns.includes(6) || plan.keptTurns.length > 0, true)
  assert.deepEqual(plan.newTurns, [3, 4, 5])
  assert.deepEqual(plan.archivedTurns, [3, 4, 5])
  assert.deepEqual(plan.requiredTurns, [3, 4, 5])
  assert.equal(plan.throughTurn, 5)
  assert.equal(plan.fromTurn, 1, '折叠旧 marker 时应保留它声明的起始轮')
  assert.deepEqual(plan.foldedMarkerSeqs, [oldMarker.seq])
  assert.equal(plan.keepFromIndex, surfaceOf(session).indexOf(firstSurfaceSeqOfTurn(session, 6)))

  // 区间 = surface[1 .. turn6 起点 - 1]，必须与 shadowedSeqs 完全一致。
  const expected = surfaceOf(session).slice(1, plan.keepFromIndex)
  assert.deepEqual(plan.shadowedSeqs, expected)
  assert.equal(plan.fromSeq, expected[0])
  assert.equal(plan.endSeq, expected[expected.length - 1])

  // 覆盖证明应通过。
  const result = validateArchivePlan({
    events: eventsOf(session),
    surface: surfaceOf(session),
    plan,
    turnStatuses: statusesFor(plan.requiredTurns)
  })
  assert.deepEqual(result.failures, [])
  assert.equal(result.ok, true)
  assert.deepEqual(result.details.foldedMarkers, [oldMarker.seq])

  // turn6（最近一轮）raw 必须完整保留在 surface 上。
  assert.equal(surfaceOf(session).includes(firstSurfaceSeqOfTurn(session, 6)), true)
  ctx.sessions.list().forEach(() => {})
})

test('selectArchiveRange：keepCompletedTurns=2 保留最近两轮；=0 归档全部已完成轮', async () => {
  const { session } = await createArchivedConversation('select-keep')
  const events = eventsOf(session)
  const surface = surfaceOf(session)

  const keep2 = selectArchiveRange({ events, surface, keepCompletedTurns: 2, archivedThroughTurn: 2 })
  assert.equal(keep2.replaceable, true)
  assert.deepEqual(keep2.newTurns, [3, 4])
  assert.deepEqual(keep2.archivedTurns, [3, 4])
  assert.equal(keep2.throughTurn, 4)
  assert.equal(keep2.foldedMarkerSeqs.length, 1)
  const keepFrom2 = surface.indexOf(firstSurfaceSeqOfTurn(session, 5))
  assert.equal(keep2.keepFromIndex, keepFrom2)
  assert.deepEqual(keep2.shadowedSeqs, surface.slice(1, keepFrom2))

  const keep0 = selectArchiveRange({ events, surface, keepCompletedTurns: 0, archivedThroughTurn: 2 })
  assert.equal(keep0.replaceable, true)
  assert.deepEqual(keep0.newTurns, [3, 4, 5, 6])
  assert.deepEqual(keep0.archivedTurns, [3, 4, 5, 6])
  assert.equal(keep0.keepFromIndex, surface.length)
  assert.deepEqual(keep0.shadowedSeqs, surface.slice(1))
  assert.equal(keep0.throughTurn, 6)
})

test('selectArchiveRange：无新轮次/无已完成轮/未闭合轮次保留 + 输入健壮性', async () => {
  const { session } = await createArchivedConversation('select-edge')
  const events = eventsOf(session)
  const surface = surfaceOf(session)

  const noNew = selectArchiveRange({ events, surface, archivedThroughTurn: 6 })
  assert.equal(noNew.replaceable, false)
  assert.equal(noNew.reason, ARCHIVE_SKIP_REASON.NO_NEW_TURNS)
  assert.deepEqual(noNew.shadowedSeqs, [])

  const noTurn = selectArchiveRange({ events: [], surface: [], keepCompletedTurns: 1 })
  assert.equal(noTurn.replaceable, false)
  assert.equal(noTurn.reason, ARCHIVE_SKIP_REASON.NO_TURNS)

  const invalid = selectArchiveRange({ events: null, surface: null })
  assert.equal(invalid.replaceable, false)
  assert.equal(invalid.reason, ARCHIVE_SKIP_REASON.NO_TURNS)

  // 未闭合轮次（正在生成）必须保留 raw：用 turns 1~2 完成 + open turn3 的会话。
  const ctx = await createHost()
  const open = await openSession(ctx, 'select-open')
  appendHeadSystem(open)
  appendTurn(open, { turn: 1 })
  appendTurn(open, { turn: 2 })
  open.append('turn/start', { turn: 3 })
  open.append('step/start', { turn: 3, step: 1 })
  open.append('user/message', llm.createUserMessage({
    content: [{ type: 'text', text: 'CURRENT IN-FLIGHT TURN' }],
    source: { kind: 'user' }
  }), { surfaceOp: 'append' })
  const openPlan = selectArchiveRange({
    events: eventsOf(open),
    surface: surfaceOf(open),
    keepCompletedTurns: 1
  })
  assert.equal(openPlan.replaceable, true)
  assert.deepEqual(openPlan.archivedTurns, [1])
  const openUserSeq = firstSurfaceSeqOfTurn(open, 3)
  assert.equal(openPlan.shadowedSeqs.includes(openUserSeq), false, '当前进行中的轮次不能进入归档区间')
  assert.equal(openPlan.shadowedSeqs.includes(surfaceOf(open)[surfaceOf(open).length - 1]), false)
})

test('selectArchiveRange：纯函数确定性（相同输入两次结果深相等）', async () => {
  const { session } = await createArchivedConversation('select-deterministic')
  const input = { events: eventsOf(session), surface: surfaceOf(session), keepCompletedTurns: 1, archivedThroughTurn: 2 }
  const first = selectArchiveRange(input)
  const second = selectArchiveRange(input)
  assert.deepEqual(first, second)
})

/* -------------------------------------------------------------------------- */
/* 3) 覆盖证明（每类 failure code）                                             */
/* -------------------------------------------------------------------------- */

test('validateArchivePlan：正例通过；turn pending/failed/missing → TURN_NOT_INDEXED', async () => {
  const { session } = await createArchivedConversation('validate-turns')
  const plan = selectArchiveRange({
    events: eventsOf(session),
    surface: surfaceOf(session),
    keepCompletedTurns: 1,
    archivedThroughTurn: 2
  })
  const ok = validateArchivePlan({
    events: eventsOf(session),
    surface: surfaceOf(session),
    plan,
    turnStatuses: { 3: 'done', 4: 'skipped', 5: 'done' }
  })
  assert.equal(ok.ok, true)

  const pending = validateArchivePlan({
    events: eventsOf(session),
    surface: surfaceOf(session),
    plan,
    turnStatuses: { 3: 'done', 4: 'pending', 5: 'done' }
  })
  assert.equal(pending.ok, false)
  assert.equal(hasFailure(pending, ARCHIVE_FAILURE.TURN_NOT_INDEXED), true)
  assert.equal(pending.failures.find(failure => failure.code === ARCHIVE_FAILURE.TURN_NOT_INDEXED).status, 'pending')

  const failed = validateArchivePlan({
    events: eventsOf(session),
    surface: surfaceOf(session),
    plan,
    turnStatuses: { 3: 'done', 4: 'failed', 5: 'done' }
  })
  assert.equal(hasFailure(failed, ARCHIVE_FAILURE.TURN_NOT_INDEXED), true)

  const missing = validateArchivePlan({
    events: eventsOf(session),
    surface: surfaceOf(session),
    plan,
    turnStatuses: { 3: 'done', 5: 'done' }
  })
  assert.equal(hasFailure(missing, ARCHIVE_FAILURE.TURN_NOT_INDEXED), true)
  assert.equal(missing.failures.find(failure => failure.code === ARCHIVE_FAILURE.TURN_NOT_INDEXED).status, null)
})

test('validateArchivePlan：区间不连续/被篡改 → ARCHIVE_NOT_CONTIGUOUS', async () => {
  const { session } = await createArchivedConversation('validate-contiguous')
  const plan = selectArchiveRange({
    events: eventsOf(session),
    surface: surfaceOf(session),
    keepCompletedTurns: 1,
    archivedThroughTurn: 2
  })
  const statuses = statusesFor(plan.requiredTurns)

  const reversed = { ...plan, shadowedSeqs: [...plan.shadowedSeqs].reverse() }
  const result = validateArchivePlan({
    events: eventsOf(session),
    surface: surfaceOf(session),
    plan: reversed,
    turnStatuses: statuses
  })
  assert.equal(result.ok, false)
  assert.equal(hasFailure(result, ARCHIVE_FAILURE.NOT_CONTIGUOUS), true)

  const outOfBounds = { ...plan, fromIndex: plan.fromIndex, toIndex: surfaceOf(session).length + 5 }
  const second = validateArchivePlan({
    events: eventsOf(session),
    surface: surfaceOf(session),
    plan: outOfBounds,
    turnStatuses: statuses
  })
  assert.equal(hasFailure(second, ARCHIVE_FAILURE.NOT_CONTIGUOUS), true)
})

test('validateArchivePlan：shadowed seq 不在日志/重复 → ARCHIVE_COVERAGE', () => {
  const events = [
    { type: 'system/message', seq: 0, data: { message: { content: [{ type: 'text', text: 'sys' }] } } },
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: 'U1' }], source: { kind: 'user' } } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } }
  ]
  // 手写 surface 里故意放一个日志中不存在的 seq（999），验证覆盖证明会拒绝。
  const surface = [0, 2, 999]
  const plan = { fromIndex: 1, toIndex: 2, shadowedSeqs: [2, 999], archivedTurns: [1] }
  const result = validateArchivePlan({ events, surface, plan, turnStatuses: { 1: 'done' } })
  assert.equal(result.ok, false)
  assert.equal(hasFailure(result, ARCHIVE_FAILURE.COVERAGE), true)

  const duplicate = { ...plan, shadowedSeqs: [2, 2], fromIndex: 1, toIndex: 2 }
  const dup = validateArchivePlan({ events, surface: [0, 2, 2], plan: duplicate, turnStatuses: { 1: 'done' } })
  assert.equal(hasFailure(dup, ARCHIVE_FAILURE.COVERAGE), true)
})

test('validateArchivePlan：替换 node0 system prompt → NODE0', async () => {
  const { session } = await createArchivedConversation('validate-node0')
  const surface = surfaceOf(session)
  const plan = {
    fromIndex: 0,
    toIndex: 1,
    shadowedSeqs: surface.slice(0, 2),
    requiredTurns: []
  }
  const result = validateArchivePlan({
    events: eventsOf(session),
    surface,
    plan,
    turnStatuses: {}
  })
  assert.equal(result.ok, false)
  assert.equal(hasFailure(result, ARCHIVE_FAILURE.NODE0), true)
})

test('validateArchivePlan：切点切断 tool-call/result → TOOL_PAIRING', async () => {
  const ctx = await createHost()
  const session = await openSession(ctx, 'validate-pairing')
  appendHeadSystem(session)
  appendTurn(session, { turn: 1, toolCalls: 1 })
  appendTurn(session, { turn: 2 })
  const events = eventsOf(session)
  const surface = surfaceOf(session)
  // 找 turn1 中 tool-call 的 assistant 节点（surface 上位于 tool/result 之前）。
  const callSeq = surface.find((seq) => {
    const event = events[seq]
    return event?.type === 'assistant/message'
      && Array.isArray(event.data?.message?.content)
      && event.data.message.content.some(block => block?.type === 'tool-call')
  })
  assert.ok(Number.isSafeInteger(callSeq))
  const toIndex = surface.indexOf(callSeq)
  const plan = {
    fromIndex: 1,
    toIndex,
    shadowedSeqs: surface.slice(1, toIndex + 1),
    requiredTurns: [1]
  }
  const result = validateArchivePlan({ events, surface, plan, turnStatuses: { 1: 'done' } })
  assert.equal(result.ok, false)
  assert.equal(hasFailure(result, ARCHIVE_FAILURE.TOOL_PAIRING), true)
})

test('validateArchivePlan：未闭合 compaction 锁 → COMPACTION_LOCK', async () => {
  const { session } = await createArchivedConversation('validate-lock')
  const plan = selectArchiveRange({
    events: eventsOf(session),
    surface: surfaceOf(session),
    keepCompletedTurns: 1,
    archivedThroughTurn: 2
  })
  // 模拟内置压缩开始但尚未结束。
  session.append('compaction/start', { compactionId: 'compact-test-1', turn: 6 })
  const result = validateArchivePlan({
    events: eventsOf(session),
    surface: surfaceOf(session),
    plan,
    turnStatuses: statusesFor(plan.requiredTurns)
  })
  assert.equal(result.ok, false)
  assert.equal(hasFailure(result, ARCHIVE_FAILURE.COMPACTION_LOCK), true)
})

test('validateArchivePlan：漏折叠旧 marker（区间前/保留区）→ MARKER_FOLD', async () => {
  const { session, oldMarker } = await createArchivedConversation('validate-marker')
  const plan = selectArchiveRange({
    events: eventsOf(session),
    surface: surfaceOf(session),
    keepCompletedTurns: 1,
    archivedThroughTurn: 2
  })
  const surface = surfaceOf(session)
  const markerIndex = surface.indexOf(oldMarker.seq)
  assert.ok(markerIndex >= 0)

  // 故意把起点移到旧 marker 之后（不折叠它），其余保持连续。
  const leaked = {
    ...plan,
    fromIndex: markerIndex + 1,
    shadowedSeqs: surface.slice(markerIndex + 1, plan.toIndex + 1)
  }
  const before = validateArchivePlan({
    events: eventsOf(session),
    surface,
    plan: leaked,
    turnStatuses: statusesFor(plan.requiredTurns)
  })
  assert.equal(before.ok, false)
  assert.equal(hasFailure(before, ARCHIVE_FAILURE.MARKER_FOLD), true)

  // 声明的 foldedMarkerSeqs 与实际不符也要拒绝。
  const wrongFold = { ...plan, foldedMarkerSeqs: [] }
  const mismatch = validateArchivePlan({
    events: eventsOf(session),
    surface,
    plan: wrongFold,
    turnStatuses: statusesFor(plan.requiredTurns)
  })
  assert.equal(mismatch.ok, false)
  assert.equal(hasFailure(mismatch, ARCHIVE_FAILURE.MARKER_FOLD), true)

  // 正例带 foldedMarkerSeqs 应通过。
  const ok = validateArchivePlan({
    events: eventsOf(session),
    surface,
    plan,
    turnStatuses: statusesFor(plan.requiredTurns)
  })
  assert.equal(ok.ok, true)
})

test('validateArchivePlan：缺少输入/空计划 → ARCHIVE_PLAN_INVALID', () => {
  const result = validateArchivePlan({ events: null, surface: null, plan: null })
  assert.equal(result.ok, false)
  assert.equal(hasFailure(result, ARCHIVE_FAILURE.PLAN_INVALID), true)

  const empty = validateArchivePlan({ events: [], surface: [], plan: {}, turnStatuses: {} })
  assert.equal(empty.ok, false)
  assert.equal(hasFailure(empty, ARCHIVE_FAILURE.PLAN_INVALID), true)
})

/* -------------------------------------------------------------------------- */
/* 4) marker 文本/识别                                                          */
/* -------------------------------------------------------------------------- */

test('buildArchiveMarkerText：常量结构、token 预算、只随数字变化、pinned 摘要受限', () => {
  const base = buildArchiveMarkerText({ fromTurn: 1, throughTurn: 4, facts: 42, scopes: 5, archivedTokens: 52340 })
  assert.equal(base.startsWith('<context-archived from="1" through="4" facts="42" tokens="52340">'), true)
  assert.equal(base.includes('</context-archived>'), true)
  assert.equal(base.includes('knowledge_search'), true)
  assert.equal(base.includes('knowledge_index'), true)
  assert.equal(base.includes('knowledge_digest'), true)
  assert.equal(base.includes('knowledge_evidence'), true)
  assert.equal(base.includes('不要假定'), true)
  const tokens = estimateArchiveMarkerTokens(base)
  assert.ok(tokens <= MARKER_TOKEN_BUDGET, `marker ${tokens} tokens 超过预算 ${MARKER_TOKEN_BUDGET}`)
  assert.ok(base.length <= MARKER_MAX_CHARS)

  // 同一输入确定性；不同输入只有数字/轮数变化（结构稳定）。
  assert.equal(buildArchiveMarkerText({ fromTurn: 1, throughTurn: 4, facts: 42, scopes: 5, archivedTokens: 52340 }), base)
  const next = buildArchiveMarkerText({ fromTurn: 1, throughTurn: 5, facts: 50, scopes: 6, archivedTokens: 60000 })
  assert.equal(next.startsWith('<context-archived from="1" through="5" facts="50" tokens="60000">'), true)

  // pinned 摘要：去重、截断、总预算。
  const pinned = buildArchiveMarkerText({
    fromTurn: 1,
    throughTurn: 4,
    facts: 1,
    scopes: 1,
    pinnedDigest: ['重要约束：X', '重要约束：X', `长行${'甲'.repeat(300)}`, '   ', { snippet: '决策：用 JSON 存储' }]
  })
  assert.equal(pinned.includes('<context-pinned>'), true)
  assert.equal(pinned.includes('重要约束：X'), true)
  assert.equal(pinned.split('重要约束：X').length - 1, 1, 'pinned 摘要必须去重')
  const pinnedBlock = pinned.slice(pinned.indexOf('<context-pinned>'), pinned.indexOf('</context-pinned>'))
  assert.ok(Array.from(pinnedBlock).length <= PINNED_MAX_CHARS + 40, 'pinned 块必须受字符预算约束')

  // 无 pinned 时不追加空块。
  assert.equal(base.includes('<context-pinned>'), false)
})

test('isArchiveMarker/archiveMarkerInfo：识别归档 marker、拒绝普通消息/丢弃占位、属性解析', () => {
  const message = buildArchiveMarkerMessage({ fromTurn: 3, throughTurn: 7, facts: 12, scopes: 4, archivedTokens: 900 })
  assert.equal(message.source.kind, ARCHIVE_SOURCE_KIND)
  const event = { type: 'user/message', seq: 5, data: message }
  assert.equal(isArchiveMarker(event), true)
  const info = archiveMarkerInfo(event)
  assert.equal(info.fromTurn, 3)
  assert.equal(info.throughTurn, 7)
  assert.equal(info.facts, 12)
  assert.equal(info.scopes, null, '新 marker 不再写 scopes 属性（旧日志仍可解析）')
  assert.equal(info.tokens, 900)
  assert.ok(info.text.includes('<context-archived'))

  // 普通用户消息 / 其它 source 的 marker 形状 / 丢弃占位都不能误判。
  assert.equal(isArchiveMarker({ type: 'user/message', data: { content: [{ type: 'text', text: '普通消息' }], source: { kind: 'user' } } }), false)
  assert.equal(isArchiveMarker({
    type: 'user/message',
    data: { content: [{ type: 'text', text: '<context-archived from="1">' }], source: { kind: 'user' } }
  }), false, '必须是 context-manager 的来源')
  assert.equal(isArchiveMarker({
    type: 'user/message',
    data: { content: [{ type: 'text', text: '<context-pruned card="g-u-1"/>' }], source: { kind: 'context-manager', form: 'notice' } }
  }), false)
  assert.equal(isArchiveMarker(null), false)
  assert.equal(archiveMarkerInfo({ type: 'assistant/message', data: {} }), null)

  // 容忍 "turn 3" 这类带前缀的属性值。
  const tolerant = {
    type: 'user/message',
    seq: 6,
    data: {
      content: [{ type: 'text', text: '<context-archived from="turn 2" through="turn 9" facts="3">x</context-archived>' }],
      source: { kind: ARCHIVE_SOURCE_KIND, form: 'notice' }
    }
  }
  const tolerantInfo = archiveMarkerInfo(tolerant)
  assert.equal(tolerantInfo.fromTurn, 2)
  assert.equal(tolerantInfo.throughTurn, 9)
  assert.equal(tolerantInfo.facts, 3)
})

/* -------------------------------------------------------------------------- */
/* 5) 计划可写契约                                                              */
/* -------------------------------------------------------------------------- */

test('计划可直接按官方协议落盘：原始事件保留、surface 只留 system+新 marker+最近一轮', async () => {
  const { ctx, session } = await createArchivedConversation('apply-plan')
  const eventsBefore = eventsOf(session).length
  const originalsBefore = session.snapshotEvents().filter(event => event.surfaceOp === 'append').map(event => event.seq)
  const plan = selectArchiveRange({
    events: eventsOf(session),
    surface: surfaceOf(session),
    keepCompletedTurns: 1,
    archivedThroughTurn: 2
  })
  const validation = validateArchivePlan({
    events: eventsOf(session),
    surface: surfaceOf(session),
    plan,
    turnStatuses: statusesFor(plan.requiredTurns)
  })
  assert.equal(validation.ok, true)

  const keptSurface = surfaceOf(session).slice(plan.keepFromIndex)
  const applied = applyArchivePlan(session, ctx, plan, { facts: 77, scopes: 3 })
  const surfaceAfter = surfaceOf(session)
  // 归档后 = [node0 system, 新 marker, 最近一轮 turn6 的原始节点]。
  assert.equal(surfaceAfter.length, 2 + keptSurface.length)
  assert.deepEqual(surfaceAfter.slice(2), keptSurface)
  // node0 仍是 system prompt；新 marker 在第 1 位；最近一轮 turn6 的节点仍在 surface 尾部。
  const head = surfaceAfter[0]
  assert.equal(eventsOf(session)[head].type, 'system/message')
  const markerEvent = eventsOf(session)[surfaceAfter[1]]
  assert.equal(isArchiveMarker(markerEvent), true)
  assert.equal(archiveMarkerInfo(markerEvent).throughTurn, 5)
  assert.equal(surfaceAfter.includes(firstSurfaceSeqOfTurn(session, 6)), true)
  // 原始事件一个都没少（只追加）。
  assert.ok(eventsOf(session).length > eventsBefore)
  for (const seq of originalsBefore) assert.ok(eventsOf(session)[seq] !== undefined && eventsOf(session)[seq].seq === seq)

  // 落盘后水位=5：再次 select 应无新轮次可归档。
  const after = selectArchiveRange({
    events: eventsOf(session),
    surface: surfaceOf(session),
    keepCompletedTurns: 1,
    archivedThroughTurn: 5
  })
  assert.equal(after.replaceable, false)
  assert.equal(after.reason, ARCHIVE_SKIP_REASON.NO_NEW_TURNS)
  assert.equal(applied.replacementSeq, surfaceAfter[1])
})

test('findArchiveMarkers：按 surface 顺序返回（含折叠场景只有一个 marker）', async () => {
  const { session, oldMarker } = await createArchivedConversation('find-markers')
  const markers = findArchiveMarkers(eventsOf(session), surfaceOf(session))
  assert.equal(markers.length, 1)
  assert.equal(markers[0].seq, oldMarker.seq)
  assert.equal(markers[0].surfaceIndex, surfaceOf(session).indexOf(oldMarker.seq))
  assert.equal(markers[0].info.throughTurn, 2)
  assert.deepEqual(findArchiveMarkers(null, null), [])
})
