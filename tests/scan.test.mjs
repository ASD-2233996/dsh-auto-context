/**
 * context-manager — 扫描模块（lib/scan.js v12）的独立测试。
 *
 * 只跑纯 Node 测试：不启动 DSH、不访问网络、不写文件。
 *
 * v12 覆盖（在 v3 基础上增加「重要度种类 + 理由」区分度）：
 * - 分组卡输入（kind='group' / role='mixed' / unitCount）与哈希指纹；
 * - importanceKind（directive/constraint/architecture/decision/deliverable/feedback/
 *   process/tool/noise）+ importanceReason（≤24 字中文短理由）的 prompt 定义、解析、
 *   兜底推断、一致性硬规则、缓存保留；
 * - PROMPT_VERSION 驱动的缓存版本：版本升级令旧 analysis 一次性失效、之后稳定命中；
 * - 默认串行（maxConcurrentBatches=1）与重试（retries / retryDelayMs 指数退避）；
 * - beforeBatch 钩子（每次尝试前调用、抛错即整次中止且不 fallback）；
 * - sessionId 透传进 llm.stream options；
 * - 缓存命中 / 部分命中 / AI 成功 / 坏 JSON / 模型错误 / 超时 / abort / 进度回调。
 *
 * 运行：node --test tests/scan.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CATEGORIES,
  DEFAULT_SCAN_CONFIG,
  IMPORTANCE_KINDS,
  IMPORTANCES,
  PROMPT_VERSION,
  buildScanBatches,
  buildScanPrompt,
  cardHash,
  fallbackAnalysis,
  normalizeCardForScan,
  parseScanResponse,
  scanCards,
} from '../lib/scan.js'

/* -------------------------------------------------------------------------- */
/* 测试小工具                                                                  */
/* -------------------------------------------------------------------------- */

/** 测试用模型目标。 */
const MODEL = { provider: 'deepseek', model: 'deepseek-chat' }

/** 期望写进条目里的模型标签。 */
const MODEL_LABEL = 'deepseek/deepseek-chat'

/** 合法分类 id 集合。 */
const CATEGORY_IDS = CATEGORIES.map(category => category.id)

/** 合法 importance id 集合。 */
const IMPORTANCE_IDS = IMPORTANCES.map(importance => importance.id)

/**
 * 睡一会儿（假模型用，模拟网络延迟）。
 * @param {number} ms - 毫秒。
 * @returns {Promise<void>} 完成信号。
 */
