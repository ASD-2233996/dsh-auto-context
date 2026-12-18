/**
 * context-manager — 临时信息库 + 状态卡（方案 A）单元测试。
 * 运行：node --test tests/memory.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildFactExtractionPrompt,
  extractFacts,
  parseFactExtractionResponse,
  FACT_KINDS,
  EXTRACT_PROMPT_VERSION,
} from '../lib/extract.js'
import {
  normalizeStateCard,
  validateStateCard,
  buildFallbackStateCard,
} from '../lib/state-card.js'
import {
  summarizeTempEntries,
  applyTempLifecycle,
  pruneTurnFactRefs,
} from '../lib/temp-memory.js'
import { kbPagesOf, kbSearch, CURRENT_PAGE_ID } from '../lib/kb.js'
import { normalizeFact } from '../lib/graph.js'
import { normalizeKgFact } from '../lib/kg-store.js'

const MODEL = { provider: 'mock', model: 'mock' }

function streamJson(payload) {
  return async function* stream() {
    yield { type: 'text-delta', index: 0, text: JSON.stringify(payload) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function promptOf(options) {
  return options.messages[0].content[0].text
}

test('状态卡：归一化与来源校验；兜底卡来自原文摘录', () => {
  const card = normalizeStateCard({
    current_task: '完成 12/15 点评',
    pending: ['把日程提示更新到 per_board', '把日程提示更新到 per_board', ''],
    last_error: '搜索空闲超时',
    files: ['per_board.md', '12/15.md'],
    sourceCardId: 'turn-7',
  })
  assert.equal(card.currentTask, '完成 12/15 点评')
  assert.deepEqual(card.pending, ['把日程提示更新到 per_board'])
  assert.equal(card.lastError, '搜索空闲超时')
  assert.deepEqual(card.artifacts, ['per_board.md', '12/15.md'])
  assert.equal(normalizeStateCard({}), null)

  const signals = {
    hasUserText: true,
    hasToolError: true,
    lastUserText: '完成这份批评',
    toolErrors: ['search 空闲超时'],
    artifacts: ['src/a.ts'],
    sourceCardId: 'turn-9',
  }
  assert.equal(validateStateCard(card, signals).ok, false, '来源轮次不对不算通过')
  assert.ok(validateStateCard(card, signals).missing.includes('sourceCardId'))
  const wrongError = normalizeStateCard({ ...card, lastError: '', sourceCardId: 'turn-9' })
  assert.ok(validateStateCard(wrongError, signals).missing.includes('lastError'))
  const fallback = buildFallbackStateCard(signals)
  assert.equal(fallback.fallback, true)
  assert.equal(validateStateCard(fallback, signals).ok, true)
})

test('临时库：只处理本会话；TTL 看最近观察轮次；返回删除事实与引用清理', () => {
  const facts = {
    p1: { id: 'p1', kind: 'requirement', statement: '长期需求', source: { turn: 1 }, updatedAt: 1 },
    t1: { id: 't1', kind: 'tool', statement: '调用 search 超时', temporary: true, ownerSessionId: 'a', lastSeenTurn: 1, source: { turn: 1, sessionId: 'a' }, updatedAt: 2 },
    t2: { id: 't2', kind: 'error', statement: '本会话旧错', temporary: true, ownerSessionId: 'a', lastSeenTurn: 2, source: { turn: 2, sessionId: 'a' }, updatedAt: 3 },
    t3: { id: 't3', kind: 'tool', statement: '别的会话工具', temporary: true, ownerSessionId: 'b', lastSeenTurn: 1, source: { turn: 1, sessionId: 'b' }, updatedAt: 4 },
    t4: { id: 't4', kind: 'active', statement: '本会话新状态', temporary: true, ownerSessionId: 'a', lastSeenTurn: 8, source: { turn: 8, sessionId: 'a' }, updatedAt: 5 },
    'state-old': { id: 'state-old', kind: 'state', statement: '旧状态卡', source: { sessionId: 'a' }, updatedAt: 1 },
  }
  const summary = summarizeTempEntries(facts, { sessionId: 'a' })
  assert.deepEqual(summary.map(item => item.id).sort(), ['t1', 't2', 't4'])

  const applied = applyTempLifecycle(facts, {
    removedIds: ['t1', 't3'],
    currentTurn: 10,
    keepTurns: 3,
    sessionId: 'a',
  })
  assert.ok(!('t1' in applied.facts), '本会话 AI 判定过时 → 物理删除')
  assert.ok(!('t2' in applied.facts), 'TTL（lastSeen 2 < 10-3）→ 物理删除')
  assert.ok('t4' in applied.facts, '最近观察的临时条目保留')
  assert.ok('t3' in applied.facts, '别的会话条目不能被本会话删除')
  assert.ok(!('state-old' in applied.facts), '旧 v17 状态事实从 facts 清除')
  assert.ok('p1' in applied.facts, '长期事实永不因临时库规则删除')
  assert.ok(applied.removed.includes('t2'))
  assert.ok(applied.removedFacts.some(fact => fact.id === 't2'))

  assert.deepEqual(
    pruneTurnFactRefs({ 1: { factIds: ['t1', 'p1'] }, 2: { factIds: ['t2'] } }, ['t1', 't2']),
    { 1: { factIds: ['p1'] }, 2: { factIds: [] } },
  )
})

test('抽取：prompt 通道化（facts/temp/state/remove），修复 prompt 带缺口', () => {
  const prompt = buildFactExtractionPrompt([
    { id: 'turn-5', turn: 5, title: '修复', summary: 's', preview: '用户要求修复 per_board；search 超时' },
  ], undefined, {
    existingTemp: [{ id: 'tmp-1', kind: 'error', statement: '旧错误', turn: 3 }],
  })
  assert.ok(prompt.includes('facts'))
  assert.ok(prompt.includes('temp'))
  assert.ok(prompt.includes('state'))
  assert.ok(prompt.includes('remove'))
  assert.ok(prompt.includes('active/error/tool'))
  assert.ok(prompt.includes('- id: tmp-1 [error] 旧错误（第 3 轮）'))
  assert.ok(prompt.includes('本批需要输出状态卡'))

  const repair = buildFactExtractionPrompt([
    { id: 'turn-5', turn: 5, title: '修复', summary: 's', preview: '内容' },
  ], undefined, {
    stateOnly: true,
    repairMissing: ['lastError', 'sourceCardId'],
    repairDraft: { currentTask: '旧任务', pending: [], lastError: '', artifacts: [], sourceCardId: 'turn-4' },
  })
  assert.ok(repair.includes('状态卡修复程序'))
  assert.ok(repair.includes('lastError、sourceCardId'))
  assert.ok(repair.includes('旧任务'))
})

test('抽取：解析结构化对象（长期事实/临时观察/状态卡/移除）', () => {
  const text = JSON.stringify({
    facts: [{
      sourceCardId: 'turn-5',
      statement: '项目采用方案 A 的状态卡独立存储',
      kind: 'decision',
      scopePath: ['context-manager'],
      confidence: 'high',
    }],
    temp: [
      {
        sourceCardId: 'turn-5',
        statement: '调用 search 搜索 per_board 注释，结果空闲超时',
        kind: 'tool',
        scopePath: ['日程'],
        confidence: 'high',
      },
    ],
    state: {
      sourceCardId: 'turn-5',
      currentTask: '完成 12/15 点评并恢复日程改造',
      pending: ['把日程提示更新到 per_board'],
      lastError: 'search 空闲超时',
      artifacts: ['12/15 文件', 'per_board'],
    },
    remove: [{ id: 'tmp-old', reason: '已被取代' }],
  })
  const parsed = parseFactExtractionResponse(text, { now: 1000, sessionId: 'sess-a' })
  assert.equal(parsed.invalid.length, 0)
  assert.equal(parsed.facts.length, 2)
  const temp = parsed.facts.find(fact => fact.kind === 'tool')
  assert.ok(temp.id.startsWith('fact_'))
  assert.equal(temp.source.sessionId, 'sess-a')
  assert.deepEqual(parsed.removed, ['tmp-old'])
  assert.equal(parsed.stateCard.currentTask, '完成 12/15 点评并恢复日程改造')
  assert.deepEqual(parsed.stateCard.pending, ['把日程提示更新到 per_board'])
  assert.equal(parsed.stateCard.lastError, 'search 空闲超时')
})

test('抽取：只有含最新轮的批次产出状态卡；不被旧批次状态卡污染', async () => {
  const cards = [
    { id: 'turn-1', turn: 1, title: '旧轮', summary: '', preview: '旧轮内容' },
    { id: 'turn-2', turn: 2, title: '新轮', summary: '', preview: '新轮内容' },
  ]
  const prompts = []
  const llm = {
    stream(options) {
      const prompt = promptOf(options)
      prompts.push(prompt)
      const isLatest = prompt.includes('本批需要输出状态卡：state 必须')
      return streamJson({
        facts: [],
        temp: [],
        state: isLatest
          ? { sourceCardId: 'turn-2', currentTask: '新任务', pending: [], lastError: '', artifacts: [] }
          : { sourceCardId: 'turn-1', currentTask: '旧任务', pending: [], lastError: '', artifacts: [] },
        remove: [],
      })()
    },
  }
  const result = await extractFacts({ cards, llm, model: MODEL, sessionId: 's1', config: { batchSize: 1, retries: 0 } })
  assert.equal(prompts.length, 2)
  assert.equal(prompts.filter(prompt => prompt.includes('本批不需要输出状态卡')).length, 1)
  assert.equal(result.stateCard.currentTask, '新任务')
  assert.equal(result.stateCard.sourceCardId, 'turn-2')
})

test('信息库：当前状态独立页 + 临时条目标签 + 搜索命中', () => {
  const kg = {
    facts: {
      p1: { id: 'p1', kind: 'requirement', statement: '项目必须控制上下文', scopePath: [], confidence: 'high', status: 'active' },
      t1: { id: 't1', kind: 'tool', statement: 'search 查询 per_board 空闲超时', scopePath: [], confidence: 'high', status: 'active', temporary: true, ownerSessionId: 's1', lastSeenTurn: 2 },
    },
    current: {
      s1: {
        currentTask: '恢复日程改造',
        pending: ['更新日程提示到 per_board', '补充测试'],
        lastError: 'search 超时',
        artifacts: ['per_board.md'],
        sourceCardId: 'turn-2',
        source: 'ai',
        fallback: false,
        turn: 2,
        updatedAt: 2000,
        validation: { ok: true, missing: [] },
      },
    },
  }
  const pages = kbPagesOf(kg, { sessionId: 's1' })
  assert.equal(pages[0].id, CURRENT_PAGE_ID)
  assert.ok(pages[0].sections.active.some(entry => entry.text.includes('补充测试')))
  assert.ok(pages[0].sections.active.every(entry => entry.current === true))
  const hits = kbSearch(kg, 'per_board', { sessionId: 's1' })
  assert.ok(hits.some(hit => hit.id === 'current:pending'))
  assert.ok(hits.every(hit => hit.page === CURRENT_PAGE_ID || hit.page === ''))
  assert.ok(!Object.values(kg.facts).some(fact => fact.kind === 'state'))
})

test('契约与元数据：state 不计入 fact kind；temp 元数据可经 graph/kg-store 保留', () => {
  assert.equal(EXTRACT_PROMPT_VERSION, 'fact-v4')
  assert.ok(!FACT_KINDS.some(kind => kind.id === 'state'))
  const temp = normalizeFact({ id: 't1', statement: '工具结果', kind: 'tool', temporary: true, ownerSessionId: 's1', lastSeenTurn: 3 })
  assert.equal(temp.temporary, true)
  assert.equal(temp.ownerSessionId, 's1')
  assert.equal(temp.lastSeenTurn, 3)
  const stored = normalizeKgFact({ id: 't1', statement: '工具结果', kind: 'tool', temporary: true, ownerSessionId: 's1', lastSeenTurn: 3 })
  assert.equal(stored.ownerSessionId, 's1')
  assert.equal(stored.lastSeenTurn, 3)
})
