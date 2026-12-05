/**
 * context-manager — 分组纯函数测试（lib/groups.js）。
 *
 * 运行：node --test tests/groups.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const groups = await import('../lib/groups.js')

/** 造一个步骤单元。 */
function unit(index, overrides = {}) {
  return {
    id: `u-${index}`,
    lineage: `u-${index}`,
    kind: 'assistant',
    role: 'assistant',
    turn: 1,
    tokens: 1000,
    startSeq: index,
    endSeq: index,
    seqs: [index],
    chars: 100,
    time: 1,
    toolNames: ['read'],
    hasImage: false,
    hasFile: false,
    preview: `preview ${index}`,
    isFinalAnswer: false,
    ...overrides,
  }
}

test('空输入与单单元', () => {
  assert.deepEqual(groups.groupUnits([]), [])
  const single = groups.groupUnits([unit(1)])
  assert.equal(single.length, 1)
  assert.equal(single[0].units.length, 1)
})

test('每轮最多 maxGroupsPerTurn 张，默认 6', () => {
  const units = [unit(1, { kind: 'user', role: 'user', toolNames: [] })]
  for (let index = 2; index <= 60; index += 1) units.push(unit(index))
  const result = groups.groupUnits(units, groups.DEFAULT_GROUP_CONFIG)
  assert.ok(result.length <= 6, `实际 ${result.length}`)
  assert.equal(result[0].units[0].kind, 'user', '开头用户请求应单独成第一组')
})

test('leading user 单元合并、final answer 独立', () => {
  const units = [
    unit(1, { kind: 'user', role: 'user', toolNames: [] }),
    unit(2, { kind: 'user', role: 'user', toolNames: [] }),
    unit(3),
    unit(4),
    unit(5, { isFinalAnswer: true, toolNames: [], preview: 'done' }),
  ]
  const result = groups.groupUnits(units)
  assert.equal(result[0].units.length, 2, '轮次开头连续 user 合并')
  assert.equal(result[result.length - 1].units.at(-1).isFinalAnswer, true)
})

test('小碎段合并：< minGroupTokens 的中间段并入相邻段', () => {
  const units = [
    unit(1, { kind: 'user', role: 'user', toolNames: [] }),
    unit(2, { tokens: 5000 }),
    unit(3, { tokens: 10 }),
    unit(4, { tokens: 5000 }),
    unit(5, { isFinalAnswer: true, toolNames: [], tokens: 800 }),
  ]
  const result = groups.groupUnits(units, { ...groups.DEFAULT_GROUP_CONFIG, groupTokenBudget: 1000 })
  for (const group of result.slice(1, -1)) {
    assert.ok(groups.groupStats(group).tokens >= 10, '中间段不应为空')
  }
  // 不应产生“只有 1 个极小单元”的独立中间段
  const middle = result.slice(1, -1)
  for (const group of middle) {
    if (group.units.length === 1) assert.ok(group.units[0].tokens >= 10)
  }
})

test('groupStats / groupIdOf / groupAnchors / groupHash', () => {
  const group = { turn: 3, units: [unit(1), unit(2, { tokens: 500 })] }
  const stats = groups.groupStats(group)
  assert.equal(stats.tokens, 1500)
  assert.equal(stats.unitCount, 2)
  assert.equal(stats.startSeq, 1)
  assert.equal(stats.endSeq, 2)
  assert.deepEqual(stats.toolNames, ['read'])
  assert.ok(stats.preview.includes('preview 1'))
  assert.equal(groups.groupIdOf(group), 'g-u-1')
  assert.deepEqual(groups.groupAnchors(group), ['u-1', 'u-2'])
  assert.equal(groups.groupHash(group), groups.groupHash({ turn: 3, units: [unit(1), unit(2, { tokens: 500 })] }))
  assert.notEqual(groups.groupHash(group), groups.groupHash({ turn: 3, units: [unit(1)] }))
})

test('isGroupPinned：每个单元血统都在 pin 集合才算固定', () => {
  const group = { turn: 1, units: [unit(1), unit(2)] }
  assert.equal(groups.isGroupPinned(group, new Set(['u-1'])), false)
  assert.equal(groups.isGroupPinned(group, new Set(['u-1', 'u-2'])), true)
  assert.equal(groups.isGroupPinned(group, new Set()), false)
})

test('resolveGroupConfig：非法值回落默认、合法值生效', () => {
  const config = groups.resolveGroupConfig({ maxGroupsPerTurn: 3, groupTokenBudget: 0, minGroupTokens: 100 })
  assert.equal(config.maxGroupsPerTurn, 3)
  assert.equal(config.groupTokenBudget, groups.DEFAULT_GROUP_CONFIG.groupTokenBudget)
  assert.equal(config.minGroupTokens, 100)
})

test('确定性：同样输入两次分组边界一致', () => {
  const build = () => {
    const units = [unit(1, { kind: 'user', role: 'user', toolNames: [] })]
    for (let index = 2; index <= 40; index += 1) units.push(unit(index, { tokens: 700 + (index % 5) * 100 }))
    return groups.groupUnits(units).map(group => group.units.map(item => item.id))
  }
  assert.deepEqual(build(), build())
})

test('scanPreview：默认 700 字符预算下也必须保留“中间还有 N 段”和末段采样', () => {
  const units = []
  for (let index = 0; index < 12; index += 1) {
    units.push({
      id: `a-${index}`, lineage: `a-${index}`, kind: 'assistant', role: 'assistant', turn: 1,
      tokens: 1000, startSeq: index, endSeq: index, seqs: [index], chars: 100, time: 1,
      toolNames: [], hasImage: false, hasFile: false,
      preview: `UNIT-${index} 这是一段很长的内容 `.repeat(6), isFinalAnswer: false,
    })
  }
  const preview = groups.scanPreviewOfGroup({ turn: 1, units }, 700)
  assert.ok(preview.length <= 700)
  assert.ok(preview.includes('UNIT-0'), '包含首段')
  assert.ok(preview.includes('中间还有 2 段'), '保留中间省略提示')
  assert.ok(preview.includes('[last:'), '保留末段采样')
})
