/**
 * context-manager — 事实抽取模块（lib/extract.js）的独立测试。
 *
 * 只跑纯 Node 测试：不启动 DSH、不访问网络、不写文件。
 * 覆盖：契约常量、稳定 fact id、prompt 规则与预览截断、响应解析容错/归一化、
 * 批量抽取（正常/无事实/坏 JSON 降级/重试/超时/abort/幂等/并发/sessionId）。
 *
 * 运行：node --test tests/extract.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CONFIDENCES,
  DEFAULT_EXTRACT_CONFIG,
  EXTRACT_PROMPT_VERSION,
  FACT_KINDS,
  FACT_STATUSES,
  buildFactExtractionPrompt,
  extractFacts,
  factId,
  parseFactExtractionResponse,
} from '../lib/extract.js'

/* -------------------------------------------------------------------------- */
/* 测试小工具                                                                  */
/* -------------------------------------------------------------------------- */

/** 测试用模型目标。 */
const MODEL = { provider: 'deepseek', model: 'deepseek-chat' }

/** 合法事实种类。 */
const FACT_KIND_IDS = FACT_KINDS.map(kind => kind.id)

/**
 * 给被测 promise 套一个墙钟上限，避免实现有 bug 时测试挂死。
 * @template T
 * @param {Promise<T>} promise - 被测 promise。
 * @param {number} [ms] - 超时毫秒数。
 * @returns {Promise<T>} 原结果。
 */
function within(promise, ms = 5000) {
  let timer
  const guard = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`测试超时（${ms}ms）：被测逻辑没有在预期时间内返回`)), ms)
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

/**
 * 造一张阶段卡。
 * @param {string} id - 卡片 id。
 * @param {Record<string, unknown>} [overrides] - 覆盖字段。
 * @returns {Record<string, unknown>} 卡片。
 */
function makeCard(id, overrides = {}) {
  return {
    id,
    kind: 'group',
    role: 'mixed',
    turn: 1,
    title: `阶段 ${id}`,
    summary: `阶段 ${id} 的简介`,
    preview: `阶段 ${id}：用户要求实现一个持久化的上下文管理插件。`,
    ...overrides,
  }
}

/**
 * 从假 llm 收到的 options 里取 prompt 文本。
 * @param {Record<string, any>} options - llm.stream 参数。
 * @returns {string} prompt。
 */
function promptOf(options) {
  return options.messages[0].content[0].text
}

/**
 * 从 prompt 里解析出本批卡片 id。
 * @param {Record<string, any>} options - llm.stream 参数。
 * @returns {string[]} id 列表。
 */
function promptIds(options) {
  return [...promptOf(options).matchAll(/^id: (.+)$/gmu)].map(match => match[1].trim())
}

/**
 * 造一个假 llm：记录 options，并按 handler 返回流。
 * @param {(options: Record<string, any>, callIndex: number) => AsyncIterable<unknown>} handler - 流工厂。
 * @returns {{ calls: Record<string, any>[], stream: (options: Record<string, any>) => AsyncIterable<unknown> }} 假 llm。
 */
function createFakeLlm(handler) {
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push(options)
      return handler(options, calls.length - 1)
    },
  }
}

/**
 * 造一个返回固定 JSON 文本 + finish 的流。
 * @param {unknown} payload - 要 JSON.stringify 的内容。
 * @param {{ finish?: unknown, prefix?: string }} [options] - finish 原因与文本前缀。
 * @returns {(options: Record<string, any>) => AsyncIterable<unknown>} 流工厂。
 */
function streamJson(payload, options = {}) {
  const finish = options.finish === undefined ? { kind: 'stop' } : options.finish
  const prefix = options.prefix === undefined ? '' : options.prefix
  return async function* stream() {
    yield { type: 'text-delta', index: 0, text: `${prefix}${JSON.stringify(payload)}` }
    if (finish !== null) yield { type: 'finish', reason: finish }
  }
}

/**
 * 生成一批「AI 正常抽取」的事实（每条对应一张卡）。
 * @param {string[]} cardIds - 来源卡片 id。
 * @param {Record<string, unknown>} [overrides] - 覆盖字段。
 * @returns {object[]} 模型输出数组。
 */
function factPayload(cardIds, overrides = {}) {
  return cardIds.map((cardId, index) => ({
    sourceCardId: cardId,
    statement: `项目采用分组卡方案以控制上下文占用（${index + 1}）`,
    kind: 'decision',
    scopePath: ['context-manager', 'host'],
    entities: ['groups.js', 'actions.js'],
    confidence: 'high',
    ...overrides,
  }))
}

