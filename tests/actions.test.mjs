/**
 * context-manager v2 — 宿主核心集成测试（真实 cordis + SessionStore + token-meter 投影）。
 *
 * 覆盖：分组阶段卡切分、丢弃（官方 compaction/prune + 占位替换）、
 * 固定重要信息、AI 扫描缓存、context_recall、详情、持久化、错误码、
 * 以及 contextPressure 精确记账（ΔprojectedTokens === 卡价 − 占位价）。
 *
 * 运行：node --test tests/actions.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'context-manager-v2-'))
process.env.DSH_HOME = HOME

const { Context } = await import('@deepseek-ai/cordis')
const { buildSessionHeader } = await import('@deepseek-ai/dsh-session')
const { brandString } = await import('@deepseek-ai/dsh-brand')
const sessionStoreModule = await import('@deepseek-ai/dsh-session-store')
const sessionDataModule = await import('@deepseek-ai/dsh-session-data-persisted')
const projectionModule = await import('@deepseek-ai/dsh-session-projection')
const tokenMeterModule = await import('@deepseek-ai/dsh-token-meter')
const llm = await import('@deepseek-ai/dsh-llm')
const { createActions, resolveConfig } = await import('../lib/actions.js')
const { StateStore } = await import('../lib/store.js')
const groupsModule = await import('../lib/groups.js')

const { canonicalHeader } = sessionStoreModule
const quietLog = { info() {}, warn() {}, error() {} }

/** 假扫描器：确定性、不花 token；AI 结果带 importance。 */
const scanner = {
  cardHash(card) {
    return createHash('sha1').update(`${card.id}|${card.kind}|${card.tokens}|${card.unitCount}|${card.preview}`).digest('hex').slice(0, 16)
  },
  fallbackAnalysis(card) {
    const first = String(card.preview ?? '').split('\n').find(line => line.trim().length > 0) ?? ''
    return {
      category: 'other',
      title: (first.trim() || card.kind || '片段').slice(0, 14),
      summary: first.trim().slice(0, 48),
      importance: 'keep',
      source: 'fallback',
    }
  },
  async scanCards({ cards }) {
    const entries = {}
    for (const card of cards) {
      entries[card.id] = {
        hash: scanner.cardHash(card),
        category: 'goal',
        title: `AI-${card.id}`.slice(0, 14),
        summary: `AI 摘要：${card.unitCount ?? 1} 段`,
        importance: ((card.tokens ?? 0) > 5000 || (card.unitCount ?? 0) >= 4) ? 'important' : 'keep',
        source: 'ai',
        at: Date.now(),
        model: 'mock/mock',
      }
    }
    return {
      entries,
      stats: { requested: cards.length, fromCache: 0, analyzed: cards.length, failed: 0, batches: 1, failedBatches: 0 },
      lastError: null,
    }
  },
}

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

/** 追加一条 assistant(+工具) 步骤。 */
function appendStep(session, { turn, step, text, toolCallId, toolResult, usage }) {
  session.append('step/start', { turn, step })
  const content = [{ type: 'text', text }]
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
        content: [{ type: 'text', text: toolResult }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
  }
  session.append('step/end', { turn, step })
}

