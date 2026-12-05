/**
 * context-manager — 同源 JSON 接口模拟器（**仅测试用**）。
 *
 * 生产环境已删除全部 HTTP 接口与浏览器半（`lib/api.js` / `lib/client.js` 均已删除，
 * 插件不再注册任何 WebRoute）。本文件只保留测试仍需要的一条路由：
 * `POST /context-manager/kg/archive`，用于验证 KG 归档接口的 CSRF 头、
 * confirm/dryRun 语义与统一错误体形状。
 *
 * 安全约束（与原接口一致，测试沿用）：
 * - 只操作本进程里实时打开的 Session（不存在则 409），不做跨会话猜测；
 * - 写操作要求 `x-context-manager: 1` 请求头（防跨站表单误触发）；
 * - 请求体上限 256 KiB，路径/字段严格校验。
 * @module context-manager/api-test-support
 */

import { AppError, errorText } from '../../lib/util.js'

/** 路由前缀。 */
export const ROUTE_PREFIX = '/context-manager'
/** 保留的 POST 子路由（未知路径先 404，而不是误报 405）。 */
const POST_ROUTES = new Set(['/kg/archive'])
/** POST 请求体上限。 */
const MAX_BODY_BYTES = 256 * 1024

/**
 * 发送 JSON 响应。
 * @param {import('node:http').ServerResponse} res - 响应。
 * @param {number} status - HTTP 状态。
 * @param {unknown} payload - JSON 可序列化数据。
 */
function sendJson(res, status, payload) {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8')
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', String(body.length))
  res.end(body)
}

/**
 * 读取请求体（带上限）。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @returns {Promise<string>} UTF-8 文本。
 */
async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new AppError('BODY_TOO_LARGE', '请求体过大', 413)
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * 读取并校验 JSON 请求体对象。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @returns {Promise<object>} 请求体对象。
 */
async function readJsonBody(req) {
  const raw = await readBody(req)
  if (raw.length === 0) return {}
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    throw new AppError('BAD_JSON', '请求体不是合法 JSON', 400)
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new AppError('BAD_BODY', '请求体必须是对象', 400)
  }
  return payload
}

/** 从请求体里取 sessionId（必填）。 */
function sessionIdOfBody(payload) {
  const sessionId = payload.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new AppError('BAD_SESSION', '缺少 sessionId', 400)
  return sessionId
}

/**
 * 构造请求处理器：只处理保留的 KG 归档路由。
 * @param {object} actions - lib/actions.js 的业务 API。
 * @param {{ warn?: Function, info?: Function }} log - 日志。
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>}
 */
export function createRequestHandler(actions, log) {
  return async function handleRequest(req, res) {
    const method = (req.method === undefined ? 'GET' : req.method).toUpperCase()
    let url
    try {
      url = new URL(req.url === undefined ? '/' : req.url, 'http://localhost')
    } catch {
      sendJson(res, 400, { ok: false, error: { code: 'BAD_URL', message: '请求地址不合法' } })
      return
    }
    const pathname = url.pathname
    if (pathname !== ROUTE_PREFIX && !pathname.startsWith(`${ROUTE_PREFIX}/`)) {
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `未知接口 ${pathname}` } })
      return
    }
    const rest = pathname.slice(ROUTE_PREFIX.length).replace(/\/+$/, '')
    try {
      if (!POST_ROUTES.has(rest)) throw new AppError('NOT_FOUND', `未知接口 ${pathname}`, 404)
      if (method !== 'POST') throw new AppError('METHOD', '该接口只支持 POST', 405)
      if (req.headers['x-context-manager'] !== '1') {
        throw new AppError('FORBIDDEN', '缺少请求标识头 x-context-manager', 403)
      }
      const payload = await readJsonBody(req)
      switch (rest) {
        case '/kg/archive': {
          if (payload.dryRun !== undefined && typeof payload.dryRun !== 'boolean') {
            throw new AppError('BAD_BODY', 'dryRun 必须是布尔值', 400)
          }
          if (payload.confirm !== undefined && typeof payload.confirm !== 'boolean') {
            throw new AppError('BAD_BODY', 'confirm 必须是布尔值', 400)
          }
          const sessionId = sessionIdOfBody(payload)
          if (payload.dryRun === true) {
            // 只预览：不写 surface/状态，返回 preview 形状（含 reason/覆盖证明/预计节省）。
            const result = actions.manualArchive(sessionId, { dryRun: true })
            sendJson(res, 200, { ok: true, result })
            return
          }
          if (payload.confirm !== true) {
            throw new AppError('BAD_BODY', '执行归档需要 confirm:true（可先 dryRun:true 预览）', 400)
          }
          const result = actions.manualArchive(sessionId)
          sendJson(res, 200, { ok: true, result })
          return
        }
        default:
          throw new AppError('NOT_FOUND', `未知接口 ${pathname}`, 404)
      }
    } catch (error) {
      if (error instanceof AppError) {
        sendJson(res, error.status, {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            ...(error.detail === undefined ? {} : { detail: error.detail }),
          },
        })
        return
      }
      log.warn?.(`请求处理失败：${errorText(error)}`)
      sendJson(res, 500, { ok: false, error: { code: 'INTERNAL', message: '服务器内部错误' } })
    }
  }
}