/**
 * 造一个「按 prompt 内 id 动态回包」的流。
 * @returns {(options: Record<string, any>) => AsyncIterable<unknown>} 流工厂。
 */
function echoFactsStream() {
  return async function* stream(options) {
    const ids = promptIds(options)
    yield { type: 'text-delta', index: 0, text: JSON.stringify(factPayload(ids)) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/* -------------------------------------------------------------------------- */
/* 契约常量                                                                    */
/* -------------------------------------------------------------------------- */

test('契约：FACT_KINDS / CONFIDENCES / 默认配置 / prompt 版本', () => {
  assert.deepEqual(FACT_KINDS, [
    { id: 'requirement', label: '需求与目标' },
    { id: 'constraint', label: '约束与规则' },
    { id: 'structure', label: '项目结构' },
    { id: 'decision', label: '关键决策' },
    { id: 'result', label: '交付结果' },
    { id: 'interface', label: '接口契约' },
    { id: 'convention', label: '约定与规范' },
    { id: 'active', label: '当前状态' },
    { id: 'pending', label: '待办' },
    { id: 'error', label: '错误/阻塞' },
    { id: 'tool', label: '工具结果' },
  ])
  assert.deepEqual(CONFIDENCES, [
    { id: 'high', label: '高' },
    { id: 'medium', label: '中' },
    { id: 'low', label: '低' },
  ])
  assert.deepEqual(FACT_STATUSES, ['active', 'superseded', 'archived'])
  assert.deepEqual(DEFAULT_EXTRACT_CONFIG, {
    batchSize: 20,
    maxTokens: 2000,
    previewChars: 900,
    temperature: 0.1,
    timeoutMs: 90_000,
    maxConcurrentBatches: 1,
    maxCardsPerPass: 200,
    retries: 2,
    retryDelayMs: 1500,
  })
  assert.equal(EXTRACT_PROMPT_VERSION, 'fact-v4')
})

/* -------------------------------------------------------------------------- */
/* factId                                                                      */
/* -------------------------------------------------------------------------- */

test('factId：稳定、幂等，statement / scopePath / sourceCardId 变化会变 id', () => {
  const first = factId('项目采用分组卡方案', ['context-manager', 'host'], 'card_1')
  assert.match(first, /^fact_[0-9a-f]{16}$/)
  assert.equal(factId('项目采用分组卡方案', ['context-manager', 'host'], 'card_1'), first)
  assert.equal(factId(' 项目采用分组卡方案 ', 'context-manager/host', 'card_1'), first, '空白/路径分隔符写法应归一化')
  assert.notEqual(factId('项目采用步骤卡方案', ['context-manager', 'host'], 'card_1'), first)
  assert.notEqual(factId('项目采用分组卡方案', ['context-manager', 'client'], 'card_1'), first)
  assert.notEqual(factId('项目采用分组卡方案', ['context-manager', 'host'], 'card_2'), first)
  assert.match(factId(null, null, null), /^fact_[0-9a-f]{16}$/)
})

/* -------------------------------------------------------------------------- */
/* buildFactExtractionPrompt                                                   */
/* -------------------------------------------------------------------------- */

test('buildFactExtractionPrompt：包含全部卡片信息与抽取规则', () => {
  const cards = [
    makeCard('c1', { turn: 2, title: '需求确认', summary: '用户要求做知识图谱', preview: '用户说：我们要做项目级知识图谱长期记忆。' }),
    makeCard('c2', { turn: 3, title: '结构设计', summary: '三段式 host/client/extract', preview: '项目分为 host、client、extract 三个模块。' }),
  ]
  const prompt = buildFactExtractionPrompt(cards)
  assert.equal(typeof prompt, 'string')
  for (const id of ['c1', 'c2']) {
    assert.ok(prompt.includes(`id: ${id}`), `prompt 应包含卡片 id ${id}`)
  }
  assert.ok(prompt.includes('turn: 2'))
  assert.ok(prompt.includes('标题: 需求确认'))
  assert.ok(prompt.includes('简介: 用户要求做知识图谱'))
  assert.ok(prompt.includes('内容预览:'))
  assert.ok(prompt.includes('用户说：我们要做项目级知识图谱长期记忆。'))
  // 7 种 kind 定义。
  for (const kind of FACT_KIND_IDS) assert.ok(prompt.includes(`"${kind}"`), `prompt 应包含 kind ${kind}`)
  // 核心规则约束。
  assert.ok(prompt.includes('项目级长期事实'))
  assert.ok(prompt.includes('不要') && prompt.includes('实现过程流水账'))
  assert.ok(prompt.includes('工具/命令输出'))
  assert.ok(prompt.includes('自包含'))
  assert.ok(prompt.includes('≤80'))
  assert.ok(prompt.includes('主语 + 结论'))
  assert.ok(prompt.includes('该功能'))
  assert.ok(prompt.includes('只从卡片原文抽取'))
  assert.ok(prompt.includes('不补充、不猜测'))
  assert.ok(prompt.includes('scopePath'))
  assert.ok(prompt.includes('entities'))
  assert.ok(prompt.includes('confidence'))
  assert.ok(prompt.includes('sourceCardId'))
  assert.ok(prompt.includes('请现在输出 JSON 对象'))
  assert.ok(prompt.includes('只输出一个严格的 JSON 对象'))
  assert.ok(prompt.includes('"high"'))
  assert.ok(prompt.includes('"medium"'))
  assert.ok(prompt.includes('"low"'))
})

test('buildFactExtractionPrompt：previewChars 控制预览长度并标注截断', () => {
  const card = makeCard('long', { preview: '乙'.repeat(600) })
  const prompt = buildFactExtractionPrompt([card], { previewChars: 50 })
  assert.ok(prompt.includes('…（已截断）'))
  assert.ok(!prompt.includes('乙'.repeat(200)))
  // 空卡片数组也能构造出合法 prompt。
  const emptyPrompt = buildFactExtractionPrompt([])
  assert.ok(emptyPrompt.includes('卡片共 0 张'))
})

/* -------------------------------------------------------------------------- */
/* parseFactExtractionResponse                                                 */
/* -------------------------------------------------------------------------- */

test('parseFactExtractionResponse：裸 JSON 数组与字段归一化', () => {
  const text = JSON.stringify([
    {
      sourceCardId: 'c1',
      statement: '  项目采用分组卡方案，控制上下文占用。 ',
      kind: 'decision',
      scopePath: ['context-manager', 'host'],
      entities: ['groups.js', 'actions.js'],
      confidence: 'high',
    },
  ])
  const parsed = parseFactExtractionResponse(text)
  assert.equal(parsed.invalid.length, 0)
  assert.equal(parsed.facts.length, 1)
  const fact = parsed.facts[0]
  assert.match(fact.id, /^fact_[0-9a-f]{16}$/)
  assert.equal(fact.statement, '项目采用分组卡方案，控制上下文占用。')
  assert.equal(fact.kind, 'decision')
  assert.deepEqual(fact.scopePath, ['context-manager', 'host'])
  assert.deepEqual(fact.entities, ['groups.js', 'actions.js'])
  assert.equal(fact.confidence, 'high')
  assert.deepEqual({ cardId: fact.source.cardId, turn: fact.source.turn }, { cardId: 'c1', turn: null })
  assert.equal(typeof fact.source.at, 'number')
  assert.equal(fact.status, 'active')
})

test('parseFactExtractionResponse：围栏 / 前后解释 / 对象包装 / 单对象 / 尾逗号', () => {
  const payload = JSON.stringify([{ sourceCardId: 'c1', statement: '历史数据不丢失且可恢复', kind: 'constraint' }])
  assert.equal(parseFactExtractionResponse(`结果如下：\n\`\`\`json\n${payload}\n\`\`\`\n以上。`).facts.length, 1)
  assert.equal(parseFactExtractionResponse(`\`\`\`\n${payload}\n\`\`\``).facts.length, 1)
  assert.equal(parseFactExtractionResponse(`${payload} 请查收`).facts.length, 1)
  assert.equal(parseFactExtractionResponse(JSON.stringify({ facts: JSON.parse(payload) })).facts.length, 1)
  assert.equal(parseFactExtractionResponse(JSON.stringify({ results: JSON.parse(payload) })).facts.length, 1)
  assert.equal(parseFactExtractionResponse(JSON.stringify({ sourceCardId: 'c1', statement: '单条事实', kind: 'result' })).facts.length, 1)
  const trailing = '[{"sourceCardId":"c1","statement":"历史数据不丢失","kind":"constraint",},]'
  assert.equal(parseFactExtractionResponse(trailing).facts.length, 1)
})

test('parseFactExtractionResponse：截断输出时抢救已完整生成的事实对象', () => {
  const text = '[{"sourceCardId":"c1","statement":"第一条完整事实","kind":"result"},{"sourceCardId":"c2","statement":"第二条被截断'
  const parsed = parseFactExtractionResponse(text)
  assert.equal(parsed.facts.length, 1)
  assert.equal(parsed.facts[0].statement, '第一条完整事实')
})

test('parseFactExtractionResponse：非法 kind / 缺 statement / 缺 source 进 invalid 且不抛错', () => {
  const text = JSON.stringify([
    { sourceCardId: 'c1', statement: '合法事实', kind: 'structure' },
    { sourceCardId: 'c2', statement: '非法种类', kind: '不存在的种类' },
    { sourceCardId: 'c3', kind: 'decision' },
    { statement: '缺少来源', kind: 'decision' },
    42,
  ])
  const parsed = parseFactExtractionResponse(text)
  assert.equal(parsed.facts.length, 1)
  assert.equal(parsed.facts[0].kind, 'structure')
  assert.equal(parsed.invalid.length, 4)
  assert.ok(parsed.invalid.every(entry => typeof entry.reason === 'string' && entry.reason.length > 0))
})

test('parseFactExtractionResponse：statement 截断 80 / scopePath 清理 / entities 去重≤8 / confidence 映射', () => {
  const text = JSON.stringify([
    {
      sourceCardId: 'c1',
      statement: '甲'.repeat(120),
      kind: 'requirement',
      scopePath: './context-manager/host/scan//',
      entities: ['scan.js', 'scan.js', 'extract.js', 'a', 'b', 'c', 'd', 'e', 'f', 'g'],
      confidence: '高',
    },
    { sourceCardId: 'c2', statement: '事实二', kind: 'convention', confidence: '不存在的档位' },
    { sourceCardId: 'c3', statement: '事实三', kind: 'interface', scopePath: 'context-manager > host > 知识图谱', entities: 'a, b、c', status: 'deprecated' },
  ])
  const parsed = parseFactExtractionResponse(text)
  assert.equal(parsed.facts.length, 3)
  const [first, second, third] = parsed.facts
  assert.equal(Array.from(first.statement).length, 80)
  assert.deepEqual(first.scopePath, ['context-manager', 'host', 'scan'])
  assert.ok(first.entities.length <= 8)
  assert.equal(new Set(first.entities).size, first.entities.length)
  assert.equal(first.confidence, 'high', '中文置信度应映射')
  assert.equal(second.confidence, 'medium', '非法置信度应归 medium')
  assert.deepEqual(third.scopePath, ['context-manager', 'host', '知识图谱'])
  assert.deepEqual(third.entities, ['a', 'b', 'c'])
  assert.equal(third.status, 'superseded')
})

test('parseFactExtractionResponse：字段别名 / 大小写不敏感 / 重复 id 去重', () => {
  const text = JSON.stringify([
    {
      ID: 'ignored',
      CardId: 'c1',
      Statement: '项目使用四段式模块拆分',
      Kind: 'Structure',
      ScopePath: 'context-manager/host',
      Entities: 'host, client',
      Confidence: 'HIGH',
    },
    { sourceCardId: 'c1', statement: '项目使用四段式模块拆分', kind: 'structure', scopePath: 'context-manager/host' },
  ])
  const parsed = parseFactExtractionResponse(text)
  assert.equal(parsed.facts.length, 1, '同一 id 的重复事实只保留一条')
  assert.equal(parsed.facts[0].kind, 'structure')
  assert.equal(parsed.facts[0].confidence, 'high')
  // source 对象写法
  const objectSource = parseFactExtractionResponse(JSON.stringify([
    { source: { cardId: 'c9' }, statement: '接口约定：扫描器导出 scanCards', kind: 'interface' },
  ]))
  assert.equal(objectSource.facts.length, 1)
  assert.equal(objectSource.facts[0].source.cardId, 'c9')
})

test('parseFactExtractionResponse v15.1：时间/生存/项目字段缺省安全（旧输入不破坏）', () => {
  const before = Date.now()
  const parsed = parseFactExtractionResponse(JSON.stringify([
    { sourceCardId: 'c1', statement: '历史数据不丢失且可恢复', kind: 'constraint', scopePath: ['context-manager', 'host'] },
  ]))
  assert.equal(parsed.invalid.length, 0)
  const fact = parsed.facts[0]
  assert.equal(fact.status, 'active')
  assert.equal(fact.projectId, 'context-manager', 'projectId 缺省回退 scopePath[0]')
  assert.ok(typeof fact.validFrom === 'number' && fact.validFrom >= before - 5000)
  assert.equal(fact.createdAt, fact.validFrom)
  assert.equal(fact.updatedAt, fact.createdAt)
  assert.equal(fact.hitCount, 0)
  assert.equal('validUntil' in fact, false)
  assert.equal('supersededBy' in fact, false)
  assert.equal('lastUsedAt' in fact, false)
  // id 规则不变：仍由 statement + scopePath + sourceCardId 决定（新字段不参与）。
  assert.equal(fact.id, factId('历史数据不丢失且可恢复', ['context-manager', 'host'], 'c1'))
  // source 可选字段缺省不报错。
  assert.deepEqual(Object.keys(fact.source).sort(), ['at', 'cardId', 'projectId', 'turn'])
})

test('parseFactExtractionResponse v15.1：时间/生存/血缘字段归一化与 archived', () => {
  const now = 1_800_000_000_000
  const text = JSON.stringify([
    {
      sourceCardId: 'c1',
      statement: '接口约定：scanCards 必须返回 entries',
      kind: 'interface',
      scopePath: ['context-manager', 'host', 'scan'],
      projectId: 'ctx-mgr',
      validFrom: '2027-01-01T00:00:00.000Z',
      validUntil: 1_800_000_100,
      supersededBy: 'fact_0123456789abcdef',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: 1_800_000_050,
      lastUsedAt: '2027-01-02T00:00:00.000Z',
      hitCount: '7',
      status: '归档',
      source: { cardId: 'c1', lineageKey: 'u-42', seqs: [3, 1, 2, 2], projectId: 'ctx-mgr', sessionId: 'sess-9' },
    },
  ])
  const parsed = parseFactExtractionResponse(text, { now })
  assert.equal(parsed.invalid.length, 0)
  const fact = parsed.facts[0]
  assert.equal(fact.status, 'archived', '中文「归档」应映射 archived')
  assert.equal(fact.projectId, 'ctx-mgr')
  assert.equal(fact.validFrom, Date.parse('2027-01-01T00:00:00.000Z'))
  assert.equal(fact.validUntil, 1_800_000_100_000, '10 位秒级时间戳应转毫秒')
  assert.equal(fact.supersededBy, 'fact_0123456789abcdef')
  assert.equal(fact.createdAt, Date.parse('2027-01-01T00:00:00.000Z'))
  assert.equal(fact.updatedAt, 1_800_000_050_000)
  assert.equal(fact.lastUsedAt, Date.parse('2027-01-02T00:00:00.000Z'))
  assert.equal(fact.hitCount, 7)
  assert.equal(fact.source.lineageKey, 'u-42')
  assert.deepEqual(fact.source.seqs, [1, 2, 3], 'seqs 应去重升序')
  assert.equal(fact.source.projectId, 'ctx-mgr')
  assert.equal(fact.source.sessionId, 'sess-9')
  // status 合法值：三档 + 非法回退 active。
  assert.equal(parseFactExtractionResponse(JSON.stringify([{ sourceCardId: 'c1', statement: 'a', kind: 'result', status: 'archived' }])).facts[0].status, 'archived')
  assert.equal(parseFactExtractionResponse(JSON.stringify([{ sourceCardId: 'c1', statement: 'b', kind: 'result', status: 'superseded' }])).facts[0].status, 'superseded')
  assert.equal(parseFactExtractionResponse(JSON.stringify([{ sourceCardId: 'c1', statement: 'c', kind: 'result', status: '乱码' }])).facts[0].status, 'active')
})

test('parseFactExtractionResponse v15.1：项目/会话默认值来自 options，id 不受影响', () => {
  const now = 1_800_000_000_000
  const parsed = parseFactExtractionResponse(JSON.stringify([
    { sourceCardId: 'c1', statement: '历史数据不丢失', kind: 'constraint' },
  ]), { now, sessionId: 'sess-77', projectId: 'proj-77' })
  const fact = parsed.facts[0]
  assert.equal(fact.projectId, 'proj-77')
  assert.equal(fact.source.projectId, 'proj-77')
  assert.equal(fact.source.sessionId, 'sess-77')
  assert.equal(fact.validFrom, now)
  assert.equal(fact.createdAt, now)
  assert.equal(fact.updatedAt, now)
  assert.equal(fact.id, factId('历史数据不丢失', [], 'c1'))
})

test('parseFactExtractionResponse：无事实 [] / 不可解析 / 非数组空值', () => {
  assert.deepEqual(parseFactExtractionResponse('[]'), { facts: [], invalid: [], removed: [], stateCard: null })
  const unparseable = parseFactExtractionResponse('抱歉，我无法完成这个任务。')
  assert.equal(unparseable.facts.length, 0)
  assert.deepEqual(unparseable.invalid, [{ index: -1, reason: 'unparseable' }])
  assert.equal(parseFactExtractionResponse('').invalid[0].reason, 'unparseable')
  assert.equal(parseFactExtractionResponse(null).invalid[0].reason, 'unparseable')
})

/* -------------------------------------------------------------------------- */
/* extractFacts                                                                */
/* -------------------------------------------------------------------------- */

test('extractFacts：正常批量抽取，补全 source.turn/at 与统计', async () => {
  const cards = [
    makeCard('c1', { turn: 2 }),
    makeCard('c2', { turn: 5 }),
  ]
  const llm = createFakeLlm(echoFactsStream())

  const result = await within(extractFacts({ cards, llm, model: MODEL, sessionId: 'sess-1' }))

  assert.equal(llm.calls.length, 1)
  const options = llm.calls[0]
  assert.equal(options.provider, MODEL.provider)
  assert.equal(options.model, MODEL.model)
  assert.equal(options.maxTokens, DEFAULT_EXTRACT_CONFIG.maxTokens)
  assert.equal(options.temperature, DEFAULT_EXTRACT_CONFIG.temperature)
  assert.ok(options.signal instanceof AbortSignal)
  assert.equal(options.sessionId, 'sess-1')
  assert.equal(options.messages[0].role, 'user')
  assert.equal(options.messages[0].content[0].type, 'text')
  assert.equal(typeof options.messages[0].content[0].text, 'string')

  assert.equal(result.lastError, null)
  assert.deepEqual(result.stats, { requested: 2, extracted: 2, failed: 0, batches: 1 })
  assert.equal(result.facts.length, 2)
  const byCard = new Map(result.facts.map(fact => [fact.source.cardId, fact]))
  assert.equal(byCard.get('c1').source.turn, 2)
  assert.equal(byCard.get('c2').source.turn, 5)
  assert.equal(typeof byCard.get('c1').source.at, 'number')
  for (const fact of result.facts) {
    assert.match(fact.id, /^fact_[0-9a-f]{16}$/)
    assert.ok(FACT_KIND_IDS.includes(fact.kind))
    assert.ok(['high', 'medium', 'low'].includes(fact.confidence))
    assert.equal(fact.status, 'active')
  }
})

test('extractFacts：模型无事实（合法 []）→ 0 事实且不算失败', async () => {
  const llm = createFakeLlm(streamJson([]))
  const result = await within(extractFacts({ cards: [makeCard('c1')], llm, model: MODEL }))
  assert.deepEqual(result.facts, [])
  assert.deepEqual(result.stats, { requested: 1, extracted: 0, failed: 0, batches: 1 })
  assert.equal(result.lastError, null)
})

test('extractFacts：某批坏 JSON 降级为 []，不 reject，其他批正常', async () => {
  const cards = [makeCard('c1'), makeCard('c2')]
  const llm = createFakeLlm(async function* stream(options) {
    const ids = promptIds(options)
    if (ids.includes('c1')) {
      yield { type: 'text-delta', index: 0, text: '抱歉，我无法完成这个任务。' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield { type: 'text-delta', index: 0, text: JSON.stringify(factPayload(ids)) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })

  const result = await within(extractFacts({
    cards,
    llm,
    model: MODEL,
    config: { batchSize: 1, retries: 0, maxConcurrentBatches: 1 },
  }))

  assert.equal(result.facts.length, 1)
  assert.equal(result.facts[0].source.cardId, 'c2')
  assert.deepEqual(result.stats, { requested: 2, extracted: 1, failed: 1, batches: 2 })
  assert.ok(result.lastError !== null)
  assert.equal(result.lastError.batch, 1)
})

test('extractFacts：失败后按 retries 重试，重试成功则不降级', async () => {
  let calls = 0
  const llm = createFakeLlm(async function* stream(options) {
    calls += 1
    const ids = promptIds(options)
    if (calls < 3) {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'Connection error.', code: 'X' } } }
      return
    }
    yield { type: 'text-delta', index: 0, text: JSON.stringify(factPayload(ids)) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })

  const result = await within(extractFacts({
    cards: [makeCard('c1')],
    llm,
    model: MODEL,
    config: { retries: 2, retryDelayMs: 0 },
  }))

  assert.equal(calls, 3)
  assert.deepEqual(result.stats, { requested: 1, extracted: 1, failed: 0, batches: 1 })
  assert.equal(result.facts.length, 1)
  assert.equal(result.lastError, null)
})

test('extractFacts：重试耗尽才降级，lastError 带尝试次数', async () => {
  const llm = createFakeLlm(async function* stream() {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: 'provider down', code: 'X' } } }
  })

  const result = await within(extractFacts({
    cards: [makeCard('c1')],
    llm,
    model: MODEL,
    config: { retries: 2, retryDelayMs: 0 },
  }))

  assert.equal(llm.calls.length, 3)
  assert.deepEqual(result.stats, { requested: 1, extracted: 0, failed: 1, batches: 1 })
  assert.ok(result.lastError !== null)
  assert.ok(result.lastError.message.includes('provider down'))
  assert.ok(result.lastError.message.includes('3 次'))
})

test('extractFacts：调用方 signal 已 abort 时抛出 AbortError，且不调用模型', async () => {
  const controller = new AbortController()
  controller.abort()
  const llm = createFakeLlm(() => {
    throw new Error('已取消时不应调用模型')
  })
  await assert.rejects(
    within(extractFacts({ cards: [makeCard('c1')], llm, model: MODEL, signal: controller.signal })),
    error => {
      assert.equal(error.name, 'AbortError')
      return true
    },
  )
  assert.equal(llm.calls.length, 0)
})

test('extractFacts：运行中 abort 会抛出取消错误（不吞掉）', async () => {
  const controller = new AbortController()
  const llm = createFakeLlm(async function* stream() {
    yield { type: 'text-delta', index: 0, text: '抽取中' }
    await new Promise(() => {}) // 永不结束：只能靠 abort 打断
  })
  const pending = within(extractFacts({
    cards: [makeCard('c1')],
    llm,
    model: MODEL,
    signal: controller.signal,
  }))
  setTimeout(() => controller.abort(), 15)
  await assert.rejects(pending, error => {
    assert.equal(error.name, 'AbortError')
    return true
  })
})

test('extractFacts：单批超时降级为 [] 且不 reject', async () => {
  const llm = createFakeLlm(async function* stream() {
    await new Promise(() => {}) // 永不结束、也不理会 signal
    yield { type: 'text-delta', index: 0, text: '太晚了' }
  })
  const startedAt = Date.now()
  const result = await within(extractFacts({
    cards: [makeCard('c1')],
    llm,
    model: MODEL,
    config: { timeoutMs: 10, retries: 0 },
  }))
  assert.ok(Date.now() - startedAt < 2000, '超时后应尽快返回')
  assert.deepEqual(result.facts, [])
  assert.equal(result.stats.failed, 1)
  assert.ok(result.lastError !== null)
  assert.ok(result.lastError.message.length > 0)
})

test('extractFacts：幂等 id（两次抽取同一输入 id 稳定，且跨批次去重）', async () => {
  // 两次独立抽取：facts id 必须一致。
  const cards = [makeCard('c1')]
  const first = await within(extractFacts({ cards, llm: createFakeLlm(echoFactsStream()), model: MODEL }))
  const second = await within(extractFacts({ cards, llm: createFakeLlm(echoFactsStream()), model: MODEL }))
  assert.deepEqual(second.facts.map(fact => fact.id), first.facts.map(fact => fact.id))

  // 两个批次都返回同一条事实（相同 sourceCardId+statement）：跨批去重只保留一条。
  const dupCards = [makeCard('c1'), makeCard('c2')]
  const dupLlm = createFakeLlm(async function* stream() {
    yield {
      type: 'text-delta',
      index: 0,
      text: JSON.stringify([{ sourceCardId: 'c1', statement: '历史数据不丢失且可恢复', kind: 'constraint' }]),
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const deduped = await within(extractFacts({
    cards: dupCards,
    llm: dupLlm,
    model: MODEL,
    config: { batchSize: 1, maxConcurrentBatches: 1 },
  }))
  assert.equal(deduped.facts.length, 1, '相同 id 的重复事实只保留一条')
  assert.equal(deduped.stats.extracted, 1)
})

test('extractFacts：默认单并发（同一时刻只有一个批次在跑）', async () => {
  let inFlight = 0
  let maxInFlight = 0
  const llm = createFakeLlm(options => {
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    const ids = promptIds(options)
    return (async function* stream() {
      await new Promise(resolve => setTimeout(resolve, 10))
      inFlight -= 1
      yield { type: 'text-delta', index: 0, text: JSON.stringify(factPayload(ids)) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  })
  const result = await within(extractFacts({
    cards: ['c1', 'c2', 'c3'].map(id => makeCard(id)),
    llm,
    model: MODEL,
    config: { batchSize: 1 },
  }))
  assert.equal(result.stats.batches, 3)
  assert.equal(result.stats.extracted, 3)
  assert.equal(maxInFlight, 1, '默认必须串行')
})

test('extractFacts v15.1：lineageKey/seqs/projectId/sessionId 透传，id 规则不变', async () => {
  const cards = [
    makeCard('c1', {
      turn: 4,
      projectId: 'card-proj',
      units: [
        { lineage: 'lineage-1', seqs: [1, 2] },
        { lineage: 'lineage-1', seqs: [3] },
      ],
    }),
  ]
  const llm = createFakeLlm(echoFactsStream())
  const result = await within(extractFacts({
    cards,
    llm,
    model: MODEL,
    sessionId: 'sess-1',
    projectId: 'proj-1',
    config: { retries: 0 },
  }))
  assert.equal(result.facts.length, 1)
  const fact = result.facts[0]
  assert.equal(fact.projectId, 'proj-1', '调用方 projectId 优先于卡片')
  assert.equal(fact.source.projectId, 'proj-1')
  assert.equal(fact.source.sessionId, 'sess-1')
  assert.equal(fact.source.lineageKey, 'lineage-1', '应从 units[].lineage 透传')
  assert.deepEqual(fact.source.seqs, [1, 2, 3], '应从 units[].seqs 汇总去重升序')
  assert.equal(fact.source.turn, 4)
  assert.equal(fact.id, factId(fact.statement, fact.scopePath, 'c1'), 'id 规则不变（新字段不参与）')
  assert.ok(typeof fact.validFrom === 'number')
  assert.equal(fact.status, 'active')
})

test('extractFacts：没有可用模型/llm 时空结果不 reject；空参数也安全', async () => {
  const llm = createFakeLlm(() => {
    throw new Error('不应调用模型')
  })
  const noModel = await within(extractFacts({ cards: [makeCard('c1')], llm, model: null }))
  assert.deepEqual(noModel.facts, [])
  assert.equal(noModel.stats.failed, 1)
  assert.equal(noModel.stats.batches, 1)
  assert.ok(noModel.lastError !== null)

  const noLlm = await within(extractFacts({ cards: [makeCard('c1')], model: MODEL, llm: null }))
  assert.equal(noLlm.stats.failed, 1)

  const empty = await within(extractFacts())
  assert.deepEqual(empty.facts, [])
  assert.deepEqual(empty.stats, { requested: 0, extracted: 0, failed: 0, batches: 0 })
  assert.equal(empty.lastError, null)
})

test('extractFacts：无 id 的卡片被忽略；模型流缺少 finish 也能解析', async () => {
  const cards = [makeCard('c1'), { title: '无 id 卡', preview: '内容' }]
  const llm = createFakeLlm(async function* stream(options) {
    const ids = promptIds(options)
    yield { type: 'text-delta', index: 0, text: JSON.stringify(factPayload(ids)) }
    // 故意不 yield finish：实现必须宽容。
  })
  const result = await within(extractFacts({ cards, llm, model: MODEL }))
  assert.equal(result.stats.requested, 1)
  assert.equal(result.facts.length, 1)
  assert.equal(result.lastError, null)
})

test('extractFacts：未提供 sessionId 时 options 不携带该字段', async () => {
  const llm = createFakeLlm(echoFactsStream())
  await within(extractFacts({ cards: [makeCard('c1')], llm, model: MODEL }))
  assert.equal('sessionId' in llm.calls[0], false)
})
