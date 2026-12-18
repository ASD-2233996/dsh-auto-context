/**
 * context-manager — 任务状态卡（纯函数）。
 *
 * 状态卡是后台抽取器每轮必须产出的极小工作状态快照：
 *   { currentTask, pending[], lastError, artifacts[], sourceCardId }
 *
 * 它只写进信息库「当前状态」分节，不注入主 Agent 的上下文；
 * 模型需要时用 knowledge_* 工具检索。状态卡必须通过校验才允许保存；
 * 校验失败先由修复程序针对缺口重抽，仍失败则用确定性兜底卡（带原文摘录）。
 * @module context-manager/state-card
 */

const MAX_TASK = 180
const MAX_PENDING = 8
const MAX_ITEM = 120
const MAX_ERROR = 200
const MAX_ARTIFACTS = 8

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanInline(value, max) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\s+/gu, ' ').trim()
  return max > 0 && text.length > max ? [...text].slice(0, max).join('') : text
}

function stringList(value, maxItems, maxChars) {
  const raw = Array.isArray(value) ? value : (typeof value === 'string' && value.trim() !== '' ? [value] : [])
  const out = []
  for (const item of raw) {
    const text = cleanInline(item, maxChars)
    if (text === '') continue
    if (out.includes(text)) continue
    out.push(text)
    if (out.length >= maxItems) break
  }
  return out
}

/**
 * 归一化状态卡。字段非法/缺失返回 null。
 * @param {unknown} raw - 模型输出的状态卡对象。
 * @returns {{currentTask: string, pending: string[], lastError: string, artifacts: string[], sourceCardId: string}|null}
 */
export function normalizeStateCard(raw) {
  if (!isRecord(raw)) return null
  const currentTask = cleanInline(
    raw.currentTask ?? raw.current_task ?? raw.task ?? raw.current ?? raw.statement ?? raw.summary,
    MAX_TASK,
  )
  const pending = stringList(raw.pending ?? raw.todos ?? raw.todo ?? raw.next ?? raw.nextSteps, MAX_PENDING, MAX_ITEM)
  const lastError = cleanInline(raw.lastError ?? raw.last_error ?? raw.error ?? raw.blocker ?? raw.blocked, MAX_ERROR)
  const artifacts = stringList(raw.artifacts ?? raw.artifact ?? raw.files ?? raw.paths ?? raw.targets, MAX_ARTIFACTS, MAX_ITEM)
  const sourceCardId = cleanInline(raw.sourceCardId ?? raw.source_card_id ?? raw.cardId ?? raw.source, 120)
  if (currentTask === '' && pending.length === 0 && lastError === '' && artifacts.length === 0) return null
  return { currentTask, pending, lastError, artifacts, sourceCardId }
}

/**
 * 校验状态卡（结构 + 内容覆盖）。
 *
 * @param {object|null} card - normalizeStateCard 的结果。
 * @param {{ hasUserText?: boolean, hasToolError?: boolean, toolErrors?: string[], artifacts?: string[], requireArtifacts?: boolean }} [signals]
 * @returns {{ ok: boolean, missing: string[] }}
 */
export function validateStateCard(card, signals = {}) {
  const missing = []
  if (!isRecord(card)) {
    return { ok: false, missing: ['stateCard'] }
  }
  const normalized = normalizeStateCard(card)
  if (normalized === null) return { ok: false, missing: ['stateCard'] }
  if (signals.hasUserText === true && normalized.currentTask === '') missing.push('currentTask')
  if (signals.hasToolError === true && normalized.lastError === '') missing.push('lastError')
  if (signals.requireArtifacts === true && normalized.artifacts.length === 0) missing.push('artifacts')
  if (typeof signals.sourceCardId === 'string' && signals.sourceCardId !== ''
    && normalized.sourceCardId !== signals.sourceCardId) {
    missing.push('sourceCardId')
  }
  return { ok: missing.length === 0, missing }
}

/**
 * 确定性兜底状态卡：从本轮可观测信号生成（内容全部来自原文摘录，不猜测）。
 * @param {{lastUserText?: string, toolErrors?: string[], artifacts?: string[], sourceCardId?: string}} [signals]
 */
export function buildFallbackStateCard(signals = {}) {
  const currentTask = cleanInline(signals.lastUserText ?? '', MAX_TASK) || '（本轮无明确用户任务）'
  const toolErrors = Array.isArray(signals.toolErrors) ? signals.toolErrors : []
  const lastError = cleanInline(toolErrors[0] ?? '', MAX_ERROR)
  const artifacts = stringList(signals.artifacts ?? [], MAX_ARTIFACTS, MAX_ITEM)
  return {
    currentTask,
    pending: [],
    lastError,
    artifacts,
    sourceCardId: cleanInline(signals.sourceCardId ?? '', 120),
    fallback: true,
  }
}
