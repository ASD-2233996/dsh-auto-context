/**
 * context-manager — 每会话插件状态持久化（派生缓存，不是真相源）。
 *
 * 真相永远在会话日志里：
 * - 哪些卡片已被丢弃，可从日志中的 `<context-pruned …/>` 占位替换重建；
 * - 原始内容永远在 append-origin 事件里，随时可读。
 *
 * 这里落盘的是“省得重复花钱/重复展示”的派生数据：
 * - AI 扫描结果（按卡片内容哈希缓存，内容不变不重复调用模型）；
 * - 自动分析开关、tracked 标记、最近一次扫描信息、最近一次自动精简记录。
 *
 * 数据目录：`$DSH_HOME/context-manager/`（默认 `~/.dsh/context-manager/`）
 * - `sessions/<sha256(sessionId) 前 32 位>.json`：原子写，写前备份 `.bak`
 * - `context-manager.log`：追加式操作审计（只记动作与 id，不记对话正文）
 * @module context-manager/store
 */

import { createHash } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 状态文件格式版本；字段语义变化时 +1（旧文件会被安全重置成缓存）。 */
export const STATE_VERSION = 2
/** 审计日志超过该字节数时裁剪到最近 400 行。 */
const AUDIT_MAX_BYTES = 128 * 1024
/** 审计日志保留行数。 */
const AUDIT_KEEP_LINES = 400

/** DSH 主目录（测试可通过 DSH_HOME 重定向）。 */
export function homeDir() {
  const fromEnv = process.env.DSH_HOME
  return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : join(homedir(), '.dsh')
}

/** 插件数据目录。 */
export function dataDir() {
  return join(homeDir(), 'context-manager')
}

/** 会话状态目录。 */
export function sessionsDir() {
  return join(dataDir(), 'sessions')
}

/** 会话状态文件名（用 sha256 前缀避免路径穿越与非法字符）。 */
export function stateFile(sessionId) {
  const digest = createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32)
  return join(sessionsDir(), `${digest}.json`)
}

/** 会话状态备份文件。 */
export function backupFile(sessionId) {
  return `${stateFile(sessionId)}.bak`
}

/** 审计日志文件。 */
export function auditFile() {
  return join(dataDir(), 'context-manager.log')
}

/** 新建一份初始状态。 */
export function initialSessionState(sessionId) {
  const now = Date.now()
  return {
    version: STATE_VERSION,
    sessionId: String(sessionId),
    /** 单调递增的持久化修订号：status 缓存/客户端轮询用它判断状态是否变化。 */
    revision: 0,
    tracked: false,
    autoScan: true,
    createdAt: now,
    updatedAt: now,
    analysis: {},
    /** 用户手动固定为“重要信息”的单元血统根（group 的每个 unit 都在这里才算固定）。 */
    pins: [],
    /** AI 判定为重要（importance=important）后自动固定的单元血统根；重扫时自动校正。 */
    autoPins: [],
    /** 用户主动取消过“AI 自动固定”的单元血统根；重扫不再自动固定它们。 */
    dismissedPins: [],
    /** 人工重要度纠正：分组血统 -> { value: 'important' | 'not-important', at }（优先于 AI/规则）。 */
    importanceOverrides: {},
    /** 信息库（KG）会话级开关/状态；图谱数据本身存 $DSH_HOME/context-manager/kg/（项目级）。 */
    graph: {
      autoExtract: null,   // null=跟随插件配置；true/false=会话级覆盖
      autoArchive: null,
      lastExtractAt: null,
      lastError: null,
    },
    /** 当前轮保护的会话级覆盖（null = 跟随插件配置 protectLastTurn）。 */
    protectLastTurnOverride: null,
    /** 其它会话级设置覆盖（兼容旧状态；无界面后没有写入入口）：autoScanAfterTokens / maxGroupsPerTurn / maxPinned / autoPinMax。 */
    settingsOverrides: {},
    /** 已丢弃的分组记录：groupId -> { groupId, turn, title, category, tokens, unitCount, units, stubSeq, droppedAt, importance }。 */
    dropped: {},
    scan: { lastAt: null, model: null, lastError: null },
    /** 最近一次自动精简（用户零介入）：时间 / 节省 tokens / 卡片数 / 前后占用。 */
    autoPrune: null,
    stats: { scans: 0, drops: 0 },
  }
}

/**
 * 校验「最近一次自动精简」状态（旧 state 没有该字段时返回 null，向后兼容）。
 * @param {unknown} raw - 持久化值。
 * @returns {null | { lastAt: number|null, savedTokens: number, cards: number, beforePercent: number|null, afterPercent: number|null, error: string|null }}
 */