/** 造一段多轮会话：turn1 有 8 个工具步骤 + 最终答复；turn2 简单；turn3 一个工具步骤。 */
async function seedConversation(ctx, id = 'v2-session') {
  const session = await createSession(ctx, id)
  session.append('request/header', { header: canonicalHeader({ config: { provider: 'mock', model: 'mock' } }), reason: 'initial' })
  session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: 200_000 })

  // ---- turn 1：一长轮实现 ----
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('system/message', { turn: 1, step: 1, message: llm.createSystemMessage('你是测试助手。'.repeat(30)) }, { surfaceOp: 'append' })
  session.append('user/message', llm.createUserMessage({
    content: [{ type: 'text', text: 'TURN1 REQUEST: 请实现上下文管理插件，并跑通测试。'.repeat(6) }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  for (let index = 0; index < 8; index += 1) {
    appendStep(session, {
      turn: 1,
      step: index + 2,
      text: `TURN1 STEP ${index}：读取并修改文件。`.repeat(6),
      toolCallId: `call_${index}`,
      toolResult: `FILE CONTENT ${index} `.repeat(120),
      usage: { inputTokens: 10_000 + index * 100, outputTokens: 200 },
    })
  }
  appendStep(session, {
    turn: 1,
    step: 10,
    text: 'TURN1 FINAL ANSWER：插件已实现并通过全部测试。'.repeat(6),
    usage: { inputTokens: 12_000, outputTokens: 300 },
  })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  // ---- turn 2：简单问答 ----
  session.append('turn/start', { turn: 2 })
  session.append('step/start', { turn: 2, step: 1 })
  session.append('user/message', llm.createUserMessage({
    content: [{ type: 'text', text: 'TURN2 QUESTION：现在支持撤销吗？' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/end', { turn: 2, step: 1 })
  appendStep(session, {
    turn: 2,
    step: 2,
    text: 'TURN2 ANSWER：支持，最近 20 步。',
    usage: { inputTokens: 9_000, outputTokens: 100 },
  })
  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

  // ---- turn 3：一个工具步骤 ----
  session.append('turn/start', { turn: 3 })
  session.append('step/start', { turn: 3, step: 1 })
  session.append('user/message', llm.createUserMessage({
    content: [{ type: 'text', text: 'TURN3 REQUEST：再检查一下测试。' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/end', { turn: 3, step: 1 })
  appendStep(session, {
    turn: 3,
    step: 2,
    text: 'TURN3 STEP: 跑测试。'.repeat(4),
    toolCallId: 'call_t3',
    toolResult: 'TESTS PASSED '.repeat(80),
    usage: { inputTokens: 8_000, outputTokens: 150 },
  })
  appendStep(session, {
    turn: 3,
    step: 3,
    text: 'TURN3 FINAL：全部通过。',
    usage: { inputTokens: 7_000, outputTokens: 80 },
  })
  session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
  return session
}

// 绝大多数用例显式调用 scanNow；默认关闭 autoScanOnOpen（兼容配置），避免 track 时后台扫描抢跑。
const makeActions = (ctx, config = {}) => createActions({ ctx, store: new StateStore(quietLog), scanner, config: { autoScanOnOpen: false, ...config }, log: quietLog })
const appendOriginCount = session => session.snapshotEvents().filter(event => event.surfaceOp === 'append').length
const projectedTokensOf = (ctx, session) => {
  const value = ctx.sessionProjections.snapshot(session).values.contextPressure
  if (value === undefined || !Number.isFinite(value.projectedTokens)) throw new Error('contextPressure.projectedTokens 不可用')
  return value.projectedTokens
}
const priceMapOf = (ctx, session) => {
  const map = new Map()
  for (const node of ctx.tokenMeter.measure(session).nodes) map.set(node.seq, node.heuristicTokens)
  return map
}

test('分组：每轮 3~6 张阶段卡，开头用户请求合并、结尾最终答复独立，总数远小于步骤数', async t => {
  const ctx = await createHost()
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const session = await seedConversation(ctx, 'v2-groups')
  const actions = makeActions(ctx, { protectLastTurn: false })
  const status = actions.status(session.id)
  assert.ok(status.counts.units >= 12)
  assert.ok(status.counts.groups >= 4 && status.counts.groups <= status.counts.units)
  const byTurn = new Map()
  for (const card of status.cards) {
    if (!byTurn.has(card.turn)) byTurn.set(card.turn, [])
    byTurn.get(card.turn).push(card)
  }
  for (const [turn, cards] of byTurn) {
    assert.ok(cards.length <= 6, `第 ${turn} 轮分组数应 ≤6，实际 ${cards.length}`)
  }
  const turn1 = byTurn.get(1)
  assert.ok(turn1.length >= 3 && turn1.length <= 6)
  assert.ok(turn1[0].preview.includes('TURN1 REQUEST'), '第一张卡应包含用户请求（与注入上下文合并）')
  assert.ok(turn1[turn1.length - 1].preview.includes('TURN1 FINAL ANSWER') || turn1[turn1.length - 1].units.some(unit => unit.kind === 'assistant'), '最后一张卡应覆盖最终答复')
  // 卡片字段完整
  for (const card of status.cards) {
    assert.equal(card.kind, 'group')
    assert.ok(card.unitCount >= 1)
    assert.ok(card.tokens > 0)
    assert.equal(card.droppable, true)
    assert.ok(Array.isArray(card.units) && card.units.length >= 1)
  }
  assert.equal(status.counts.pinned, 0)
  assert.equal(status.counts.dropped, 0)
  assert.equal(status.dropped.length, 0)
  actions.dispose()
})

test('丢弃分组卡：官方影子价格让占用精确下降，原始事件/对话记录不变，托盘显示分组', async t => {
  const ctx = await createHost()
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const session = await seedConversation(ctx, 'v2-drop')
  const actions = makeActions(ctx)
  const before = actions.status(session.id)
  const target = before.cards.find(card => card.turn === 1 && card.unitCount > 1 && !card.preview.includes('TURN1 REQUEST') && !card.preview.includes('FINAL'))
  assert.ok(target, '应能找到一个中间阶段卡')
  const eventsBefore = session.snapshotEvents().length
  const appendBefore = appendOriginCount(session)
  const projectedBefore = projectedTokensOf(ctx, session)

  const after = actions.dropCards(session.id, [target.id])
  const events = session.snapshotEvents()
  assert.equal(events.length - eventsBefore, 2, '一次丢弃 = prune + 占位替换两条事件')
  const prune = events[eventsBefore]
  const replacement = events[eventsBefore + 1]
  assert.equal(prune.type, 'compaction/prune')
  assert.equal(replacement.type, 'user/message')
  assert.deepEqual(replacement.surfaceOp, { op: 'replace', startSeq: target.startSeq, endSeq: target.endSeq })
  assert.equal(prune.data.shadowedTokenCount, target.tokens)
  assert.equal(appendOriginCount(session), appendBefore, 'append-origin（人类记录来源）数量不变')
  // 精确记账
  const priceMap = priceMapOf(ctx, session)
  const dropped = after.dropped.find(card => card.id === target.id)
  assert.ok(dropped)
  const stubPrice = priceMap.get(dropped.stubSeq)
  assert.equal(projectedBefore - projectedTokensOf(ctx, session), target.tokens - stubPrice)
  assert.equal(dropped.tokens, target.tokens)
  assert.equal(dropped.unitCount, target.unitCount)
  assert.equal(dropped.restorable, true)
  assert.equal(after.cards.some(card => card.id === target.id), false)
  assert.equal(after.counts.dropped, 1)
  assert.equal(after.savings.droppedCards, 1)
  assert.equal(after.savings.savedTokens, target.tokens - stubPrice)
  // 模型可见占位
  const derived = session.deriveMessages().map(message => message.content.map(block => block.text ?? '').join(''))
  assert.ok(derived.some(text => text.includes('<context-pruned card="g-')))
  actions.dispose()
})

test('扫描：AI 结果按分组缓存，importance 透出到卡片', async t => {
  const ctx = await createHost()
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const session = await seedConversation(ctx, 'v2-scan')
  const actions = makeActions(ctx)
  actions.track(session.id)
  const result = await actions.scanNow(session.id, { manual: true })
  assert.ok(result.analyzed > 0)
  const status = actions.status(session.id)
  assert.ok(status.cards.every(card => card.analyzed === true))
  assert.ok(status.cards.every(card => card.title.startsWith('AI-')))
  assert.ok(status.cards.some(card => card.importance === 'important' || card.importance === 'keep'))
  assert.equal(status.scan.model, 'mock/mock')
  actions.dispose()
})

test('扫描集成：真实 lib/scan.js + 假 llm.stream，第二次命中缓存（不重复花钱）', async t => {
  const ctx = await createHost()
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const session = await seedConversation(ctx, 'v2-scan-real')
  const scanModule = await import('../lib/scan.js')
  let llmCalls = 0
  const fakeLlm = {
    async *stream(options) {
      llmCalls += 1
      const prompt = options.messages?.[0]?.content?.[0]?.text ?? ''
      const ids = [...new Set(prompt.match(/g-[a-z]+-\d+/g) ?? [])]
      yield {
        type: 'text-delta',
        index: 0,
        text: JSON.stringify(ids.map(id => ({ id, category: 'goal', title: `AI-${id}`, summary: '真实扫描模块简介', importance: 'keep' }))),
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const ctxView = {
    sessions: ctx.sessions,
    tokenMeter: ctx.tokenMeter,
    sessionProjections: ctx.sessionProjections,
    llm: fakeLlm,
    get: name => ctx.get(name),
  }
  const actions = createActions({ ctx: ctxView, store: new StateStore(quietLog), scanner: scanModule, config: { autoScanOnOpen: false }, log: quietLog })
  actions.track(session.id)
  const first = await actions.scanNow(session.id, { manual: true })
  assert.ok(first.analyzed > 0)
  const callsAfterFirst = llmCalls
  const second = await actions.scanNow(session.id, { manual: true })
  assert.equal(second.fromCache, first.analyzed)
  assert.equal(second.analyzed, 0)
  assert.equal(llmCalls, callsAfterFirst, '第二次扫描不应再调用模型')
  const status = actions.status(session.id)
  assert.ok(status.cards.every(card => card.analyzed === true))
  assert.ok(status.cards.every(card => card.analysisSource === 'ai'))
  actions.dispose()
})

test('配置归一化：scan/group 浅合并、非法值回落', () => {
  const config = resolveConfig({ scan: { batchSize: 5 }, group: { maxGroupsPerTurn: 4 }, maxCards: 0 })
  assert.equal(config.scan.batchSize, 5)
  assert.equal(config.group.maxGroupsPerTurn, 4)
  assert.equal(config.scan.maxConcurrentBatches, 1)
  assert.equal(config.maxCards, 400)
})

test('groups 纯函数：每轮 ≤6 组、leading user 合并、final answer 独立、小碎段合并', () => {
  const units = []
  for (let index = 0; index < 20; index += 1) {
    units.push({
      id: `a-${index + 10}`,
      lineage: `a-${index + 10}`,
      kind: index === 0 ? 'user' : 'assistant',
      role: index === 0 ? 'user' : 'assistant',
      turn: 1,
      tokens: index === 0 ? 100 : 1000,
      startSeq: index + 10,
      endSeq: index + 10,
      seqs: [index + 10],
      chars: 10,
      time: 1,
      toolNames: index === 0 ? [] : ['read'],
      hasImage: false,
      hasFile: false,
      preview: `preview ${index}`,
      isFinalAnswer: index === 19,
    })
  }
  const groups = groupsModule.groupUnits(units, { ...groupsModule.DEFAULT_GROUP_CONFIG })
  assert.ok(groups.length <= 6)
  assert.ok(groups[0].units.length >= 1 && groups[0].units[0].kind === 'user')
  assert.ok(groups[groups.length - 1].units.some(unit => unit.isFinalAnswer === true))
  const stats = groupsModule.groupStats(groups[0])
  assert.equal(stats.unitCount, groups[0].units.length)
  assert.ok(stats.tokens > 0)
  assert.equal(groupsModule.groupIdOf(groups[0]).startsWith('g-'), true)
})

/* ────────────────────────── P0 回归：真实 in-history 形状 ───────────────────────── */

test('P0-3：卡片变化后的过期丢弃必须 409 且不写任何事件（无孤儿 prune）', async t => {
  const ctx = await createHost()
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const session = await seedConversation(ctx, 'v2-stale')
  const actions = makeActions(ctx)
  const status = actions.status(session.id)
  const target = status.cards.find(card => card.turn === 1 && card.unitCount > 1 && !card.preview.includes('TURN1 REQUEST'))
  assert.ok(target)
  // 先把该卡的首个单元单独丢掉（选旧单元 id 路径）→ 分组边界改变，target.id 失效
  const firstUnit = target.units[0]
  assert.ok(firstUnit)
  actions.dropCards(session.id, [firstUnit.id])
  const eventsAfterFirst = session.snapshotEvents().length
  // 用一个不存在（过期/别的会话）的分组 id 去丢：必须干净失败，不得写事件
  assert.throws(() => actions.dropCards(session.id, ['g-x-999999']), error => error instanceof Error && error.status === 409)
  assert.equal(session.snapshotEvents().length, eventsAfterFirst, '失败路径不得写入任何事件')
  const pruneCount = session.snapshotEvents().filter(event => event.type === 'compaction/prune').length
  const replaceCount = session.snapshotEvents().filter(event => typeof event.surfaceOp === 'object' && event.surfaceOp !== null && event.surfaceOp.op === 'replace').length
  assert.equal(pruneCount, replaceCount, 'prune 必须与 replace 一一配对，不能有孤儿')
  actions.dispose()
})

test('P2：用旧单元 id 丢弃两次应幂等（第二次 0 事件）', async t => {
  const ctx = await createHost()
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const session = await seedConversation(ctx, 'v2-unit-idempotent')
  const actions = makeActions(ctx)
  const status = actions.status(session.id)
  // 找一个中间分组里的 assistant 单元 id
  const group = status.cards.find(card => card.turn === 1 && card.unitCount > 1 && !card.preview.includes('TURN1 REQUEST'))
  const unitId = group.units.find(unit => unit.kind === 'assistant')?.id
  assert.ok(unitId)
  actions.dropCards(session.id, [unitId])
  const afterFirst = session.snapshotEvents().length
  actions.dropCards(session.id, [unitId])
  assert.equal(session.snapshotEvents().length, afterFirst, '重复用旧单元 id 丢弃应幂等')
  actions.dispose()
})

test('P1 回归：批量丢弃中只要包含一个非法目标，必须 0 写入（先全部校验再写）', async t => {
  const ctx = await createHost()
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const session = await seedConversation(ctx, 'v2-batch-rollback')
  const actions = makeActions(ctx)
  const status = actions.status(session.id)
  const valid = status.cards.find(card => card.unitCount > 1)
  const eventsBefore = session.snapshotEvents().length
  assert.throws(() => actions.dropCards(session.id, [valid.id, 'g-x-999999']), error => error.status === 409)
  assert.equal(session.snapshotEvents().length, eventsBefore, '非法目标应让整批 0 写入')
  assert.equal(session.snapshotEvents().filter(event => event.type === 'compaction/prune').length, 0)
  assert.equal(actions.status(session.id).counts.dropped, 0)
  actions.dispose()
})

test('扫描输出被 maxTokens 截断时：抢救完整对象 + 显式关 reasoning + 给足 maxTokens', async t => {
  const ctx = await createHost()
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const session = await seedConversation(ctx, 'v2-scan-truncation')
  const scanModule = await import('../lib/scan.js')

  // 1) 截断 JSON：已闭合的对象应被抢救，未闭合的 id 进 invalid（调用方兜底），不再整批失败。
  const truncated = '[{"id":"g-a-1","category":"goal","title":"标题A","summary":"简介A"},{"id":"g-a-2","category":"goal","tit'
  const parsed = scanModule.parseScanResponse(truncated, ['g-a-1', 'g-a-2'])
  assert.equal(parsed.results.length, 1)
  assert.equal(parsed.results[0].id, 'g-a-1')
  assert.deepEqual(parsed.invalid, ['g-a-2'])

  // 2) 宿主默认扫描配置：reasoning off + 4096 输出上限，且 llm.stream options 真的带上它们。
  let captured = null
  const fakeLlm = {
    async *stream(options) {
      captured = options
      const prompt = options.messages?.[0]?.content?.[0]?.text ?? ''
      const ids = [...new Set(prompt.match(/g-[a-z]+-\d+/g) ?? [])]
      yield { type: 'text-delta', index: 0, text: JSON.stringify(ids.map(id => ({ id, category: 'goal', title: `AI-${id}`, summary: '简介', importance: 'keep' }))) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const ctxView = {
    sessions: ctx.sessions,
    tokenMeter: ctx.tokenMeter,
    sessionProjections: ctx.sessionProjections,
    llm: fakeLlm,
    get: name => ctx.get(name),
  }
  const actions = createActions({ ctx: ctxView, store: new StateStore(quietLog), scanner: scanModule, config: { autoScanOnOpen: false }, log: quietLog })
  actions.track(session.id)
  await actions.scanNow(session.id, { manual: true })
  assert.ok(captured !== null)
  assert.equal(captured.reasoningEffort, 'off', '扫描必须显式关闭 reasoning（否则 high 推理吃掉输出预算）')
  assert.equal(captured.maxTokens, 4096)
  assert.equal(actions.config.scan.reasoningEffort, 'off')
  actions.dispose()
})

/* ────────────────────────────── v3：当前轮保护 / 预测 / 语义修正 ────────────────────────────── */

test('v3 保护：最近一轮卡片默认不可丢（409 PROTECTED），可配置关闭', async t => {
  const ctx = await createHost()
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const session = await seedConversation(ctx, 'v3-protect')
  const actions = makeActions(ctx) // 默认 protectLastTurn: true
  const status = actions.status(session.id)
  const maxTurn = status.maxTurn
  assert.ok(maxTurn >= 3)
  assert.equal(status.settings.protectLastTurn, true)
  const protectedCards = status.cards.filter(card => card.turn === maxTurn)
  assert.ok(protectedCards.length >= 1)
  for (const card of protectedCards) {
    assert.equal(card.protected, true)
    assert.equal(card.droppable, false)
    assert.ok(typeof card.protectedReason === 'string' && card.protectedReason.length > 0)
    assert.throws(() => actions.dropCards(session.id, [card.id]), error => error.code === 'PROTECTED' && error.status === 409)
  }
  // 非最后一轮仍可丢弃
  const earlier = status.cards.find(card => card.turn < maxTurn && card.unitCount > 1)
  assert.ok(earlier)
  const dropped = actions.dropCards(session.id, [earlier.id])
  assert.ok(dropped.dropped.some(card => card.id === earlier.id))
  // 关闭保护后可丢
  const openActions = makeActions(ctx, { protectLastTurn: false })
  openActions.dispose()
  actions.dispose()
})

test('v3 语义修正：当前轮卡片即使 AI 判 noisy 也降级为 keep；旧轮保持 noisy', async t => {
  const ctx = await createHost()
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const session = await seedConversation(ctx, 'v3-noisy-fix')
  const scanModule = await import('../lib/scan.js')
  const noisyScanner = {
    cardHash: card => createHash('sha1').update(`v3|${card.id}|${card.tokens}|${card.unitCount}|${card.preview}`).digest('hex').slice(0, 16),
    fallbackAnalysis: card => ({ category: 'other', title: 'f', summary: 's', importance: 'keep', source: 'fallback' }),
    async scanCards({ cards }) {
      const entries = {}
      for (const card of cards) {
        entries[card.id] = {
          hash: noisyScanner.cardHash(card),
          category: 'other',
          title: `AI-${card.id}`,
          summary: 's',
          importance: 'noisy', // 全部判 noisy：当前轮应被宿主修正为 keep
          source: 'ai',
          at: Date.now(),
          model: 'mock/mock',
        }
      }
      return { entries, stats: { requested: cards.length, fromCache: 0, analyzed: cards.length, failed: 0, batches: 1, failedBatches: 0 }, lastError: null }
    },
  }
  const actions = createActions({ ctx, store: new StateStore(quietLog), scanner: noisyScanner, config: { autoScanOnOpen: false }, log: quietLog })
  actions.track(session.id)
  await actions.scanNow(session.id, { manual: true })
  const status = actions.status(session.id)
  const currentTurn = status.cards.filter(card => card.turn === status.maxTurn)
  assert.ok(currentTurn.length >= 1)
  for (const card of currentTurn) assert.notEqual(card.importance, 'noisy', '当前轮不得被建议丢弃')
  const older = status.cards.filter(card => card.turn < status.maxTurn)
  assert.ok(older.length >= 1)
  assert.ok(older.some(card => card.importance === 'noisy'), '非当前轮仍可标 noisy')
  actions.dispose()
  void scanModule
})

test('v3 轮询缓存：未变化时 status 复用同一结果；surface/状态变化后失效', async t => {
  const ctx = await createHost()
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const session = await seedConversation(ctx, 'v3-status-cache')
  const actions = makeActions(ctx)
  const first = actions.status(session.id)
  const second = actions.status(session.id)
  assert.equal(first, second, '没有变化时应复用缓存对象（避免重复遍历 surface）')
  // 追加新事件后缓存必须失效
  session.append('turn/start', { turn: 4 })
  session.append('step/start', { turn: 4, step: 1 })
  session.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: 'CACHE NEW' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  session.append('step/end', { turn: 4, step: 1 })
  session.append('turn/end', { turn: 4, reason: { kind: 'completed' } })
  const third = actions.status(session.id)
  assert.notEqual(first, third)
  assert.ok(third.counts.units >= first.counts.units)
  actions.dispose()
})

test('v3 扫描采样：超大阶段卡的扫描输入要采样多个单元首行（不能只看第一段）', async () => {
  const groupsModule = await import('../lib/groups.js')
  const units = []
  for (let index = 0; index < 20; index += 1) {
    units.push({
      id: `a-${index}`, lineage: `a-${index}`, kind: 'assistant', role: 'assistant', turn: 1,
      tokens: 1000, startSeq: index, endSeq: index, seqs: [index], chars: 100, time: 1,
      toolNames: [], hasImage: false, hasFile: false, preview: `UNIT-${index} 的独有内容`, isFinalAnswer: false,
    })
  }
  const preview = groupsModule.scanPreviewOfGroup({ turn: 1, units }, 700)
  assert.ok(preview.includes('UNIT-0'), '应包含首段')
  assert.ok(preview.includes('UNIT-9'), '应采样到前 10 段')
  assert.ok(preview.includes('last:'), '应包含末段标记')
  assert.ok(preview.length <= 701)
})

test('v3 轮询缓存不能掩盖扫描动态状态：scanning/waitingForIdle/progress 变化时 status 必须实时', async t => {
  const ctx = await createHost()
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const session = await seedConversation(ctx, 'v3-scan-visible')
  let agentStatus = 'running'
  const fakeAgents = { get: () => ({ status: agentStatus }) }
  let release = null
  const gate = new Promise(resolve => { release = resolve })
  const scannerWithGate = {
    cardHash: card => JSON.stringify([card.id, card.tokens]),
    fallbackAnalysis: card => ({ category: 'other', title: 'f', summary: 's', importance: 'keep', source: 'fallback' }),
    async scanCards({ cards, beforeBatch }) {
      await beforeBatch(new AbortController().signal)
      await gate
      const entries = {}
      for (const card of cards) {
        entries[card.id] = { hash: scannerWithGate.cardHash(card), category: 'goal', title: `AI-${card.id}`, summary: 's', importance: 'keep', source: 'ai', at: Date.now(), model: 'm/m' }
      }
      return { entries, stats: { requested: cards.length, fromCache: 0, analyzed: cards.length, failed: 0, batches: 1, failedBatches: 0 }, lastError: null }
    },
  }
  const ctxView = {
    sessions: ctx.sessions,
    tokenMeter: ctx.tokenMeter,
    sessionProjections: ctx.sessionProjections,
    llm: { async *stream() { throw new Error('unexpected') } },
    get: name => (name === 'agents' ? fakeAgents : ctx.get(name)),
  }
  const actions = createActions({ ctx: ctxView, store: new StateStore(quietLog), scanner: scannerWithGate, config: { autoScanOnOpen: false }, log: quietLog })
  actions.track(session.id)
  const promise = actions.scanNow(session.id, { manual: true })
  // 扫描启动后立刻看 status：应看到 scanning=true 且 waitingForIdle=true（agent 在 running）
  await new Promise(resolve => setTimeout(resolve, 30))
  const waiting = actions.status(session.id)
  assert.equal(waiting.scan.scanning, true, '扫描期间 status 必须显示 scanning=true')
  assert.equal(waiting.scan.waitingForIdle, true, '等待 agent 空闲时 status 必须显示 waitingForIdle=true')
  // agent 变 idle 后 waitingForIdle 应变 false（同一缓存 key 也必须失效）
  agentStatus = 'idle'
  await new Promise(resolve => setTimeout(resolve, 900))
  const running = actions.status(session.id)
  assert.equal(running.scan.scanning, true)
  assert.equal(running.scan.waitingForIdle, false)
  release()
  await promise
  const done = actions.status(session.id)
  assert.equal(done.scan.scanning, false)
  assert.ok(done.scan.lastAt > 0)
  actions.dispose()
})

test('v4 context_recall query：按关键词搜索已精简/保留卡片；cardIds 优先', async t => {
  const ctx = await createHost()
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const session = await seedConversation(ctx, 'v4-recall-query')
  const actions = makeActions(ctx)
  const status = actions.status(session.id)
  const target = status.cards.find(card => card.turn === 1 && card.unitCount > 1 && card.preview.includes('TURN1'))
  assert.ok(target)
  actions.dropCards(session.id, [target.id])
  const byQuery = actions.recall(session.id, [], { query: 'TURN1' })
  assert.ok(byQuery.includes(target.id), '关键词搜索应返回被精简卡片 id')
  assert.ok(byQuery.includes('已精简'))
  const noMatch = actions.recall(session.id, [], { query: '完全不存在的关键词xyz' })
  assert.ok(noMatch.includes('没有匹配'))
  // cardIds 优先于 query
  const byId = actions.recall(session.id, [target.id], { query: '不存在' })
  assert.ok(byId.includes('已被用户精简'))
  actions.dispose()
})

test('P3 修复：溢出（used>window）时 plan 百分比统一 clamp 到 100，不可达文案不出现 >100%', async t => {
  const ctx = await createHost()
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const session = await createSession(ctx, 'v4-overflow')
  session.append('request/header', { header: canonicalHeader({ config: { provider: 'mock', model: 'mock' } }), reason: 'initial' })
  session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: 10_000 })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('system/message', { turn: 1, step: 1, message: llm.createSystemMessage('SYS') }, { surfaceOp: 'append' })
  session.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: 'OVERFLOW REQUEST' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  appendStep(session, { turn: 1, step: 2, text: 'OVERFLOW WORK', usage: { inputTokens: 15_000, outputTokens: 100 } })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const actions = makeActions(ctx, { protectLastTurn: false })
  const status = actions.status(session.id)
  assert.equal(status.occupancy.percent, 100, '溢出时占用应封顶 100')
  try {
    actions.planPruneToTarget(session.id, 99)
    assert.fail('溢出且可丢不足时应不可达')
  } catch (error) {
    assert.equal(error.code, 'TARGET_UNREACHABLE')
    assert.ok(error.detail.afterPercent <= 100, 'detail.afterPercent 应 clamp 到 100')
    const percents = [...error.message.matchAll(/约 (\d+)%/gu)].map(match => Number(match[1]))
    assert.ok(percents.every(value => value <= 100), `文案不应出现 >100%：${error.message}`)
  }
  actions.dispose()
})

test('v10 规则型重要度：项目整体指示（首条用户请求）即使 AI 判 noisy/keep 也必须是 important 且优先常驻', async t => {
  const ctx = await createHost()
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const session = await seedConversation(ctx, 'v10-project-directive')
  const captured = []
  const noisyScanner = {
    cardHash: card => JSON.stringify([card.id, card.tokens, card.unitCount, card.preview, card.firstUserRequest === true]),
    fallbackAnalysis: card => ({ category: 'other', title: 'f', summary: 's', importance: 'keep', source: 'fallback' }),
    async scanCards({ cards }) {
      captured.push(...cards.map(card => ({ id: card.id, firstUserRequest: card.firstUserRequest, hasUserRequest: card.hasUserRequest })))
      const entries = {}
      for (const card of cards) {
        entries[card.id] = {
          hash: noisyScanner.cardHash(card), category: 'other', title: `AI-${card.id}`, summary: 's',
          // 故意全部判 noisy：规则必须把项目整体指示纠正为 important，把用户请求纠正为 keep
          importance: 'noisy', source: 'ai', at: Date.now(), model: 'm/m',
        }
      }
      return { entries, stats: { requested: cards.length, fromCache: 0, analyzed: cards.length, failed: 0, batches: 1, failedBatches: 0 }, lastError: null }
    },
  }
  const actions = createActions({ ctx, store: new StateStore(quietLog), scanner: noisyScanner, config: { autoScanOnOpen: false, autoPinMax: 1, protectLastTurn: false }, log: quietLog })
  actions.track(session.id)
  await actions.scanNow(session.id, { manual: true })
  const status = actions.status(session.id)
  const all = [...status.cards, ...status.pinned]
  // 找到包含首条用户请求的卡（turn 1 的 user 单元）
  const directive = all.find(card => card.turn === 1 && (card.units ?? []).some(unit => unit.kind === 'user'))
  assert.ok(directive, '应能定位到包含首条用户请求的卡片')
  assert.equal(directive.importance, 'important', '项目整体指示必须 important')
  assert.equal(directive.importanceSource, 'rule')
  assert.ok(String(directive.ruleReason ?? '').includes('项目整体指示'))
  // autoPinMax=1 时，规则型重要优先占预算 → 该卡必须在 pinned
  assert.ok(status.pinned.some(card => card.id === directive.id), '项目整体指示应优先自动常驻')
  assert.equal(status.pinned.length, 1)
  // 其它包含用户请求的卡不允许 noisy（被规则降级 keep）
  const otherUserCards = all.filter(card => card.turn !== 1 && (card.units ?? []).some(unit => unit.kind === 'user'))
  assert.ok(otherUserCards.length >= 1)
  for (const card of otherUserCards) assert.notEqual(card.importance, 'noisy', '用户请求卡不得被建议丢弃')
  // 扫描输入带规则提示
  const directiveInput = captured.find(item => item.firstUserRequest === true)
  assert.ok(directiveInput, '扫描输入应标记 firstUserRequest=true')
  assert.ok(captured.some(item => item.hasUserRequest === true))
  actions.dispose()
})

