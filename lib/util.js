/**
 * context-manager — 宿主半通用小工具：错误类型、文本截断。
 *
 * 宿主半是普通 JS（无构建）；业务错误带稳定的 `code`，供后台自动化与工具
 * 在日志/工具返回里区分失败原因（界面与 HTTP 接口层已移除，不再映射状态码）。
 * @module context-manager/util
 */

/** 模型用于取回被精简卡片原文的工具名。 */
export const RECALL_TOOL_NAME = 'context_recall'

/** 可被上层识别的业务错误（带稳定 code，便于日志与工具结果区分失败原因）。 */
export class AppError extends Error {
  /**
   * @param {string} code - 稳定的机器码（如 STALE / NO_SESSION）。
   * @param {string} message - 面向用户的中文说明。
   * @param {number} [status] - 历史 HTTP 状态码字段（接口层已移除，仅保留兼容传参）。
   * @param {Record<string, unknown>} [detail] - 附加数据（如冲突卡片 id）。
   */
  constructor(code, message, status = 400, detail) {
    super(message)
    this.name = 'AppError'
    this.code = code
    this.status = status
    if (detail !== undefined) this.detail = detail
  }
}

/**
 * 把任意异常转成一行可读文本（日志用，绝不抛出）。
 * @param {unknown} error - 任意异常。
 * @returns {string} 文本。
 */
export function errorText(error) {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return 'unknown error'
  }
}

/**
 * 按 Unicode code point 安全截断，超长时追加省略号。
 * @param {string} text - 原文本。
 * @param {number} maxChars - 最大 code point 数。
 * @returns {string} 截断结果。
 */
export function truncateChars(text, maxChars) {
  if (typeof text !== 'string' || text.length === 0) return ''
  const points = Array.from(text)
  if (points.length <= maxChars) return text
  if (maxChars <= 0) return ''
  return `${points.slice(0, maxChars - 1).join('')}…`
}

/**
 * 统计 Unicode code point 数（中文/emoji 都按 1 个计）。
 * @param {string} text - 文本。
 * @returns {number} code point 数。
 */
export function codePointLength(text) {
  return typeof text === 'string' ? Array.from(text).length : 0
}