export function normalizeAutoPruneState(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const percent = value => (Number.isFinite(value) ? Math.max(0, Math.min(999, Math.trunc(value))) : null)
  return {
    lastAt: Number.isFinite(raw.lastAt) ? raw.lastAt : null,
    savedTokens: Number.isFinite(raw.savedTokens) ? Math.max(0, Math.trunc(raw.savedTokens)) : 0,
    cards: Number.isFinite(raw.cards) ? Math.max(0, Math.trunc(raw.cards)) : 0,
    beforePercent: percent(raw.beforePercent),
    afterPercent: percent(raw.afterPercent),
    error: typeof raw.error === 'string' && raw.error !== '' ? raw.error.slice(0, 300) : null,
    deferred: raw.deferred === true,
    /** 是否来自「空闲精简」（用户停 N 分钟后压到更低水位）。 */
    idle: raw.idle === true,
    /** 该次精简使用的目标水位。 */
    targetPercent: Number.isFinite(raw.targetPercent) ? Math.max(0, Math.min(999, Math.trunc(raw.targetPercent))) : null,
  }
}

/** 校验信息库会话级状态（缺字段补默认）。 */
function normalizeGraphState(raw) {
  const fresh = { autoExtract: null, autoArchive: null, lastExtractAt: null, lastError: null }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return fresh
  return {
    autoExtract: typeof raw.autoExtract === 'boolean' ? raw.autoExtract : null,
    autoArchive: typeof raw.autoArchive === 'boolean' ? raw.autoArchive : null,
    lastExtractAt: Number.isFinite(raw.lastExtractAt) ? raw.lastExtractAt : null,
    lastError: typeof raw.lastError === 'string' && raw.lastError.length > 0 ? raw.lastError.slice(0, 500) : null,
  }
}

/** 校验人工重要度纠正表（非法项丢弃；最多 2000 条）。 */
function normalizeImportanceOverrides(raw) {
  const out = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key !== 'string' || key.length === 0) continue
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    if (value.value !== 'important' && value.value !== 'not-important') continue
    out[key] = { value: value.value, at: Number.isFinite(value.at) ? value.at : Date.now() }
    if (Object.keys(out).length >= 2000) break
  }
  return out
}

/** 校验/修复一份读出来的状态（缺字段补默认，脏字段丢弃）。 */
export function normalizeState(sessionId, raw) {
  const fresh = initialSessionState(sessionId)
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return fresh
  if (raw.version !== STATE_VERSION) return fresh
  if (String(raw.sessionId ?? '') !== String(sessionId)) return fresh
  const state = {
    ...fresh,
    revision: Number.isFinite(raw.revision) ? Math.max(0, Math.trunc(raw.revision)) : 0,
    tracked: raw.tracked === true,
    autoScan: raw.autoScan !== false,
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : fresh.createdAt,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : fresh.updatedAt,
    analysis: raw.analysis !== null && typeof raw.analysis === 'object' && !Array.isArray(raw.analysis) ? { ...raw.analysis } : {},
    pins: Array.isArray(raw.pins) ? [...new Set(raw.pins.filter(item => typeof item === 'string' && item.length > 0))].slice(0, 2000) : [],
    autoPins: Array.isArray(raw.autoPins) ? [...new Set(raw.autoPins.filter(item => typeof item === 'string' && item.length > 0))].slice(0, 2000) : [],
    dismissedPins: Array.isArray(raw.dismissedPins) ? [...new Set(raw.dismissedPins.filter(item => typeof item === 'string' && item.length > 0))].slice(0, 2000) : [],
    protectLastTurnOverride: typeof raw.protectLastTurnOverride === 'boolean' ? raw.protectLastTurnOverride : null,
    importanceOverrides: normalizeImportanceOverrides(raw.importanceOverrides),
    graph: normalizeGraphState(raw.graph),
    settingsOverrides: raw.settingsOverrides !== null && typeof raw.settingsOverrides === 'object' && !Array.isArray(raw.settingsOverrides)
      ? Object.fromEntries(Object.entries(raw.settingsOverrides).filter(([key, value]) =>
        ['autoScanAfterTokens', 'maxGroupsPerTurn', 'maxPinned', 'autoPinMax'].includes(key) && Number.isFinite(value)))
      : {},
    dropped: raw.dropped !== null && typeof raw.dropped === 'object' && !Array.isArray(raw.dropped) ? { ...raw.dropped } : {},
    scan: {
      lastAt: Number.isFinite(raw.scan?.lastAt) ? raw.scan.lastAt : null,
      model: typeof raw.scan?.model === 'string' ? raw.scan.model : null,
      lastError: typeof raw.scan?.lastError === 'string' ? raw.scan.lastError : null,
    },
    autoPrune: normalizeAutoPruneState(raw.autoPrune),
    stats: {
      scans: Number.isFinite(raw.stats?.scans) ? raw.stats.scans : 0,
      drops: Number.isFinite(raw.stats?.drops) ? raw.stats.drops : 0,
    },
  }
  return state
}

