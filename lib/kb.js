/**
 * context-manager — 结构化信息库（Structured Knowledge Base）。
 *
 * 设计蓝本：`docs/structured-kb-notes.md`（调研 Memory Bank / Basic Memory / repo-brain 等）。
 *
 * 定位：把「信息库（facts + edges）」重新组织为**信息库**：
 *   项目 → 页面（按 scopePath 分组）→ 固定分节（8 类）→ 条目（fact）。
 * 访问路径从「图遍历」改为信息库路径：
 *   index（目录）→ digest（某页分节）→ read（整页）→ search（兜底）→ evidence（取原文）。
 *
 * 本模块是**纯函数视图层**：输入现有 kg（{facts, edges, scopes, turns}），输出信息库
 * 视图对象；不碰 IO、不依赖 Cordis，可直接 `node --test` 用假 kg 测试。
 * 数据层复用 facts（statement/kind/scopePath/confidence/status/validFrom/source），
 * 不迁移、不重写存储。
 * @module context-manager/kb
 */

/** 固定分节（顺序即展示顺序）。kinds 是该节收纳的 fact.kind。 */
export const KB_SECTIONS = Object.freeze([
  { id: 'requirements', label: '需求与目标', kinds: ['requirement'] },
  { id: 'constraints', label: '约束与规则', kinds: ['constraint'] },
  { id: 'structure', label: '项目结构', kinds: ['structure'] },
  { id: 'decisions', label: '关键决策', kinds: ['decision'] },
  { id: 'results', label: '交付结果', kinds: ['result'] },
  { id: 'interfaces', label: '接口契约', kinds: ['interface'] },
  { id: 'conventions', label: '约定与规范', kinds: ['convention'] },
  { id: 'active', label: '当前状态', kinds: ['active', 'progress', 'status'] },
])

const KIND_TO_SECTION = (() => {
  const map = new Map()
  for (const section of KB_SECTIONS) for (const kind of section.kinds) map.set(kind, section.id)
  return map
})()

/* -------------------------------------------------------------------------- */
/* 基础工具                                                                    */
/* -------------------------------------------------------------------------- */

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function factsOf(kg) {
  const facts = isRecord(kg) ? kg.facts : null
  if (Array.isArray(facts)) return facts.filter(isRecord)
  if (isRecord(facts)) return Object.values(facts).filter(isRecord)
  return []
}

function scopeKeyOf(path) {
  return Array.isArray(path) ? path.join('/') : ''
}

function normalizeScopeInput(scope) {
  if (Array.isArray(scope)) return scope.filter(part => typeof part === 'string' && part !== '')
  if (typeof scope === 'string') return scope.split('/').filter(part => part !== '')
  return []
}

function sectionOfKind(kind) {
  return KIND_TO_SECTION.get(typeof kind === 'string' ? kind : '') ?? 'active'
}

function timestampOf(value) {
  return Number.isFinite(value) ? value : 0
}

/** 把 fact 转成信息库条目视图（不含证据原文）。 */
function entryOfFact(fact) {
  const source = isRecord(fact.source) ? fact.source : {}
  return {
    id: typeof fact.id === 'string' ? fact.id : '',
    text: typeof fact.statement === 'string' ? fact.statement : '',
    section: sectionOfKind(fact.kind),
    confidence: typeof fact.confidence === 'string' ? fact.confidence : 'medium',
    status: typeof fact.status === 'string' ? fact.status : 'active',
    validFrom: Number.isFinite(fact.validFrom) ? fact.validFrom : null,
    validTo: Number.isFinite(fact.validTo) ? fact.validTo : null,
    turn: Number.isFinite(source.turn) ? source.turn : (Number.isFinite(fact.turn) ? fact.turn : null),
    cardId: typeof source.cardId === 'string' ? source.cardId : null,
    updatedAt: timestampOf(fact.updatedAt ?? fact.createdAt),
  }
}

/* -------------------------------------------------------------------------- */
/* 页面（page）                                                                */
/* -------------------------------------------------------------------------- */

/**
 * 把 kg 组织成信息库页面数组（按 scopePath 分组，组内按分节归条目）。
 * @param {object} kg - 现有图谱（facts/edges/scopes）。
 * @param {{ includeArchived?: boolean }} [opts] - 是否包含 archived 条目（默认否）。
 * @returns {Array<object>} 页面数组（按 scopePath 排序）。
 */
export function kbPagesOf(kg, opts = {}) {
  const includeArchived = opts.includeArchived === true
  const pages = new Map()
  for (const fact of factsOf(kg)) {
    const entry = entryOfFact(fact)
    if (!includeArchived && entry.status === 'archived') continue
    if (entry.text === '') continue
    const path = Array.isArray(fact.scopePath) ? fact.scopePath : []
    const key = scopeKeyOf(path)
    let page = pages.get(key)
    if (page === undefined) {
      page = {
        id: key,
        title: path.length > 0 ? path[path.length - 1] : '项目概览',
        scopePath: path,
        sections: {},
        entries: 0,
        updatedAt: 0,
      }
      pages.set(key, page)
    }
    if (!Array.isArray(page.sections[entry.section])) page.sections[entry.section] = []
    page.sections[entry.section].push(entry)
    page.entries += 1
    page.updatedAt = Math.max(page.updatedAt, entry.updatedAt)
  }
  // 组内条目按更新时间降序（信息库"最新在前"）。
  for (const page of pages.values()) {
    for (const list of Object.values(page.sections)) list.sort((a, b) => b.updatedAt - a.updatedAt)
  }
  return [...pages.values()].sort((a, b) => {
    if (a.scopePath.length !== b.scopePath.length) return a.scopePath.length - b.scopePath.length
    return scopeKeyOf(a.scopePath).localeCompare(scopeKeyOf(b.scopePath))
  })
}

