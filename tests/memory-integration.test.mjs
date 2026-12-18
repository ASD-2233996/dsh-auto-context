/**
 * context-manager — 状态卡独立存储 + 临时条目生命周期端到端测试（方案 A）。
 * 真实 graph/extract/state-card/temp-memory/kg-store/kb + 假会话/假 LLM。
 * 运行：node --test tests/memory-integration.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'context-manager-memory-'))
process.env.DSH_HOME = HOME

const { createActions } = await import('../lib/actions.js')
const graph = await import('../lib/graph.js')
const extractor = await import('../lib/extract.js')
const kgStore = await import('../lib/kg-store.js')
const stateCard = await import('../lib/state-card.js')
const tempMemory = await import('../lib/temp-memory.js')
const kb = await import('../lib/kb.js')

function makeSession(id, events, cwd) {
  return {
    id,
    header: cwd === undefined ? undefined : { cwd },
    requestHeader() { return { config: { provider: 'mock', model: 'mock' } } },
    snapshotEvents() { return events },
    deriveEventMessage(event) { return event?.data?.message },
  }
}

function turnEvents(turn, { user, toolName, toolArgs, toolResult, toolError, assistant } = {}) {
  const events = [{ type: 'turn/start', data: { turn } }]
  events.push({ type: 'user/message', data: { turn, source: { kind: 'user' }, message: { role: 'user', content: [{ type: 'text', text: user ?? `第 ${turn} 轮` }] } } })
  if (toolName !== undefined) {
    const callId = `call-${turn}`
    events.push({ type: 'tool/call', data: { turn, step: 1, callId, name: toolName, arguments: JSON.stringify(toolArgs ?? {}) } })
    events.push({
      type: 'tool/result',
      data: {
        turn,
        step: 1,
        callId,
        message: { role: 'tool', isError: toolError === true, content: [{ type: 'text', text: toolResult ?? '' }] },
        ...(toolError === true ? { error: { name: 'TimeoutError', code: 'IDLE_TIMEOUT', reason: toolResult ?? 'idle timeout' } } : {}),
      },
    })
  }
  events.push({ type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: assistant ?? `完成第 ${turn} 轮` }] } } })
  events.push({ type: 'turn/end', data: { turn } })
  return events
}

function streamJson(payload) {
  return async function* stream() {
    yield { type: 'text-delta', index: 0, text: JSON.stringify(payload) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function makeStore() {
  let state = { graph: {}, scan: {}, settingsOverrides: {} }
  return {
    read() { return { state: structuredClone(state) } },
    save(_id, next) { state = structuredClone(next) },
    audit() {},
  }
}

function createHarness({ id, events, llm, cwd }) {
  const session = makeSession(id, events, cwd)
  const store = makeStore()
  const ctx = {
    sessions: { get: sessionId => sessionId === id ? session : undefined },
    llm,
    get() { return undefined },
  }
  const actions = createActions({
    ctx, store, scanner: undefined, graph, extractor, kgStore, archive: undefined,
    stateCard, tempMemory, kb,
    config: {
      kgEnabled: true,
      kgAutoExtract: true,
      kgAutoArchive: false,
      kgMinTurnTokens: 0,
      kgTempKeepTurns: 6,
      kgExtract: {
        batchSize: 20, maxTokens: 4000, previewChars: 3500, temperature: 0.1,
        timeoutMs: 5000, maxConcurrentBatches: 1, retries: 0,
      },
    },
    log: { info() {}, warn() {}, error() {} },
  })
  return { session, store, actions, id }
}

function fakeLlm(handler) {
  const prompts = []
  return {
    prompts,
    stream(options) {
      const prompt = options.messages[0].content[0].text
      prompts.push(prompt)
      return handler(prompt, prompts.length)()
    },
  }
}

function seedFacts(cwd, sessionId) {
  const key = kgStore.projectKeyOf({ id: sessionId, header: { cwd } }).key
  const state = kgStore.loadKgState(key, 'project').state
  state.facts = {
    p1: { id: 'p1', statement: '项目必须控制上下文占用', kind: 'requirement', scopePath: [], confidence: 'high', source: { cardId: 'old', turn: 0, at: 1, sessionId }, status: 'active', projectId: key, validFrom: 1, createdAt: 1, updatedAt: 1 },
    'tmp-old': {
      id: 'tmp-old', statement: '旧工具结果：上一次搜索超时', kind: 'tool', scopePath: [], confidence: 'high',
      source: { cardId: 'old', turn: 1, at: 1, sessionId }, status: 'active', projectId: key,
      validFrom: 1, createdAt: 1, updatedAt: 1, temporary: true, ownerSessionId: sessionId, lastSeenTurn: 0,
    },
  }
  state.turns = { 0: { status: 'skipped', factIds: [], at: 1 } }
  kgStore.saveKgState(key, state, { maxFacts: 500 })
  return key
}

test('端到端：状态卡独立覆盖保存；临时条目物理删除并留墓碑；旧 turns 不丢', async () => {
  const cwd = join(HOME, 'project-a')
  const id = 'memory-session'
  const key = seedFacts(cwd, id)
  const events = turnEvents(1, {
    user: '完成 12/15 点评并恢复日程改造',
    toolName: 'search', toolArgs: { query: 'per_board 注释' }, toolResult: '空闲超时', toolError: true,
    assistant: '正在恢复，还差把日程提示更新到 per_board。',
  })
  const llm = fakeLlm((prompt) => {
    return streamJson({
      facts: [],
      temp: [
        { sourceCardId: 'turn-1', statement: '调用 search 搜索 per_board 注释，结果空闲超时', kind: 'tool', scopePath: ['日程'], confidence: 'high' },
        { sourceCardId: 'turn-1', statement: '日程提示待更新到 per_board 的结果确认', kind: 'active', scopePath: ['日程'], confidence: 'high' },
      ],
      state: {
        sourceCardId: 'turn-1',
        currentTask: '完成 12/15 点评并恢复日程改造',
        pending: ['把日程提示更新到 per_board'],
        lastError: 'search 空闲超时',
        artifacts: ['12/15 文件', 'per_board'],
      },
      remove: [{ id: 'tmp-old', reason: '已切换到新任务' }],
    })
  })
  const { actions } = createHarness({ id, events, llm, cwd })
  const result = await actions.internals.kgIndexPending(id, { manual: true })
  assert.ok(llm.prompts[0].includes('工具调用与结果'), 'prompt 应包含工具调用/结果')
  assert.ok(llm.prompts[0].includes('search'))
  assert.equal(result.facts, 2)
  assert.equal(llm.prompts.length, 1)

  const saved = kgStore.loadKgState(key, 'project').state
  const current = saved.current[id]
  assert.ok(current !== undefined, '完整状态卡应存于 kg.current')
  assert.equal(current.currentTask, '完成 12/15 点评并恢复日程改造')
  assert.deepEqual(current.pending, ['把日程提示更新到 per_board'])
  assert.equal(current.lastError, 'search 空闲超时')
  assert.deepEqual(current.artifacts, ['12/15 文件', 'per_board'])
  assert.equal(current.source, 'ai')
  assert.equal(current.fallback, false)
  assert.equal(current.turn, 1)
  assert.ok(!Object.values(saved.facts).some(fact => fact.kind === 'state'), '状态卡不占 facts')
  assert.ok(!('tmp-old' in saved.facts), 'remove 指令物理删除旧临时条目')
  assert.ok('p1' in saved.facts, '长期事实不能因临时生命周期被删')
  const tempFacts = Object.values(saved.facts).filter(fact => fact.temporary === true)
  assert.equal(tempFacts.length, 2)
  assert.ok(tempFacts.every(fact => fact.ownerSessionId === id && fact.lastSeenTurn === 1))
  const tomb = saved.lifecycle.find(entry => entry.id === 'tmp-old')
  assert.ok(tomb !== undefined, '删除产生墓碑')
  assert.equal(tomb.reason, 'ai-remove')
  assert.ok(tomb.statement.includes('旧工具结果'))
  assert.equal(saved.turns[1].stateSource, 'ai')
  assert.ok(saved.turns[0] !== undefined, '旧 turns 不能被 mergeFacts 丢失')

  const evidence = await actions.kgEvidence(id, { ids: ['tmp-old'] })
  assert.equal(evidence.items[0].deleted, true)
  assert.ok(evidence.items[0].excerpt.includes('完成 12/15 点评'))

  const index = actions.kbIndex(id)
  assert.ok(index.pages.some(page => page.id === '__current__'), '目录应包含本会话当前状态页')
  const page = actions.kbRead(id, { id: '__current__' })
  assert.ok(page.ok && page.sections.some(section => section.entries.some(entry => entry.text.includes('per_board'))))
  const search = actions.kbSearch(id, { query: 'per_board' })
  assert.ok(search.hits.some(hit => hit.id === 'current:pending'))
})

test('端到端：缺状态卡 → 带缺口补抽一次 → 通过校验保存', async () => {
  const id = 'memory-repair'
  const cwd = join(HOME, 'project-repair')
  const events = turnEvents(1, {
    user: '检查 341 处错误', toolName: 'shell', toolArgs: { command: 'node --check src/a.ts' },
    toolResult: 'line 341 syntax error', toolError: true,
  })
  let repairCalls = 0
  const llm = fakeLlm((prompt) => {
    if (prompt.includes('状态卡修复程序')) {
      repairCalls += 1
      assert.ok(prompt.includes('状态卡修复程序'))
      return streamJson({ state: {
        sourceCardId: 'turn-1',
        currentTask: '检查并修复 341 处语法错误',
        pending: [],
        lastError: 'line 341 syntax error',
        artifacts: ['src/a.ts'],
      } })
    }
    return streamJson({
      facts: [],
      temp: [{ sourceCardId: 'turn-1', statement: 'shell 执行 node --check 报 341 行语法错误', kind: 'error', scopePath: [], confidence: 'high' }],
      state: null,
      remove: [],
    })
  })
  const { actions } = createHarness({ id, events, llm, cwd })
  await actions.internals.kgIndexPending(id, { manual: true })
  assert.equal(repairCalls, 1)
  assert.equal(llm.prompts.length, 2)
  const key = kgStore.projectKeyOf({ id, header: { cwd } }).key
  const saved = kgStore.loadKgState(key, 'project').state
  assert.equal(saved.current[id].source, 'repair')
  assert.equal(saved.current[id].currentTask, '检查并修复 341 处语法错误')
  assert.ok(Object.values(saved.facts).some(fact => fact.kind === 'error'))
})

test('端到端：补抽也失败 → 确定性兜底状态卡 + 错误临时条目仍保存', async () => {
  const id = 'memory-fallback'
  const cwd = join(HOME, 'project-fallback')
  const events = turnEvents(1, {
    user: '完成这份批评', toolName: 'search', toolArgs: { query: 'per_board' },
    toolResult: '空闲超时', toolError: true,
  })
  let calls = 0
  const llm = fakeLlm((prompt) => {
    calls += 1
    if (prompt.includes('状态卡修复程序')) return streamJson({ state: null })
    return streamJson({
      facts: [],
      temp: [{ sourceCardId: 'turn-1', statement: '调用 search 搜索 per_board 超时', kind: 'tool', scopePath: [], confidence: 'high' }],
      state: null,
      remove: [],
    })
  })
  const { actions } = createHarness({ id, events, llm, cwd })
  await actions.internals.kgIndexPending(id, { manual: true })
  assert.equal(calls, 2)
  const key = kgStore.projectKeyOf({ id, header: { cwd } }).key
  const saved = kgStore.loadKgState(key, 'project').state
  const current = saved.current[id]
  assert.ok(current !== undefined, '兜底状态卡必须保存')
  assert.equal(current.fallback, true)
  assert.equal(current.source, 'fallback')
  assert.ok(current.currentTask.includes('完成这份批评'))
  assert.ok(Object.values(saved.facts).some(fact => fact.kind === 'error' && fact.statement.includes('空闲超时')))
})

test('端到端：同一会话连续两轮，状态卡完整字段被新卡覆盖', async () => {
  const id = 'memory-consecutive'
  const cwd = join(HOME, 'project-consecutive')
  const events = turnEvents(1, { user: '第一轮任务' })
  callCount = 0
  const llm = fakeLlm(() => {
    callCount += 1
    return streamJson({
      facts: [],
      temp: [],
      state: {
        sourceCardId: `turn-${callCount}`,
        currentTask: callCount === 1 ? '第一轮任务' : '第二轮任务',
        pending: callCount === 1 ? ['第一轮待办'] : ['第二轮待办'],
        lastError: callCount === 1 ? '第一轮错误' : '',
        artifacts: ['per_board.md'],
      },
      remove: [],
    })
  })
  const { actions, session } = createHarness({ id, events, llm, cwd })
  await actions.internals.kgIndexPending(id, { manual: true })
  events.push(...turnEvents(2, { user: '第二轮任务' }))
  await actions.internals.kgIndexPending(id, { manual: true })
  assert.equal(callCount, 2)
  const key = kgStore.projectKeyOf({ id, header: { cwd } }).key
  const saved = kgStore.loadKgState(key, 'project').state
  assert.equal(saved.current[id].currentTask, '第二轮任务')
  assert.deepEqual(saved.current[id].pending, ['第二轮待办'])
  assert.equal(saved.current[id].lastError, '')
  assert.equal(saved.current[id].sourceCardId, 'turn-2')
  assert.equal(saved.current[id].turn, 2)
  assert.ok(!Object.values(saved.facts).some(fact => fact.kind === 'state'))
})

test('端到端：临时条目的 remove/TTL 按会话隔离，不误删同项目其他会话', async () => {
  const cwd = join(HOME, 'project-shared')
  const key = seedFacts(cwd, 'session-a')
  const events = turnEvents(1, { user: 'B 会话任务' })
  const llm = fakeLlm(() => streamJson({
    facts: [],
    temp: [{ sourceCardId: 'turn-1', statement: 'B 会话临时工具结果', kind: 'tool', scopePath: [], confidence: 'high' }],
    state: { sourceCardId: 'turn-1', currentTask: 'B 会话任务', pending: [], lastError: '', artifacts: [] },
    remove: [{ id: 'tmp-old', reason: '跨会话误删测试' }],
  }))
  const { actions } = createHarness({ id: 'session-b', events, llm, cwd })
  await actions.internals.kgIndexPending('session-b', { manual: true })
  const saved = kgStore.loadKgState(key, 'project').state
  assert.ok('tmp-old' in saved.facts, 'B 会话的 remove 不能删 A 会话条目')
  assert.ok(saved.current['session-b'] !== undefined)
  assert.ok(saved.current['session-a'] === undefined)
})

let callCount = 0

function allText(facts) {
  return Object.values(facts).map(fact => `${fact.kind}:${fact.statement}`).join('\n')
}
