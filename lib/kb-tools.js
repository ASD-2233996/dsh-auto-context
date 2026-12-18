/**
 * context-manager — 结构化信息库模型工具（5 个）。
 *
 * 设计蓝本：`docs/structured-kb-notes.md`。
 * 工具路径：`knowledge_index`（目录）→ `knowledge_digest`（某页分节）→ `knowledge_read`（整页）
 *   → `knowledge_search`（兜底）→ `knowledge_evidence`（取原文证据）。
 * 替代原信息库的 knowledge_search/neighbors/scope/evidence（图遍历）。
 *
 * 本模块只负责「参数校验 + 调用 actions + 格式化文本」，不碰存储；
 * 后端方法由 `createKbTools(kb)` 注入（actions.kbIndex/kbDigest/kbRead/kbSearch/kgEvidence）。
 * @module context-manager/kb-tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { kbSectionLabel } from './kb.js'

/** knowledge_index 防抖窗口（毫秒）：同会话内重复调用直接返回缓存。 */
export const KB_INDEX_CACHE_MS = 30_000

/** 输出预算（字符）。 */
export const KB_OUTPUT_LIMITS = {
  lineChars: 200,
  totalChars: 4000,
  errorChars: 400,
}

const MAX_IDS = 16

/* -------------------------------------------------------------------------- */
/* 通用小工具                                                                  */
/* -------------------------------------------------------------------------- */

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function toErrorMessage(error) {
  if (error instanceof Error) return error.message === '' ? error.name : error.message
  try { return String(error) } catch { return '未知错误' }
}

function cleanInline(value) {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
}

function truncateCodePoints(text, maxChars) {
  if (typeof text !== 'string') return ''
  return [...text].slice(0, Math.max(0, maxChars)).join('')
}