/** 按 id/路径找页面；找不到返回 null。 */
function pageById(pages, idOrScope) {
  const key = typeof idOrScope === 'string' && !idOrScope.includes('/') && idOrScope !== ''
    ? idOrScope
    : scopeKeyOf(normalizeScopeInput(idOrScope))
  return pages.find(page => page.id === key) ?? null
}

/* -------------------------------------------------------------------------- */
/* 视图：index / digest / read / search                                        */
/* -------------------------------------------------------------------------- */

/**
 * 信息库目录（hub）：每页一行（标题/路径/条目数/分节计数/更新时间）。
 * @param {object} kg - 图谱。
 * @returns {{ pages: Array<object>, totals: { pages: number, entries: number } }}
 */
export function kbIndexOf(kg) {
  const pages = kbPagesOf(kg)
  return {
    pages: pages.map(page => ({
      id: page.id,
      title: page.title,
      scopePath: page.scopePath,
      entries: page.entries,
      sections: Object.fromEntries(Object.entries(page.sections).map(([id, list]) => [id, list.length])),
      updatedAt: page.updatedAt,
    })),
    totals: {
      pages: pages.length,
      entries: pages.reduce((sum, page) => sum + page.entries, 0),
    },
  }
}

/**
 * 某页面的分节摘要（分节 + 条目，不含证据原文）。
 * @param {object} kg - 图谱。
 * @param {string|string[]} scope - 页面 id 或 scopePath。
 * @returns {object|null} 页面分节视图；不存在返回 null。
 */
export function kbDigestOf(kg, scope) {
  const page = pageById(kbPagesOf(kg), scope)
  if (page === null) return null
  return {
    id: page.id,
    title: page.title,
    scopePath: page.scopePath,
    updatedAt: page.updatedAt,
    sections: KB_SECTIONS
      .filter(section => Array.isArray(page.sections[section.id]) && page.sections[section.id].length > 0)
      .map(section => ({ id: section.id, label: section.label, entries: page.sections[section.id] })),
  }
}

/**
 * 读完整页面（全部条目 + 相关页链接）。
 * @param {object} kg - 图谱。
 * @param {string} noteId - 页面 id（scopePath.join('/')，根页面为空串）。
 * @returns {object|null}
 */
export function kbReadPage(kg, noteId) {
  const page = pageById(kbPagesOf(kg, { includeArchived: true }), noteId)
  if (page === null) return null
  // 相关页：兄弟页（同父同级）+ 直接子页（信息库的"附近页面"，替代图遍历）。
  const parent = page.scopePath.slice(0, -1)
  const related = kbPagesOf(kg)
    .filter(other => {
      if (other.id === page.id) return false
      const isSibling = other.scopePath.length === page.scopePath.length
        && scopeKeyOf(other.scopePath.slice(0, -1)) === scopeKeyOf(parent)
      const isChild = other.scopePath.length === page.scopePath.length + 1
        && scopeKeyOf(other.scopePath.slice(0, -1)) === page.id
      return isSibling || isChild
    })
    .map(other => ({ id: other.id, title: other.title, entries: other.entries }))
  return {
    id: page.id,
    title: page.title,
    scopePath: page.scopePath,
    updatedAt: page.updatedAt,
    entries: page.entries,
    sections: KB_SECTIONS
      .filter(section => Array.isArray(page.sections[section.id]) && page.sections[section.id].length > 0)
      .map(section => ({ id: section.id, label: section.label, entries: page.sections[section.id] })),
    related,
  }
}

/**
 * 关键词检索条目（兜底）：命中 statement 的条目，带所属页面/分节。
 * @param {object} kg - 图谱。
 * @param {string} query - 关键词（大小写不敏感，空格分词为 AND）。
 * @param {{ limit?: number }} [opts] - 返回上限（默认 8，最大 50）。
 * @returns {Array<object>} 命中条目。
 */
export function kbSearch(kg, query, opts = {}) {
  const text = typeof query === 'string' ? query.trim().toLowerCase() : ''
  if (text === '') return []
  const terms = text.split(/\s+/u).filter(term => term !== '')
  const limit = Number.isFinite(opts.limit) ? Math.min(50, Math.max(1, Math.trunc(opts.limit))) : 8
  const hits = []
  for (const fact of factsOf(kg)) {
    const statement = typeof fact.statement === 'string' ? fact.statement.toLowerCase() : ''
    if (statement === '') continue
    if (!terms.every(term => statement.includes(term))) continue
    const entry = entryOfFact(fact)
    if (entry.status === 'archived') continue
    const path = Array.isArray(fact.scopePath) ? fact.scopePath : []
    hits.push({
      ...entry,
      page: scopeKeyOf(path),
      pageTitle: path.length > 0 ? path[path.length - 1] : '项目概览',
    })
  }
  hits.sort((a, b) => b.updatedAt - a.updatedAt)
  return hits.slice(0, limit)
}

/** 分节标签（工具/格式化用）。 */
export function kbSectionLabel(sectionId) {
  return KB_SECTIONS.find(section => section.id === sectionId)?.label ?? sectionId
}
