/**
 * context-manager — 结构化信息库工具（lib/kb-tools.js）独立测试。
 * 运行：node --test tests/kb-tools.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createKbTools } from '../lib/kb-tools.js'

function fakeKb() {
  return {
    index: async () => ({
      ok: true,
      pages: [{ id: 'a/b', title: 'b', entries: 2, sections: { decisions: 2 }, updatedAt: 1_700_000_000_000 }],
      totals: { pages: 1, entries: 2 },
    }),
    digest: async () => ({
      ok: true, id: 'a/b', title: 'b', updatedAt: 1_700_000_000_000,
      sections: [{ id: 'decisions', label: '关键决策', entries: [{ id: 'f1', text: '采用分组卡方案', status: 'active' }] }],
    }),
    read: async () => ({
      ok: true, id: 'a/b', title: 'b', entries: 1, updatedAt: 1_700_000_000_000,
      sections: [{ id: 'decisions', label: '关键决策', entries: [{ id: 'f1', text: '采用分组卡方案', status: 'active', confidence: 'high', turn: 3, cardId: 'c1', validFrom: null }] }],
      related: [{ id: 'a/c', title: 'c', entries: 1 }],
    }),
    search: async () => ({
      ok: true,
      hits: [{ id: 'f1', text: '采用分组卡方案', pageTitle: 'b', section: 'decisions', status: 'active' }],
    }),
    evidence: async () => ({ ok: true, items: [{ id: 'f1', statement: '采用分组卡方案', turn: 3, excerpt: '原文证据摘录：采用分组卡方案。' }] }),
  }
}

const exec = { agent: { session: { id: 'session-1' } } }

test('注册 5 个信息库工具', () => {
  const tools = createKbTools(fakeKb())
  assert.deepEqual(tools.map(tool => tool.name),
    ['knowledge_index', 'knowledge_digest', 'knowledge_read', 'knowledge_search', 'knowledge_evidence'])
  for (const tool of tools) {
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.execute, 'function')
    assert.ok(tool.description.length > 0)
  }
})

test('knowledge_index 输出目录与导航提示', async () => {
  const tools = createKbTools(fakeKb())
  const index = tools.find(tool => tool.name === 'knowledge_index')
  const out = await index.execute({}, exec)
  assert.ok(out.includes('项目信息库'))
  assert.ok(out.includes('a/b'))
  assert.ok(out.includes('knowledge_digest'))
})

test('knowledge_digest 输出分节与条目', async () => {
  const tools = createKbTools(fakeKb())
  const digest = tools.find(tool => tool.name === 'knowledge_digest')
  const out = await digest.execute({ scope: 'a/b' }, exec)
  assert.ok(out.includes('关键决策'))
  assert.ok(out.includes('采用分组卡方案'))
})

test('knowledge_read 输出整页与相关页', async () => {
  const tools = createKbTools(fakeKb())
  const read = tools.find(tool => tool.name === 'knowledge_read')
  const out = await read.execute({ id: 'a/b' }, exec)
  assert.ok(out.includes('采用分组卡方案'))
  assert.ok(out.includes('相关页面'))
  assert.ok(out.includes('a/c'))
})

test('knowledge_search 输出命中与归属', async () => {
  const tools = createKbTools(fakeKb())
  const search = tools.find(tool => tool.name === 'knowledge_search')
  const out = await search.execute({ query: '分组卡' }, exec)
  assert.ok(out.includes('采用分组卡方案'))
  assert.ok(out.includes('b / 关键决策'))
  const empty = await search.execute({ query: '' }, exec)
  assert.ok(empty.includes('不能为空'))
})

test('knowledge_evidence 输出证据', async () => {
  const tools = createKbTools(fakeKb())
  const evidence = tools.find(tool => tool.name === 'knowledge_evidence')
  const out = await evidence.execute({ ids: ['f1'] }, exec)
  assert.ok(out.includes('原文证据摘录'))
  const empty = await evidence.execute({ ids: [] }, exec)
  assert.ok(empty.includes('至少一个'))
})

test('无会话时给出明确提示', async () => {
  const tools = createKbTools(fakeKb())
  const index = tools.find(tool => tool.name === 'knowledge_index')
  const out = await index.execute({}, {})
  assert.ok(out.includes('没有活动会话'))
})

test('knowledge_index 防抖：30 秒内重复调用返回缓存并提示不要重复', async () => {
  let indexCalls = 0
  const kb = fakeKb()
  kb.index = async () => {
    indexCalls += 1
    return { ok: true, pages: [{ id: 'a/b', title: 'b', entries: 1, sections: { decisions: 1 }, updatedAt: 1_700_000_000_000 }], totals: { pages: 1, entries: 1 } }
  }
  const tools = createKbTools(kb)
  const index = tools.find(tool => tool.name === 'knowledge_index')
  const first = await index.execute({}, exec)
  const second = await index.execute({}, exec)
  assert.equal(indexCalls, 1, '窗口内第二次应命中缓存，不再调用后端')
  assert.ok(second.includes('不要重复调用'), '应提示复用上次结果')
  assert.ok(second.includes('刚查过'), '应说明刚查过')
  assert.ok(second.startsWith(first.split('\n')[0]), '缓存内容应包含目录内容')
  // 不同会话不共享缓存
  const otherExec = { agent: { session: { id: 'session-2' } } }
  const third = await index.execute({}, otherExec)
  assert.equal(indexCalls, 2, '不同会话应重新查询')
  assert.ok(!third.includes('刚查过'))
})