function delay(ms) {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

/**
 * 给被测 promise 套一个墙钟上限，避免实现有 bug 时测试真的挂死。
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
 * 造一张 v2 分组卡（宿主真实形状：kind=group / role=mixed / 带 unitCount）。
 * @param {string} id - 卡片 id。
 * @param {Record<string, unknown>} [overrides] - 覆盖字段。
 * @returns {Record<string, unknown>} 卡片。
 */
function makeGroupCard(id, overrides = {}) {
  return {
    id,
    kind: 'group',
    role: 'mixed',
    turn: 1,
    tokens: 1200,
    unitCount: 8,
    toolNames: [],
    preview: `这是分组卡 ${id} 涵盖的一个语义阶段的对话内容，包含若干步骤。`,
    ...overrides,
  }
}

/**
 * 造一张旧的步骤单元卡（用于兜底分析等不依赖 v2 形状的用例）。
 * @param {string} id - 卡片 id。
 * @param {Record<string, unknown>} [overrides] - 覆盖字段。
 * @returns {Record<string, unknown>} 卡片。
 */
function makeStepCard(id, overrides = {}) {
  return {
    id,
    kind: 'user',
    role: 'user',
    turn: 1,
    tokens: 120,
    title: `卡片 ${id}`,
    toolNames: [],
    preview: `这是卡片 ${id} 的对话内容，用户描述了自己的需求。`,
    ...overrides,
  }
}

/**
 * 从假 llm 收到的 options 里取 prompt 文本。
 * @param {Record<string, any>} options - llm.stream 的入参。
 * @returns {string} prompt。
 */
function promptOf(options) {
  return options.messages[0].content[0].text
}

/**
 * 从 prompt 里解析出本批卡片的 id 列表（prompt 中每张卡一行 `id: ...`）。
 * @param {Record<string, any>} options - llm.stream 的入参。
 * @returns {string[]} id 列表。
 */
function promptIds(options) {
  const prompt = promptOf(options)
  return [...prompt.matchAll(/^id: (.+)$/gmu)].map(match => match[1].trim())
}

/**
 * 造一个假 llm：记录每次收到的 options，并按 handler 返回流。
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
 * 生成一批「AI 正常返回」的 JSON 结果。
 * @param {string[]} ids - 卡片 id。
 * @param {Record<string, unknown>} [overrides] - 覆盖字段。
 * @returns {object[]} 结果数组。
 */
function analysisPayload(ids, overrides = {}) {
  return ids.map((id, index) => ({
    id,
    category: 'other',
    title: `标题${index + 1}`,
    summary: `简介${index + 1}`,
    importance: 'keep',
    ...overrides,
  }))
}

/**
 * 造一个「一次性返回固定 JSON + finish」的流式 stub。
 * @param {unknown} payload - 要 JSON.stringify 的结果。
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
 * 造一个「按 prompt 里的 id 动态回包」的 stub（默认把每张卡标成 other/keep）。
 * @param {(ids: string[], options: Record<string, any>) => object[]} [handler] - 结果映射。
 * @returns {(options: Record<string, any>) => AsyncIterable<unknown>} 流工厂。
 */
function echoStream(handler = ids => analysisPayload(ids)) {
  return async function* stream(options) {
    const ids = promptIds(options)
    yield { type: 'text-delta', index: 0, text: JSON.stringify(handler(ids, options)) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/**
 * 造一条与卡片内容匹配的缓存条目。
 * @param {Record<string, unknown>} card - 卡片。
 * @param {Record<string, unknown>} [overrides] - 覆盖字段。
 * @returns {Record<string, unknown>} 缓存条目。
 */
function cacheEntryFor(card, overrides = {}) {
  return {
    hash: cardHash(card),
    category: 'goal',
    title: '缓存标题',
    summary: '缓存简介',
    importance: 'important',
    importanceKind: 'constraint',
    importanceReason: '缓存命中理由',
    source: 'ai',
    at: 111,
    model: 'old/model',
    ...overrides,
  }
}

/* -------------------------------------------------------------------------- */
/* 契约常量                                                                    */
/* -------------------------------------------------------------------------- */

test('契约：CATEGORIES / IMPORTANCES / IMPORTANCE_KINDS / PROMPT_VERSION / 默认配置', () => {
  assert.deepEqual(CATEGORIES, [
    { id: 'goal', label: '需求与目标' },
    { id: 'decision', label: '决策与约束' },
    { id: 'code', label: '代码修改' },
    { id: 'tooling', label: '工具过程' },
    { id: 'research', label: '探索与调研' },
    { id: 'error', label: '错误与修复' },
    { id: 'verify', label: '验证与测试' },
    { id: 'noise', label: '闲聊与废话' },
    { id: 'other', label: '其他' },
  ])
  assert.deepEqual(IMPORTANCES, [
    { id: 'important', label: '必须保留' },
    { id: 'keep', label: '一般过程' },
    { id: 'noisy', label: '建议丢弃' },
  ])
  // v12：importanceKind 词表（顺序与宿主 lib/actions.js 的 IMPORTANCE_KINDS 一致）。
  assert.deepEqual(IMPORTANCE_KINDS, [
    { id: 'directive', label: '整体指示' },
    { id: 'constraint', label: '关键约束' },
    { id: 'architecture', label: '项目结构' },
    { id: 'decision', label: '关键决策' },
    { id: 'deliverable', label: '交付结论' },
    { id: 'feedback', label: '用户需求/反馈' },
    { id: 'process', label: '实现过程' },
    { id: 'tool', label: '工具输出' },
    { id: 'noise', label: '无用信息' },
  ])
  // prompt/缓存语义版本：变化即代表旧 analysis 缓存需要一次性失效。
  assert.equal(PROMPT_VERSION, 'v4.1')
  // v2 默认串行（同 session 网关只允许单并发流）+ 2 次重试 + 1.5s 退避基数。
  assert.deepEqual(DEFAULT_SCAN_CONFIG, {
    batchSize: 20,
    maxTokens: 1600,
    previewChars: 700,
    temperature: 0.2,
    timeoutMs: 90_000,
    maxConcurrentBatches: 1,
    maxCardsPerPass: 400,
    retries: 2,
    retryDelayMs: 1500,
  })
})

/* -------------------------------------------------------------------------- */
/* cardHash                                                                    */
/* -------------------------------------------------------------------------- */

test('cardHash：稳定、内容变化/unitCount 变化后变化、畸形输入不抛错', () => {
  const card = makeGroupCard('g1')
  const first = cardHash(card)
  assert.match(first, /^[0-9a-f]{16}$/)
  assert.equal(cardHash({ ...card }), first, '同一内容应得到稳定指纹')
  assert.equal(cardHash(card), first, '重复调用应稳定')

  // v2：unitCount 必须参与指纹。
  assert.notEqual(cardHash({ ...card, unitCount: card.unitCount + 1 }), first)
  assert.notEqual(cardHash({ ...card, unitCount: 1 }), cardHash({ ...card, unitCount: 2 }))

  // id 不参与指纹（缓存本来就按 id 索引；同一内容换 id 不该改变分析结论）。
  assert.equal(cardHash({ ...card, id: 'g2' }), first)

  // 其它会影响分析结果的字段。
  assert.notEqual(cardHash({ ...card, preview: `${card.preview}补充内容` }), first)
  assert.notEqual(cardHash({ ...card, title: '另一个标题' }), first)
  assert.notEqual(cardHash({ ...card, toolNames: ['read_file'] }), first)
  assert.notEqual(cardHash({ ...card, tokens: 999 }), first)

  // 畸形输入也应返回合法指纹而不是抛错。
  assert.match(cardHash(null), /^[0-9a-f]{16}$/)
  assert.match(cardHash(undefined), /^[0-9a-f]{16}$/)
  assert.match(cardHash({}), /^[0-9a-f]{16}$/)
})

test('cardHash：PROMPT_VERSION 版本化（v4.1 黄金值稳定、旧版本缓存一次性失效）', async () => {
  assert.equal(PROMPT_VERSION, 'v4.1')
  const golden = makeGroupCard('golden')
  const hash = cardHash(golden)
  // 黄金哈希：只有 PROMPT_VERSION / 指纹字段语义变化时才应更新。
  // 它保证「同一版本内稳定命中、升级版本时旧缓存一次性失效」。
  // v13 把版本升到 v4.1，因此黄金值与 v4 的 7ad096de3aa8c546 不同。
  assert.equal(hash, 'b5f0dfbf21798b30')
  assert.equal(cardHash({ ...golden }), hash, '同内容多次计算必须稳定')
  assert.equal(cardHash({ ...golden, id: 'another' }), hash, 'id 不参与指纹')
  assert.notEqual(cardHash({ ...golden, unitCount: golden.unitCount + 1 }), hash)
  assert.notEqual(cardHash({ ...golden, firstUserRequest: true }), hash)

  // 模拟升级前的旧缓存（hash 与当前版本不同）：必须重新分析并写入新指纹，
  // 之后同一版本内稳定命中、不再请求模型。
  const cards = [makeGroupCard('a')]
  const legacyCache = {
    a: {
      // v4 时代的旧指纹：v4.1 必须让它一次性失效。
      hash: '7ad096de3aa8c546', category: 'goal', title: '旧标题', summary: '旧简介',
      importance: 'important', source: 'ai', at: 1, model: 'old/model',
    },
  }
  const llm = createFakeLlm(echoStream())
  const first = await within(scanCards({ cards, cache: legacyCache, model: MODEL, llm }))
  assert.equal(first.stats.fromCache, 0, '旧版本缓存必须一次性失效')
  assert.equal(first.entries.a.hash, cardHash(cards[0]))
  assert.equal(llm.calls.length, 1)
  const second = await within(scanCards({ cards, cache: first.entries, model: MODEL, llm }))
  assert.equal(second.stats.fromCache, 1, '新版本指纹之后稳定命中')
  assert.equal(llm.calls.length, 1, '命中缓存不再请求模型')
})

/* -------------------------------------------------------------------------- */
/* normalizeCardForScan                                                        */
/* -------------------------------------------------------------------------- */

test('normalizeCardForScan：v2 分组卡字段（含 unitCount）、预览截断与工具名清洗', () => {
  const card = {
    id: 'g_1',
    kind: 'Group',
    role: 'Mixed',
    turn: 3,
    tokenCount: '2500',
    unitCount: '12',
    title: '  实现  扫描模块 ',
    toolNames: ['read_file', 'read_file', 'grep'],
    preview: '甲'.repeat(50),
  }
  const normalized = normalizeCardForScan(card, { previewChars: 10 })
  assert.deepEqual(Object.keys(normalized), [
    'id', 'kind', 'role', 'turn', 'tokens', 'unitCount', 'title', 'toolNames', 'preview',
    'firstUserRequest', 'hasUserRequest',
  ])
  assert.equal(normalized.firstUserRequest, false)
  assert.equal(normalized.hasUserRequest, false)
  assert.equal(normalized.id, 'g_1')
  assert.equal(normalized.kind, 'group')
  assert.equal(normalized.role, 'mixed')
  assert.equal(normalized.turn, 3)
  assert.equal(normalized.tokens, 2500)
  assert.equal(normalized.unitCount, 12)
  assert.equal(normalized.title, '实现 扫描模块')
  assert.deepEqual(normalized.toolNames, ['read_file', 'grep'])
  assert.ok(normalized.preview.startsWith('甲'.repeat(10)))
  assert.ok(normalized.preview.endsWith('…（已截断）'))

  // 缺字段的卡片不抛错，退化为空值。
  const empty = normalizeCardForScan({})
  assert.equal(empty.id, '')
  assert.equal(empty.kind, 'unknown')
  assert.equal(empty.role, '')
  assert.equal(empty.turn, null)
  assert.equal(empty.tokens, null)
  assert.equal(empty.unitCount, null)
  assert.equal(empty.title, '')
  assert.deepEqual(empty.toolNames, [])
  assert.equal(empty.preview, '')
})

/* -------------------------------------------------------------------------- */
/* buildScanBatches                                                            */
/* -------------------------------------------------------------------------- */

test('buildScanBatches：分批保持顺序、不修改入参、maxCardsPerPass 截断', () => {
  const cards = ['a', 'b', 'c', 'd', 'e'].map(id => makeGroupCard(id))
  const snapshot = JSON.parse(JSON.stringify(cards))

  const batches = buildScanBatches(cards, { batchSize: 2 })
  assert.deepEqual(batches.map(batch => batch.map(card => card.id)), [['a', 'b'], ['c', 'd'], ['e']])
  assert.deepEqual(cards, snapshot, '入参不能被修改')
  assert.equal(batches[0][0], cards[0], '批内应引用原卡片对象')

  const limited = buildScanBatches(cards, { batchSize: 2, maxCardsPerPass: 3 })
  assert.deepEqual(limited.map(batch => batch.map(card => card.id)), [['a', 'b'], ['c']])

  assert.deepEqual(buildScanBatches([], {}), [])
  assert.deepEqual(buildScanBatches(undefined), [])
  assert.deepEqual(buildScanBatches([null, 42, 'x']), [], '非对象卡片被忽略')
  // 部分配置会自动合并默认值（默认 batchSize=20，5 张卡只有一批）。
  assert.equal(buildScanBatches(cards).length, 1)
})

/* -------------------------------------------------------------------------- */
/* buildScanPrompt                                                             */
/* -------------------------------------------------------------------------- */

test('buildScanPrompt：v12 分组卡语义、importanceKind/Reason 硬规则与中文输出要求', () => {
  const batch = [
    makeGroupCard('g1', { unitCount: 7, tokens: 1200, preview: '第一张分组卡的正文' }),
    makeGroupCard('g2', { unitCount: 3, toolNames: ['read_file', 'grep'], title: '' }),
  ]
  const prompt = buildScanPrompt(batch)
  assert.equal(typeof prompt, 'string')

  // 批内全部 id。
  for (const id of ['g1', 'g2']) assert.ok(prompt.includes(`id: ${id}`), `prompt 应包含 id ${id}`)

  // 卡片语义：按轮次的语义阶段分组 + unitCount 含义 + 展示。
  assert.ok(prompt.includes('语义阶段分组'))
  assert.ok(prompt.includes('unitCount 表示它包含多少个原始步骤'))
  assert.ok(prompt.includes('unitCount: 7'))
  assert.ok(prompt.includes('unitCount: 3'))
  assert.ok(prompt.includes('kind: group（阶段分组）'))

  // importance 三值写死。
  assert.ok(prompt.includes('"importance":"keep"'))
  assert.ok(prompt.includes('"important"'))
  assert.ok(prompt.includes('"keep"'))
  assert.ok(prompt.includes('"noisy"'))

  // v3 收紧的 importance 硬规则文案：
  // - important 包含交付结论；
  // - keep 是一般实现过程/工具输出/探索；
  // - noisy 仅限无用元信息；
  // - 用户请求/需求/反馈与最新一轮卡片绝不能 noisy。
  assert.ok(prompt.includes('交付结论'))
  assert.ok(prompt.includes('一般实现过程、工具输出、探索记录'))
  assert.ok(prompt.includes('仅限时间戳、系统提醒、重复确认、纯闲聊'))
  assert.ok(prompt.includes('用户提出的请求 / 需求 / 反馈'))
  assert.ok(prompt.includes('最新一轮对话中的卡片'))
  assert.ok(prompt.includes('绝不能标为 "noisy"'))
  assert.ok(prompt.includes('拿不准就标 "keep"'))

  // v12：importanceKind 九种定义 + importanceReason 要求 + 一致性硬规则。
  assert.ok(prompt.includes('importanceKind'))
  assert.ok(prompt.includes('importanceReason'))
  for (const kind of ['directive', 'constraint', 'architecture', 'decision', 'deliverable', 'feedback', 'process', 'tool', 'noise']) {
    assert.ok(prompt.includes(`"${kind}"`), `prompt 应包含 importanceKind 定义 ${kind}`)
  }
  assert.ok(prompt.includes('最高优先，必须标 importance="important"'))
  assert.ok(prompt.includes('不得标 importance="important"'))
  assert.ok(prompt.includes('硬性一致性要求'))
  assert.ok(prompt.includes('≤24 个字的中文短理由'))
  assert.ok(prompt.includes('交付结论 / 验收结果'))
  assert.ok(prompt.includes('项目结构 / 架构'))

  // v4.1 判定细则：交付/验证结论文本即使像过程也算 deliverable；派发/短指令规则；
  // 理由必须具体、禁止通用文案。
  assert.ok(prompt.includes('测试全绿 / 验收通过 / 已交付 / 已安装生效'))
  assert.ok(prompt.includes('即使叙述看起来像过程'))
  assert.ok(prompt.includes('派发/分工细则'))
  assert.ok(prompt.includes('用户短指令细则'))
  assert.ok(prompt.includes('禁止只写'))
  assert.ok(prompt.includes('交付结论：{任务名}'))

  // 中文输出要求与字段限制。
  assert.ok(prompt.includes('JSON 数组'))
  assert.ok(prompt.includes('分类'))
  assert.ok(prompt.includes('"goal"：需求与目标'))
  assert.ok(prompt.includes('"noise"：闲聊与废话'))
  assert.ok(prompt.includes('不超过14个字'))
  assert.ok(prompt.includes('不超过48个字'))
  assert.ok(prompt.includes('工具: read_file, grep'))
  assert.ok(prompt.includes('内容预览:'))
  assert.ok(prompt.includes('第一张分组卡的正文'))
})

test('buildScanPrompt：previewChars 控制预览长度并明确标注截断', () => {
  const longCard = makeGroupCard('long', { preview: '乙'.repeat(800) })
  const prompt = buildScanPrompt([longCard], { previewChars: 60 })
  assert.ok(prompt.includes('…（已截断）'))
  assert.ok(!prompt.includes('乙'.repeat(200)), '超长预览应被截到 previewChars 附近')
  assert.ok(prompt.length < 3400)

  // 默认 previewChars=700：800 字预览也应被截断。
  assert.ok(buildScanPrompt([longCard]).includes('…（已截断）'))
  // 短内容不应出现截断标记。
  assert.ok(!buildScanPrompt([makeGroupCard('short')]).includes('…（已截断）'))
})

/* -------------------------------------------------------------------------- */
/* parseScanResponse                                                           */
/* -------------------------------------------------------------------------- */

test('parseScanResponse：裸 JSON 数组（含 importance / importanceKind / importanceReason）', () => {
  const text = JSON.stringify([
    {
      id: 'a', category: 'goal', title: '整理需求', summary: '用户提出目标',
      importance: 'important', importanceKind: 'directive', importanceReason: '用户对整个项目的初始指示',
    },
  ])
  assert.deepEqual(parseScanResponse(text, ['a']), {
    results: [{
      id: 'a', category: 'goal', title: '整理需求', summary: '用户提出目标',
      importance: 'important', importanceKind: 'directive', importanceReason: '用户对整个项目的初始指示',
    }],
    invalid: [],
  })
})

test('parseScanResponse：```json 围栏与前后解释文字', () => {
  const payload = JSON.stringify([
    {
      id: 'a', category: 'code', title: '改代码', summary: '完成修改',
      importance: 'keep', importanceKind: 'process', importanceReason: '实现过程，可精简',
    },
  ])
  const fenced = `好的，分析结果如下：\n\`\`\`json\n${payload}\n\`\`\`\n希望对你有帮助！`
  assert.deepEqual(parseScanResponse(fenced, ['a']), {
    results: [{
      id: 'a', category: 'code', title: '改代码', summary: '完成修改',
      importance: 'keep', importanceKind: 'process', importanceReason: '实现过程，可精简',
    }],
    invalid: [],
  })

  // 没有语言标记的围栏、以及纯前后废话的裸数组都要能解析。
  const bareFence = `\`\`\`\n${payload}\n\`\`\``
  assert.equal(parseScanResponse(bareFence, ['a']).results.length, 1)
  const prose = `结果：${payload} 以上。`
  assert.equal(parseScanResponse(prose, ['a']).results.length, 1)
})

test('parseScanResponse：对象包装 { results: [...] } 与单个对象', () => {
  const wrapped = JSON.stringify({
    results: [{ id: 'a', category: 'verify', title: '跑测试', summary: '测试通过', importance: 'keep' }],
  })
  assert.equal(parseScanResponse(wrapped, ['a']).results.length, 1)

  const single = JSON.stringify({ id: 'b', category: 'noise', title: '闲聊', summary: '与任务无关' })
  const parsed = parseScanResponse(single, ['b'])
  assert.equal(parsed.results.length, 1)
  assert.equal(parsed.results[0].id, 'b')
  assert.equal(parsed.results[0].importance, 'keep', '缺失 importance 默认 keep')
})

test('parseScanResponse：字段名大小写/下划线不敏感', () => {
  const text = JSON.stringify([
    {
      ID: 'a', Category: 'CODE', Title: '大小写字段', SUMMARY: '也能解析',
      Importance: 'IMPORTANT', ImportanceKind: 'Constraint', ImportanceReason: '关键约束：历史不丢可恢复',
    },
  ])
  assert.deepEqual(parseScanResponse(text, ['a']), {
    results: [{
      id: 'a', category: 'code', title: '大小写字段', summary: '也能解析',
      importance: 'important', importanceKind: 'constraint', importanceReason: '关键约束：历史不丢可恢复',
    }],
    invalid: [],
  })
})

test('parseScanResponse：importance 三值、非法值/缺失、中文与同义写法', () => {
  const text = JSON.stringify([
    { id: 'a', category: 'goal', title: '甲', summary: '甲简介', importance: 'important' },
    { id: 'b', category: 'goal', title: '乙', summary: '乙简介', importance: 'keep' },
    { id: 'c', category: 'goal', title: '丙', summary: '丙简介', importance: 'noisy' },
    { id: 'd', category: 'goal', title: '丁', summary: '丁简介', importance: '不存在的级别' },
    { id: 'e', category: 'goal', title: '戊', summary: '戊简介' },
    { id: 'f', category: 'goal', title: '己', summary: '己简介', importance: '必须保留' },
    { id: 'g', category: 'goal', title: '庚', summary: '庚简介', importance: 'HIGH' },
    { id: 'h', category: 'goal', title: '辛', summary: '辛简介', importance: 'low' },
  ])
  const parsed = parseScanResponse(text, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])
  assert.deepEqual(parsed.invalid, [])
  const byId = new Map(parsed.results.map(result => [result.id, result]))
  assert.equal(byId.get('a').importance, 'important')
  assert.equal(byId.get('b').importance, 'keep')
  assert.equal(byId.get('c').importance, 'noisy')
  assert.equal(byId.get('d').importance, 'keep', '非法值归 keep')
  assert.equal(byId.get('e').importance, 'keep', '缺失值默认 keep')
  assert.equal(byId.get('f').importance, 'important', '中文标签可识别')
  assert.equal(byId.get('g').importance, 'important', '大小写不敏感 + high 同义词')
  assert.equal(byId.get('h').importance, 'noisy', 'low 同义词映射到 noisy')
})

test('parseScanResponse：importanceKind / importanceReason 别名、非法值与截断', () => {
  const text = JSON.stringify([
    {
      id: 'a', category: 'goal', title: '甲', summary: '甲简介',
      importance: 'important', importanceKind: 'directive', importanceReason: '用户对整个项目的初始指示',
    },
    { id: 'b', category: 'goal', title: '乙', summary: '乙简介', importance: 'keep', importanceType: 'Constraint', reason: '关键约束：历史不丢可恢复' },
    { id: 'c', category: 'goal', title: '丙', summary: '丙简介', importance: 'keep', kind: '不存在的种类', importanceReason: 12345 },
    { id: 'd', category: 'goal', title: '丁', summary: '丁简介', importance: 'keep', 种类: '整体指示', 理由: '  短  理由 ' },
    { id: 'e', category: 'goal', title: '戊', summary: '戊简介', importance: 'keep' },
  ])
  const parsed = parseScanResponse(text, ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(parsed.invalid, [])
  const byId = new Map(parsed.results.map(result => [result.id, result]))
  assert.equal(byId.get('a').importanceKind, 'directive')
  assert.equal(byId.get('a').importanceReason, '用户对整个项目的初始指示')
  assert.equal(byId.get('b').importanceKind, 'constraint', 'importanceType 别名 + 大小写都应识别')
  assert.equal(byId.get('b').importance, 'keep', '解析层不做一致性修正（交给上层 buildAnalysisEntry）')
  assert.equal(byId.get('b').importanceReason, '关键约束：历史不丢可恢复', 'reason 别名')
  assert.equal(byId.get('c').importanceKind, null, '非法 kind → null（由上层推断）')
  assert.equal(byId.get('c').importanceReason, '', '非法 reason → 空串')
  assert.equal(byId.get('d').importanceKind, 'directive', '中文种类标签 → id')
  assert.equal(byId.get('d').importanceReason, '短 理由', 'reason 折叠空白')
  assert.equal(byId.get('e').importanceKind, null, '缺失 kind → null')
  assert.equal(byId.get('e').importanceReason, '', '缺失 reason → 空串')

  // 超长 reason 按 code point 截断到 24。
  const long = parseScanResponse(JSON.stringify([
    { id: 'f', category: 'goal', title: '己', summary: '己简介', importance: 'keep', importanceKind: 'process', importanceReason: '理'.repeat(40) },
  ]), ['f'])
  assert.equal(Array.from(long.results[0].importanceReason).length, 24)
})

test('parseScanResponse：非法 JSON 时全部进 invalid 而不抛错', () => {
  assert.deepEqual(parseScanResponse('抱歉，我无法完成这个任务。', ['a', 'b']), { results: [], invalid: ['a', 'b'] })
  assert.deepEqual(parseScanResponse('[{bad json}]', ['a']), { results: [], invalid: ['a'] })
  assert.deepEqual(parseScanResponse('', []), { results: [], invalid: [] })
  assert.deepEqual(parseScanResponse(null, ['a']), { results: [], invalid: ['a'] })
})

test('parseScanResponse：非法 category 降级、超长截断、空字段/缺 id/重复 id 处理', () => {
  const text = JSON.stringify([
    { id: 'a', category: '不存在的分类', title: '标'.repeat(30), summary: '简'.repeat(80), importance: 'important' },
    { id: 'b', category: '代码修改', title: '标题\n换行', summary: '简介   多空格', importance: 'keep' },
    { id: 'c', category: 'verify', title: '   ', summary: '有简介但标题为空', importance: 'keep' },
    { id: 'unknown', category: 'goal', title: '未知 id', summary: '应被忽略', importance: 'keep' },
    { id: 'a', category: 'goal', title: '重复 id', summary: '应被忽略', importance: 'keep' },
  ])
  const parsed = parseScanResponse(text, ['a', 'b', 'c', 'd'])

  assert.equal(parsed.results.length, 2, '只有 a、b 是有效结果')
  const [first, second] = parsed.results
  assert.equal(first.id, 'a')
  assert.equal(first.category, 'other', '非法分类应降级为 other')
  assert.equal(Array.from(first.title).length, 14, 'title 按 code point 截断到 14')
  assert.equal(Array.from(first.summary).length, 48, 'summary 按 code point 截断到 48')
  assert.equal(first.importance, 'important')
  assert.equal(second.id, 'b')
  assert.equal(second.category, 'code', '中文分类名应映射到 code')
  assert.equal(second.title, '标题 换行', '换行折叠为空格')
  assert.equal(second.summary, '简介 多空格', '多余空白折叠')
  assert.deepEqual(parsed.invalid, ['c', 'd'], '空 title 与缺失 id 进 invalid')
})

test('parseScanResponse：emoji 按 code point 截断且不产生半个代理对', () => {
  const text = JSON.stringify([{
    id: 'e',
    category: 'goal',
    title: '😀'.repeat(20),
    summary: '🎯'.repeat(60),
    importance: 'noisy',
  }])
  const parsed = parseScanResponse(text, ['e'])
  assert.equal(parsed.results.length, 1)
  const result = parsed.results[0]
  assert.equal(Array.from(result.title).length, 14)
  assert.equal(Array.from(result.summary).length, 48)
  assert.ok(!result.title.includes('\ufffd'), '不能留下半个代理对')
  assert.ok(!result.summary.includes('\ufffd'), '不能留下半个代理对')
})

test('parseScanResponse：容忍尾逗号等常见非标准 JSON', () => {
  const text = '[{"id":"a","category":"goal","title":"标题","summary":"简介","importance":"keep",},]'
  const parsed = parseScanResponse(text, ['a'])
  assert.equal(parsed.results.length, 1)
  assert.equal(parsed.results[0].id, 'a')
})

/* -------------------------------------------------------------------------- */
/* fallbackAnalysis                                                            */
/* -------------------------------------------------------------------------- */

test('fallbackAnalysis：user / assistant / tool 卡片都产出合法分类、非空标题简介与 importance', () => {
  const cards = [
    makeStepCard('u1', { kind: 'user', role: 'user', title: '', preview: '请帮我实现登录页面的错误处理，需要处理接口失败的情况。' }),
    makeStepCard('a1', { kind: 'assistant', role: 'assistant', title: '', preview: '已经完成修改，并补充了单元测试。' }),
    makeStepCard('t1', { kind: 'tool', role: 'tool', title: '', toolNames: ['read_file'], preview: '文件内容如下：export const a = 1' }),
  ]
  for (const card of cards) {
    const result = fallbackAnalysis(card)
    assert.equal(result.source, 'fallback')
    assert.ok(CATEGORY_IDS.includes(result.category), `分类 ${result.category} 不合法`)
    assert.ok(IMPORTANCE_IDS.includes(result.importance), `importance ${result.importance} 不合法`)
    assert.ok(result.title.length > 0, 'title 不能为空')
    assert.ok(result.summary.length > 0, 'summary 不能为空')
    assert.ok(Array.from(result.title).length <= 14)
    assert.ok(Array.from(result.summary).length <= 48)
  }
  assert.equal(fallbackAnalysis(cards[2]).category, 'tooling', '工具卡片应归 tooling')

  // 错误类关键词优先归 error。
  assert.equal(
    fallbackAnalysis({ id: 'e', kind: 'assistant', role: 'assistant', preview: '运行测试报错：Error: boom' }).category,
    'error',
  )

  // 完全空的卡片也要给出非空、合法的兜底结果。
  const empty = fallbackAnalysis({})
  assert.ok(empty.title.length > 0)
  assert.ok(empty.summary.length > 0)
  assert.ok(CATEGORY_IDS.includes(empty.category))
  assert.ok(IMPORTANCE_IDS.includes(empty.importance))

  // 同一张卡片重复调用结果完全一致（确定性）。
  assert.deepEqual(fallbackAnalysis(cards[0]), fallbackAnalysis(cards[0]))
})

test('fallbackAnalysis：importance 启发式 v3（用户请求绝不 noisy、系统提醒/时间戳→noisy、结构决策→important、一般→keep）', () => {
  // ── 1. 系统提醒 / 时间戳（体量小）→ noisy ───────────────────────────────
  assert.equal(
    fallbackAnalysis({
      id: 'n1', kind: 'group', role: 'mixed', tokens: 30, unitCount: 1,
      preview: 'Time sampled while preparing turn 1, step 1: 2026-11-18T13:54:33+08:00',
    }).importance,
    'noisy',
  )
  assert.equal(
    fallbackAnalysis({
      id: 'n1b', kind: 'group', role: 'mixed', tokens: 40, unitCount: 1,
      preview: 'system-reminder: 你还有一条未读提醒',
    }).importance,
    'noisy',
  )

  // ── 2. 大体量 system-reminder 不误判（整段上下文不能被一刀切丢掉）───────
  assert.equal(
    fallbackAnalysis({
      id: 'n2', kind: 'group', role: 'mixed', tokens: 900, unitCount: 6,
      preview: 'system-reminder: 这是一大段上下文里的提醒片段',
    }).importance,
    'keep',
  )

  // ── 3. 纯确认/寒暄（整段只有这类内容）→ noisy ───────────────────────────
  assert.equal(
    fallbackAnalysis({ id: 'n3', kind: 'assistant', role: 'assistant', preview: '好的' }).importance,
    'noisy',
  )
  assert.equal(
    fallbackAnalysis({ id: 'n3b', kind: 'assistant', role: 'assistant', tokens: 10, preview: '收到' }).importance,
    'noisy',
  )

  // ── 4. v3 收紧核心：用户请求 / 需求 / 反馈，哪怕体量很小也绝不 noisy ────
  const requestCards = [
    { id: 'r1', kind: 'user', role: 'user', tokens: 20, preview: '请帮我修复登录页面的错误处理，现在就要。' },
    { id: 'r2', kind: 'group', role: 'mixed', tokens: 25, unitCount: 1, preview: '现在把标题改一下，再补充说明。' },
    { id: 'r3', kind: 'user', role: 'user', tokens: 18, preview: '我们觉得这个方案可以，反馈一下。' },
    { id: 'r4', kind: 'group', role: 'mixed', tokens: 15, unitCount: 1, preview: '请继续上次的任务，有问题随时说。' },
  ]
  for (const requestCard of requestCards) {
    const result = fallbackAnalysis(requestCard)
    assert.notEqual(result.importance, 'noisy', `用户请求不能被标 noisy：${requestCard.preview}`)
    assert.ok(result.importance === 'keep' || result.importance === 'important')
  }

  // ── 5. 结构 / 约束 / 决策 / 方案 / 交付结论 → important ──────────────────
  assert.equal(
    fallbackAnalysis({
      id: 'i1', kind: 'group', role: 'mixed', tokens: 500, unitCount: 5,
      preview: '用户要求必须使用中文回复，约束：不要修改测试。',
    }).importance,
    'important',
  )
  assert.equal(
    fallbackAnalysis({
      id: 'i2', kind: 'group', role: 'mixed', tokens: 300, unitCount: 3,
      preview: '决定采用方案 B，因为它的性能更好。',
    }).importance,
    'important',
  )
  assert.equal(
    fallbackAnalysis({
      id: 'i3', kind: 'group', role: 'mixed', tokens: 400, unitCount: 4,
      preview: '交付结论：v3 版本已经完成验收。',
    }).importance,
    'important',
  )

  // ── 6. 一般实现过程 / 工具输出 → keep（不是 noisy）──────────────────────
  assert.equal(
    fallbackAnalysis({
      id: 'k1', kind: 'group', role: 'mixed', tokens: 800, unitCount: 6,
      preview: '运行了 grep 并读取了两个文件，没有发现异常。',
    }).importance,
    'keep',
  )
})

test('fallbackAnalysis：importanceKind 种类映射、reason 与一致性硬规则', () => {
  const cases = [
    ['directive', { id: 'k1', kind: 'group', role: 'mixed', firstUserRequest: true, hasUserRequest: true, preview: '这个项目整体要做上下文管理插件，目标是让用户能丢弃无用历史。' }],
    ['constraint', { id: 'k2', kind: 'group', role: 'mixed', preview: '关键约束：历史不丢可恢复，禁止删除原始数据。' }],
    ['architecture', { id: 'k3', kind: 'group', role: 'mixed', preview: '项目结构分为 segments / scan / store / client 四个模块。' }],
    ['decision', { id: 'k4', kind: 'group', role: 'mixed', preview: '关键决策：采用分组卡方案，放弃步骤卡。' }],
    ['deliverable', { id: 'k5', kind: 'group', role: 'mixed', preview: '交付结论：v12 已完成验收。' }],
    ['feedback', { id: 'k6', kind: 'group', role: 'mixed', preview: '请帮我改一下卡片标题，现在太长了。' }],
    ['tool', { id: 'k7', kind: 'group', role: 'mixed', toolNames: ['read_file'], preview: '读取到文件内容：export const a = 1' }],
    ['process', { id: 'k8', kind: 'group', role: 'mixed', preview: '正在实现扫描逻辑，读取相关文件并修改代码。' }],
    ['noise', { id: 'k9', kind: 'group', role: 'mixed', tokens: 20, unitCount: 1, preview: 'Time sampled while preparing turn 1: 2026-11-28T18:11:16+08:00' }],
  ]
  const importantKinds = new Set(['directive', 'constraint', 'architecture', 'decision', 'deliverable'])
  for (const [expectedKind, card] of cases) {
    const result = fallbackAnalysis(card)
    assert.equal(result.importanceKind, expectedKind, `${card.preview} 应判 ${expectedKind}`)
    assert.ok(result.importanceReason.length > 0, 'reason 不能为空')
    assert.ok(Array.from(result.importanceReason).length <= 24, 'reason 不得超过 24 个字符')
    // importance 必须与 kind 保持一致（与宿主 enrich 的硬规则对齐）。
    if (importantKinds.has(expectedKind)) assert.equal(result.importance, 'important')
    if (expectedKind === 'process' || expectedKind === 'tool') assert.notEqual(result.importance, 'important')
    if (expectedKind === 'noise') {
      assert.notEqual(result.importance, 'important')
      assert.equal(result.importance, 'noisy')
    }
    if (expectedKind === 'feedback') assert.notEqual(result.importance, 'noisy')
  }

  // reason 示例形态：关键约束带原文摘要，且不能出现「关键约束：关键约束：」重复前缀。
  const constraint = fallbackAnalysis({ id: 'kc', kind: 'group', role: 'mixed', preview: '关键约束：历史不丢可恢复，禁止删除原始数据。' })
  assert.ok(constraint.importanceReason.startsWith('关键约束：'))
  assert.ok(!constraint.importanceReason.includes('关键约束：关键约束'))
})

/* -------------------------------------------------------------------------- */
/* scanCards                                                                   */
/* -------------------------------------------------------------------------- */

test('scanCards：全部命中缓存时不调用 llm，importance 原样保留（旧缓存缺省为 keep）', async () => {
  const cards = ['a', 'b', 'c'].map(id => makeGroupCard(id))
  const legacyEntry = cacheEntryFor(cards[1], { at: 222, source: 'fallback' })
  // 模拟 v1 旧缓存：importance / importanceKind / importanceReason 都没有。
  delete legacyEntry.importance
  delete legacyEntry.importanceKind
  delete legacyEntry.importanceReason
  const cache = {
    a: cacheEntryFor(cards[0], { at: 111, importance: 'important', importanceKind: 'constraint', importanceReason: '关键约束：历史不丢可恢复' }),
    b: legacyEntry,
    c: cacheEntryFor(cards[2], { at: 333, importance: 'noisy', importanceKind: 'noise', importanceReason: '时间戳/系统提醒，可丢弃' }),
  }
  const llm = createFakeLlm(() => {
    throw new Error('全部命中缓存时不应该调用模型')
  })

  const result = await within(scanCards({ cards, cache, model: MODEL, llm }))

  assert.equal(llm.calls.length, 0)
  assert.deepEqual(result.stats, {
    requested: 3,
    fromCache: 3,
    analyzed: 0,
    failed: 0,
    batches: 0,
    failedBatches: 0,
  })
  assert.equal(result.lastError, null)
  assert.deepEqual(Object.keys(result.entries).sort(), ['a', 'b', 'c'])
  assert.equal(result.entries.a.source, 'ai')
  assert.equal(result.entries.a.at, 111)
  assert.equal(result.entries.a.model, 'old/model')
  assert.equal(result.entries.a.title, '缓存标题')
  assert.equal(result.entries.a.importance, 'important', '缓存命中保留原 importance')
  assert.equal(result.entries.a.importanceKind, 'constraint', '缓存命中保留原 importanceKind')
  assert.equal(result.entries.a.importanceReason, '关键约束：历史不丢可恢复', '缓存命中保留原 importanceReason')
  assert.equal(result.entries.b.source, 'fallback')
  assert.equal(result.entries.b.importance, 'keep', '旧缓存缺失 importance 时按 keep')
  assert.equal(result.entries.b.importanceKind, 'process', '旧缓存缺失 kind 时按 importance 推断')
  assert.ok(result.entries.b.importanceReason.length > 0, '旧缓存缺失 reason 时补默认理由')
  assert.equal(result.entries.c.importance, 'noisy')
  assert.equal(result.entries.c.importanceKind, 'noise')
})

test('scanCards：部分命中缓存只请求剩余卡片，并构造合法 GenerateOptions', async () => {
  const cards = ['a', 'b', 'c'].map(id => makeGroupCard(id))
  const cache = { a: cacheEntryFor(cards[0], { importance: 'important' }) }
  const llm = createFakeLlm(echoStream())

  const result = await within(scanCards({ cards, cache, model: MODEL, llm }))

  assert.equal(llm.calls.length, 1, '只要有一批需要请求')
  const options = llm.calls[0]
  assert.equal(options.provider, MODEL.provider)
  assert.equal(options.model, MODEL.model)
  assert.equal(options.maxTokens, DEFAULT_SCAN_CONFIG.maxTokens)
  assert.equal(options.temperature, DEFAULT_SCAN_CONFIG.temperature)
  assert.ok(options.signal instanceof AbortSignal, '每批都要带 AbortSignal')
  assert.equal(options.messages.length, 1)
  assert.equal(options.messages[0].role, 'user')
  assert.equal(options.messages[0].content.length, 1)
  assert.equal(options.messages[0].content[0].type, 'text')
  assert.equal(typeof options.messages[0].content[0].text, 'string')
  assert.deepEqual(promptIds(options), ['b', 'c'], '只把未命中的卡片送进 prompt')
  assert.ok(promptOf(options).includes('id: b'))
  assert.ok(!promptOf(options).includes('id: a'))

  assert.equal(result.entries.a.source, 'ai', '缓存条目保持原来源')
  assert.equal(result.entries.a.at, 111)
  assert.equal(result.entries.a.hash, cardHash(cards[0]), '缓存条目的 hash 应等于当前卡片内容的指纹')
  assert.equal(result.entries.a.importance, 'important')
  assert.equal(result.entries.b.source, 'ai')
  assert.equal(result.entries.c.source, 'ai')
  assert.deepEqual(result.stats, {
    requested: 3,
    fromCache: 1,
    analyzed: 2,
    failed: 0,
    batches: 1,
    failedBatches: 0,
  })
  assert.equal(result.lastError, null)

  // 每个条目都带 source / at / model / hash / importance，且分类/重要度合法。
  // 缓存命中条目保留它自己的 model（a 是 'old/model'），新分析条目用当前模型。
  for (const [id, entry] of Object.entries(result.entries)) {
    assert.ok(entry.source === 'ai' || entry.source === 'fallback')
    assert.equal(typeof entry.at, 'number')
    assert.equal(entry.model, id === 'a' ? 'old/model' : MODEL_LABEL)
    assert.match(entry.hash, /^[0-9a-f]{16}$/)
    assert.ok(CATEGORY_IDS.includes(entry.category))
    assert.ok(IMPORTANCE_IDS.includes(entry.importance))
  }
})

test('scanCards：AI 正常返回时 source=ai，标题/简介/importance 来自模型', async () => {
  const cards = [makeGroupCard('a'), makeGroupCard('b')]
  const llm = createFakeLlm(streamJson([
    {
      id: 'a', category: 'goal', title: '需求整理', summary: '用户提出实现扫描模块',
      importance: 'important', importanceKind: 'deliverable', importanceReason: '交付结论：扫描模块完成',
    },
    {
      id: 'b', category: 'tooling', title: '读取文件', summary: '调用 read_file 读取内容',
      importance: 'noisy', importanceKind: 'noise', importanceReason: '工具输出，可精简', // 通用理由，后处理应替换
    },
  ]))

  const result = await within(scanCards({ cards, model: MODEL, llm }))

  assert.equal(result.stats.analyzed, 2)
  assert.equal(result.stats.failed, 0)
  assert.equal(result.entries.a.category, 'goal')
  assert.equal(result.entries.a.title, '需求整理')
  assert.equal(result.entries.a.summary, '用户提出实现扫描模块')
  assert.equal(result.entries.a.importance, 'important')
  assert.equal(result.entries.a.importanceKind, 'deliverable')
  assert.equal(result.entries.a.importanceReason, '交付结论：扫描模块完成')
  assert.equal(result.entries.b.category, 'tooling')
  assert.equal(result.entries.b.importance, 'noisy')
  assert.equal(result.entries.b.importanceKind, 'noise')
  assert.equal(result.entries.b.importanceReason, '无用元信息：读取文件', '通用理由应被具体化')
  assert.equal(result.entries.b.source, 'ai')
})

test('scanCards：entries 携带 importanceKind/importanceReason，并按硬规则修正不一致', async () => {
  const cards = ['a', 'b', 'c', 'd', 'e'].map(id => makeGroupCard(id, {
    preview: `用户要求实现 ${id}，关键约束：历史不丢可恢复。`,
  }))
  const llm = createFakeLlm(streamJson([
    // a：完全一致 → 原样保留
    { id: 'a', category: 'goal', title: '一致', summary: '一致', importance: 'important', importanceKind: 'constraint', importanceReason: '关键约束：历史不丢可恢复' },
    // b：重要种类却被标 keep → 必须抬成 important
    { id: 'b', category: 'goal', title: '抬升', summary: '抬升', importance: 'keep', importanceKind: 'deliverable', importanceReason: '交付结论：已完成' },
    // c：process 却被标 important → 必须降级 keep
    { id: 'c', category: 'code', title: '降级', summary: '降级', importance: 'important', importanceKind: 'process', importanceReason: '' },
    // d：feedback 却被标 noisy → 必须修正为 keep
    { id: 'd', category: 'goal', title: '用户', summary: '用户', importance: 'noisy', importanceKind: 'feedback', importanceReason: '' },
    // e：完全没给 kind/reason → 用兜底推断补齐，绝不出现 null / 空串
    { id: 'e', category: 'goal', title: '缺失', summary: '缺失', importance: 'important' },
  ]))

  const result = await within(scanCards({ cards, model: MODEL, llm }))

  assert.equal(result.entries.a.importance, 'important')
  assert.equal(result.entries.a.importanceKind, 'constraint')
  assert.equal(result.entries.a.importanceReason, '关键约束：历史不丢可恢复')

  assert.equal(result.entries.b.importance, 'important', '重要种类必须 important')
  assert.equal(result.entries.b.importanceKind, 'deliverable')
  assert.equal(result.entries.b.importanceReason, '交付结论：已完成')

  assert.equal(result.entries.c.importance, 'keep', 'process 不得 important')
  assert.equal(result.entries.c.importanceKind, 'process')
  assert.ok(result.entries.c.importanceReason.length > 0, 'reason 缺失时补默认理由')

  assert.equal(result.entries.d.importance, 'keep', 'feedback 不得 noisy')
  assert.equal(result.entries.d.importanceKind, 'feedback')
  assert.ok(result.entries.d.importanceReason.length > 0)

  assert.ok(result.entries.e.importanceKind !== null && result.entries.e.importanceKind !== undefined, '缺失 kind 必须推断补齐')
  assert.ok(result.entries.e.importanceReason.length > 0, '缺失 reason 必须补齐')
  assert.equal(result.entries.e.importance, 'important', 'AI 判 important 且无 kind 时不应被误降级')

  // 每个条目都必须是完整、合法的契约形状。
  for (const entry of Object.values(result.entries)) {
    assert.ok(IMPORTANCE_KINDS.some(kind => kind.id === entry.importanceKind), `非法 kind: ${entry.importanceKind}`)
    assert.ok(entry.importanceReason.length > 0, 'reason 不能为空')
    assert.ok(Array.from(entry.importanceReason).length <= 24, 'reason 不得超过 24 个字符')
    assert.ok(CATEGORY_IDS.includes(entry.category))
  }
})

test('scanCards：AI 与 fallback 路径的 entries 都带 hash（等于 cardHash 原始分组卡）', async () => {
  // 模拟宿主真实卡片结构：v2 分组卡，只有
  // { id, kind, role, turn, tokens, unitCount, toolNames, preview }，没有 title。
  const cards = [
    {
      id: 'host-1', kind: 'group', role: 'mixed', turn: 0, tokens: 1600, unitCount: 9,
      toolNames: [], preview: '请实现上下文管理插件的扫描模块。',
    },
    {
      id: 'host-2', kind: 'group', role: 'mixed', turn: 2, tokens: 300, unitCount: 2,
      toolNames: ['read_file'], preview: '读取到文件内容。',
    },
  ]
  // host-2 让模型返回坏 JSON，从而走 fallback 路径，验证兜底条目同样带 hash。
  const llm = createFakeLlm(async function* stream(options) {
    const ids = promptIds(options)
    if (ids.includes('host-2')) {
      yield { type: 'text-delta', index: 0, text: '没有 JSON' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield { type: 'text-delta', index: 0, text: JSON.stringify(analysisPayload(ids)) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })

  const result = await within(scanCards({
    cards,
    model: MODEL,
    llm,
    config: { batchSize: 1, maxConcurrentBatches: 1, retries: 0 },
  }))

  assert.equal(result.entries['host-1'].source, 'ai')
  assert.equal(result.entries['host-1'].hash, cardHash(cards[0]))
  assert.equal(result.entries['host-2'].source, 'fallback')
  assert.equal(result.entries['host-2'].hash, cardHash(cards[1]))
  for (const [id, entry] of Object.entries(result.entries)) {
    const raw = cards.find(card => card.id === id)
    assert.equal(entry.hash, cardHash(raw), `entries[${id}].hash 必须等于 cardHash(原始卡片)`)
    assert.match(entry.hash, /^[0-9a-f]{16}$/)
  }

  // 宿主会把 entries 原样存进缓存；再扫一次必须全部命中
  //（hash 不一致就会永远 analyzed=false）。
  const cache = JSON.parse(JSON.stringify(result.entries))
  const second = await within(scanCards({ cards, cache, model: MODEL, llm }))
  assert.equal(second.stats.fromCache, 2)
  assert.equal(second.stats.batches, 0)
  assert.equal(llm.calls.length, 2, '命中缓存后不应新增模型请求')
})

test('scanCards：某批返回坏 JSON 时该批兜底且整次扫描不 reject（含 fallback importance）', async () => {
  // 第一张是典型的系统提醒噪音（小体量 + Time sampled），验证兜底 importance 生效。
  const cards = [
    makeGroupCard('a', { tokens: 30, unitCount: 1, preview: 'Time sampled while preparing turn 1, step 1: 2026-11-18' }),
    makeGroupCard('b'),
  ]
  const llm = createFakeLlm(async function* stream(options) {
    const ids = promptIds(options)
    if (ids.includes('a')) {
      // 第一批：模型说了一堆废话，没有任何 JSON。
      yield { type: 'text-delta', index: 0, text: '抱歉，我无法完成这个任务。' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield { type: 'text-delta', index: 0, text: JSON.stringify(analysisPayload(ids, { importance: 'keep' })) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })

  const result = await within(scanCards({
    cards,
    model: MODEL,
    llm,
    config: { batchSize: 1, maxConcurrentBatches: 1, retries: 0 },
  }))

  assert.equal(result.entries.a.source, 'fallback', '坏 JSON 的那一批应全部兜底')
  assert.equal(result.entries.a.importance, 'noisy', '兜底 importance 按启发式生效')
  assert.equal(result.entries.a.importanceKind, 'noise', '兜底 entries 也必须带合法 importanceKind')
  assert.ok(result.entries.a.importanceReason.length > 0, '兜底 entries 也必须带 importanceReason')
  assert.equal(result.entries.b.source, 'ai')
  assert.equal(result.stats.batches, 2)
  assert.equal(result.stats.failedBatches, 1)
  assert.equal(result.stats.failed, 1)
  assert.equal(result.stats.analyzed, 1)
  assert.ok(result.lastError !== null)
  assert.equal(result.lastError.batch, 1)
  assert.ok(result.lastError.message.length > 0)
})

test('scanCards：模型 error / aborted / max-tokens finish 都降级为兜底', async () => {
  const reasons = [
    { kind: 'error', failure: { message: 'provider down', code: 'X' } },
    { kind: 'aborted', failure: { message: 'stopped by provider', code: 'Y' } },
    { kind: 'max-tokens' },
  ]
  for (const reason of reasons) {
    const llm = createFakeLlm(streamJson([], { finish: reason }))
    const result = await within(scanCards({
      cards: [makeGroupCard('a')],
      model: MODEL,
      llm,
      config: { batchSize: 1, retries: 0 },
    }))
    assert.equal(result.entries.a.source, 'fallback', `finish=${reason.kind} 时应兜底`)
    assert.ok(IMPORTANCE_IDS.includes(result.entries.a.importance))
    assert.equal(result.stats.failedBatches, 1)
    assert.ok(result.lastError !== null)
    assert.ok(result.lastError.message.length > 0)
    if (reason.kind === 'error') assert.ok(result.lastError.message.includes('provider down'))
  }
})

test('scanCards：多批失败时 lastError 取批次号最大者（与完成顺序无关）', async () => {
  // batch 1（m1）慢失败，batch 2（m2）快失败：完成顺序是 2 → 1，
  // 但 lastError 必须稳定取批次号更大的 2。
  const llm = createFakeLlm(async function* stream(options) {
    const ids = promptIds(options)
    const slow = ids.includes('m1')
    await delay(slow ? 25 : 5)
    yield { type: 'finish', reason: { kind: 'error', failure: { message: slow ? 'first failed' : 'second failed', code: 'X' } } }
  })

  const result = await within(scanCards({
    cards: [makeGroupCard('m1'), makeGroupCard('m2')],
    model: MODEL,
    llm,
    config: { batchSize: 1, maxConcurrentBatches: 2, retries: 0 },
  }))

  assert.equal(result.stats.failedBatches, 2)
  assert.ok(result.lastError !== null)
  assert.equal(result.lastError.batch, 2, '并发下 lastError 必须取批次号最大者')
  assert.ok(result.lastError.message.includes('second failed'))
})

test('scanCards：AI 返回但缺个别 id 时，缺失卡片兜底、其余仍是 ai', async () => {
  const llm = createFakeLlm(async function* stream(options) {
    const ids = promptIds(options)
    // 只给第一张卡片结果，故意漏掉后面的。
    yield {
      type: 'text-delta',
      index: 0,
      text: JSON.stringify([{ id: ids[0], category: 'goal', title: '只给第一张', summary: '其余缺失', importance: 'important' }]),
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })

  const result = await within(scanCards({ cards: ['a', 'b', 'c'].map(id => makeGroupCard(id)), model: MODEL, llm }))

  assert.equal(result.entries.a.source, 'ai')
  assert.equal(result.entries.a.importance, 'important')
  assert.equal(result.entries.b.source, 'fallback')
  assert.equal(result.entries.c.source, 'fallback')
  assert.equal(result.stats.analyzed, 1)
  assert.equal(result.stats.failed, 2)
  assert.equal(result.stats.failedBatches, 0, '缺个别 id 不算整批失败')
  assert.equal(result.lastError, null)
})

test('scanCards：onProgress 每批一次，done/total 正确', async () => {
  const cards = Array.from({ length: 5 }, (_, index) => makeGroupCard(`c${index}`))
  const llm = createFakeLlm(echoStream())
  const progress = []

  const result = await within(scanCards({
    cards,
    model: MODEL,
    llm,
    config: { batchSize: 2, maxConcurrentBatches: 1 },
    onProgress: update => progress.push(update),
  }))

  assert.equal(result.stats.batches, 3)
  assert.equal(progress.length, 3, '每批完成后回调一次')
  assert.deepEqual(progress.map(update => update.total), [3, 3, 3])
  assert.deepEqual(progress.map(update => update.done), [1, 2, 3])
})

test('scanCards：调用方 signal 已 abort 时抛出 AbortError，且不调用模型', async () => {
  const controller = new AbortController()
  controller.abort()
  const llm = createFakeLlm(() => {
    throw new Error('已取消时不应调用模型')
  })

  await assert.rejects(
    within(scanCards({ cards: [makeGroupCard('a')], model: MODEL, llm, signal: controller.signal })),
    error => {
      assert.equal(error.name, 'AbortError')
      return true
    },
  )
  assert.equal(llm.calls.length, 0)
})

test('scanCards：abort 自定义 reason 时原样抛出 signal.reason', async () => {
  const reason = new Error('用户取消扫描')
  const controller = new AbortController()
  controller.abort(reason)
  const llm = createFakeLlm(echoStream())

  await assert.rejects(
    within(scanCards({ cards: [makeGroupCard('a')], model: MODEL, llm, signal: controller.signal })),
    error => {
      assert.equal(error, reason)
      return true
    },
  )
})

test('scanCards：运行中 abort 会抛出取消错误（不吞掉）', async () => {
  const controller = new AbortController()
  const llm = createFakeLlm(async function* stream() {
    yield { type: 'text-delta', index: 0, text: '分析中' }
    await new Promise(() => {}) // 永不结束：只能靠 abort 打断
  })

  const pending = within(scanCards({
    cards: [makeGroupCard('a')],
    model: MODEL,
    llm,
    signal: controller.signal,
  }))
  setTimeout(() => controller.abort(), 15)

  await assert.rejects(pending, error => {
    assert.equal(error.name, 'AbortError')
    return true
  })
})

test('scanCards：单批超时时兜底且不 reject', async () => {
  const llm = createFakeLlm(async function* stream() {
    await new Promise(() => {}) // 永不结束、也不理会 signal，验证超时不依赖适配器配合
    yield { type: 'text-delta', index: 0, text: '太晚了' }
  })
  const startedAt = Date.now()

  const result = await within(scanCards({
    cards: [makeGroupCard('a'), makeGroupCard('b')],
    model: MODEL,
    llm,
    config: { batchSize: 5, timeoutMs: 10, retries: 0 },
  }))

  assert.ok(Date.now() - startedAt < 2000, '超时后应尽快返回，不能 hang')
  assert.equal(result.entries.a.source, 'fallback')
  assert.equal(result.entries.b.source, 'fallback')
  assert.equal(result.stats.batches, 1)
  assert.equal(result.stats.failedBatches, 1)
  assert.equal(result.stats.failed, 2)
  assert.ok(result.lastError !== null)
  assert.match(result.lastError.message, /超时/u)
})

test('scanCards：没有可用模型或 llm 时全部兜底且不 reject（不调用 beforeBatch）', async () => {
  const cards = [makeGroupCard('a')]

  const noModelLlm = createFakeLlm(() => {
    throw new Error('没有模型时不应调用模型')
  })
  let beforeCalls = 0
  const noModel = await within(scanCards({
    cards,
    model: null,
    llm: noModelLlm,
    beforeBatch: async () => { beforeCalls += 1 },
  }))
  assert.equal(noModel.entries.a.source, 'fallback')
  assert.equal(noModel.stats.failedBatches, 1)
  assert.equal(noModelLlm.calls.length, 0)
  assert.equal(beforeCalls, 0, '根本发不出请求时不需要等 agent 空闲')
  assert.ok(noModel.lastError !== null)
  assert.ok(noModel.lastError.message.length > 0)

  const noLlm = await within(scanCards({ cards, model: MODEL, llm: null }))
  assert.equal(noLlm.entries.a.source, 'fallback')
  assert.equal(noLlm.stats.failedBatches, 1)

  // 完全空参数也不抛错，返回空结果。
  const empty = await within(scanCards())
  assert.deepEqual(empty.stats, {
    requested: 0,
    fromCache: 0,
    analyzed: 0,
    failed: 0,
    batches: 0,
    failedBatches: 0,
  })
  assert.deepEqual(empty.entries, {})
  assert.equal(empty.lastError, null)
})

test('scanCards：llm.stream 抛错 / 返回非流时整批兜底', async () => {
  const throwing = createFakeLlm(() => {
    throw new Error('网络断了')
  })
  const first = await within(scanCards({
    cards: [makeGroupCard('a')],
    model: MODEL,
    llm: throwing,
    config: { retries: 0 },
  }))
  assert.equal(first.entries.a.source, 'fallback')
  assert.equal(first.stats.failedBatches, 1)
  assert.ok(first.lastError.message.includes('网络断了'))

  const broken = createFakeLlm(() => 42)
  const second = await within(scanCards({
    cards: [makeGroupCard('b')],
    model: MODEL,
    llm: broken,
    config: { retries: 0 },
  }))
  assert.equal(second.entries.b.source, 'fallback')
  assert.equal(second.stats.failedBatches, 1)
  assert.ok(second.lastError.message.length > 0)
})

test('scanCards：maxCardsPerPass 只限制未命中卡片的 AI 分析量，并支持渐进覆盖', async () => {
  const cards = Array.from({ length: 5 }, (_, index) => makeGroupCard(`c${index}`))
  const llm = createFakeLlm(echoStream())

  const first = await within(scanCards({
    cards,
    model: MODEL,
    llm,
    config: { batchSize: 2, maxCardsPerPass: 3 },
  }))

  // 5 张卡片都收进来（缓存命中不花钱），但本次只分析前 3 张未命中卡片。
  assert.equal(first.stats.requested, 5)
  assert.equal(first.stats.analyzed, 3)
  assert.equal(first.stats.batches, 2)
  assert.deepEqual(Object.keys(first.entries).sort(), ['c0', 'c1', 'c2'])
  const firstRequested = llm.calls.flatMap(options => promptIds(options))
  assert.deepEqual(firstRequested, ['c0', 'c1', 'c2'], '超出预算的未命中卡片本次不发请求')

  // 第二轮：前 3 张命中缓存，预算继续用于剩余 2 张 → 最终全部卡片都有分析结果，
  // 而不是被永久截掉尾部。
  const cache = JSON.parse(JSON.stringify(first.entries))
  const callsBefore = llm.calls.length
  const second = await within(scanCards({
    cards,
    cache,
    model: MODEL,
    llm,
    config: { batchSize: 2, maxCardsPerPass: 3 },
  }))

  assert.equal(second.stats.requested, 5)
  assert.equal(second.stats.fromCache, 3)
  assert.equal(second.stats.analyzed, 2)
  assert.equal(second.stats.batches, 1)
  assert.deepEqual(Object.keys(second.entries).sort(), ['c0', 'c1', 'c2', 'c3', 'c4'])
  const secondRequested = llm.calls.slice(callsBefore).flatMap(options => promptIds(options))
  assert.deepEqual(secondRequested, ['c3', 'c4'], '缓存命中后预算应继续覆盖后面的卡片')
})

test('scanCards：第二次扫描命中缓存，且不修改 cache / cards 入参', async () => {
  const cards = ['a', 'b'].map(id => makeGroupCard(id))
  const llm = createFakeLlm(echoStream())

  const first = await within(scanCards({ cards, model: MODEL, llm }))
  assert.equal(llm.calls.length, 1)

  const cache = JSON.parse(JSON.stringify(first.entries))
  const cacheSnapshot = JSON.parse(JSON.stringify(cache))
  const cardsSnapshot = JSON.parse(JSON.stringify(cards))

  const second = await within(scanCards({ cards, cache, model: MODEL, llm }))

  assert.equal(llm.calls.length, 1, '第二次扫描全部命中缓存，不应再请求模型')
  assert.equal(second.stats.fromCache, 2)
  assert.equal(second.stats.batches, 0)
  assert.deepEqual(cache, cacheSnapshot, 'cache 是只读入参，不能被修改')
  assert.deepEqual(cards, cardsSnapshot, 'cards 入参不能被修改')
  assert.deepEqual(second.entries, first.entries)
  assert.ok(IMPORTANCE_IDS.includes(second.entries.a.importance))
})

test('scanCards：内容变化导致 hash 不匹配时重新分析', async () => {
  const card = makeGroupCard('a')
  const staleEntry = cacheEntryFor(card, { hash: cardHash({ ...card, preview: '这是修改前的旧内容' }) })
  const llm = createFakeLlm(echoStream())

  const result = await within(scanCards({ cards: [card], cache: { a: staleEntry }, model: MODEL, llm }))

  assert.equal(llm.calls.length, 1, '内容变了就要重新分析')
  assert.equal(result.stats.fromCache, 0)
  assert.equal(result.entries.a.source, 'ai')
})

test('scanCards：maxConcurrentBatches 显式配置生效且确实并发执行', async () => {
  let inFlight = 0
  let maxInFlight = 0
  const llm = createFakeLlm(options => {
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    const ids = promptIds(options)
    return (async function* stream() {
      await delay(20)
      inFlight -= 1
      yield { type: 'text-delta', index: 0, text: JSON.stringify(analysisPayload(ids)) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  })

  const cards = ['a', 'b', 'c'].map(id => makeGroupCard(id))
  const result = await within(scanCards({
    cards,
    model: MODEL,
    llm,
    config: { batchSize: 1, maxConcurrentBatches: 2 },
  }))

  assert.equal(result.stats.batches, 3)
  assert.equal(llm.calls.length, 3)
  assert.equal(maxInFlight, 2, '两批应重叠执行')
  assert.ok(maxInFlight <= 2, '并发数不能超过 maxConcurrentBatches')
})

test('scanCards：默认串行（maxConcurrentBatches=1，避免同 session 网关冲突）', async () => {
  let inFlight = 0
  let maxInFlight = 0
  const llm = createFakeLlm(options => {
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    const ids = promptIds(options)
    return (async function* stream() {
      await delay(10)
      inFlight -= 1
      yield { type: 'text-delta', index: 0, text: JSON.stringify(analysisPayload(ids)) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  })

  const result = await within(scanCards({
    cards: ['a', 'b', 'c'].map(id => makeGroupCard(id)),
    model: MODEL,
    llm,
    config: { batchSize: 1 }, // 不显式给并发：应取默认 1
  }))

  assert.equal(result.stats.batches, 3)
  assert.equal(result.stats.analyzed, 3)
  assert.equal(maxInFlight, 1, '默认必须串行，同一 session 只允许一条流')
})

test('scanCards：模型流缺少 finish 时仍能正常解析（宽容）', async () => {
  const llm = createFakeLlm(async function* stream(options) {
    const ids = promptIds(options)
    yield { type: 'text-delta', index: 0, text: JSON.stringify(analysisPayload(ids)) }
    // 故意不 yield finish：实现必须宽容。
  })

  const result = await within(scanCards({ cards: [makeGroupCard('a')], model: MODEL, llm }))

  assert.equal(result.entries.a.source, 'ai')
  assert.equal(result.stats.failedBatches, 0)
  assert.equal(result.lastError, null)
})

test('scanCards：只有 block-end 没有 text-delta 的流也能解析', async () => {
  const llm = createFakeLlm(async function* stream(options) {
    const ids = promptIds(options)
    yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify(analysisPayload(ids)) } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })

  const result = await within(scanCards({ cards: [makeGroupCard('a')], model: MODEL, llm }))

  assert.equal(result.entries.a.source, 'ai')
  assert.equal(result.entries.a.title, '标题1')
})

/* -------------------------------------------------------------------------- */
/* scanCards v2：重试 / beforeBatch / sessionId                                */
/* -------------------------------------------------------------------------- */

test('scanCards：失败后按 retries 重试，前两次失败第三次成功则该批为 ai', async () => {
  const cards = [makeGroupCard('r1')]
  let calls = 0
  let beforeCalls = 0
  const llm = createFakeLlm(async function* stream(options) {
    calls += 1
    const ids = promptIds(options)
    if (calls < 3) {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'Connection error.', code: 'X' } } }
      return
    }
    yield { type: 'text-delta', index: 0, text: JSON.stringify(analysisPayload(ids, { importance: 'important' })) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })

  const result = await within(scanCards({
    cards,
    model: MODEL,
    llm,
    config: { retries: 2, retryDelayMs: 0 },
    beforeBatch: async () => { beforeCalls += 1 },
  }))

  assert.equal(calls, 3, '首次 + 2 次重试')
  assert.equal(beforeCalls, 3, '每次尝试（含重试）前都调用 beforeBatch')
  assert.equal(result.entries.r1.source, 'ai', '重试成功应为 ai 而不是 fallback')
  assert.equal(result.entries.r1.importance, 'important')
  assert.equal(result.stats.analyzed, 1)
  assert.equal(result.stats.failed, 0)
  assert.equal(result.stats.failedBatches, 0)
  assert.equal(result.lastError, null)
})

test('scanCards：重试耗尽才兜底，退避按 retryDelayMs 指数增长', async () => {
  const llm = createFakeLlm(async function* stream() {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: 'Connection error.', code: 'X' } } }
  })

  const startedAt = Date.now()
  const result = await within(scanCards({
    cards: [makeGroupCard('x1')],
    model: MODEL,
    llm,
    config: { retries: 2, retryDelayMs: 20 },
  }))
  const elapsed = Date.now() - startedAt

  assert.equal(llm.calls.length, 3, '首次 + 2 次重试')
  assert.equal(result.entries.x1.source, 'fallback')
  assert.equal(result.stats.failedBatches, 1)
  assert.ok(result.lastError !== null)
  assert.ok(result.lastError.message.includes('Connection error'))
  assert.ok(result.lastError.message.includes('3 次'), '错误信息应提示已经尝试的次数')
  // 退避 20 + 40 = 60ms；只断言下界，避免机器调度导致偶发失败。
  assert.ok(elapsed >= 40, `重试应有指数退避（实际耗时 ${elapsed}ms）`)
})

test('scanCards：重试退避期间 abort 立即抛出且不再尝试', async () => {
  const controller = new AbortController()
  const llm = createFakeLlm(async function* stream() {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'X' } } }
  })

  const promise = scanCards({
    cards: [makeGroupCard('ab1')],
    model: MODEL,
    llm,
    config: { retries: 5, retryDelayMs: 200 },
    signal: controller.signal,
  })
  setTimeout(() => controller.abort(), 30)

  await assert.rejects(within(promise), error => {
    assert.equal(error.name, 'AbortError')
    return true
  })
  assert.equal(llm.calls.length, 1, 'abort 后不能再重试')
})

test('scanCards：beforeBatch 抛错时整次扫描抛出该错误（不 fallback、不调用模型）', async () => {
  const gateError = new Error('agent 仍在运行，稍后再发请求')
  const llm = createFakeLlm(() => {
    throw new Error('beforeBatch 失败时不应调用模型')
  })
  let beforeCalls = 0

  await assert.rejects(
    within(scanCards({
      cards: [makeGroupCard('g1'), makeGroupCard('g2')],
      model: MODEL,
      llm,
      config: { retries: 2 },
      beforeBatch: async () => {
        beforeCalls += 1
        throw gateError
      },
    })),
    error => {
      assert.equal(error, gateError, '应原样抛出 beforeBatch 的错误')
      return true
    },
  )
  assert.equal(beforeCalls, 1, '第一次失败就应中止，不再重试')
  assert.equal(llm.calls.length, 0, '根本没发出请求')
})

test('scanCards：beforeBatch 抛非 Error 时包装成 Error 抛出', async () => {
  const llm = createFakeLlm(() => {
    throw new Error('不应调用模型')
  })

  await assert.rejects(
    within(scanCards({
      cards: [makeGroupCard('g1')],
      model: MODEL,
      llm,
      beforeBatch: async () => {
        // eslint-disable-next-line no-throw-literal
        throw 'agent busy'
      },
    })),
    error => {
      assert.ok(error instanceof Error)
      assert.ok(error.message.includes('agent busy'))
      return true
    },
  )
})

test('scanCards：beforeBatch 每批调用一次（多批、无重试时等于批数）', async () => {
  let beforeCalls = 0
  const llm = createFakeLlm(echoStream())

  const result = await within(scanCards({
    cards: ['a', 'b', 'c'].map(id => makeGroupCard(id)),
    model: MODEL,
    llm,
    config: { batchSize: 1, maxConcurrentBatches: 1 },
    beforeBatch: async () => { beforeCalls += 1 },
  }))

  assert.equal(result.stats.batches, 3)
  assert.equal(beforeCalls, 3, '每批开始前调用一次')
})

test('scanCards：sessionId 透传到 llm.stream options（没有就不带）', async () => {
  const llm = createFakeLlm(echoStream())
  await within(scanCards({
    cards: [makeGroupCard('s1')],
    model: MODEL,
    llm,
    sessionId: 'sess-42',
  }))
  assert.equal(llm.calls[0].sessionId, 'sess-42')

  const llm2 = createFakeLlm(echoStream())
  await within(scanCards({ cards: [makeGroupCard('s2')], model: MODEL, llm: llm2 }))
  assert.equal('sessionId' in llm2.calls[0], false, '未提供 sessionId 时不应凭空添加')
})

test('v10 项目整体指示规则：firstUserRequest 必须 important、参与 hash、prompt 明示', () => {
  const card = {
    id: 'g_42', kind: 'group', role: 'mixed', turn: 1, tokens: 9000, unitCount: 6,
    preview: '系统提醒 2026-01-01T00:00:00Z ... 然后用户说：我们要做一个持久化的上下文管理插件，整体目标是……',
    firstUserRequest: true,
    hasUserRequest: true,
  }
  const normalized = normalizeCardForScan(card)
  assert.equal(normalized.firstUserRequest, true)
  assert.equal(normalized.hasUserRequest, true)
  // hash 必须感知规则提示（否则旧缓存不会失效）
  const hashOn = cardHash({ ...card, firstUserRequest: true })
  const hashOff = cardHash({ ...card, firstUserRequest: false })
  assert.notEqual(hashOn, hashOff)
  // fallback：包含首条用户请求的卡片必须 important（即使混有时间戳/系统提醒）
  const fallback = fallbackAnalysis(card)
  assert.equal(fallback.importance, 'important')
  assert.equal(fallback.importanceKind, 'directive', '首条用户请求应标为 directive（项目整体指示）')
  // 包含用户请求但非首条的卡片不得 noisy
  const followUp = fallbackAnalysis({ ...card, id: 'g_43', firstUserRequest: false, hasUserRequest: true })
  assert.notEqual(followUp.importance, 'noisy')
  // prompt 明示规则与卡片标注
  const prompt = buildScanPrompt([card])
  assert.ok(prompt.includes('首条用户请求'))
  assert.ok(prompt.includes('必须标为 "important"'))
  assert.ok(prompt.includes('首条用户请求: 是'))
  assert.ok(prompt.includes('包含用户请求: 是'))
})

/* -------------------------------------------------------------------------- */
/* v13：交付/验证结论识别（prompt v4.1 + 确定性后处理）                        */
/* -------------------------------------------------------------------------- */

test('v13 真实误判样本：交付/验证结论不再被判 process（6 条真实样本 ≥5 条正确）', async () => {
  // 真实会话里 AI 的历史误判：交付/验收总结被判 process/keep。
  const samples = [
    { title: 'task-24验证全绿报告', summary: 'task-24 的验证全部通过，测试全绿，报告已归档。', importance: 'keep', importanceKind: 'process', importanceReason: '实现过程，可精简', expectKind: 'deliverable' },
    { title: 'v8自动分析与详情增强', summary: 'v8 自动分析与详情增强已生效并完成验收。', importance: 'keep', importanceKind: 'process', importanceReason: '实现过程，可精简', expectKind: 'deliverable' },
    { title: 'v11规则型重要度交付', summary: 'v11 规则型重要度交付完成汇报。', importance: 'keep', importanceKind: 'process', importanceReason: '实现过程，可精简', expectKind: 'deliverable' },
    { title: 'v12交付总结', summary: '交付总结：种类/分区/人工纠正。', importance: 'keep', importanceKind: 'process', importanceReason: '实现过程，可精简', expectKind: 'deliverable' },
    { title: '派发v9视觉交互重做任务', summary: '给子代理派发视觉交互重做任务并分工。', importance: 'important', importanceKind: 'decision', importanceReason: '关键决策：派发视觉交互重做任务', expectKind: 'decision' },
    { title: '改代码并调度团队任务', summary: '修改扫描模块代码并调度团队任务。', importance: 'keep', importanceKind: 'process', importanceReason: '实现过程，可精简', expectKind: 'process' },
    { title: '等待子代理与任务推进', summary: '正在等待子代理返回结果，继续推进任务。', importance: 'keep', importanceKind: 'process', importanceReason: '实现过程，可精简', expectKind: 'process' },
    { title: '继续', summary: '用户要求继续。', importance: 'keep', importanceKind: 'feedback', importanceReason: '用户需求或反馈', expectKind: 'feedback' },
    { title: '继续改进', summary: '用户要求继续改进整体方案。', importance: 'important', importanceKind: 'directive', importanceReason: '用户整体迭代要求', expectKind: 'directive' },
  ]
  const cards = samples.map((sample, index) => makeGroupCard(`real_${index}`, { preview: `${sample.title}：${sample.summary}` }))
  const llm = createFakeLlm(async function* stream(options) {
    const ids = promptIds(options)
    yield {
      type: 'text-delta',
      index: 0,
      text: JSON.stringify(ids.map((id, index) => {
        const { expectKind, ...analysis } = samples[index]
        return { id, category: 'other', ...analysis }
      })),
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })

  const result = await within(scanCards({ cards, model: MODEL, llm }))

  let matched = 0
  for (let index = 0; index < samples.length; index += 1) {
    const entry = result.entries[`real_${index}`]
    assert.equal(entry.source, 'ai')
    assert.equal(entry.importanceKind, samples[index].expectKind, `${samples[index].title} 应判 ${samples[index].expectKind}，实际 ${entry.importanceKind}`)
    if (entry.importanceKind === samples[index].expectKind) matched += 1
  }
  assert.ok(matched >= 5, `6 条真实样本至少 5 条种类正确（实际 ${matched}）`)

  // 交付/验证结论：deliverable + important，理由至少「交付结论：{title}」。
  for (const index of [0, 1, 2, 3]) {
    const entry = result.entries[`real_${index}`]
    assert.equal(entry.importance, 'important', '交付结论必须 important')
    assert.ok(entry.importanceReason.startsWith('交付结论：'), `交付理由应具体：${entry.importanceReason}`)
  }
  // 过程卡：keep 且理由具体（引用任务名），不能是通用文案。
  for (const index of [5, 6]) {
    const entry = result.entries[`real_${index}`]
    assert.equal(entry.importance, 'keep')
    assert.ok(entry.importanceReason.startsWith('实现过程：'), `过程理由应具体：${entry.importanceReason}`)
  }
  // 派发任务：保持 decision + important（关键决策，不应被降成交付或过程）。
  assert.equal(result.entries.real_4.importanceKind, 'decision')
  assert.equal(result.entries.real_4.importance, 'important')
  // 用户「继续」类纯指令：至少 keep，不得 noisy。
  assert.notEqual(result.entries.real_7.importance, 'noisy')
  assert.notEqual(result.entries.real_8.importance, 'noisy')

  // 所有理由都必须具体：非空、≤24 字、不在通用黑名单里。
  const banned = new Set(['实现过程，可精简', '工具输出，可精简', '用户需求或反馈', '上下文片段'])
  for (const entry of Object.values(result.entries)) {
    assert.ok(entry.importanceReason.length > 0, 'reason 不能为空')
    assert.ok(!banned.has(entry.importanceReason), `不允许通用理由：${entry.importanceReason}`)
    assert.ok(Array.from(entry.importanceReason).length <= 24)
  }
})

test('v13 后处理：交付/过程互斥样本（提升、降级与理由具体化）', async () => {
  const samples = [
    // 过程 kind + 交付强特征（测试通过/验收）→ 提升 deliverable/important
    { title: '测试通过报告', summary: '全部测试通过，可以验收。', importance: 'keep', importanceKind: 'process', importanceReason: '实现过程，可精简', expectKind: 'deliverable', expectImportance: 'important' },
    // deliverable kind + 过程强特征（等待/调度）→ 降级 process/keep
    { title: '子代理任务调度', summary: '正在等待子代理返回结果。', importance: 'important', importanceKind: 'deliverable', importanceReason: '交付结论：等待结果', expectKind: 'process', expectImportance: 'keep' },
    // tool kind + 已安装生效 → 提升 deliverable/important
    { title: '已安装生效报告', summary: '依赖已安装生效，运行正常。', importance: 'keep', importanceKind: 'tool', importanceReason: '工具输出，可精简', expectKind: 'deliverable', expectImportance: 'important' },
    // 同时命中交付与过程强特征：先升后降，最终按过程处理（过程强特征不得被误升）
    { title: '等待交付结果', summary: '当前仍在等待，尚未交付。', importance: 'keep', importanceKind: 'process', importanceReason: '实现过程，可精简', expectKind: 'process', expectImportance: 'keep' },
  ]
  const cards = samples.map((sample, index) => makeGroupCard(`pp_${index}`, { preview: `${sample.title}：${sample.summary}` }))
  const llm = createFakeLlm(async function* stream(options) {
    const ids = promptIds(options)
    yield {
      type: 'text-delta',
      index: 0,
      text: JSON.stringify(ids.map((id, index) => {
        const { expectKind, expectImportance, ...analysis } = samples[index]
        return { id, category: 'other', ...analysis }
      })),
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })

  const result = await within(scanCards({ cards, model: MODEL, llm }))
  for (let index = 0; index < samples.length; index += 1) {
    const entry = result.entries[`pp_${index}`]
    assert.equal(entry.importanceKind, samples[index].expectKind, `${samples[index].title} 种类错误`)
    assert.equal(entry.importance, samples[index].expectImportance, `${samples[index].title} importance 错误`)
    assert.ok(entry.importanceReason.length > 0)
    assert.notEqual(entry.importanceReason, '实现过程，可精简')
    if (samples[index].expectKind === 'deliverable') {
      assert.ok(entry.importanceReason.startsWith('交付结论：'), `交付理由应具体：${entry.importanceReason}`)
    } else {
      assert.ok(entry.importanceReason.startsWith('实现过程：'), `过程理由应具体：${entry.importanceReason}`)
    }
  }
})

/* -------------------------------------------------------------------------- */
/* v13.3：fallback 也走交付/过程后处理（模型不可用时同样有区分度）             */
/* -------------------------------------------------------------------------- */

test('v13.3 fallback：无 AI 时交付/验证结论也判 deliverable/important，过程卡判 process', async () => {
  // 交付/验证强特征：无 AI 时也必须识别成 deliverable/important，并给出具体「交付结论：{title}」。
  const deliverablePreviews = [
    'task-24 验证全绿报告：所有验证全部通过，测试全绿，报告已归档。',
    'v8 已安装生效：依赖已安装生效，运行正常。',
    'v11 交付说明：重要度功能已交付，完成汇报。',
    '验收报告：全部测试通过，可以上线。',
  ]
  for (const [index, preview] of deliverablePreviews.entries()) {
    const result = fallbackAnalysis({ id: `fd_${index}`, kind: 'group', role: 'mixed', tokens: 900, unitCount: 6, toolNames: [], preview })
    assert.equal(result.source, 'fallback')
    assert.equal(result.importanceKind, 'deliverable', `${preview} 应为 deliverable`)
    assert.equal(result.importance, 'important', '交付结论必须 important')
    assert.ok(result.importanceReason.startsWith('交付结论：'), `交付理由应具体：${result.importanceReason}`)
    assert.ok(Array.from(result.importanceReason).length <= 24)
  }

  // 过程强特征：不得被误升为 deliverable，保持 process/keep，理由引用任务名。
  const processPreviews = [
    '等待子代理返回结果，继续推进任务。',
    '正在读取相关文件并修改代码，调度团队任务。',
    '检索相关代码并探索实现路径。',
  ]
  for (const [index, preview] of processPreviews.entries()) {
    const result = fallbackAnalysis({ id: `fp_${index}`, kind: 'group', role: 'mixed', tokens: 900, unitCount: 6, toolNames: [], preview })
    assert.equal(result.importanceKind, 'process', `${preview} 应保持 process`)
    assert.equal(result.importance, 'keep')
    assert.ok(result.importanceReason.startsWith('实现过程：'), `过程理由应具体：${result.importanceReason}`)
    assert.ok(Array.from(result.importanceReason).length <= 24)
  }

  // 同时含「等待」与「交付」：过程强特征优先，不得误升 deliverable。
  const ambiguous = fallbackAnalysis({
    id: 'fa_0', kind: 'group', role: 'mixed', tokens: 900, unitCount: 6, toolNames: [],
    preview: '等待交付结果：当前仍在等待，尚未交付。',
  })
  assert.equal(ambiguous.importanceKind, 'process')
  assert.equal(ambiguous.importance, 'keep')

  // fallback 结果的所有 reason 都必须具体（非空、≤24、不在通用黑名单）。
  const banned = new Set(['实现过程，可精简', '工具输出，可精简', '用户需求或反馈', '上下文片段'])
  for (const preview of [...deliverablePreviews, ...processPreviews]) {
    const result = fallbackAnalysis({ id: 'check', kind: 'group', role: 'mixed', tokens: 900, unitCount: 6, toolNames: [], preview })
    assert.ok(result.importanceReason.length > 0)
    assert.ok(!banned.has(result.importanceReason), `不允许通用理由：${result.importanceReason}`)
    assert.ok(Array.from(result.importanceReason).length <= 24)
  }

  // 集成：模型不可用（llm=null）时，scanCards 的 fallback entries 同样经过后处理。
  const cards = [
    makeGroupCard('noai-1', { preview: deliverablePreviews[0] }),
    makeGroupCard('noai-2', { preview: processPreviews[0] }),
  ]
  const noAi = await within(scanCards({ cards, model: MODEL, llm: null }))
  assert.equal(noAi.entries['noai-1'].source, 'fallback')
  assert.equal(noAi.entries['noai-1'].importanceKind, 'deliverable', '无 AI 时交付样本仍应为 deliverable')
  assert.equal(noAi.entries['noai-1'].importance, 'important')
  assert.ok(noAi.entries['noai-1'].importanceReason.startsWith('交付结论：'))
  assert.equal(noAi.entries['noai-2'].importanceKind, 'process', '无 AI 时过程样本仍应为 process')
  assert.equal(noAi.entries['noai-2'].importance, 'keep')
})

/* -------------------------------------------------------------------------- */
/* v14.1：fallback 纯确认/寒暄 noise 判定收敛                                  */
/* -------------------------------------------------------------------------- */

test('v14.1 fallback：折叠标点/emoji 后纯确认判 noise；含请求语义不得 noise', () => {
  // 纯确认/寒暄（含标点、多词组合、emoji）：→ noise/noisy/「纯确认，可精简」。
  const noisePreviews = ['好的', '收到，谢谢', 'OK', '👍', '好的，收到，谢谢！', 'okay，了解', '👌 嗯', '明白 感谢']
  for (const preview of noisePreviews) {
    const result = fallbackAnalysis({ id: 'nc', kind: 'group', role: 'mixed', tokens: 20, unitCount: 1, preview })
    assert.equal(result.importanceKind, 'noise', `${preview} 应判 noise`)
    assert.equal(result.importance, 'noisy')
    assert.equal(result.importanceReason, '纯确认，可精简')
  }

  // 用户卡片：纯确认且无请求语义可 noise。
  assert.equal(fallbackAnalysis({ id: 'u1', kind: 'user', role: 'user', tokens: 20, preview: '好的' }).importanceKind, 'noise')

  // 含请求/问题语义：一律不得 noise（继续/继续改进/请修改/好的请继续/为什么）。
  for (const preview of ['继续', '继续改进', '请修改', '好的，请继续', '为什么这样']) {
    const result = fallbackAnalysis({ id: 'nn', kind: 'group', role: 'mixed', tokens: 200, unitCount: 2, preview })
    assert.notEqual(result.importanceKind, 'noise', `${preview} 不得判 noise`)
    assert.notEqual(result.importance, 'noisy')
  }

  // 混合「确认 + 请求」：收到，但请改成 X → keep（不得 noisy）。
  const mixed = fallbackAnalysis({ id: 'm', kind: 'group', role: 'mixed', tokens: 200, unitCount: 2, preview: '收到，但请改成 X' })
  assert.equal(mixed.importance, 'keep')
  assert.notEqual(mixed.importanceKind, 'noise')

  // 超过 20 字的寒暄串不当作纯确认（避免误伤长文本）。
  const longText = fallbackAnalysis({ id: 'l', kind: 'group', role: 'mixed', tokens: 200, preview: '好的'.repeat(15) })
  assert.notEqual(longText.importanceKind, 'noise')

  // 用户请求总则不变：hasUserRequest 的卡片即使文本是纯确认也不得 noisy。
  const requestCard = fallbackAnalysis({ id: 'r', kind: 'group', role: 'mixed', tokens: 100, hasUserRequest: true, preview: '好的' })
  assert.notEqual(requestCard.importance, 'noisy')
})
