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
 *
 * 性能：旧实现每次 `Array.from(text)` 物化全部 code point，长文本上反复调用会
 * 产生数百毫秒卡顿。这里在不改变任何输出/边界语义的前提下：
 * - `text.length <= maxChars` 时直接返回原串（code point 数 ≤ UTF-16 单元数）；
 * - 否则只扫描到第 maxChars 个 code point，按 code point 边界切出前
 *   `maxChars - 1` 个 + `'…'`，不创建全量字符数组。
 * 语义与旧实现逐字节一致（含空/非字符串、`maxChars <= 0`、NaN、小数、类型强制、
 * 代理对不拆分、孤立代理项按 1 个 code point）。
 * @param {string} text - 原文本。
 * @param {number} maxChars - 最大 code point 数。
 * @returns {string} 截断结果。
 */
export function truncateChars(text, maxChars) {
  if (typeof text !== 'string' || text.length === 0) return ''
  // 快路径：code point 数 ≤ UTF-16 单元数；长度不超过 maxChars 必然不截断。
  // 使用与原实现相同的 `<=` 比较，保留类型强制/抛错语义（如 NaN 为 false、Symbol 抛错）。
  if (text.length <= maxChars) return text
  // 原实现先判 `points.length <= maxChars` 再判 `maxChars <= 0`；走到这里文本非空，
  // 因此 `maxChars <= 0` 仍按旧顺序返回 ''（含 null / false / '' / [] 等被强制为 0 的值）。
  if (maxChars <= 0) return ''
  const limit = Number(maxChars)
  // NaN（如 undefined、非数字字符串、普通对象）：旧实现 slice(0, NaN) 为空 → '…'。
  if (limit !== limit) return '…'
  // 0 < limit < 1：文本非空必然超长；旧实现 end = maxChars - 1 ∈ [-1, 0)。
  // 除极小正数使 end 舍入为 -1（slice(0, -1) 保留除最后一个 code point 外的全部）外，
  // end 向零截断为 -0 → 保留 0 个 → '…'。
  if (limit < 1) {
    if (limit - 1 === -1) {
      let cut = text.length - 1
      if (cut > 0) {
        const last = text.charCodeAt(cut)
        if (last >= 0xdc00 && last <= 0xdfff) {
          const previous = text.charCodeAt(cut - 1)
          if (previous >= 0xd800 && previous <= 0xdbff) cut -= 1
        }
      }
      return `${text.slice(0, cut)}…`
    }
    return '…'
  }
  // 有限 limit >= 1 时：总 code point 数 ≤ maxChars 等价于 ≤ floor(limit)；
  // 超长时保留数为 trunc(limit - 1) = floor(limit) - 1。
  const threshold = Math.floor(limit)
  const keep = threshold - 1
  let count = 0
  let index = 0
  let cutIndex = 0
  while (count < threshold && index < text.length) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1)
      index += next >= 0xdc00 && next <= 0xdfff ? 2 : 1
    } else {
      index += 1
    }
    count += 1
    if (count === keep) cutIndex = index
  }
  // 扫到末尾说明总 code point 数 ≤ threshold：旧实现会返回原串。
  if (index >= text.length) return text
  // 保持旧实现最后一步 `maxChars - 1` 的强制转换/抛错语义（例如 BigInt 在此抛 TypeError）。
  if (typeof maxChars !== 'number') void (maxChars - 1)
  return `${text.slice(0, cutIndex)}…`
}

/**
 * 统计 Unicode code point 数（中文/emoji 都按 1 个计）。
 *
 * 性能：不再 `Array.from(text)` 物化全量 code point 数组；无高位代理项的文本
 * 直接返回 UTF-16 长度（此时每个单元就是一个 code point，孤立低位代理项也算 1 个），
 * 含高位代理项时用 O(n) 扫描跳过合法代理对。
 * @param {string} text - 文本。
 * @returns {number} code point 数。
 */
export function codePointLength(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  // 没有高位代理项 → 不可能组成代理对，UTF-16 长度即 code point 数。
  if (!/[\uD800-\uDBFF]/.test(text)) return text.length
  let count = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) index += 1
    }
    count += 1
  }
  return count
}