/** 逐行裁剪审计日志（失败静默：审计不是关键路径）。 */
function trimAudit(log) {
  let size
  try {
    size = statSync(auditFile()).size
  } catch {
    return
  }
  if (size <= AUDIT_MAX_BYTES) return
  try {
    const lines = readFileSync(auditFile(), 'utf8').split('\n')
    writeFileSync(auditFile(), `${lines.slice(-AUDIT_KEEP_LINES).join('\n')}\n`)
    log?.warn?.(`审计日志超过上限，已裁剪到最近 ${AUDIT_KEEP_LINES} 行`)
  } catch {
    /* 审计失败不影响业务 */
  }
}

/** 把任意值压成一行短文本（审计/日志用）。 */
function brief(value, maxChars = 120) {
  if (value === undefined || value === null) return ''
  let text
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text
}

/**
 * 每会话状态仓（单进程内使用；同一 DSH_HOME 不应跑多个进程同时写）。
 */
export class StateStore {
  /**
   * @param {{ warn?: (message: string) => void }} [log] - 宿主日志适配器。
   */
  constructor(log) {
    this.log = log ?? {}
    this.cache = new Map()
    try {
      mkdirSync(sessionsDir(), { recursive: true })
    } catch {
      /* 目录建不出来时读写都会走降级路径 */
    }
  }

  /**
   * 读取一份会话状态；坏文件按“先 .bak、再重置”的顺序降级，绝不覆盖用户数据。
   * @param {string} sessionId - 会话 id。
   * @returns {{ state: object }} 状态。
   */
  read(sessionId) {
    const key = String(sessionId)
    const cached = this.cache.get(key)
    if (cached !== undefined) return { state: cached }
    const primary = stateFile(key)
    const backup = backupFile(key)
    let state
    let primaryFailed = false
    let backupFailed = false
    if (existsSync(primary)) {
      try {
        state = normalizeState(key, JSON.parse(readFileSync(primary, 'utf8')))
      } catch (error) {
        primaryFailed = true
        const corruptName = `${primary}.corrupt-${Date.now()}`
        try {
          renameSync(primary, corruptName)
        } catch {
          /* 损坏文件改名失败也不阻塞 */
        }
        this.log.warn?.(`会话 ${key} 的状态文件损坏：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (state === undefined && existsSync(backup)) {
      try {
        state = normalizeState(key, JSON.parse(readFileSync(backup, 'utf8')))
      } catch {
        backupFailed = true
      }
    }
    if (state === undefined) {
      state = initialSessionState(key)
    }
    this.cache.set(key, state)
    return { state }
  }

  /**
   * 原子保存一份状态（临时文件 + rename；旧文件先复制为 .bak）。
   * @param {string} sessionId - 会话 id。
   * @param {object} state - 状态对象（会写入 updatedAt）。
   * @returns {object} 写入后的状态。
   */
  save(sessionId, state) {
    const key = String(sessionId)
    const file = stateFile(key)
    const backup = backupFile(key)
    const previous = this.cache.get(key)
    const previousRevision = Number.isFinite(previous?.revision) ? previous.revision : (Number.isFinite(state.revision) ? state.revision : 0)
    const now = Date.now()
    const previousUpdatedAt = Number.isFinite(previous?.updatedAt) ? previous.updatedAt : 0
    const next = {
      ...state,
      sessionId: key,
      version: STATE_VERSION,
      // 同一毫秒内连续 save 时也必须让 updatedAt 严格递增，否则依赖时间戳的缓存会读到旧值。
      updatedAt: Math.max(now, previousUpdatedAt + 1),
      revision: previousRevision + 1,
    }
    try {
      mkdirSync(sessionsDir(), { recursive: true })
      const temp = `${file}.tmp-${process.pid}`
      writeFileSync(temp, `${JSON.stringify(next)}\n`, 'utf8')
      if (existsSync(file)) {
        try {
          copyFileSync(file, backup)
        } catch {
          /* 备份失败不阻塞主写入 */
        }
      }
      renameSync(temp, file)
      this.cache.set(key, next)
    } catch (error) {
      this.log.warn?.(`会话 ${key} 状态写盘失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return next
  }

  /**
   * 追加一行审计（只记动作名和 id，不记对话正文）。
   * @param {string} action - 动作名。
   * @param {string} sessionId - 会话 id。
   * @param {unknown} [detail] - 附加说明（会截断）。
   */
  audit(action, sessionId, detail) {
    try {
      mkdirSync(dataDir(), { recursive: true })
      const line = `${new Date().toISOString()}\t${action}\t${brief(sessionId, 80)}\t${brief(detail)}\n`
      appendFileSync(auditFile(), line, 'utf8')
      trimAudit(this.log)
    } catch {
      /* 审计失败不影响业务 */
    }
  }

  /** 丢弃内存缓存（测试/诊断用）。 */
  clear() {
    this.cache.clear()
  }

  /** 删除某个会话的持久状态（诊断用；不影响会话日志）。 */
  remove(sessionId) {
    const key = String(sessionId)
    this.cache.delete(key)
    for (const file of [stateFile(key), backupFile(key)]) {
      try {
        rmSync(file, { force: true })
      } catch {
        /* ignore */
      }
    }
  }
}
