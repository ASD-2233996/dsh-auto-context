/**
 * context-manager — 知识图谱持久化模块（lib/kg-store.js）的独立测试。
 *
 * 只跑纯 Node 测试：不启动 DSH、不访问网络；所有落盘都重定向到临时 DSH_HOME，
 * 测试结束清理。覆盖：
 * - 项目 key 推导（header/meta/cwd、Windows 盘符、相对路径、无 cwd 回退会话 id）；
 * - 路径函数与 key 安全清洗；
 * - 空状态契约、normalize 白名单/脏字段/上限、edges/scopes/turns/stats/archive；
 * - save/load 往返、revision/updatedAt 自增、.bak 保留、写前 normalize；
 * - 原子写失败保留旧文件（io 注入 ENOSPC）、rename 跨设备兜底、其它 rename 失败抛错；
 * - 坏主文件 → .bak 恢复 → 隔离 → 空状态；双坏双隔离；主文件缺失恢复；
 * - pruneKgState 低价值淘汰与引用一致性；recordTurnResult/touchKgStats/setArchiveState；
 * - kgStats 概览（不含正文）。
 *
 * 运行：node --test tests/kg-store.test.mjs
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_KG_LIMITS,
  KG_VERSION,
  emptyKgState,
  kgBackupFile,
  kgFile,
  kgQuarantineFile,
  kgStats,
  loadKgState,
  normalizeKgFact,
  normalizeKgState,
  normalizeProjectCwd,
  projectKeyOf,
  pruneKgState,
  recordTurnResult,
  sanitizeKgKey,
  saveKgState,
  setArchiveState,
  touchKgStats,
} from '../lib/kg-store.js'

/* -------------------------------------------------------------------------- */
/* 测试环境与工具                                                              */
/* -------------------------------------------------------------------------- */

const ORIGINAL_DSH_HOME = process.env.DSH_HOME
const tempHomes = []

/** 每个测试用独立临时 DSH_HOME，避免互相污染真实 ~/.dsh。 */
function freshHome() {
  const dir = mkdtempSync(join(tmpdir(), 'cm-kg-store-'))
  process.env.DSH_HOME = dir
  tempHomes.push(dir)
  return dir
}

after(() => {
  if (ORIGINAL_DSH_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_DSH_HOME
  for (const dir of tempHomes) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 清理失败不影响测试结论 */
    }
  }
})

/** 计时基准：大于 1e12 的毫秒时间戳不会被“秒级 ×1000”启发式改写。 */
const BASE_NOW = 1_700_000_000_000
/** 测试用项目 key（32 位十六进制）。 */
const KEY = '0123456789abcdef0123456789abcdef'
/** 另一个项目 key。 */
const OTHER_KEY = 'fedcba9876543210fedcba9876543210'

/** 造一条合法原始事实。 */
function baseFact(overrides = {}) {
  return {
    id: 'fact_base',
    statement: '上下文管理插件的图谱持久化使用同步文件系统',
    kind: 'decision',
    scopePath: ['context-manager'],
    entities: ['kg-store.js'],
    confidence: 'high',
    source: { cardId: 'g-u-1', turn: 1, at: BASE_NOW },
    status: 'active',
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
    validFrom: BASE_NOW,
    hitCount: 0,
    ...overrides,
  }
}

/** 造一份合法原始项目图状态。 */
function rawState(overrides = {}) {
  return {
    version: KG_VERSION,
    key: KEY,
    label: 'proj',
    revision: 0,
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
    facts: {},
    edges: [],
    scopes: {},
    turns: {},
    stats: { extractions: 0, failures: 0, accesses: 0, lastHitAt: null },
    archive: {
      archivedThroughTurn: null,
      replacementSeq: null,
      shadowedSeqs: [],
      tokensSaved: 0,
      at: null,
      paused: false,
      lastError: null,
    },
    ...overrides,
  }
}

/** 从磁盘读回项目图 JSON（断言序列化结果用）。 */
function readGraphJson(key) {
  return JSON.parse(readFileSync(kgFile(key), 'utf8'))
}

/** 目录下匹配某后缀的文件名。 */
function namesInGraphDir(predicate) {
  const dir = join(process.env.DSH_HOME, 'context-manager', 'kg', 'graphs')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(predicate)
}

/* -------------------------------------------------------------------------- */
/* projectKeyOf / cwd 归一化                                                   */
/* -------------------------------------------------------------------------- */

