/**
 * context-manager — Host 半装配测试（用假 ctx 直接 apply lib/impl.js）。
 *
 * 覆盖：动态子模块加载、模型工具注册、session/event 自动分析监听、dispose 清理。
 * 不启动 DSH、不启动浏览器。
 *
 * 运行：node --test tests/impl.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'context-manager-impl-'))
process.env.DSH_HOME = HOME

const { Context } = await import('@deepseek-ai/cordis')
const { buildSessionHeader } = await import('@deepseek-ai/dsh-session')
const { brandString } = await import('@deepseek-ai/dsh-brand')
const sessionStoreModule = await import('@deepseek-ai/dsh-session-store')
const sessionDataModule = await import('@deepseek-ai/dsh-session-data-persisted')
const projectionModule = await import('@deepseek-ai/dsh-session-projection')
const tokenMeterModule = await import('@deepseek-ai/dsh-token-meter')
const llm = await import('@deepseek-ai/dsh-llm')

const { canonicalHeader } = sessionStoreModule

/** 建最小宿主（SessionStore + projection + tokenMeter），返回真实 ctx。 */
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

/** 追加一个完整 turn（user + assistant），供自动分析触发。 */
function appendTurn(session, turn) {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  session.append('user/message', llm.createUserMessage({
    content: [{ type: 'text', text: `第 ${turn} 轮：把 login 改成异步。` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn,
    step: 1,
    message: llm.createAssistantMessage({
      content: [{ type: 'text', text: `第 ${turn} 轮完成。` }],
      source: { provider: 'mock', model: 'mock' },
    }),
    stream: [],
    usage: { inputTokens: 1_000, outputTokens: 100 },
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

test('impl.apply：注册工具 / 监听（不注册路由），并能完成一次手动扫描与自动分析', async t => {
  t.after(() => { rmSync(HOME, { recursive: true, force: true }) })
  const realCtx = await createHost()
  const session = await createSession(realCtx, 'impl-session')
  session.append('request/header', {
    header: canonicalHeader({ config: { provider: 'mock', model: 'mock' } }),
    reason: 'initial',
  })
  session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: 100_000 })
  appendTurn(session, 1)

  const routes = []
  const tools = []
  const listeners = []
  const warnings = []
  let llmCalls = 0
  /** 假 llm：从 prompt 抠卡片 id 返回合法 JSON。 */
  const fakeLlm = {
    async *stream(options) {
      llmCalls += 1
      const prompt = options.messages?.[0]?.content?.[0]?.text ?? ''
      const ids = [...new Set(prompt.match(/g-[a-z]+-\d+/g) ?? [])]
      yield {
        type: 'text-delta',
        index: 0,
        text: JSON.stringify(ids.map(id => ({ id, category: 'goal', title: `AI-${id}`, summary: '简介' }))),
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const services = {
    agentDefaultModel: undefined,
  }
  const fakeCtx = {
    logger: () => ({ info() {}, warn: message => warnings.push(message), error() {} }),
    get: name => services[name],
    on: (event, listener) => {
      listeners.push({ event, listener })
      return () => {}
    },
    effect: (fn) => {
      const disposer = fn()
      return () => { if (typeof disposer === 'function') disposer() }
    },
    webServer: {
      register: (route) => {
        routes.push(route)
        return () => {}
      },
    },
    tools: {
      register: (tool) => {
        tools.push(tool)
        return () => {}
      },
    },
    sessions: realCtx.sessions,
    tokenMeter: realCtx.tokenMeter,
    sessionProjections: realCtx.sessionProjections,
    llm: fakeLlm,
  }

  const { apply } = await import('../lib/impl.js')
  await apply(fakeCtx, { autoScanAfterTokens: 1, autoScanDebounceMs: 10 })

  // 界面已删除：生产不再注册 HTTP 路由；工具照常注册。
  assert.equal(routes.length, 0)
  const toolNames = tools.map(tool => tool.name).sort()
  assert.deepEqual(toolNames, ['context_recall', 'knowledge_digest', 'knowledge_evidence', 'knowledge_index', 'knowledge_read', 'knowledge_search'])
  const turnEndListener = listeners.find(entry => entry.event === 'session/event')
  assert.ok(turnEndListener, '应注册 session/event 自动分析监听')

  // 手动扫描：走真实 actions + 真实扫描模块 + 假 llm
  const { createActions } = await import('../lib/actions.js')
  const { StateStore } = await import('../lib/store.js')
  const scanModule = await import('../lib/scan.js')
  const quiet = { info() {}, warn() {}, error() {} }
  const actions = createActions({ ctx: fakeCtx, store: new StateStore(quiet), scanner: scanModule, config: { autoScanOnOpen: false }, log: quiet })
  actions.track(session.id)
  const scanResult = await actions.scanNow(session.id, { manual: true })
  assert.ok(scanResult.analyzed > 0)
  assert.ok(llmCalls > 0)
  const status = actions.status(session.id)
  assert.ok(status.cards.every(card => card.analyzed === true))
  actions.dispose()

  // 自动分析监听：tracked + 阈值 1 + turn/end → debounce 后触发扫描
  const beforeCalls = llmCalls
  const storeBefore = new StateStore(quiet)
  const state = storeBefore.read(session.id).state
  storeBefore.save(session.id, { ...state, tracked: true, autoScan: true, analysis: {} })
  const helperActions = createActions({ ctx: fakeCtx, store: new StateStore(quiet), scanner: scanModule, config: { autoScanAfterTokens: 1, autoScanDebounceMs: 10, autoScanOnOpen: false }, log: quiet })
  const { apply: applyAgain } = await import('../lib/impl.js')
  await applyAgain(fakeCtx, { autoScanAfterTokens: 1, autoScanDebounceMs: 10 })
  const registered = listeners.filter(entry => entry.event === 'session/event').at(-1)
  registered.listener(session, { type: 'turn/end', seq: 999, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.ok(llmCalls > beforeCalls, `自动分析应调用模型（before=${beforeCalls} after=${llmCalls}）`)
  const afterState = new StateStore(quiet).read(session.id).state
  assert.ok(Object.keys(afterState.analysis).length > 0)
  helperActions.dispose()
})
