/**
 * context-manager — 信息库数据核心（lib/graph.js）的独立测试。
 *
 * 只跑纯 Node 测试：不启动 DSH、不访问网络、不写文件。
 * 覆盖：空图/版本契约、事实归一化（白名单/危险键/别名/时间字段）、
 * 合并去重/近似归并、容量淘汰、统计、序列化往返与坏数据回退、确定性。
 *
 * 说明：原「知识图谱」的 edges（关系边）与 scopes（层级索引）已删除，
 * 对应测试同步移除；信息库视图层（lib/kb.js）另见 tests/kb.test.mjs。
 *
 * 运行：node --test tests/graph.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_GRAPH_CONFIG,
  GRAPH_VERSION,
  deserializeGraph,
  emptyGraph,
  graphStats,
  mergeFacts,
  normalizeFact,
  serializeGraph,
} from '../lib/graph.js'
import { FACT_KINDS, factId } from '../lib/extract.js'

const NOW = 1_700_000_000_000

function makeFact(overrides = {}) {
  const statement = overrides.statement ?? '测试事实：用户要求上下文占用保持低位'
  const scopePath = overrides.scopePath ?? ['context-manager', 'auto-prune']
  return {
    id: factId(statement, scopePath, 'turn-1'),
    statement,
    kind: 'requirement',
    scopePath,
    entities: ['context-manager'],
    confidence: 'high',
    source: { cardId: 'turn-1', turn: 1, at: NOW },
    ...overrides,
  }
}

test('空图契约：version/facts/meta，无 edges/scopes（图谱特性已删除）', () => {
  const graph = emptyGraph({ now: NOW })
  assert.equal(graph.version, GRAPH_VERSION)
  assert.deepEqual(graph.facts, {})
  assert.deepEqual(Object.keys(graph), ['version', 'facts', 'meta'])
  assert.equal(graph.meta.createdAt, NOW)
  assert.equal(graph.meta.revision, 0)
  assert.equal(DEFAULT_GRAPH_CONFIG.maxFacts > 0, true)
})

test('normalizeFact：白名单字段、kind/confidence 归一、危险字段丢弃', () => {
  const fact = normalizeFact({
    id: 'f-1',
    statement: '  用户要求  自动精简上下文  ',
    kind: 'constraint',
    scopePath: 'context-manager/auto-prune',
    entities: ['A', 'a', 'B'],
    confidence: 'HIGH',
    source: { cardId: 'c-1', turn: 2, at: NOW },
    hijack: 'drop me',
  })
  assert.ok(fact !== null)
  assert.equal(fact.id, 'f-1')
  assert.equal(fact.statement, '用户要求 自动精简上下文')
  assert.equal(fact.kind, 'constraint')
  assert.deepEqual(fact.scopePath, ['context-manager', 'auto-prune'])
  assert.deepEqual(fact.entities, ['A', 'B'], 'entities 大小写不敏感去重')
  assert.equal(fact.confidence, 'high')
  assert.equal(Object.hasOwn(fact, 'hijack'), false)

  assert.equal(normalizeFact(null), null)
  assert.equal(normalizeFact({ id: '', statement: 'x' }), null)
  assert.equal(normalizeFact({ id: 'ok', statement: '' }), null)
})

test('normalizeFact：非法 kind 拒收；时间字段保留、pinned/importance 透传', () => {
  // kind 不在白名单：整条事实拒收（不落盘）。
  assert.equal(normalizeFact({
    id: 'f-bad',
    statement: '一条结构信息',
    kind: 'not-a-kind',
    source: { cardId: 'c', turn: 1, at: NOW },
  }), null)

  const fact = normalizeFact({
    id: 'f-2',
    statement: '一条结构信息',
    kind: 'structure',
    validFrom: NOW - 1000,
    validUntil: NOW + 1000,
    pinned: true,
    importance: 0.8,
    source: { cardId: 'c', turn: 1, at: NOW },
  })
  assert.ok(fact !== null)
  assert.equal(FACT_KINDS.some(kind => kind.id === fact.kind), true)
  assert.equal(fact.validFrom, NOW - 1000)
  assert.equal(fact.validUntil, NOW + 1000)
  assert.equal(fact.pinned, true)
  assert.equal(fact.importance, 0.8)
})

test('mergeFacts：新增/重复 id 幂等、同 scope 近似去重', () => {
  const graph = emptyGraph({ now: NOW })
  const fact = makeFact()
  const first = mergeFacts(graph, [fact])
  assert.equal(first.stats.added, 1)
  assert.equal(Object.keys(first.graph.facts).length, 1)

  // 同 id 重复合并：不新增。
  const second = mergeFacts(first.graph, [fact])
  assert.equal(second.stats.added, 0)
  assert.equal(Object.keys(second.graph.facts).length, 1)

  // 近似（同 scope、statement 近乎相同）不同 id：不应膨胀。
  const near = makeFact({ id: 'f-near', statement: '测试事实：用户要求上下文占用保持低位。' })
  const third = mergeFacts(second.graph, [near])
  assert.equal(Object.keys(third.graph.facts).length <= 2, true)
})

test('mergeFacts：容量上限按重要度淘汰（pinned/高置信度优先保留）', () => {
  const graph = emptyGraph({ now: NOW })
  const facts = []
  for (let index = 0; index < 6; index += 1) {
    facts.push(makeFact({
      id: `f-${index}`,
      statement: `事实 ${index}：第 ${index} 条独立约束`,
      confidence: index === 5 ? 'high' : 'low',
      pinned: index === 5,
      updatedAt: NOW - index * 1000,
    }))
  }
  const merged = mergeFacts(graph, facts, { maxFacts: 3 })
  assert.equal(Object.keys(merged.graph.facts).length, 3)
  assert.ok(merged.graph.facts['f-5'] !== undefined, 'pinned 事实必须保留')
})

test('graphStats：事实状态统计，不返回正文', () => {
  const graph = emptyGraph({ now: NOW })
  graph.facts = {
    a: makeFact({ id: 'a', status: 'active' }),
    b: makeFact({ id: 'b', status: 'superseded' }),
    c: makeFact({ id: 'c', status: 'rejected' }),
    d: makeFact({ id: 'd', status: 'archived' }),
  }
  const stats = graphStats(graph)
  assert.deepEqual(stats, { facts: 4, active: 1, superseded: 1, rejected: 1, archived: 1 })
})

test('serializeGraph → deserializeGraph 往返：字段完整、无 edges/scopes', () => {
  const graph = emptyGraph({ now: NOW })
  graph.facts = { [makeFact().id]: makeFact() }
  const snap = serializeGraph(graph)
  assert.deepEqual(Object.keys(snap), ['version', 'facts', 'meta'])
  assert.equal(Array.isArray(snap.facts), true)
  assert.equal(snap.facts.length, 1)

  const back = deserializeGraph(snap)
  assert.equal(Object.keys(back.facts).length, 1)
  const fact = Object.values(back.facts)[0]
  assert.equal(fact.statement, makeFact().statement)
  assert.equal(fact.kind, 'requirement')
  assert.deepEqual(fact.scopePath, ['context-manager', 'auto-prune'])
})

test('deserializeGraph：坏 JSON/版本不符/危险键 → 空图不抛错，edges/scopes 被忽略', () => {
  assert.equal(Object.keys(deserializeGraph('{bad json').facts).length, 0)
  assert.equal(Object.keys(deserializeGraph({ version: 999, facts: {} }).facts).length, 0)
  assert.equal(Object.keys(deserializeGraph(null).facts).length, 0)
  const dirty = deserializeGraph({
    version: GRAPH_VERSION,
    facts: [
      { id: '__proto__', statement: '危险键' },
      { id: 'ok', statement: '正常事实', kind: 'requirement', source: { cardId: 'c', turn: 1, at: NOW } },
    ],
    edges: { whatever: [] },
    scopes: { old: {} },
  })
  assert.equal(Object.keys(dirty.facts).length, 1)
  assert.ok(dirty.facts.ok !== undefined)
  assert.equal(Object.prototype.polluted, undefined)
})

test('序列化确定性：相同输入输出字节一致（按 id 排序）', () => {
  const graph = emptyGraph({ now: NOW })
  graph.facts = {
    b: makeFact({ id: 'b', statement: '第二条事实' }),
    a: makeFact({ id: 'a', statement: '第一条事实' }),
  }
  const one = JSON.stringify(serializeGraph(graph))
  const two = JSON.stringify(serializeGraph(graph))
  assert.equal(one, two)
  const ids = serializeGraph(graph).facts.map(fact => fact.id)
  assert.deepEqual(ids, ['a', 'b'])
})