test('projectKeyOf：优先 header.cwd，规范化路径并 sha256 取前 32 位', () => {
  const session = {
    id: 'session-should-be-ignored',
    header: { cwd: '/tmp/dsh-test-workspace/深度求索/' },
    meta: { cwd: '/tmp/other' },
    cwd: '/tmp/third',
  }
  const project = projectKeyOf(session)
  assert.equal(project.cwd, '/tmp/dsh-test-workspace/深度求索')
  assert.equal(project.key, createHash('sha256').update('/tmp/dsh-test-workspace/深度求索').digest('hex').slice(0, 32))
  assert.match(project.key, /^[0-9a-f]{32}$/u)
  assert.equal(project.label, '深度求索')
})

test('projectKeyOf：header 缺失时回退 meta.cwd，再回退 session.cwd', () => {
  const fromMeta = projectKeyOf({ header: {}, meta: { cwd: '/workspace/meta-proj' }, cwd: '/workspace/direct' })
  assert.equal(fromMeta.cwd, '/workspace/meta-proj')
  assert.equal(fromMeta.label, 'meta-proj')

  const fromDirect = projectKeyOf({ cwd: '/workspace/direct-proj/' })
  assert.equal(fromDirect.cwd, '/workspace/direct-proj')
  assert.equal(fromDirect.label, 'direct-proj')
})

test('projectKeyOf：Windows 盘符小写、反斜杠转正斜杠、去尾斜杠', () => {
  const project = projectKeyOf({ header: { cwd: 'C:\\Work\\Proj\\' } })
  assert.equal(project.cwd, 'c:/Work/Proj')
  assert.equal(project.label, 'Proj')
  assert.equal(project.key, createHash('sha256').update('c:/Work/Proj').digest('hex').slice(0, 32))
})

test('projectKeyOf：无 cwd 回退会话 id，label=session、cwd=null、key 确定', () => {
  const first = projectKeyOf({ id: 'sess-abc', header: { cwd: '' } })
  const second = projectKeyOf({ id: 'sess-abc' })
  const other = projectKeyOf({ id: 'sess-xyz' })
  assert.equal(first.cwd, null)
  assert.equal(first.label, 'session')
  assert.match(first.key, /^[0-9a-f]{32}$/u)
  assert.equal(first.key, second.key)
  assert.notEqual(first.key, other.key)
  // 也接受直接传会话 id 字符串。
  assert.equal(projectKeyOf('sess-abc').key, first.key)
})

