/**
 * context-manager — 结构化信息库核心（lib/kb.js）独立测试。
 * 设计蓝本：docs/structured-kb-notes.md。
 * 运行：node --test tests/kb.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { kbPagesOf, kbIndexOf, kbDigestOf, kbReadPage, kbSearch, KB_SECTIONS } from '../lib/kb.js'

function fact(id, statement, kind, scopePath, opts = {}) {
  return {
    id,
    statement,
    kind,
    scopePath,
    confidence: opts.confidence ?? 'high',
    status: opts.status ?? 'active',
    validFrom: opts.validFrom ?? null,
    source: { turn: opts.turn ?? 1, cardId: `card-${id}` },
    updatedAt: opts.updatedAt ?? 1000,
  }
}

const kg = {
  facts: {
    f1: fact('f1', '采用分组卡方案', 'decision', ['context-manager', 'host'], { updatedAt: 2000 }),
    f2: fact('f2', '历史记录不能丢', 'constraint', ['context-manager', 'host'], { updatedAt: 3000 }),
    f3: fact('f3', 'scan 缓存按 hash 命中', 'structure', ['context-manager', 'host', 'scan'], { updatedAt: 1500 }),
    f4: fact('f4', '自动精简目标 40%', 'active', ['context-manager'], { updatedAt: 4000 }),
    f5: fact('f5', '已归档的旧结论', 'result', ['other'], { status: 'archived', updatedAt: 500 }),
    f6: fact('f6', '被取代的旧方案', 'decision', ['context-manager', 'host'], { status: 'superseded', updatedAt: 100 }),
  },
  edges: [],
  scopes: {},
  turns: {},
}

test('kbPagesOf：按 scope 分组、kind 归分节、最新在前、archived 默认排除', () => {
  const pages = kbPagesOf(kg)
  const host = pages.find(page => page.id === 'context-manager/host')
  assert.ok(host, '应有 host 页面')
  assert.equal(host.title, 'host')
  assert.deepEqual(host.sections.decisions.map(e => e.id), ['f1', 'f6'], 'f6 是 superseded 但仍在（仅 archived 排除），按 updatedAt 降序')
  assert.deepEqual(host.sections.constraints.map(e => e.id), ['f2'])
  assert.equal(host.sections.decisions[0].updatedAt, 2000)
  const other = pages.find(page => page.id === 'other')
  assert.equal(other, undefined, 'archived 条目默认不成页')
})

test('kbIndexOf：目录计数与分节统计', () => {
  const index = kbIndexOf(kg)
  assert.equal(index.totals.entries, 5, 'f1/f2/f3/f4/f6 共 5 条（f5 archived 排除）')
  const host = index.pages.find(page => page.id === 'context-manager/host')
  assert.equal(host.entries, 3)
  assert.equal(host.sections.decisions, 2)
  assert.equal(host.sections.constraints, 1)
})

test('kbDigestOf：分节视图只含非空分节，scope 字符串可寻址，未知返回 null', () => {
  const digest = kbDigestOf(kg, 'context-manager/host')
  assert.ok(digest)
  const ids = digest.sections.map(section => section.id)
  assert.ok(ids.includes('decisions'))
  assert.ok(ids.includes('constraints'))
  assert.ok(!ids.includes('interfaces'), '空分节不出现')
  assert.equal(kbDigestOf(kg, 'no/such/page'), null)
})

test('kbReadPage：完整页含元数据与相关页（兄弟页）', () => {
  const page = kbReadPage(kg, 'context-manager/host')
  assert.ok(page)
  assert.equal(page.entries, 3)
  const decision = page.sections.find(section => section.id === 'decisions')
  assert.equal(decision.entries[0].turn, 1)
  assert.ok(decision.entries[0].cardId)
  const relatedIds = page.related.map(item => item.id)
  assert.ok(relatedIds.includes('context-manager/host/scan'), '兄弟页 scan 应列出')
})

test('kbSearch：空格分词 AND、返回页面/分节归属、archived 不命中、limit 生效', () => {
  const hits = kbSearch(kg, '分组卡')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].id, 'f1')
  assert.equal(hits[0].pageTitle, 'host')
  assert.equal(hits[0].section, 'decisions')
  assert.equal(kbSearch(kg, '分组卡 方案').length, 1, '空格分词 AND')
  assert.equal(kbSearch(kg, '归档').length, 0, 'archived 不命中')
  assert.equal(kbSearch(kg, 'context-manager', { limit: 2 }).length <= 2, true)
  assert.equal(kbSearch(kg, '').length, 0)
})

test('KB_SECTIONS：8 个固定分节，含 active 当前状态', () => {
  assert.equal(KB_SECTIONS.length, 8)
  assert.equal(KB_SECTIONS[KB_SECTIONS.length - 1].id, 'active')
})
