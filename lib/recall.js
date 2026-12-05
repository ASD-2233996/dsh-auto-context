/**
 * context-manager — 模型工具 `context_recall`。
 *
 * 用户把卡片从云端上下文中精简后，历史里只留下
 * `<context-pruned card="u-123" title="…" tokens="…"/>` 占位。模型若判断当前
 * 任务确实需要那段信息，可以调用本工具从**原始会话日志**取回完整原文——
 * 数据从未删除，只是默认不发送。
 *
 * 工具实现复用 actions.recall()：原始会话日志是唯一数据源（单一实现）。
 * @module context-manager/recall
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { RECALL_TOOL_NAME } from './util.js'

/** 工具描述（模型可见，务必说明“按需取回、不要滥用”）。 */
const DESCRIPTION = [
  '取回被用户从云端上下文中精简掉的历史原文。',
  '当会话历史里出现 `<context-pruned card="…"/>` 占位标签时（card 是「阶段卡」id，如 g-u-12），说明该段历史被用户精简以降低上下文压力；',
  '如果当前任务确实需要其中的信息（例如要复述、修改或核对被精简的代码、命令、工具输出或结论），',
  '调用本工具并传入对应 cardIds，即可从原始会话日志中取回该阶段卡的完整原文（按段/角色标注）。',
  '不传 cardIds 时列出当前所有已精简卡片（id、标题、大小）；也可以传 query 按关键词搜索已精简/保留的卡片。',
  '注意：取回的内容会重新占用上下文窗口，只在确有必要时调用，不要为了“补全上下文”而预先取回。',
].join('')

/**
 * 构造 context_recall 工具定义。
 * @param {object} actions - lib/actions.js 的业务 API。
 * @returns {object} 可传给 ctx.tools.register 的工具定义。
 */
export function createRecallTool(actions) {
  return defineTool({
    name: RECALL_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      query: {
        type: 'string',
        description: '按关键词搜索上下文卡片（标题/简介/内容/id 匹配），不需要知道 card id；与 cardIds 二选一。',
      },
      cardIds: {
        type: 'array',
        items: { type: 'string' },
        description: '要取回的阶段卡 id（来自历史中的 <context-pruned card="…"/> 占位，如 g-u-12）。留空则列出所有已精简卡片。',
      },
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value) }]
      },
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (session === undefined || session === null) {
        throw new Error('context_recall 只能在一个会话内调用')
      }
      const cardIds = Array.isArray(args.cardIds) ? args.cardIds : undefined
      const query = typeof args.query === 'string' ? args.query : undefined
      return actions.recall(session.id, cardIds, query === undefined ? undefined : { query })
    },
  })
}