test('normalizeProjectCwd：点段消解、相对路径 resolve、根路径/非法值', () => {
  assert.equal(normalizeProjectCwd('/a/b/../c/'), '/a/c')
  assert.equal(normalizeProjectCwd('/'), '/')
  assert.equal(normalizeProjectCwd('//server/share/dir/'), '//server/share/dir')
  assert.equal(normalizeProjectCwd(' c:/x/y/../z/ '), 'c:/x/z')
  assert.match(normalizeProjectCwd('~') ?? '', /^\//u)
  assert.equal(normalizeProjectCwd('relative/proj'), join(process.cwd(), 'relative/proj').replace(/\\/gu, '/'))
  assert.equal(normalizeProjectCwd('   '), null)
  assert.equal(normalizeProjectCwd(null), null)
  assert.equal(normalizeProjectCwd(42), null)
})

/* -------------------------------------------------------------------------- */
/* 路径与 key 清洗                                                             */
/* -------------------------------------------------------------------------- */

test('kgFile/kgBackupFile/kgQuarantineFile：目录、后缀与时间戳', () => {
  const home = freshHome()
  const file = kgFile(KEY)
  assert.equal(file, join(home, 'context-manager', 'kg', 'graphs', `${KEY}.json`))
  assert.equal(kgBackupFile(KEY), `${file}.bak`)
  assert.equal(kgQuarantineFile(KEY, 12345), `${file}.corrupt-12345`)
  assert.match(kgQuarantineFile(KEY), /\.corrupt-\d+$/u)
  assert.match(kgQuarantineFile(KEY, 'bad/../../name'), /\.corrupt-[0-9A-Za-z._-]+$/u)
  assert.ok(!kgQuarantineFile(KEY, 'bad/../../name').includes('..'))
})

test('sanitizeKgKey：合法 hex 小写保留，非法 key 安全哈希且不会路径穿越', () => {
  assert.equal(sanitizeKgKey('ABCDEF0123456789ABCDEF0123456789'), 'abcdef0123456789abcdef0123456789')
  const evil = sanitizeKgKey('../../../../etc/passwd')
  assert.match(evil, /^[0-9a-f]{32}$/u)
  assert.equal(sanitizeKgKey('../../../../etc/passwd'), sanitizeKgKey('../../../../etc/passwd'))
  assert.equal(sanitizeKgKey(''), sanitizeKgKey(''))
  assert.match(sanitizeKgKey(''), /^[0-9a-f]{32}$/u)
  assert.match(sanitizeKgKey(12345), /^[0-9a-f]{32}$/u)
})

/* -------------------------------------------------------------------------- */
/* emptyKgState                                                                */
/* -------------------------------------------------------------------------- */

test('normalizeKgState：非对象、版本不符、key 不一致一律回退空状态', () => {
  for (const bad of [null, undefined, [], 'junk', 42]) {
    assert.deepEqual(normalizeKgState(KEY, bad, 'proj').facts, {})
    assert.equal(normalizeKgState(KEY, bad, 'proj').version, 1)
  }
  const wrongVersion = rawState({ version: 2, facts: { fact_base: baseFact() } })
  const reset = normalizeKgState(KEY, wrongVersion, 'proj')
  assert.deepEqual(reset.facts, {})
  assert.equal(reset.revision, 0)

  const wrongKey = rawState({ key: OTHER_KEY, facts: { fact_base: baseFact() } })
  assert.deepEqual(normalizeKgState(KEY, wrongKey, 'proj').facts, {})
  // 缺 key 时容忍（补成调用方 key），但 version 必须对。
  const missingKey = rawState({ key: undefined })
  delete missingKey.key
  assert.equal(normalizeKgState(KEY, missingKey, 'proj').key, KEY)
  // label 兜底：文件 label 非法时用调用方传入的 label。
  assert.equal(normalizeKgState(KEY, rawState({ label: '   ' }), '兜底名').label, '兜底名')
})

/* -------------------------------------------------------------------------- */
/* normalizeKgState：facts 白名单                                              */
/* -------------------------------------------------------------------------- */

test('normalizeKgState：单条事实白名单、脏字段丢弃、扩展字段归一化', () => {
  const rawFact = {
    id: ' fact_a ',
    statement: '  使用  同步  fs\n做原子写  ',
    kind: 'Requirement',
    scopePath: ['cm', '', 'host', 'scan', 'x', 'y', 'z', 'w', 'v', 'u'],
    entities: ['kg.js', 'KG.js', 'scan.js', 'graph.js', 'a', 'b', 'c', 'd', 'e', 'f'],
    confidence: 'HIGH',
    source: {
      cardId: 'g-u-1',
      turn: '3',
      at: BASE_NOW,
      lineageKey: 'lin-1',
      seqs: [5, 3, 3, '7'],
      projectId: 'proj',
      sessionId: 'sess-1',
      junk: 'drop-me',
    },
    status: 'bogus-status',
    validFrom: '2026-01-01T00:00:00.000Z',
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW + 100,
    lastUsedAt: BASE_NOW + 200,
    hitCount: '7',
    pinned: true,
    importance: 'high',
    supersededBy: 'fact_old',
    validUntil: BASE_NOW + 999,
    projectId: 'proj',
    unknownField: 'drop-me',
  }
  const facts = {
    fact_a: rawFact,
    fact_bad_kind: baseFact({ id: 'fact_bad_kind', kind: 'not-a-kind' }),
    fact_no_statement: baseFact({ id: 'fact_no_statement', statement: '   ' }),
    fact_numeric: 42,
  }
  const state = normalizeKgState(KEY, rawState({ facts }), 'proj')
  assert.deepEqual(Object.keys(state.facts).sort(), ['fact_a'])
  const fact = state.facts.fact_a
  assert.equal(fact.id, 'fact_a')
  assert.equal(fact.statement, '使用 同步 fs 做原子写')
  assert.equal(fact.kind, 'requirement')
  assert.deepEqual(fact.scopePath, ['cm', 'host', 'scan', 'x', 'y', 'z', 'w', 'v'])
  assert.deepEqual(fact.entities, ['kg.js', 'scan.js', 'graph.js', 'a', 'b', 'c', 'd', 'e'])
  assert.equal(fact.confidence, 'high')
  assert.deepEqual(fact.source, {
    cardId: 'g-u-1',
    turn: 3,
    at: BASE_NOW,
    lineageKey: 'lin-1',
    seqs: [3, 5, 7],
    projectId: 'proj',
    sessionId: 'sess-1',
  })
  assert.equal(fact.status, 'active')
  assert.equal(fact.validFrom, Date.parse('2026-01-01T00:00:00.000Z'))
  assert.equal(fact.createdAt, BASE_NOW)
  assert.equal(fact.updatedAt, BASE_NOW + 100)
  assert.equal(fact.lastUsedAt, BASE_NOW + 200)
  assert.equal(fact.validUntil, BASE_NOW + 999)
  assert.deepEqual(fact.supersededBy, ['fact_old'])
  assert.equal(fact.hitCount, 7)
  assert.equal(fact.pinned, true)
  assert.equal(fact.importance, 1)
  assert.equal(fact.projectId, 'proj')
  assert.equal(Object.hasOwn(fact, 'unknownField'), false)
  assert.equal(Object.hasOwn(fact.source, 'junk'), false)
})

test('normalizeKgState：statement 截断到 240、confidence 数值映射、缺省补默认', () => {
  const facts = {
    fact_long: baseFact({ id: 'fact_long', statement: `标${'长'.repeat(300)}`, confidence: 'medium' }),
    fact_low: baseFact({ id: 'fact_low', statement: '低置信事实', confidence: 'low' }),
    fact_bad_conf: baseFact({ id: 'fact_bad_conf', statement: '坏置信事实', confidence: 'not-a-number' }),
    fact_num_conf: baseFact({ id: 'fact_num_conf', statement: '数值置信事实', confidence: 1.7 }),
  }
  const state = normalizeKgState(KEY, rawState({ facts }), 'proj')
  assert.equal(Array.from(state.facts.fact_long.statement).length, 240)
  assert.equal(state.facts.fact_long.confidence, 'medium')
  assert.equal(state.facts.fact_low.confidence, 'low')
  assert.equal(state.facts.fact_bad_conf.confidence, 'medium')
  assert.equal(state.facts.fact_num_conf.confidence, 'high')
  // 缺失时间用抽取时间兜底（是有限数字，且 updatedAt >= createdAt）。
  const fact = normalizeKgFact({ id: 'fact_min', statement: '最小事实', kind: 'result' })
  assert.ok(Number.isFinite(fact.createdAt))
  assert.ok(fact.updatedAt >= fact.createdAt)
  assert.equal(fact.status, 'active')
  assert.equal(fact.hitCount, 0)
  assert.deepEqual(fact.scopePath, [])
  assert.deepEqual(fact.entities, [])
  // 记录 key 可作为缺失 id 的兜底；非法事实返回 null。
  assert.equal(normalizeKgFact({ statement: '只有陈述', kind: 'result' }, { id: 'fact_from_key' }).id, 'fact_from_key')
  assert.equal(normalizeKgFact({ statement: '坏种类', kind: 'nope' }), null)
  assert.equal(normalizeKgFact('junk'), null)
})

test('normalizeKgState：turns 白名单/脏记录丢弃/字段容错/上限保留最近', () => {
  const raw = rawState({
    turns: {
      1: { status: 'done', hash: 'h1', factIds: ['f1', 'f1', 42, ''], at: BASE_NOW + 1, model: 'm', junk: true },
      2: { status: 'nope', at: BASE_NOW - 5 },
      3: 'junk',
      4: { status: 'failed', hash: 'h4', factIds: ['f1'], at: BASE_NOW + 10, error: '  boom  ' },
    },
  })
  const state = normalizeKgState(KEY, raw, 'proj')
  assert.deepEqual(state.turns['1'], { status: 'done', hash: 'h1', factIds: ['f1'], at: BASE_NOW + 1, model: 'm' })
  assert.equal(state.turns['2'].status, 'pending')
  assert.equal(Object.hasOwn(state.turns, '3'), false)
  assert.equal(state.turns['4'].status, 'failed')
  assert.equal(state.turns['4'].error, 'boom')
  assert.deepEqual(Object.keys(state.turns).sort(), ['1', '2', '4'])
  // 超限时保留 at 最新的记录。
  const capped = normalizeKgState(KEY, raw, 'proj', { maxTurns: 2 })
  assert.deepEqual(Object.keys(capped.turns).sort(), ['1', '4'])
  assert.equal(Object.hasOwn(capped.turns, '2'), false)
})

test('normalizeKgState：stats/archive 归一化与脏字段丢弃', () => {
  const state = normalizeKgState(KEY, rawState({
    stats: { extractions: '3', failures: -2, accesses: 'not-a-number', lastHitAt: BASE_NOW, junk: 1 },
    archive: {
      archivedThroughTurn: '5',
      replacementSeq: null,
      shadowedSeqs: [9, 3, 3, -1, '4', 'x'],
      tokensSaved: '120',
      at: '2026-01-01T00:00:00.000Z',
      paused: true,
      lastError: '  boom  ',
      junk: 1,
    },
  }), 'proj')
  assert.deepEqual(state.stats, {
    extractions: 3,
    failures: 0,
    accesses: 0,
    lastHitAt: BASE_NOW,
  })
  assert.deepEqual(state.archive, {
    archivedThroughTurn: 5,
    replacementSeq: null,
    shadowedSeqs: [3, 4, 9],
    tokensSaved: 120,
    at: Date.parse('2026-01-01T00:00:00.000Z'),
    paused: true,
    lastError: 'boom',
  })
})

test('saveKgState：revision/updatedAt 单调自增，并保留上一版 .bak', () => {
  freshHome()
  const first = emptyKgState(KEY, 'proj')
  first.facts.f1 = normalizeKgFact(baseFact({ id: 'f1', statement: '第一版事实' }))
  const savedFirst = saveKgState(KEY, first)
  assert.equal(savedFirst.revision, 1)

  const second = loadedSnapshot(savedFirst)
  second.facts.f2 = normalizeKgFact(baseFact({ id: 'f2', statement: '第二版事实' }))
  const savedSecond = saveKgState(KEY, second)
  assert.equal(savedSecond.revision, 2)
  assert.ok(savedSecond.updatedAt > savedFirst.updatedAt)
  assert.ok(existsSync(kgBackupFile(KEY)), '.bak 应保存上一版')
  const backup = JSON.parse(readFileSync(kgBackupFile(KEY), 'utf8'))
  assert.equal(backup.revision, 1)
  assert.deepEqual(Object.keys(backup.facts), ['f1'])
  const main = readGraphJson(KEY)
  assert.equal(main.revision, 2)
  assert.deepEqual(Object.keys(main.facts).sort(), ['f1', 'f2'])
})

/** 深拷贝一份已保存状态（模拟下一次操作拿到独立对象）。 */
function loadedSnapshot(state) {
  return JSON.parse(JSON.stringify(state))
}

test('saveKgState：state 非对象抛 TypeError 且不创建文件', () => {
  freshHome()
  assert.throws(() => saveKgState(KEY, null), TypeError)
  assert.throws(() => saveKgState(KEY, 'junk'), TypeError)
  assert.throws(() => saveKgState(KEY, []), TypeError)
  assert.equal(existsSync(kgFile(KEY)), false)
})

/* -------------------------------------------------------------------------- */
/* 原子写故障路径                                                              */
/* -------------------------------------------------------------------------- */

test('saveKgState：写临时文件失败（ENOSPC）抛错，旧主文件保留且不残留 .tmp', () => {
  freshHome()
  const first = emptyKgState(KEY, 'proj')
  first.facts.f1 = normalizeKgFact(baseFact({ id: 'f1', statement: '旧版本事实' }))
  const savedFirst = saveKgState(KEY, first)

  const next = loadedSnapshot(savedFirst)
  next.facts.f2 = normalizeKgFact(baseFact({ id: 'f2', statement: '新版本事实' }))
  assert.throws(
    () => saveKgState(KEY, next, {
      io: {
        writeFileSync() {
          const error = new Error('ENOSPC: no space left on device')
          error.code = 'ENOSPC'
          throw error
        },
      },
    }),
    /ENOSPC/u,
  )
  // 旧主文件保持不变，仍可正常 load。
  const loaded = loadKgState(KEY, 'proj')
  assert.equal(loaded.recovered, false)
  assert.deepEqual(Object.keys(loaded.state.facts), ['f1'])
  assert.deepEqual(namesInGraphDir(name => name.includes('.tmp-')), [])
})

test('saveKgState：rename 跨设备失败（EXDEV）回退 copyFileSync 写入成功', () => {
  freshHome()
  const first = emptyKgState(KEY, 'proj')
  first.facts.f1 = normalizeKgFact(baseFact({ id: 'f1', statement: '旧版本事实' }))
  saveKgState(KEY, first)

  const next = loadedSnapshot(saveKgState(KEY, first))
  next.facts.f2 = normalizeKgFact(baseFact({ id: 'f2', statement: '跨设备兜底事实' }))
  const saved = saveKgState(KEY, next, {
    io: {
      renameSync() {
        const error = new Error('EXDEV: cross-device link not permitted')
        error.code = 'EXDEV'
        throw error
      },
    },
  })
  assert.equal(saved.revision, 2)
  assert.deepEqual(Object.keys(readGraphJson(KEY).facts).sort(), ['f1', 'f2'])
  const loaded = loadKgState(KEY, 'proj')
  assert.equal(loaded.recovered, false)
  assert.deepEqual(Object.keys(loaded.state.facts).sort(), ['f1', 'f2'])
  assert.deepEqual(namesInGraphDir(name => name.includes('.tmp-')), [])
})

test('saveKgState：非跨设备 rename 失败抛错，旧主文件保留', () => {
  freshHome()
  const first = emptyKgState(KEY, 'proj')
  first.facts.f1 = normalizeKgFact(baseFact({ id: 'f1', statement: '旧版本事实' }))
  saveKgState(KEY, first)

  const next = loadedSnapshot(saveKgState(KEY, first))
  next.facts.f2 = normalizeKgFact(baseFact({ id: 'f2', statement: '写不进去的事实' }))
  assert.throws(
    () => saveKgState(KEY, next, {
      io: {
        renameSync() {
          const error = new Error('EPERM: operation not permitted')
          error.code = 'EPERM'
          throw error
        },
      },
    }),
    /EPERM/u,
  )
  const loaded = loadKgState(KEY, 'proj')
  assert.deepEqual(Object.keys(loaded.state.facts), ['f1'])
  assert.deepEqual(namesInGraphDir(name => name.includes('.tmp-')), [])
})

/* -------------------------------------------------------------------------- */
/* load 坏文件恢复                                                             */
/* -------------------------------------------------------------------------- */

/** 保存两版（第二版让 .bak 有内容），返回第二版状态。 */
function seedTwoVersions() {
  const first = emptyKgState(KEY, 'proj')
  first.facts.f1 = normalizeKgFact(baseFact({ id: 'f1', statement: '备份里的旧事实' }))
  const savedFirst = saveKgState(KEY, first)
  const second = loadedSnapshot(savedFirst)
  second.facts.f2 = normalizeKgFact(baseFact({ id: 'f2', statement: '主文件里的新事实' }))
  return saveKgState(KEY, second)
}

test('loadKgState：主文件坏 JSON → 从 .bak 恢复、隔离坏文件并写回主文件', () => {
  freshHome()
  seedTwoVersions()
  writeFileSync(kgFile(KEY), '{"version": 1, "facts": { 坏 JSON', 'utf8')

  const loaded = loadKgState(KEY, 'proj')
  assert.equal(loaded.recovered, true)
  assert.match(loaded.warning ?? '', /备份/u)
  assert.equal(loaded.quarantined.length, 1)
  assert.ok(existsSync(loaded.quarantined[0]))
  assert.match(loaded.quarantined[0], /\.corrupt-\d+(?:-\d+)?$/u)
  // 备份是上一版（f1），不是坏掉的主文件。
  assert.deepEqual(Object.keys(loaded.state.facts), ['f1'])
  // 主文件已被写回为合法 JSON，再次 load 不再 recovered。
  assert.equal(JSON.parse(readFileSync(kgFile(KEY), 'utf8')).version, 1)
  const again = loadKgState(KEY, 'proj')
  assert.equal(again.recovered, false)
  assert.deepEqual(Object.keys(again.state.facts), ['f1'])
})

test('loadKgState：主文件版本不符 → 隔离并回退 .bak', () => {
  freshHome()
  seedTwoVersions()
  writeFileSync(kgFile(KEY), JSON.stringify({ version: 2, key: KEY, label: 'future', facts: {} }), 'utf8')

  const loaded = loadKgState(KEY, 'proj')
  assert.equal(loaded.recovered, true)
  assert.deepEqual(Object.keys(loaded.state.facts), ['f1'])
  assert.equal(loaded.state.version, 1)
  assert.equal(loaded.quarantined.length, 1)
  assert.ok(existsSync(loaded.quarantined[0]))
})

test('loadKgState：主备双坏 → 空状态 + 双隔离 + warning，不抛错', () => {
  freshHome()
  seedTwoVersions()
  writeFileSync(kgFile(KEY), 'not-json', 'utf8')
  writeFileSync(kgBackupFile(KEY), '["also", "broken"', 'utf8')

  const loaded = loadKgState(KEY, 'proj')
  assert.equal(loaded.recovered, false)
  assert.deepEqual(loaded.state.facts, {})
  assert.equal(loaded.state.version, 1)
  assert.match(loaded.warning ?? '', /重置/u)
  assert.equal(loaded.quarantined.length, 2)
  for (const path of loaded.quarantined) assert.ok(existsSync(path))
  assert.equal(existsSync(kgFile(KEY)), false)
  assert.equal(existsSync(kgBackupFile(KEY)), false)
})

test('loadKgState：主文件缺失但 .bak 可用 → recovered=true 并写回主文件', () => {
  freshHome()
  seedTwoVersions()
  rmSync(kgFile(KEY), { force: true })

  const loaded = loadKgState(KEY, 'proj')
  assert.equal(loaded.recovered, true)
  assert.match(loaded.warning ?? '', /缺失/u)
  assert.deepEqual(Object.keys(loaded.state.facts), ['f1'])
  assert.ok(existsSync(kgFile(KEY)))
})

test('loadKgState：无任何文件 → 空状态、recovered=false、不写盘', () => {
  freshHome()
  const loaded = loadKgState(KEY, 'proj')
  assert.equal(loaded.recovered, false)
  assert.equal(loaded.warning, null)
  assert.deepEqual(loaded.quarantined, [])
  assert.deepEqual(loaded.state.facts, {})
  assert.equal(loaded.state.label, 'proj')
  assert.equal(existsSync(kgFile(KEY)), false)
})

test('loadKgState：主文件 key 与请求不一致 → 隔离并返回空状态', () => {
  freshHome()
  const foreign = rawState({ key: OTHER_KEY, facts: { f1: baseFact({ id: 'f1' }) } })
  mkdirSync(join(process.env.DSH_HOME, 'context-manager', 'kg', 'graphs'), { recursive: true })
  writeFileSync(kgFile(KEY), JSON.stringify(foreign), 'utf8')

  const loaded = loadKgState(KEY, 'proj')
  assert.equal(loaded.recovered, false)
  assert.deepEqual(loaded.state.facts, {})
  assert.equal(loaded.quarantined.length, 1)
  assert.ok(existsSync(loaded.quarantined[0]))
})

test('loadKgState：主文件是目录（读取失败）也不抛错，走隔离/空状态', () => {
  freshHome()
  mkdirSync(kgFile(KEY), { recursive: true })
  const loaded = loadKgState(KEY, 'proj')
  assert.equal(loaded.recovered, false)
  assert.deepEqual(loaded.state.facts, {})
  assert.equal(loaded.quarantined.length, 1)
})

/* -------------------------------------------------------------------------- */
/* pruneKgState                                                                */
/* -------------------------------------------------------------------------- */

/** 造一个带 5 条事实/边/轮次/scope 引用的内存状态。 */
function makePruneFixture() {
  const state = emptyKgState(KEY, 'proj')
  state.createdAt = BASE_NOW
  state.updatedAt = BASE_NOW
  const add = (id, overrides) => {
    state.facts[id] = normalizeKgFact({
      id,
      statement: `事实 ${id}`,
      kind: 'result',
      source: { cardId: 'g-u-1', turn: 1, at: BASE_NOW },
      createdAt: BASE_NOW,
      updatedAt: BASE_NOW,
      ...overrides,
    })
  }
  add('f_high', { confidence: 'high' })
  add('f_pin', { confidence: 'low', pinned: true })
  add('f_l1', { confidence: 'low', hitCount: 0, updatedAt: BASE_NOW + 1 })
  add('f_l2', { confidence: 'low', hitCount: 5, updatedAt: BASE_NOW + 2 })
  add('f_l3', { confidence: 'medium', hitCount: 0, updatedAt: BASE_NOW + 3 })
  state.edges = [
    { source: 'f_high', target: 'f_l1', kind: 'related', weight: 1 },
    { source: 'f_high', target: 'f_l2', kind: 'related', weight: 1 },
    { source: 'f_high', target: 'f_l3', kind: 'related', weight: 1 },
  ]
  state.turns = { 1: { status: 'done', hash: 'h', factIds: ['f_high', 'f_l1'], at: BASE_NOW } }
  state.scopes = { 'cm/scan': ['f_l1', 'f_l2', 'f_high'] }
  return state
}

test('pruneKgState：未超限不淘汰、不改动 updatedAt', () => {
  const state = makePruneFixture()
  const result = pruneKgState(state, { maxFacts: 10 })
  assert.deepEqual(result.evicted, [])
  assert.equal(Object.keys(state.facts).length, 5)
  assert.equal(state.updatedAt, BASE_NOW)
  // 默认上限同样不触发。
  assert.deepEqual(pruneKgState(makePruneFixture()).evicted, [])
})

test('pruneKgState：pinned/high 永不淘汰（受保护事实自身超限时也保留）', () => {
  const state = emptyKgState(KEY, 'proj')
  const add = (id, overrides) => {
    state.facts[id] = normalizeKgFact({ id, statement: `事实 ${id}`, kind: 'result', ...overrides })
  }
  add('f_pin1', { pinned: true, confidence: 'low' })
  add('f_pin2', { pinned: true, confidence: 'low' })
  add('f_high1', { confidence: 'high' })
  add('f_high2', { importance: 1, confidence: 'low' })
  const result = pruneKgState(state, { maxFacts: 1 })
  assert.deepEqual(result.evicted, [])
  assert.equal(Object.keys(state.facts).length, 4)
})

/* -------------------------------------------------------------------------- */
/* 小 helper                                                                   */
/* -------------------------------------------------------------------------- */

test('touchKgStats：计数器增量累加、lastHitAt 绝对值/清空、非法值忽略', () => {
  const state = emptyKgState(KEY, 'proj')
  state.updatedAt = BASE_NOW
  assert.equal(touchKgStats(state, { extractions: 2, failures: 1, accesses: 3, lastHitAt: BASE_NOW + 1 }), state)
  assert.deepEqual(state.stats, { extractions: 2, failures: 1, accesses: 3, lastHitAt: BASE_NOW + 1 })
  touchKgStats(state, { extractions: 1 })
  assert.equal(state.stats.extractions, 3)
  touchKgStats(state, { extractions: -5, accesses: 'x' })
  assert.equal(state.stats.extractions, 3)
  assert.equal(state.stats.accesses, 3)
  touchKgStats(state, { lastHitAt: null })
  assert.equal(state.stats.lastHitAt, null)
  touchKgStats(state, { lastHitAt: 'not-a-time' })
  assert.equal(state.stats.lastHitAt, null)
  assert.ok(state.updatedAt > BASE_NOW)
})

test('recordTurnResult：写轮次索引、幂等统计、状态字符串简写、脏输入容错', () => {
  const state = emptyKgState(KEY, 'proj')
  state.updatedAt = BASE_NOW
  recordTurnResult(state, 3, { status: 'done', hash: 'h3', factIds: ['f1', 'f1', 7], model: 'm', junk: 1 })
  assert.deepEqual(state.turns['3'], { status: 'done', hash: 'h3', factIds: ['f1'], at: state.turns['3'].at, model: 'm' })
  assert.ok(Number.isFinite(state.turns['3'].at))
  assert.equal(state.stats.extractions, 1)
  assert.equal(state.stats.failures, 0)
  // 同一轮重复记录 done 不再累加。
  recordTurnResult(state, 3, { status: 'done', hash: 'h3', factIds: ['f1'] })
  assert.equal(state.stats.extractions, 1)
  // 状态字符串简写 + 失败计数。
  recordTurnResult(state, 4, 'failed')
  assert.equal(state.turns['4'].status, 'failed')
  assert.equal(state.stats.failures, 1)
  recordTurnResult(state, 4, { status: 'failed' })
  assert.equal(state.stats.failures, 1)
  // 非法状态 → pending；空 turn 忽略；非对象 result 容错。
  recordTurnResult(state, 'turn-x', { status: 'bogus', hash: 'hx' })
  assert.equal(state.turns['turn-x'].status, 'pending')
  const before = Object.keys(state.turns).length
  recordTurnResult(state, '   ', { status: 'done' })
  recordTurnResult(state, 9, null)
  assert.equal(Object.keys(state.turns).length, before + 1)
  assert.ok(state.updatedAt > BASE_NOW)
})

test('setArchiveState：设置/清空/非法忽略', () => {
  const state = emptyKgState(KEY, 'proj')
  state.updatedAt = BASE_NOW
  assert.equal(setArchiveState(state, {
    archivedThroughTurn: 5,
    replacementSeq: 42,
    shadowedSeqs: [3, 1, 3, '2'],
    tokensSaved: 1234,
    at: BASE_NOW + 1,
    paused: true,
    lastError: '  boom  ',
  }), state)
  assert.deepEqual(state.archive, {
    archivedThroughTurn: 5,
    replacementSeq: 42,
    shadowedSeqs: [1, 2, 3],
    tokensSaved: 1234,
    at: BASE_NOW + 1,
    paused: true,
    lastError: 'boom',
  })
  // null 清空可空字段；非法值忽略；非法 shadowedSeqs 形状忽略。
  setArchiveState(state, { archivedThroughTurn: null, replacementSeq: null, lastError: null, at: null })
  setArchiveState(state, { archivedThroughTurn: 'abc', tokensSaved: -3, shadowedSeqs: { bad: true } })
  assert.equal(state.archive.archivedThroughTurn, null)
  assert.equal(state.archive.replacementSeq, null)
  assert.equal(state.archive.lastError, null)
  assert.equal(state.archive.at, null)
  assert.equal(state.archive.tokensSaved, 1234)
  assert.deepEqual(state.archive.shadowedSeqs, [1, 2, 3])
  assert.equal(state.archive.paused, true)
  assert.ok(state.updatedAt > BASE_NOW)
})

/* -------------------------------------------------------------------------- */
/* kgStats                                                                     */
/* -------------------------------------------------------------------------- */

test('saveKgState：state.key 不一致 / 版本不兼容时拒绝写入，旧主文件保留', () => {
  freshHome()
  const first = emptyKgState(KEY, 'proj')
  first.facts.f1 = normalizeKgFact(baseFact({ id: 'f1', statement: '旧版本事实' }))
  saveKgState(KEY, first)

  const wrongKey = emptyKgState(OTHER_KEY, 'proj')
  assert.throws(() => saveKgState(KEY, wrongKey), /state\.key 与目标 key 不一致/u)
  const wrongVersion = { ...emptyKgState(KEY, 'proj'), version: 2 }
  assert.throws(() => saveKgState(KEY, wrongVersion), /不支持的 state\.version/u)
  assert.throws(() => saveKgState(KEY, null), TypeError)

  const loaded = loadKgState(KEY, 'proj')
  assert.equal(loaded.recovered, false)
  assert.deepEqual(Object.keys(loaded.state.facts), ['f1'])
})