function clampInteger(value, fallback, min, max) {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function joinBounded(lines, budget = KB_OUTPUT_LIMITS.totalChars, hint = '…（输出已截断：缩小范围或用更精确的参数）') {
  const out = []
  let used = 0
  for (const line of lines) {
    const text = String(line)
    if (used + text.length + 1 > budget) {
      out.push(hint)
      break
    }
    out.push(text)
    used += text.length + 1
  }
  return out.join('\n')
}

function sessionIdOf(exec) {
  if (!isRecord(exec)) return ''
  const agent = exec.agent
  if (!isRecord(agent)) return ''
  const session = agent.session
  if (!isRecord(session)) return ''
  const id = session.id
  return typeof id === 'string' && id !== '' ? id : ''
}

function stringOutput() {
  return {
    schema: { type: 'string' },
    render(_args, value) {
      return [{ type: 'text', text: String(value) }]
    },
  }
}

function formatNoSession(toolName) {
  return `${toolName}：当前没有活动会话，无法访问信息库。`
}

function formatToolError(toolName, error) {
  return `${toolName} 失败：${truncateCodePoints(toErrorMessage(error), KB_OUTPUT_LIMITS.errorChars)}`
}

function formatWhen(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  try {
    const d = new Date(ts)
    const pad = n => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  } catch { return '—' }
}

function entryTag(entry) {
  if (entry?.current === true) return '【当前】'
  if (entry?.temporary === true) return '【临时】'
  return ''
}

function statusMark(entry) {
  if (entry.status === 'superseded') return '（已取代）'
  if (entry.status === 'archived') return '（已归档）'
  return ''
}

/* -------------------------------------------------------------------------- */
/* 格式化（纯函数，便于单测）                                                  */
/* -------------------------------------------------------------------------- */

/** 目录：每页一行。 */
function formatIndex(result) {
  const pages = Array.isArray(result?.pages) ? result.pages : []
  const totals = isRecord(result?.totals) ? result.totals : { pages: pages.length, entries: 0 }
  if (pages.length === 0) {
    return '信息库目前为空（还没有提炼出项目事实）。随着对话进行，每轮结束会自动把项目级事实整理进来。'
  }
  const lines = [`项目信息库：${totals.pages} 页 / ${totals.entries} 条`, '']
  for (const page of pages) {
    const sections = isRecord(page.sections) ? Object.entries(page.sections).map(([id, n]) => `${kbSectionLabel(id)} ${n}`).join('、') : ''
    lines.push(`- [${page.id === '' ? '(根)' : page.id}] ${page.title}：${page.entries} 条（${sections}），更新于 ${formatWhen(page.updatedAt)}`)
  }
  lines.push('', '提示：knowledge_digest(scope) 看某页分节；knowledge_read(id) 读整页；knowledge_search 兜底检索。')
  return joinBounded(lines)
}

/** 分节视图。 */
function formatDigest(result) {
  if (result?.ok === false || result === null) return '没有找到该页面。先用 knowledge_index 看目录，确认 scope 路径。'
  const sections = Array.isArray(result?.sections) ? result.sections : []
  const lines = [`# ${result.title}（${result.id === '' ? '(根)' : result.id}）`, `更新于 ${formatWhen(result.updatedAt)}`, '']
  if (sections.length === 0) lines.push('（本页暂无条目）')
  for (const section of sections) {
    lines.push(`## ${section.label}`)
    for (const entry of section.entries ?? []) {
      lines.push(`- [${entry.id}] ${entryTag(entry)}${truncateCodePoints(entry.text, KB_OUTPUT_LIMITS.lineChars)}${statusMark(entry)}`)
    }
    lines.push('')
  }
  return joinBounded(lines)
}

/** 整页。 */
function formatRead(result) {
  if (result?.ok === false || result === null) return '没有找到该页面。先用 knowledge_index 看目录。'
  const lines = [`# ${result.title}（${result.id === '' ? '(根)' : result.id}）`, `共 ${result.entries} 条，更新于 ${formatWhen(result.updatedAt)}`, '']
  for (const section of result.sections ?? []) {
    lines.push(`## ${section.label}`)
    for (const entry of section.entries ?? []) {
      const meta = [
        entry.confidence,
        entry.turn !== null && entry.turn !== undefined ? `第 ${entry.turn} 轮` : null,
        entry.validFrom ? `自 ${formatWhen(entry.validFrom)}` : null,
      ].filter(Boolean).join(' · ')
      lines.push(`- [${entry.id}] ${entryTag(entry)}${truncateCodePoints(entry.text, KB_OUTPUT_LIMITS.lineChars)}${statusMark(entry)}（${meta}）`)
    }
    lines.push('')
  }
  const related = Array.isArray(result.related) ? result.related : []
  if (related.length > 0) {
    lines.push('相关页面：' + related.map(page => `[${page.id}] ${page.title}（${page.entries} 条）`).join('；'))
  }
  return joinBounded(lines)
}

/** 检索命中。 */
function formatSearch(result, query) {
  const hits = Array.isArray(result?.hits) ? result.hits : (Array.isArray(result) ? result : [])
  if (hits.length === 0) return `没有命中「${query}」。提示：换关键词，或先用 knowledge_index 看目录、用 knowledge_digest 浏览相关页面。`
  const lines = [`命中 ${hits.length} 条（「${query}」）：`, '']
  for (const hit of hits) {
    lines.push(`- [${hit.id}] ${entryTag(hit)}（${hit.pageTitle} / ${kbSectionLabel(hit.section)}）${truncateCodePoints(hit.text, KB_OUTPUT_LIMITS.lineChars)}${statusMark(hit)}`)
  }
  lines.push('', '提示：需要原文证据用 knowledge_evidence(ids)；看整页用 knowledge_read。')
  return joinBounded(lines)
}

/** 证据摘录。 */
function formatEvidence(result) {
  const items = Array.isArray(result?.items) ? result.items : (Array.isArray(result) ? result : [])
  if (items.length === 0) return '没有取到证据（条目 id 可能已变化）。可先用 knowledge_search 确认 id。'
  const lines = []
  for (const item of items) {
    // kgEvidence 返回的字段是 excerpt（不是 evidence/text）。
    const text = typeof item?.excerpt === 'string' ? item.excerpt
      : (typeof item?.evidence === 'string' ? item.evidence
      : (typeof item?.text === 'string' ? item.text : ''))
    const head = [`### [${item.id ?? ''}]`]
    if (typeof item?.statement === 'string' && item.statement !== '') head.push(truncateCodePoints(item.statement, KB_OUTPUT_LIMITS.lineChars))
    if (item?.deleted === true) head.push('（已从信息库删除，墓碑回指）')
    if (Number.isFinite(item?.turn)) head.push(`（第 ${item.turn} 轮）`)
    lines.push(head.join(' '), truncateCodePoints(text, 1200), '')
  }
  return joinBounded(lines)
}

/* -------------------------------------------------------------------------- */
/* 工具定义                                                                    */
/* -------------------------------------------------------------------------- */

const INDEX_DESCRIPTION = [
  '查看项目结构化信息库的目录（hub）：每个项目/模块一页，含各分节条目数与更新时间。',
  '信息库存放从对话中提炼的项目级持久事实（需求/约束/结构/决策/结果/接口/约定/当前状态）。',
  '需要旧信息时先用它看全貌，再用 knowledge_digest 深入某页；继续当前任务前可用 knowledge_read("__current__") 查看本会话当前状态页。',
].join('')

const DIGEST_DESCRIPTION = [
    '查看信息库中某一页的结构化分节摘要（需求/约束/结构/决策/结果/接口/约定/当前状态）。',
    'scope 为页面路径（如 "context-manager/host"），从 knowledge_index 的目录获取；当前状态页 id 为 "__current__"。',
].join('')

const READ_DESCRIPTION = '读取信息库某一页的完整内容（全部条目 + 元数据 + 相关页面）。id 为页面路径，从 knowledge_index 获取；本会话当前状态页 id 为 "__current__"。'

const SEARCH_DESCRIPTION = [
  '在信息库中按关键词检索条目（兜底工具，返回所属页面与分节）。',
  '优先用 knowledge_index / knowledge_digest 按结构浏览；检索用于快速定位具体事实。',
].join('')

const EVIDENCE_DESCRIPTION = '取信息库条目的原文证据摘录（有界）。用于核对该条目对应的原始对话依据。'

export function createKbTools(kb) {
  const call = async (method, sessionId, args) => {
    if (!isRecord(kb) || typeof kb[method] !== 'function') {
      throw new Error(`信息库后端未启用（缺少 kb.${method}）`)
    }
    return kb[method](sessionId, args)
  }
  // 信息库目录防抖（2026-12-03 加）：同一会话在窗口内重复调用 knowledge_index
  // 直接返回缓存并提示复用，防止模型把「看一眼信息库」当成默认动作而空转。
  const indexCache = new Map()
  const indexCacheGet = sessionId => {
    const cached = indexCache.get(sessionId)
    if (cached === undefined) return null
    if (Date.now() - cached.at > KB_INDEX_CACHE_MS) {
      indexCache.delete(sessionId)
      return null
    }
    return cached
  }
  const indexCacheSet = (sessionId, value) => {
    indexCache.delete(sessionId)
    indexCache.set(sessionId, { value, at: Date.now() })
    while (indexCache.size > 64) {
      const oldest = indexCache.keys().next().value
      if (oldest === undefined) break
      indexCache.delete(oldest)
    }
  }

  return [
    defineTool({
      name: 'knowledge_index',
      description: INDEX_DESCRIPTION,
      parameters: {},
      output: stringOutput(),
      async execute(_args, exec) {
        const sessionId = sessionIdOf(exec)
        if (sessionId === '') return formatNoSession('knowledge_index')
        const cached = indexCacheGet(sessionId)
        if (cached !== null) {
          const seconds = Math.max(1, Math.round((Date.now() - cached.at) / 1000))
          return `${cached.value}\n\n（提示：这是本会话 ${seconds} 秒前刚查过的目录缓存，可能落后于刚写入的条目；当前状态请以 knowledge_read("__current__") 为准；如无新问题请不要重复调用 knowledge_index。）`
        }
        try {
          const value = formatIndex(await call('index', sessionId, {}))
          indexCacheSet(sessionId, value)
          return value
        } catch (error) {
          return formatToolError('knowledge_index', error)
        }
      },
    }),

    defineTool({
      name: 'knowledge_digest',
      description: DIGEST_DESCRIPTION,
      parameters: {
        scope: {
          type: 'string',
          required: true,
          description: '页面路径（scopePath.join("/")，如 "context-manager/host"；根页面传空字符串）。',
        },
      },
      output: stringOutput(),
      async execute(args, exec) {
        const sessionId = sessionIdOf(exec)
        if (sessionId === '') return formatNoSession('knowledge_digest')
        const scope = typeof args.scope === 'string' ? args.scope : ''
        try {
          return formatDigest(await call('digest', sessionId, { scope }))
        } catch (error) {
          return formatToolError('knowledge_digest', error)
        }
      },
    }),

    defineTool({
      name: 'knowledge_read',
      description: READ_DESCRIPTION,
      parameters: {
        id: {
          type: 'string',
          required: true,
          description: '页面 id（scopePath.join("/")，从 knowledge_index 获取；根页面传空字符串）。',
        },
      },
      output: stringOutput(),
      async execute(args, exec) {
        const sessionId = sessionIdOf(exec)
        if (sessionId === '') return formatNoSession('knowledge_read')
        const id = typeof args.id === 'string' ? args.id : ''
        try {
          return formatRead(await call('read', sessionId, { id }))
        } catch (error) {
          return formatToolError('knowledge_read', error)
        }
      },
    }),

    defineTool({
      name: 'knowledge_search',
      description: SEARCH_DESCRIPTION,
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: '简短检索词（项目内术语/模块名/事实关键词）。',
        },
        limit: {
          type: 'integer',
          description: '返回条数（默认 8，钳制到 1-50）。',
        },
      },
      output: stringOutput(),
      async execute(args, exec) {
        const sessionId = sessionIdOf(exec)
        if (sessionId === '') return formatNoSession('knowledge_search')
        const query = cleanInline(args.query)
        if (query === '') return 'knowledge_search：query 不能为空，请给出简短检索词。'
        try {
          const result = await call('search', sessionId, { query, limit: clampInteger(args.limit, 8, 1, 50) })
          return formatSearch(result, query)
        } catch (error) {
          return formatToolError('knowledge_search', error)
        }
      },
    }),

    defineTool({
      name: 'knowledge_evidence',
      description: EVIDENCE_DESCRIPTION,
      parameters: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          required: true,
          description: `条目 id 列表（最多 ${MAX_IDS} 个）。`,
        },
        maxChars: {
          type: 'integer',
          description: '每条证据最大字符数（默认 1200，钳制到 100-6000）。',
        },
      },
      output: stringOutput(),
      async execute(args, exec) {
        const sessionId = sessionIdOf(exec)
        if (sessionId === '') return formatNoSession('knowledge_evidence')
        const ids = Array.isArray(args.ids) ? args.ids.filter(id => typeof id === 'string' && id !== '').slice(0, MAX_IDS) : []
        if (ids.length === 0) return 'knowledge_evidence：请提供至少一个条目 id。'
        try {
          const result = await call('evidence', sessionId, { ids, maxChars: clampInteger(args.maxChars, 1200, 100, 6000) })
          return formatEvidence(result)
        } catch (error) {
          return formatToolError('knowledge_evidence', error)
        }
      },
    }),
  ]
}
