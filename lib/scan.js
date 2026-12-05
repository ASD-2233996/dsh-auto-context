/**
 * context-manager — 一次性 AI 分析模块。
 *
 * 职责只有一件事：对「即将发给云端的对话历史」切出来的卡片做一次批量分类，
 * 给每张卡片生成 分类（category）/ 短标题（title）/ 简介（summary），
 * 供后台自动精简按重要度丢弃过时卡片（本插件没有用户界面）。
 *
 * 设计要点：
 *
 * 1. **纯函数优先**：哈希、归一化、分批、prompt、解析、兜底全部是不碰 IO 的
 *    纯函数；唯一的副作用是主入口 `scanCards` 通过参数注入的 `llm.stream`
 *    发请求。模块绝不访问 Cordis 的 `ctx`，因此可以在 `node --test` 里用假
 *    llm 完整覆盖，宿主 lib/impl.js 只负责把真实的 `ctx.llm` 传进来。
 *
 * 2. **绝不拖垮宿主**：单批超时/模型报错/输出坏 JSON 只记 `lastError` 并让
 *    该批卡片走确定性兜底（`fallbackAnalysis`），整次扫描永远 resolve；
 *    唯一的例外是调用方主动 abort——那种情况按约定抛出取消错误，让上层能
 *    区分「用户取消」与「分析失败」。
 *
 * 3. **省钱**：`cardHash` 是内容指纹，调用方持久化的 cache 命中（hash 相同）
 *    就直接复用，不再花钱请求；一次扫描最多处理 `maxCardsPerPass` 张卡片。
 *
 * 4. **防御式解析**：模型输出经常带 ```json 围栏、前后解释文字、对象包装、
 *    字段名大小写差异，甚至有超长/空字段；解析器逐层降级，永远返回结构化
 *    结果而不是抛错。
 *
 * 独立测试：`node --test tests/scan.test.mjs`。
 * @module context-manager/scan
 */

import { createHash } from 'node:crypto'

/**
 * 分类词表：`id` 是稳定机器码（写进缓存与解析结果），`label` 是中文展示名
 * （prompt 里给模型看，日志/工具输出里给 AI 与人类读）。`noise` 明确表示
 * 「闲聊/废话」，是自动精简优先丢弃的一类。
 */
export const CATEGORIES = [
  { id: 'goal', label: '需求与目标' },
  { id: 'decision', label: '决策与约束' },
  { id: 'code', label: '代码修改' },
  { id: 'tooling', label: '工具过程' },
  { id: 'research', label: '探索与调研' },
  { id: 'error', label: '错误与修复' },
  { id: 'verify', label: '验证与测试' },
  { id: 'noise', label: '闲聊与废话' },
  { id: 'other', label: '其他' },
]

/** 出现的顺序也是 prompt 里给模型列举的顺序，保持稳定。 */
const CATEGORY_IDS = CATEGORIES.map(category => category.id)

/** 合法分类 id 集合（解析时 O(1) 校验）。 */
const CATEGORY_ID_SET = new Set(CATEGORY_IDS)

/** id → 中文展示名。 */
const CATEGORY_LABEL_BY_ID = new Map(CATEGORIES.map(category => [category.id, category.label]))

/** 中文展示名 → id（模型偶尔会输出中文分类名，尽量接住）。 */
const CATEGORY_ID_BY_LABEL = new Map(CATEGORIES.map(category => [category.label, category.id]))

/** 兜底分类的常见英文同义写法（模型不按词表输出时的降级映射）。 */
const CATEGORY_ALIASES = new Map([
  ['codechange', 'code'],
  ['codechanges', 'code'],
  ['coding', 'code'],
  ['refactor', 'code'],
  ['tool', 'tooling'],
  ['tools', 'tooling'],
  ['tooluse', 'tooling'],
  ['toolcall', 'tooling'],
  ['bug', 'error'],
  ['bugs', 'error'],
  ['bugfix', 'error'],
  ['fix', 'error'],
  ['errorfix', 'error'],
  ['test', 'verify'],
  ['tests', 'verify'],
  ['testing', 'verify'],
  ['verification', 'verify'],
  ['explore', 'research'],
  ['exploration', 'research'],
  ['requirement', 'goal'],
  ['requirements', 'goal'],
  ['objective', 'goal'],
  ['chat', 'noise'],
  ['chitchat', 'noise'],
])

/**
 * 默认扫描配置。宿主可以只覆盖其中几项；`scanCards` 内部会把缺省项补齐，
 * 并对非法值（负数/NaN/字符串等）退回默认值。
 */
export const DEFAULT_SCAN_CONFIG = {
  batchSize: 20, // 每批卡片数
  maxTokens: 1600, // 单批模型输出上限
  previewChars: 700, // 每张卡片送进 prompt 的预览字符数上限
  temperature: 0.2,
  timeoutMs: 90_000, // 单批超时
  maxConcurrentBatches: 1, // 默认串行：同一 session 的网关通常只允许单并发流
  maxCardsPerPass: 400, // 单次扫描最多处理的卡片数（防止超大会话一次烧太多）
  retries: 2, // 每批失败后的重试次数（不含首次尝试）
  retryDelayMs: 1500, // 重试退避基数：第 n 次重试前等待 retryDelayMs * 2^(n-1)
}

/**
 * importance 词表：这张卡片值不值得长期保留。
 * - `important`：项目结构 / 关键约束 / 关键决策 / 用户需求 / 交付结论，必须长期保留；
 * - `keep`：一般实现过程 / 工具输出 / 探索记录，可以保留；
 * - `noisy`：**仅限**时间戳、系统提醒、重复确认、纯闲聊等无用的元信息。
 *
 * 产品硬规则：用户提出的请求 / 需求 / 反馈，以及最新一轮的卡片，绝不能标 `noisy`
 *（宁可标 `keep`）；绝不能把「用户当前想做什么」当成可以被丢弃的噪音。
 */
export const IMPORTANCES = [
  { id: 'important', label: '必须保留' },
  { id: 'keep', label: '一般过程' },
  { id: 'noisy', label: '建议丢弃' },
]

/** 合法 importance id 集合。 */
const IMPORTANCE_ID_SET = new Set(IMPORTANCES.map(importance => importance.id))

/** 中文展示名 → id（模型偶尔直接用中文说明，尽量接住）。 */
const IMPORTANCE_ID_BY_LABEL = new Map(IMPORTANCES.map(importance => [importance.label, importance.id]))

/**
 * importanceKind 词表：重要度的「种类」，让用户一眼看出这张卡为什么重要/为什么可精简。
 * 顺序与宿主 lib/actions.js 的 IMPORTANCE_KINDS、client 的 i18n 词表保持一致；
 * 前 5 类是「重要种类」，按硬规则必须 important。
 */
export const IMPORTANCE_KINDS = [
  { id: 'directive', label: '整体指示' },
  { id: 'constraint', label: '关键约束' },
  { id: 'architecture', label: '项目结构' },
  { id: 'decision', label: '关键决策' },
  { id: 'deliverable', label: '交付结论' },
  { id: 'feedback', label: '用户需求/反馈' },
  { id: 'process', label: '实现过程' },
  { id: 'tool', label: '工具输出' },
  { id: 'noise', label: '无用信息' },
]

/** 合法 importanceKind id 集合。 */
const IMPORTANCE_KIND_SET = new Set(IMPORTANCE_KINDS.map(kind => kind.id))

/** 必须 important 的种类（directive/constraint/architecture/decision/deliverable）。 */
const IMPORTANT_KINDS = new Set(['directive', 'constraint', 'architecture', 'decision', 'deliverable'])

/** 中文展示名 → id（模型偶尔直接输出中文标签，尽量接住）。 */
const IMPORTANCE_KIND_ID_BY_LABEL = new Map(IMPORTANCE_KINDS.map(kind => [kind.label, kind.id]))
IMPORTANCE_KIND_ID_BY_LABEL.set('用户需求', 'feedback')
IMPORTANCE_KIND_ID_BY_LABEL.set('用户反馈', 'feedback')
IMPORTANCE_KIND_ID_BY_LABEL.set('噪音', 'noise')

/** importanceReason 的字符上限（模型输出与兜底都按这个收紧）。 */
const IMPORTANCE_REASON_MAX_CHARS = 24

/** 缺省/兜底 reason：AI 只给了 kind、没给理由时用它补齐（≤24 字）。 */
const KIND_REASON = {
  directive: '用户对整个项目的初始指示',
  constraint: '关键约束/规则',
  architecture: '项目结构/架构信息',
  decision: '关键决策/方案取舍',
  deliverable: '交付结论/验收结果',
  feedback: '用户需求或反馈',
  process: '实现过程，可精简',
  tool: '工具输出，可精简',
  noise: '时间戳/系统提醒，无业务信息',
}

/** 兜底 importance 的常见同义写法（模型不按词表输出时的降级映射）。 */
const IMPORTANCE_ALIASES = new Map([
  ['high', 'important'],
  ['must', 'important'],
  ['critical', 'important'],
  ['required', 'important'],
  ['essential', 'important'],
  ['normal', 'keep'],
  ['medium', 'keep'],
  ['default', 'keep'],
  ['low', 'noisy'],
  ['noise', 'noisy'],
  ['discard', 'noisy'],
  ['drop', 'noisy'],
  ['skip', 'noisy'],
  ['trivial', 'noisy'],
])


/** 模型输出里 title 的字符上限（按 code point）。 */
const TITLE_MAX_CHARS = 14

/** 模型输出里 summary 的字符上限（按 code point）。 */
const SUMMARY_MAX_CHARS = 48

/** `cardHash` 返回的 16 进制前缀长度（64 bit，缓存指纹足够）。 */
const HASH_HEX_CHARS = 16

/**
 * Prompt / 分析语义的版本常量。
 *
 * 只要它变化，`cardHash` 前缀随之变化，旧 analysis 缓存一次性失效并重新分析；
 * 之后同一版本内保持稳定命中。**不要把 prompt 文案本身塞进哈希**——文案微调不应
 * 导致全量重新分析，只有语义变了（v12 新增 importanceKind/importanceReason）才升版本。
 */
export const PROMPT_VERSION = 'v4.1'

/** 哈希命名空间：包含 PROMPT_VERSION，版本升级即令旧缓存自然失效（v4 → v4.1）。 */
const HASH_NAMESPACE = `context-manager/scan/${PROMPT_VERSION}`

/** 预览被截断时的显式标记（prompt 里让模型知道内容不完整）。 */
const TRUNCATED_MARK = '…（已截断）'

/** 归一化后工具名列表最多保留几个（prompt 展示用）。 */
const TOOL_NAME_LIMIT = 10

/** 计算哈希时工具名列表的上限（比展示更宽松，覆盖绝大多数真实卡片）。 */
const HASH_TOOL_NAME_LIMIT = 64

/** 单个工具名的字符上限（防御异常长的模型/工具名）。 */
const TOOL_NAME_MAX_CHARS = 48

/** 卡片自带 title 的存储上限（只是防止畸形数据撑爆内存/哈希）。 */
const TITLE_STORE_MAX_CHARS = 200

/** 计算哈希时预览文本的硬上限（正常卡片远小于此值）。 */
const HASH_PREVIEW_MAX_CHARS = 1_000_000

/** kind 的展示名（prompt 里给模型看的人类可读说明）。 */
const KIND_LABELS = {
  user: '用户消息',
  assistant: '助手回复',
  group: '阶段分组',
  context: '上下文/工具结果',
  developer: '开发者/系统指令',
  system: '系统提示',
  tool: '工具调用或结果',
  'tool-call': '工具调用',
  'tool-result': '工具结果',
  unknown: '未知类型',
}

/** 摘要兜底句的引导语：不同分类给用户不同的「要不要保留」提示。 */
const SUMMARY_LEAD_BY_CATEGORY = {
  goal: '用户提出的需求/目标',
  decision: '包含决策或约束',
  code: '涉及代码修改',
  tooling: '工具调用或执行过程',
  research: '探索或调研内容',
  error: '包含错误与修复信息',
  verify: '包含验证或测试信息',
  noise: '闲聊内容，可优先考虑丢弃',
  other: '上下文片段',
}

/** 兜底分类：错误/修复类关键词（错误优先于其它分类）。 */
const ERROR_PATTERN = /(?:error|errors|exception|traceback|failed|failure|stderr|报错|错误|失败|异常|崩溃|故障|修复)/iu

/** 兜底分类：验证/测试类关键词。 */
const VERIFY_PATTERN = /(?:test|tests|testing|verify|verified|assert|expect|通过|测试|验证|校验|回归|单测|断言)/iu

/** 兜底分类：代码修改类关键词。 */
const CODE_PATTERN = /(?:```|@@|\bdiff\b|\bpatch\b|apply_patch|write_file|edit_file|replace|修改|实现|重构|函数|接口|代码)/iu

/** 兜底分类：探索/调研类关键词。 */
const RESEARCH_PATTERN = /(?:搜索|检索|调研|查阅|阅读|查找|了解|grep|search|read_file|web_search|web_fetch|research|explore|文档)/iu

/** 兜底分类：决策/约束类关键词。 */
const DECISION_PATTERN = /(?:决定|决策|方案|约束|约定|必须|禁止|原则|取舍|权衡|选择|要求)/u

/** 纯确认/寒暄词：折叠分隔符后整段只由这些词组成时，才算「纯确认噪音」。 */
const CONFIRMATION_WORD_PATTERN = /^(?:okay|ok|好的|好|收到|了解|明白|谢谢|感谢|可以|行|嗯|哦|是的|对|没问题|辛苦|👍|👌)+$/iu

/** 纯确认判定上限：折叠后 ≤20 个字符（更长的寒暄串不当作纯确认，避免误伤）。 */
const CONFIRMATION_MAX_CHARS = 20

/** 请求/问题语义阻断词：出现即不得判纯确认（继续/请/帮/改/做/为什么…）。 */
const CONFIRMATION_REQUEST_BLOCKER_PATTERN = /(?:继续|请|帮|改|做|为什么|怎么|如何|需要|不要|别|停止|开始|实现|修复|添加|删除|调整|补充|看看)/u

/** 纯确认折叠用分隔符：空白 / 中英文标点 / 连接符。 */
const CONFIRMATION_SEPARATOR_PATTERN = /[\s,，.。!！?？;；:：、~～…·\-—"'“”‘’()（）\[\]【】《》<>]+/gu

/**
 * 判断一段文本是否为「纯确认/寒暄」：折叠空白、去掉标点/emoji 变体后，
 * 长度 ≤20 且整体由确认词（好/好的/收到/了解/明白/谢谢/感谢/OK/okay/可以/行/嗯/👍/👌…）
 * 组成；只要含继续/请/帮/改/做/为什么等请求语义，就一律不算（不得判 noise）。
 * @param {unknown} text - 预览/标题文本。
 * @returns {boolean} 是否纯确认。
 */
function isPureConfirmationText(text) {
  if (typeof text !== 'string') return false
  const trimmed = cleanInline(text)
  if (trimmed === '') return false
  if (CONFIRMATION_REQUEST_BLOCKER_PATTERN.test(trimmed)) return false
  const compact = trimmed.replace(CONFIRMATION_SEPARATOR_PATTERN, '').replace(/\uFE0F/gu, '')
  if (compact === '') return false
  if (Array.from(compact).length > CONFIRMATION_MAX_CHARS) return false
  return CONFIRMATION_WORD_PATTERN.test(compact)
}

/** 兜底 importance：系统噪音/时间戳特征（体量小且命中这些词时建议丢弃）。 */
const NOISY_SIGNAL_PATTERN = /(?:Time sampled|system-reminder|系统提醒|时间戳|自动提醒|定时提醒|重复确认|已自动忽略|rewrite the todo)/iu

/** 兜底 importance：用户请求/反馈语义（命中时绝不允许回落到 noisy，宁可 keep）。 */
const USER_REQUEST_PATTERN = /(?:需求|要求|请求|请|帮我|帮忙|麻烦|现在|目前|我们|反馈|希望|需要|修复|改成|调整|补充|please|feedback|request)/iu

/** 兜底 importance：项目结构/关键约束/关键决策/交付结论类关键词（命中可判 important）。 */
const IMPORTANT_HINT_PATTERN = /(?:需求|要求|约束|结构|决策|方案|目标|必须|禁止|约定|规范|架构|交付|结论|关键|项目结构|项目约束|不能|不要|务必)/u

/** 兜底 importanceKind：关键约束 / 规则 / 技术原则 / 禁止事项。 */
const CONSTRAINT_KIND_PATTERN = /(?:约束|规则|必须|禁止|原则|规范|约定|技术原则|不能|不要|务必)/u

/** 兜底 importanceKind：项目结构 / 架构 / 关键组成 / 目录模块。 */
const ARCHITECTURE_KIND_PATTERN = /(?:结构|架构|目录|模块|组成|组件|分层|代码组织|项目结构)/u

/** 兜底 importanceKind：关键决策 / 方案取舍。 */
const DECISION_KIND_PATTERN = /(?:决策|决定|方案|取舍|权衡|选择|采用)/u

/** 兜底 importanceKind：交付结论 / 验收结果 / 最终答复。 */
const DELIVERABLE_KIND_PATTERN = /(?:交付|完成|验收|结论|最终答复|最终版本|定稿)/u

/** 兜底 importanceKind：用户对整个项目的整体指示 / 目标（需配合用户请求上下文，避免误判）。 */
const DIRECTIVE_KIND_PATTERN = /(?:整体指示|整体目标|整体要求|整体任务|整体约束|整个项目|项目整体|项目目标|项目要求|核心目标|主要目标|目标)/u

/** 兜底 importanceKind：工具输出 / 读取结果 / 命令过程。 */
const TOOL_KIND_PATTERN = /(?:shell|bash|terminal|终端|命令行|命令输出|文件内容|读取结果|工具输出|工具返回|stdout|stderr|read_file|write_file|list_dir|grep|find)/iu

/**
 * v13 后处理：交付/验证结论的强特征（在 title + summary 里命中即视为交付结论）。
 *
 * 真实误判样本（task-24验证全绿报告 / v8自动分析与详情增强 / v11规则型重要度交付 /
 * v12交付总结）说明：交付/验收总结的措辞经常“看起来像过程”，但这必须是
 * deliverable/important，否则用户最需要的结论会被当成可精简过程。
 */
const DELIVERABLE_STRONG_PATTERN = /(?:全绿|验收|交付|已安装|安装生效|已生效|通过全部|全部通过|测试通过|完成汇报|交付总结|验收报告|结论[：:]|已上线|已发布)/u

/**
 * v13 后处理：过程强特征。出现这些词说明卡片主要是等待/调度/读取/修改/检索/探索，
 * 不得被误升为 deliverable（防止「等待交付」「调度任务」这类卡被抬成交付结论）。
 */
const PROCESS_STRONG_PATTERN = /(?:等待|调度|读取|修改|检索|探索|派发|轮询|排队|重试)/u

/** v13 理由具体化：各 kind 的理由前缀（生成「交付结论：{title}」这类具体理由）。 */
const REASON_PREFIX_BY_KIND = {
  directive: '用户整体指示',
  constraint: '关键约束',
  architecture: '项目结构',
  decision: '关键决策',
  deliverable: '交付结论',
  feedback: '用户需求/反馈',
  process: '实现过程',
  tool: '工具输出',
  noise: '无用元信息',
}

/**
 * 通用/模板化理由黑名单：这些没有引用任何任务或对象，prompt v4.1 明确禁止，
 * 后处理会替换成「{种类前缀}：{title}」形式的具体理由。
 */
const GENERIC_REASONS = new Set([
  '实现过程，可精简', '工具输出，可精简', '实现过程', '工具过程', '工具输出',
  '上下文片段', '用户需求或反馈', '用户需求', '关键约束', '项目结构', '关键决策',
  '交付结论', '时间戳/系统提醒，无业务信息', '时间戳/系统提醒，可丢弃',
  '噪音', '无用信息', '一般过程', '其他', '可精简',
])

/** 常见 JSON 包装键（值应是结果数组）。 */
const RESULT_ARRAY_KEYS = ['results', 'cards', 'items', 'analyses', 'analysis', 'data', 'list', 'output', 'entries']

/** 解析结果条目时的字段别名（大小写/下划线/连字符由 normalizeFieldKey 抹平）。 */
const ID_KEYS = ['id', 'cardid', 'card', 'key', 'identity']
const CATEGORY_KEYS = ['category', 'cat', '分类']
const TITLE_KEYS = ['title', 'shorttitle', 'name', 'heading', '标题']
const SUMMARY_KEYS = ['summary', 'desc', 'description', 'brief', 'intro', '简介', '摘要']
const IMPORTANCE_KEYS = ['importance', 'importancelevel', 'importantlevel', '重要度', '重要性']
const IMPORTANCE_KIND_KEYS = ['importancekind', 'importancetype', 'kind', '种类', '类型']
const IMPORTANCE_REASON_KEYS = ['importancereason', 'reason', '理由', '原因']

/* -------------------------------------------------------------------------- */
/* 通用小工具                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * 是不是「普通对象」（排除 null / 数组；函数按对象处理）。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 判断结果。
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 把任意异常转成一行可读文本（绝不抛出）。
 * @param {unknown} error - 任意异常。
 * @returns {string} 文本。
 */
function toErrorMessage(error) {
  if (error instanceof Error) return error.message === '' ? error.name : error.message
  try {
    return String(error)
  } catch {
    return '未知错误'
  }
}

/**
 * 把文本压成一行：换行/制表符/连续空白都折叠为单个空格（用于 title/summary）。
 * @param {unknown} value - 任意值。
 * @returns {string} 规范化后的一行文本。
 */
function cleanInline(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/gu, ' ').trim()
}

/**
 * 找到「按 code point 截断到 maxChars」时的字符下标（不拆分代理对）。
 * @param {string} text - 文本。
 * @param {number} maxChars - 最大 code point 数。
 * @returns {number} 可安全 slice 的 UTF-16 下标。
 */
function codePointCutIndex(text, maxChars) {
  if (maxChars <= 0) return 0
  let count = 0
  let index = 0
  while (index < text.length && count < maxChars) {
    const code = text.codePointAt(index)
    index += code !== undefined && code > 0xffff ? 2 : 1
    count += 1
  }
  return index
}

/**
 * 按 code point 截断（不加省略号）。用于模型输出字段的硬上限。
 * @param {string} text - 文本。
 * @param {number} maxChars - 最大 code point 数。
 * @returns {string} 截断结果。
 */
function truncateCodePoints(text, maxChars) {
  if (typeof text !== 'string' || text === '') return ''
  if (maxChars <= 0) return ''
  const cut = codePointCutIndex(text, maxChars)
  return cut >= text.length ? text : text.slice(0, cut)
}

/**
 * 截断卡片预览，超长时追加「…（已截断）」标记（让模型知道自己看到的不是全文）。
 * @param {string} text - 预览文本。
 * @param {number} maxChars - 预览字符上限。
 * @returns {string} 截断结果。
 */
function truncatePreview(text, maxChars) {
  if (typeof text !== 'string' || text === '') return ''
  if (maxChars <= 0) return TRUNCATED_MARK
  const cut = codePointCutIndex(text, maxChars)
  return cut >= text.length ? text : `${text.slice(0, cut)}${TRUNCATED_MARK}`
}

/**
 * 依次取第一个非空字符串（数字会安全转成字符串）。
 * @param {...unknown} values - 候选值。
 * @returns {string} 结果（没有则空串）。
 */
function pickString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

/**
 * 读取一个非负整数（支持数字与数字字符串），非法返回 null。
 * @param {unknown} value - 原始值。
 * @returns {number | null} 整数或 null。
 */
function readNonNegativeInt(value) {
  let number = NaN
  if (typeof value === 'number') number = value
  else if (typeof value === 'string' && value.trim() !== '') number = Number(value)
  if (!Number.isFinite(number) || number < 0) return null
  return Math.round(number)
}

/**
 * config 里读正整数：非法/缺失时回退默认值。
 * @param {unknown} value - 原始值。
 * @param {number} fallback - 默认值。
 * @returns {number} 合法正整数。
 */
function readPositiveInt(value, fallback) {
  const number = typeof value === 'number' ? value : NaN
  return Number.isFinite(number) && number >= 1 ? Math.floor(number) : fallback
}

/**
 * config 里读非负整数（0 合法，用于 retries / retryDelayMs）；非法/缺失回退默认值。
 * @param {unknown} value - 原始值。
 * @param {number} fallback - 默认值。
 * @returns {number} 合法非负整数。
 */
function readNonNegativeConfigInt(value, fallback) {
  const number = typeof value === 'number' ? value : NaN
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback
}

/**
 * config 里读闭区间数字：非法/缺失时回退默认值。
 * @param {unknown} value - 原始值。
 * @param {number} fallback - 默认值。
 * @param {number} min - 下界。
 * @param {number} max - 上界。
 * @returns {number} 合法数字。
 */
function readBoundedNumber(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : NaN
  return Number.isFinite(number) && number >= min && number <= max ? number : fallback
}

/**
 * 合并用户配置与默认配置，逐项校验非法值。
 * @param {unknown} config - 调用方传入的部分配置。
 * @returns {typeof DEFAULT_SCAN_CONFIG} 完整且合法的配置。
 */
function resolveScanConfig(config) {
  const source = isRecord(config) ? config : {}
  return {
    batchSize: readPositiveInt(source.batchSize, DEFAULT_SCAN_CONFIG.batchSize),
    maxTokens: readPositiveInt(source.maxTokens, DEFAULT_SCAN_CONFIG.maxTokens),
    previewChars: readPositiveInt(source.previewChars, DEFAULT_SCAN_CONFIG.previewChars),
    temperature: readBoundedNumber(source.temperature, DEFAULT_SCAN_CONFIG.temperature, 0, 2),
    timeoutMs: readPositiveInt(source.timeoutMs, DEFAULT_SCAN_CONFIG.timeoutMs),
    maxConcurrentBatches: readPositiveInt(source.maxConcurrentBatches, DEFAULT_SCAN_CONFIG.maxConcurrentBatches),
    maxCardsPerPass: readPositiveInt(source.maxCardsPerPass, DEFAULT_SCAN_CONFIG.maxCardsPerPass),
    retries: readNonNegativeConfigInt(source.retries, DEFAULT_SCAN_CONFIG.retries),
    retryDelayMs: readNonNegativeConfigInt(source.retryDelayMs, DEFAULT_SCAN_CONFIG.retryDelayMs),
    // 分类是短 JSON 输出：宿主会显式关掉 reasoning（默认空 = 不设置，跟随路由默认）。
    reasoningEffort: typeof source.reasoningEffort === 'string' && source.reasoningEffort.trim() !== ''
      ? source.reasoningEffort.trim()
      : '',
  }
}

/* -------------------------------------------------------------------------- */
/* 卡片归一化                                                                  */
/* -------------------------------------------------------------------------- */

/** kind → role 的推导（宿主没给 role 时用）。 */
function roleForKind(kind) {
  if (typeof kind !== 'string' || kind === '') return ''
  if (kind === 'user' || kind === 'human') return 'user'
  if (kind === 'assistant' || kind === 'ai' || kind === 'model') return 'assistant'
  if (kind === 'developer' || kind === 'system') return 'developer'
  if (kind === 'context' || kind === 'tool-result' || kind === 'tool-result-block') return 'context'
  if (kind.startsWith('tool')) return 'tool'
  return ''
}

/** role → kind 的推导（宿主没给 kind 时用）。 */
function kindForRole(role) {
  if (typeof role !== 'string' || role === '') return 'unknown'
  if (role === 'user' || role === 'human') return 'user'
  if (role === 'assistant' || role === 'ai' || role === 'model') return 'assistant'
  if (role === 'tool') return 'tool'
  if (role === 'system') return 'system'
  if (role === 'developer') return 'developer'
  if (role === 'context') return 'context'
  return 'unknown'
}

/**
 * 读取卡片 id（字符串化；缺失返回空串，由调用方跳过）。
 * @param {Record<string, unknown>} card - 卡片。
 * @returns {string} id。
 */
function readCardId(card) {
  const value = card.id ?? card.cardId ?? card.card_id ?? card.key
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.round(value))
  return ''
}

/**
 * 读取卡片 kind（小写；缺失时尝试从 role 推导）。
 * @param {Record<string, unknown>} card - 卡片。
 * @returns {string} kind。
 */
function readCardKind(card) {
  const raw = cleanInline(pickString(card.kind, card.type, card.blockType, card.cardType, card.segmentKind)).toLowerCase()
  if (raw !== '') return raw
  const role = cleanInline(pickString(card.role, card.messageRole)).toLowerCase()
  return role !== '' ? kindForRole(role) : 'unknown'
}

/**
 * 读取卡片 role（小写；缺失时尝试从 kind 推导）。
 * @param {Record<string, unknown>} card - 卡片。
 * @param {string} kind - 已解析的 kind。
 * @returns {string} role（可能为空串）。
 */
function readCardRole(card, kind) {
  const raw = cleanInline(pickString(card.role, card.messageRole)).toLowerCase()
  return raw !== '' ? raw : roleForKind(kind)
}

/**
 * 读取工具名列表：容忍「字符串 / 字符串数组 / {name} 对象数组 / 工具 schema 数组」。
 * @param {Record<string, unknown>} card - 卡片。
 * @param {number} limit - 最多保留几个。
 * @returns {string[]} 去重后的工具名。
 */
function readToolNames(card, limit) {
  const names = []
  /**
   * 收集一个候选值里的工具名（深度可控：数组/对象最多展开一层）。
   * @param {unknown} value - 候选值。
   */
  const collect = value => {
    if (typeof value === 'string') {
      for (const part of value.split(/[,，、;；|]+/u)) append(part)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) collect(item)
      return
    }
    if (isRecord(value)) {
      append(pickString(value.name, value.toolName, value.tool_name))
    }
  }
  /**
   * 追加一个工具名（去重 + 截断）。
   * @param {string} raw - 原始工具名。
   */
  const append = raw => {
    const name = truncateCodePoints(cleanInline(raw), TOOL_NAME_MAX_CHARS)
    if (name === '' || names.includes(name)) return
    names.push(name)
  }
  collect(card.toolNames ?? card.tool_names ?? card.toolnames)
  collect(card.tools)
  collect(card.toolCalls ?? card.tool_calls)
  collect(card.toolName ?? card.tool_name)
  return names.slice(0, limit)
}

/**
 * 把卡片的 `content`（可能是块数组）压平成文本。
 * @param {unknown} value - 内容候选值。
 * @returns {string} 文本。
 */
function flattenContent(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    const parts = []
    for (const item of value) {
      if (typeof item === 'string') {
        if (item !== '') parts.push(item)
        continue
      }
      if (isRecord(item) && typeof item.text === 'string' && item.text !== '') parts.push(item.text)
    }
    return parts.join('\n')
  }
  if (isRecord(value) && typeof value.text === 'string') return value.text
  return ''
}

/**
 * 读取卡片的原始预览文本（未截断、未清洗，保留换行）。
 * @param {Record<string, unknown>} card - 卡片。
 * @returns {string} 预览文本。
 */
function readPreviewText(card) {
  for (const candidate of [card.preview, card.text, card.body, card.snippet, card.excerpt, card.content]) {
    const text = flattenContent(candidate)
    if (text.trim() !== '') return text
  }
  return ''
}

/**
 * 把一张卡片归一化成送进 prompt 的最小信息集（不含原始全文，避免 prompt 失控）。
 *
 * 归一化是「防御式」的：卡片字段缺失、类型不对、预览超长都不会抛错，只会退化成
 * 合理的空值/截断值。宿主只需保证一张卡片至少带 `id` 与一段可读文本，其余字段
 * （kind / role / turn / tokens / unitCount / title / toolNames）有就用、没有就省略。
 *
 * v2 卡片是「按轮次的语义阶段分组」：`kind: 'group'`、`role: 'mixed'`，
 * `unitCount` 表示这个分组包含多少个原始步骤。
 *
 * @param {unknown} card - 卡片对象（见模块文档；字段缺失可容忍）。
 * @param {unknown} [config] - 部分扫描配置（目前只用到 previewChars）。
 * @returns {{ id: string, kind: string, role: string, turn: number | null, tokens: number | null, unitCount: number | null, title: string, toolNames: string[], preview: string }}
 */
export function normalizeCardForScan(card, config = DEFAULT_SCAN_CONFIG) {
  const raw = isRecord(card) ? card : {}
  const settings = resolveScanConfig(config)
  const kind = readCardKind(raw)
  return {
    id: readCardId(raw),
    kind,
    role: readCardRole(raw, kind),
    turn: readNonNegativeInt(raw.turn ?? raw.turnIndex),
    tokens: readNonNegativeInt(raw.tokens ?? raw.tokenCount ?? raw.tokenEstimate),
    unitCount: readNonNegativeInt(raw.unitCount ?? raw.unit_count),
    title: truncateCodePoints(cleanInline(pickString(raw.title, raw.name)), TITLE_STORE_MAX_CHARS),
    toolNames: readToolNames(raw, TOOL_NAME_LIMIT),
    preview: truncatePreview(readPreviewText(raw), settings.previewChars),
    // 规则提示（由宿主/actions 传入）：包含最早用户请求 / 包含用户请求。
    firstUserRequest: raw.firstUserRequest === true,
    hasUserRequest: raw.hasUserRequest === true,
  }
}

/* -------------------------------------------------------------------------- */
/* 缓存指纹                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 计算一张卡片的内容指纹：内容没变就稳定命中缓存，不再重复花钱分析。
 *
 * 指纹只由「会影响分析结果」的字段组成（kind / role / turn / tokens / unitCount /
 * title / 工具名 / 预览全文），刻意不含 id 与时间戳：同一段内容即使换了个 id 也
 * 不影响分析结论。每个字段都带长度前缀，避免简单拼接产生的歧义冲突。
 *
 * @param {unknown} card - 卡片对象。
 * @returns {string} 16 位 16 进制 sha1 前缀。
 */
export function cardHash(card) {
  const raw = isRecord(card) ? card : {}
  const kind = readCardKind(raw)
  const role = readCardRole(raw, kind)
  const preview = readPreviewText(raw)
  const hash = createHash('sha1')
  const parts = [
    HASH_NAMESPACE,
    kind,
    role,
    readNonNegativeInt(raw.turn ?? raw.turnIndex) === null ? '' : String(readNonNegativeInt(raw.turn ?? raw.turnIndex)),
    readNonNegativeInt(raw.tokens ?? raw.tokenCount ?? raw.tokenEstimate) === null
      ? ''
      : String(readNonNegativeInt(raw.tokens ?? raw.tokenCount ?? raw.tokenEstimate)),
    readNonNegativeInt(raw.unitCount ?? raw.unit_count) === null
      ? ''
      : String(readNonNegativeInt(raw.unitCount ?? raw.unit_count)),
    truncateCodePoints(cleanInline(pickString(raw.title, raw.name)), TITLE_STORE_MAX_CHARS),
    readToolNames(raw, HASH_TOOL_NAME_LIMIT).join('\u0001'),
    // 规则提示会影响重要度判断，必须参与缓存指纹（旧缓存一次失效后保持稳定）。
    raw.firstUserRequest === true ? 'first-user-request' : '',
    raw.hasUserRequest === true ? 'has-user-request' : '',
    preview.length > HASH_PREVIEW_MAX_CHARS ? preview.slice(0, HASH_PREVIEW_MAX_CHARS) : preview,
  ]
  for (const part of parts) {
    const text = typeof part === 'string' ? part : String(part)
    hash.update(String(text.length))
    hash.update(':')
    hash.update(text)
    hash.update('\u0000')
  }
  return hash.digest('hex').slice(0, HASH_HEX_CHARS)
}

/* -------------------------------------------------------------------------- */
/* 分批                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * 把卡片数组切成批：保持原顺序、每批不超过 batchSize、最多处理 maxCardsPerPass 张。
 * 返回的是新数组（入参不被修改），批内仍引用原卡片对象。
 *
 * @param {unknown} cards - 卡片数组。
 * @param {unknown} [config] - 部分扫描配置（batchSize / maxCardsPerPass）。
 * @returns {unknown[][]} 批次数组。
 */
export function buildScanBatches(cards, config = DEFAULT_SCAN_CONFIG) {
  const settings = resolveScanConfig(config)
  const list = Array.isArray(cards) ? cards.filter(card => isRecord(card)) : []
  const limited = list.slice(0, settings.maxCardsPerPass)
  const batches = []
  for (let index = 0; index < limited.length; index += settings.batchSize) {
    batches.push(limited.slice(index, index + settings.batchSize))
  }
  return batches
}

/* -------------------------------------------------------------------------- */
/* Prompt                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * 取 kind 的中文说明（未知 kind 用原文兜底）。
 * @param {string} kind - 归一化后的 kind。
 * @returns {string} 中文说明。
 */
function kindLabelOf(kind) {
  if (kind === '') return KIND_LABELS.unknown
  return KIND_LABELS[kind] ?? kind
}

/**
 * 构造单批分析 prompt（一个中文 user 文本，要求模型只输出 JSON 数组）。
 *
 * v2 的卡片语义是「按轮次分组的语义阶段」：每张卡是一轮对话中的一个阶段分组，
 * `unitCount` 表示它包含多少个原始步骤。prompt 里逐张列出：id / kind / role /
 * turn / tokens / unitCount / 工具名 / 已有标题 / 内容预览；预览长度由
 * config.previewChars 控制，超长内容带「…（已截断）」标记。
 *
 * @param {unknown} batch - 一批卡片（buildScanBatches 的元素）。
 * @param {unknown} [config] - 部分扫描配置（previewChars 等）。
 * @returns {string} prompt 文本。
 */
export function buildScanPrompt(batch, config = DEFAULT_SCAN_CONFIG) {
  const settings = resolveScanConfig(config)
  const cards = Array.isArray(batch) ? batch : []
  const normalized = cards.map(card => normalizeCardForScan(card, settings))
  const lines = []

  lines.push('你是上下文管理器（Context Manager）的分类引擎。用户会把「即将发给云端模型」的对话历史按轮次切成「语义阶段分组卡」：每张卡是一轮对话中的一个语义阶段分组，unitCount 表示它包含多少个原始步骤。用户会依据你的结果决定丢弃哪些卡片、保留哪些卡片。你的任务是对每一张分组卡生成：分类（category）、短标题（title）、一句话简介（summary）、重要度（importance）、重要度种类（importanceKind）、重要度理由（importanceReason）。')
  lines.push('')
  lines.push('输出要求（必须严格遵守）：')
  lines.push('1. 只输出一个严格的 JSON 数组，不要 Markdown 代码围栏，不要任何解释、前后缀或多余文字。')
  lines.push('2. 数组元素必须与下面给出的卡片一一对应：id 必须原样照抄，不能遗漏、不能重复、不能新增。')
  lines.push('3. 每个元素的格式必须是：{"id":"卡片id","category":"goal","title":"不超过14个字的短标题","summary":"不超过48个字的一句话简介","importance":"keep","importanceKind":"process","importanceReason":"不超过24个字的中文理由"}')
  lines.push('4. category 只能取以下 9 个值之一（括号外是机器码，括号内是中文含义）：')
  for (const category of CATEGORIES) lines.push(`   - "${category.id}"：${category.label}`)
  lines.push('5. importance 只能取以下 3 个值之一（硬性规则，必须严格遵守）：')
  lines.push('   - "important"：项目结构、关键约束、关键决策、用户需求、交付结论等必须长期保留的信息')
  lines.push('   - "keep"：一般实现过程、工具输出、探索记录等可以保留的内容')
  lines.push('   - "noisy"：仅限时间戳、系统提醒、重复确认、纯闲聊等无用的元信息；其他情况一律不要用 "noisy"')
  lines.push('   硬性约束：用户提出的请求 / 需求 / 反馈，以及最新一轮对话中的卡片，绝不能标为 "noisy"（拿不准就标 "keep"）。只要卡片包含用户的真实意图、指令、问题或反馈，就至少是 "keep"；只有纯粹的时间戳、系统提醒、重复确认或闲聊才允许 "noisy"。')
  lines.push('   最高优先级规则：卡片里若包含用户最初对**整个项目/整体任务**的指示（“这个项目要做什么”“整体要求/目标/约束”），或下方标注了「首条用户请求: 是」，必须标为 "important"，即使这张卡很长、混有时间戳/系统提醒/工具过程，也绝不能标 "keep" 或 "noisy"。这是用户最不希望被精简掉的信息。')
  lines.push('   次高优先级：下方标注「包含用户请求: 是」的卡片不得标为 "noisy"；若其中的用户请求较长或含需求/约束/目标，应标 "important"。')
  lines.push('6. importanceKind 只能取以下 9 个值之一，用来说明「这张卡为什么重要 / 为什么可以精简」（括号内是判定标准，必须严格遵守）：')
  lines.push('   - "directive"：用户对整个项目「要做什么」的整体指示 / 目标（最高优先，必须标 importance="important"）')
  lines.push('   - "constraint"：关键约束 / 规则 / 技术原则 / 禁止事项（必须标 importance="important"）')
  lines.push('   - "architecture"：项目结构 / 架构 / 关键组成 / 目录模块（必须标 importance="important"）')
  lines.push('   - "decision"：关键决策 / 方案取舍（必须标 importance="important"）')
  lines.push('   - "deliverable"：交付结论 / 验收结果 / 最终答复 / 交付总结 / 验收报告（必须标 importance="important"）。判定细则：“测试全绿 / 验收通过 / 已交付 / 已安装生效 / 通过全部 / 测试通过 / 完成汇报 / 交付总结 / 验收报告 / 结论：”这类验证或交付结论文本，即使叙述看起来像过程，也必须标 "deliverable"')
  lines.push('   - "feedback"：用户需求 / 反馈（至少标 "keep"；重要则标 "important"；绝不能标 "noisy"）')
  lines.push('   - "process"：实现 / 调试 / 探索过程（不得标 importance="important"）')
  lines.push('   - "tool"：工具输出 / 读取结果（不得标 importance="important"）')
  lines.push('   - "noise"：时间戳 / 系统提醒 / 重复确认（不得标 importance="important"，可以标 "noisy"）')
  lines.push('   硬性一致性要求：importanceKind 为 directive/constraint/architecture/decision/deliverable 时，importance 必须是 "important"；为 process/tool/noise 时不得是 "important"；为 feedback 时绝不能是 "noisy"。')
  lines.push('   派发/分工细则：给子代理派任务、拆分团队工作——有关键取舍 / 方案选择时标 "decision"，纯执行调度标 "process"；不要因为出现“任务 / 派发”就标 "deliverable"。')
  lines.push('   用户短指令细则：用户说“继续 / 继续改进 / 按这个方向做 / 重申整体目标”等——针对整体项目方向的标 "directive"，针对单次改动的标 "feedback"；importance 至少 "keep"，绝不能 "noisy"。')
  lines.push('7. importanceReason 是 ≤24 个字的中文短理由，必须具体：引用这张卡在讲什么任务 / 对象，并说明为什么重要或为什么可以精简；不能为空。')
  lines.push('   禁止只写“实现过程，可精简”“工具输出，可精简”“用户需求”这类不引用任何对象的通用文案。交付类写成“交付结论：{任务名}”（例如“交付结论：v12 交付总结：种类/分区/人工纠正”），过程类写成“实现过程：{任务名}”，约束类写成“关键约束：{具体约束}”，验证类写成“验证结论：{通过项}”。')
  lines.push('8. 所有 title 与 summary 都必须使用简体中文，不能为空，不能包含换行；title 概括这一阶段整体在干什么（便于用户一眼分辨），summary 说明其中包含哪些关键信息、是否值得保留（便于用户决定是否丢弃）。')
  lines.push('9. 一张分组卡代表若干步骤的整体语义，请从整体概括，不要只描述第一个步骤；分类拿不准时选 "other"，重要度拿不准时选 "keep"，importanceKind 拿不准时选 "process"；不要编造卡片里不存在的 id。')
  lines.push('')
  lines.push(`卡片共 ${normalized.length} 张：`)

  for (let index = 0; index < normalized.length; index += 1) {
    const card = normalized[index]
    lines.push('')
    lines.push(`--- 卡片 ${index + 1} / ${normalized.length} ---`)
    lines.push(`id: ${card.id === '' ? '（缺失）' : card.id}`)
    lines.push(`kind: ${card.kind === '' ? 'unknown' : card.kind}（${kindLabelOf(card.kind)}）`)
    lines.push(`role: ${card.role === '' ? '未知' : card.role}`)
    lines.push(`turn: ${card.turn === null ? '未知' : String(card.turn)}`)
    lines.push(`tokens: ${card.tokens === null ? '未知' : String(card.tokens)}`)
    lines.push(`unitCount: ${card.unitCount === null ? '未知' : String(card.unitCount)}`)
    lines.push(`工具: ${card.toolNames.length === 0 ? '（无）' : card.toolNames.join(', ')}`)
    lines.push(`首条用户请求: ${card.firstUserRequest === true ? '是（这张卡包含项目整体指示，必须 important）' : '否'}`)
    lines.push(`包含用户请求: ${card.hasUserRequest === true ? '是' : '否'}`)
    if (card.title !== '') lines.push(`已有标题: ${card.title}`)
    lines.push('内容预览:')
    lines.push(card.preview === '' ? '（无预览内容）' : card.preview)
  }

  lines.push('')
  lines.push(`请现在输出包含 ${normalized.length} 个元素的 JSON 数组，元素顺序与上面的卡片顺序一致，id 必须完全一致：`)
  return lines.join('\n')
}

/* -------------------------------------------------------------------------- */
/* 解析模型输出                                                                */
/* -------------------------------------------------------------------------- */

/**
 * 归一化字段名：大小写、空格、下划线、连字符都不敏感。
 * @param {string} key - 原始字段名。
 * @returns {string} 归一化后的字段名。
 */
function normalizeFieldKey(key) {
  return String(key).toLowerCase().replace(/[\s_-]+/gu, '')
}

/**
 * 按别名读取条目字段（大小写不敏感；取第一个命中的别名）。
 * @param {Record<string, unknown>} record - 模型输出的一条结果。
 * @param {string[]} keys - 字段别名（优先顺序）。
 * @returns {unknown} 字段值。
 */
function readFieldValue(record, keys) {
  const normalized = new Map()
  for (const [key, value] of Object.entries(record)) {
    const canonical = normalizeFieldKey(key)
    if (!normalized.has(canonical)) normalized.set(canonical, value)
  }
  for (const key of keys) {
    const canonical = normalizeFieldKey(key)
    if (normalized.has(canonical)) return normalized.get(canonical)
  }
  return undefined
}

/**
 * 读取条目 id（字符串化；缺失返回空串）。
 * @param {Record<string, unknown>} record - 模型输出的一条结果。
 * @returns {string} id。
 */
function readEntryId(record) {
  const value = readFieldValue(record, ID_KEYS)
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.round(value))
  return ''
}

/**
 * 读取并清洗条目里的 title/summary：折叠空白 + 按 code point 截断；空值返回空串。
 * @param {Record<string, unknown>} record - 模型输出的一条结果。
 * @param {string[]} keys - 字段别名。
 * @param {number} maxChars - 字符上限。
 * @returns {string} 清洗后的文本。
 */
function readEntryText(record, keys, maxChars) {
  const value = readFieldValue(record, keys)
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return ''
  const text = cleanInline(String(value))
  if (text === '') return ''
  return truncateCodePoints(text, maxChars)
}

/**
 * 把模型给的分类映射到合法 id：非法值一律降级为 'other'；中文分类名也能接住。
 * @param {unknown} value - 模型输出里的 category。
 * @returns {string} 合法分类 id。
 */
function normalizeCategoryId(value) {
  if (typeof value !== 'string') return 'other'
  const text = value.trim()
  if (text === '') return 'other'
  const lower = text.toLowerCase()
  if (CATEGORY_ID_SET.has(lower)) return lower
  if (CATEGORY_ID_BY_LABEL.has(text)) return CATEGORY_ID_BY_LABEL.get(text)
  const compact = lower.replace(/[\s_-]+/gu, '')
  if (CATEGORY_ID_SET.has(compact)) return compact
  if (CATEGORY_ALIASES.has(compact)) return CATEGORY_ALIASES.get(compact)
  return 'other'
}

/**
 * 把模型给的 importance 映射到合法 id：非法值一律降级为 'keep'；中文/同义写法也能接住。
 * @param {unknown} value - 模型输出里的 importance。
 * @returns {'important' | 'keep' | 'noisy'} 合法 importance。
 */
function normalizeImportance(value) {
  if (typeof value !== 'string') return 'keep'
  const text = value.trim()
  if (text === '') return 'keep'
  const lower = text.toLowerCase()
  if (IMPORTANCE_ID_SET.has(lower)) return lower
  if (IMPORTANCE_ID_BY_LABEL.has(text)) return IMPORTANCE_ID_BY_LABEL.get(text)
  if (IMPORTANCE_ALIASES.has(lower)) return IMPORTANCE_ALIASES.get(lower)
  return 'keep'
}

/**
 * 把模型给的 importanceKind 映射到合法 id：非法/缺失 → null（由上层用 fallback 或
 * 按 importance 推断，绝不抛错）。大小写、下划线、中文标签都能接住。
 * @param {unknown} value - 模型输出里的 importanceKind。
 * @returns {string | null} 合法种类 id 或 null。
 */
function normalizeImportanceKind(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '') return null
  const lower = text.toLowerCase()
  if (IMPORTANCE_KIND_SET.has(lower)) return lower
  if (IMPORTANCE_KIND_ID_BY_LABEL.has(text)) return IMPORTANCE_KIND_ID_BY_LABEL.get(text)
  const compact = lower.replace(/[\s_-]+/gu, '')
  if (IMPORTANCE_KIND_SET.has(compact)) return compact
  return null
}

/**
 * 把模型给的 importanceReason 归一化：折叠空白 + 按 code point 截断到 24 字；
 * 非法/空 → 空串（由上层补默认 reason）。
 * @param {unknown} value - 模型输出里的 importanceReason。
 * @returns {string} 清洗后的短理由（可能为空串）。
 */
function normalizeImportanceReason(value) {
  if (typeof value !== 'string') return ''
  return truncateCodePoints(cleanInline(value), IMPORTANCE_REASON_MAX_CHARS)
}

/**
 * 按 importance 反推一个兜底种类（只有 AI 缺失 kind 且拿不到卡片上下文时才会用到）。
 * @param {'important'|'keep'|'noisy'} importance - 已归一化的重要度。
 * @returns {string} 合法 kind。
 */
function inferImportanceKindFromImportance(importance) {
  if (importance === 'noisy') return 'noise'
  if (importance === 'important') return 'feedback'
  return 'process'
}

/**
 * AI 没给合法 importanceKind 时的推断：优先信任 fallback 给出的「有信息量」种类；
 * 若 fallback 只能给出默认的 process，则按 AI 的 importance 反推，避免把 AI 明确
 * 判为 important 的信息降级：important → feedback（feedback 允许 important），
 * noisy → noise。
 * @param {'important'|'keep'|'noisy'} importance - AI 给的重要度（已归一化）。
 * @param {string} fallbackKind - 确定性兜底推断出的种类。
 * @returns {string} 推断出的合法种类。
 */
function inferImportanceKindForAi(importance, fallbackKind) {
  if (fallbackKind !== 'process') return fallbackKind
  if (importance === 'important') return 'feedback'
  if (importance === 'noisy') return 'noise'
  return 'process'
}

/**
 * 让 importance 与 importanceKind 满足硬规则（与宿主 actions.js 的 enrich 逻辑一致）：
 * - 重要种类（directive/constraint/architecture/decision/deliverable）→ 必须 important；
 * - feedback → 不得 noisy（降级 keep）；
 * - process/tool/noise → 不得 important（降级 keep）。
 * @param {unknown} importance - 模型给的重要度（可非法）。
 * @param {string | null} kind - 已归一化的种类。
 * @returns {'important'|'keep'|'noisy'} 修正后的重要度。
 */
function reconcileImportance(importance, kind) {
  const normalized = normalizeImportance(importance)
  if (kind === null || kind === undefined) return normalized
  if (IMPORTANT_KINDS.has(kind)) return 'important'
  if (kind === 'feedback') return normalized === 'noisy' ? 'keep' : normalized
  return normalized === 'important' ? 'keep' : normalized
}

/**
 * 去掉 JSON 里「对象/数组末尾多余的逗号」（字符串内部的逗号不动）。
 * 模型偶尔会输出 `[{"id":"a",},]` 这种非标准 JSON。
 * @param {string} text - 原始 JSON 文本。
 * @returns {string} 修复后的文本。
 */
function stripTrailingCommas(text) {
  let out = ''
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      out += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      continue
    }
    if (char === ',') {
      let next = index + 1
      while (next < text.length && /\s/u.test(text[next])) next += 1
      if (text[next] === ']' || text[next] === '}') continue
    }
    out += char
  }
  return out
}

/**
 * 单次 JSON.parse（失败则试一次「去掉尾逗号」的修复版）。
 * @param {string} candidate - JSON 候选文本。
 * @returns {unknown} 解析结果；失败返回 undefined。
 */
function tryParseJson(candidate) {
  try {
    return JSON.parse(candidate)
  } catch {
    /* 继续尝试修复版 */
  }
  try {
    return JSON.parse(stripTrailingCommas(candidate))
  } catch {
    return undefined
  }
}

/**
 * 判断一个对象是否「像一条分析结果」（用于接住裸对象的单条输出）。
 * @param {Record<string, unknown>} record - 候选对象。
 * @returns {boolean} 判断结果。
 */
function looksLikeAnalysisEntry(record) {
  return readEntryId(record) !== '' || readFieldValue(record, TITLE_KEYS) !== undefined
}

/**
 * 把解析出来的 JSON 值强制拉平成「结果数组」：数组直接用；对象则找 results 之类的
 * 包装数组，或把单条结果对象包成数组；都不是就返回 null。
 * @param {unknown} parsed - JSON.parse 的结果。
 * @param {number} [depth] - 递归深度（防御异常嵌套）。
 * @returns {unknown[] | null} 结果数组或 null。
 */
function coerceItems(parsed, depth = 0) {
  if (Array.isArray(parsed)) return parsed
  if (!isRecord(parsed)) return null
  for (const key of RESULT_ARRAY_KEYS) {
    const value = parsed[key]
    if (Array.isArray(value)) return value
  }
  for (const value of Object.values(parsed)) {
    if (Array.isArray(value) && value.length > 0) return value
  }
  if (depth < 3) {
    for (const value of Object.values(parsed)) {
      if (isRecord(value)) {
        const nested = coerceItems(value, depth + 1)
        if (nested !== null) return nested
      }
    }
  }
  if (looksLikeAnalysisEntry(parsed)) return [parsed]
  return null
}

/**
 * 从模型输出里提取结果数组：容忍 ```json 围栏、前后解释文字、对象包装、单对象。
 * @param {unknown} text - 模型原始输出。
 * @returns {unknown[] | null} 结果数组或 null（完全解析不出来）。
 */
function extractAnalyses(text) {
  if (typeof text !== 'string') return null
  const cleaned = text.replace(/^\uFEFF/u, '').trim()
  if (cleaned === '') return null

  const candidates = [cleaned]

  // 1) Markdown 代码围栏（```json / ``` 都认）。
  const fencePattern = /```[^\n`]*\n?([\s\S]*?)```/gu
  let match
  while ((match = fencePattern.exec(cleaned)) !== null) {
    const body = match[1].trim()
    if (body !== '') candidates.push(body)
  }

  // 2) 前后带解释文字：截取第一个 '[' 到最后一个 ']'，或第一个 '{' 到最后一个 '}'。
  const arrayStart = cleaned.indexOf('[')
  const arrayEnd = cleaned.lastIndexOf(']')
  if (arrayStart >= 0 && arrayEnd > arrayStart) candidates.push(cleaned.slice(arrayStart, arrayEnd + 1))
  const objectStart = cleaned.indexOf('{')
  const objectEnd = cleaned.lastIndexOf('}')
  if (objectStart >= 0 && objectEnd > objectStart) candidates.push(cleaned.slice(objectStart, objectEnd + 1))

  for (const candidate of candidates) {
    const items = coerceItems(tryParseJson(candidate))
    if (items !== null) return items
  }
  // 5) 输在被 maxTokens 截断时（数组没闭合）：逐个抢救完整的 {...} 对象，
  // 至少保住已完整生成的那部分卡片，剩余由调用方兜底。
  const salvaged = salvageCompleteObjects(cleaned)
  if (salvaged.length > 0) return salvaged
  return null
}

/**
 * 从可能被截断的文本里抢救完整的 JSON 对象（按括号配平、跳过字符串内部）。
 * @param {string} text - 模型原始输出。
 * @returns {unknown[]} 可解析的对象数组（保持出现顺序）。
 */
function salvageCompleteObjects(text) {
  const objects = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === '{') {
      if (depth === 0) start = index
      depth += 1
      continue
    }
    if (char === '}') {
      if (depth === 0) continue
      depth -= 1
      if (depth === 0 && start >= 0) {
        const parsed = tryParseJson(text.slice(start, index + 1))
        if (isRecord(parsed)) objects.push(parsed)
        start = -1
      }
    }
  }
  return objects
}

/**
 * 解析模型输出，得到「有效结果 + 需要兜底的 id 列表」。
 *
 * 容错规则：
 * - 裸 JSON 数组、```json 围栏、前后解释文字、{ results: [...] } 包装、单对象都能解析；
 * - 字段名大小写/下划线/连字符不敏感；
 * - category 非法 → 'other'；importance 非法/缺失 → 'keep'；
 * - importanceKind 非法/缺失 → null（由上层用 fallback 或按 importance 推断）；
 * - importanceReason 非法/空 → ''，超长截断到 24 个字符；
 * - title 截断到 14 个字符、summary 截断到 48 个字符（按 code point）；
 * - 换行/多余空白折叠成单个空格；
 * - title 或 summary 为空 → 该条目无效（对应 id 进 invalid，由调用方兜底）；
 * - 未知 id、重复 id → 忽略；
 * - expectedIds 里没拿到有效结果的 id → 进 invalid（顺序与 expectedIds 一致）。
 *
 * 注意：这里不修正 importance 与 importanceKind 的一致性（上层 buildAnalysisEntry /
 * 宿主 enrich 会按硬规则统一修正），只负责容错解析。
 *
 * @param {unknown} text - 模型原始输出。
 * @param {unknown} expectedIds - 本批期望出现的卡片 id 数组。
 * @returns {{ results: Array<{ id: string, category: string, title: string, summary: string, importance: 'important'|'keep'|'noisy', importanceKind: string | null, importanceReason: string }>, invalid: string[] }}
 */
export function parseScanResponse(text, expectedIds) {
  const expected = Array.isArray(expectedIds)
    ? [...new Set(expectedIds
      .map(value => (typeof value === 'string' ? value.trim() : (typeof value === 'number' ? String(value) : '')))
      .filter(id => id !== ''))]
    : []
  const expectedSet = new Set(expected)
  const results = []
  const accepted = new Set()
  const items = extractAnalyses(text)

  if (items !== null) {
    for (const item of items) {
      if (!isRecord(item)) continue
      const id = readEntryId(item)
      if (id === '' || !expectedSet.has(id) || accepted.has(id)) continue
      const title = readEntryText(item, TITLE_KEYS, TITLE_MAX_CHARS)
      const summary = readEntryText(item, SUMMARY_KEYS, SUMMARY_MAX_CHARS)
      if (title === '' || summary === '') continue
      accepted.add(id)
      results.push({
        id,
        category: normalizeCategoryId(readFieldValue(item, CATEGORY_KEYS)),
        title,
        summary,
        importance: normalizeImportance(readFieldValue(item, IMPORTANCE_KEYS)),
        importanceKind: normalizeImportanceKind(readFieldValue(item, IMPORTANCE_KIND_KEYS)),
        importanceReason: normalizeImportanceReason(readFieldValue(item, IMPORTANCE_REASON_KEYS)),
      })
    }
  }

  return { results, invalid: expected.filter(id => !accepted.has(id)) }
}

/* -------------------------------------------------------------------------- */
/* 确定性兜底                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * 判断卡片是不是「工具类」（role=tool 或 kind 以 tool 开头）。
 * @param {{ kind: string, role: string }} card - 归一化后的卡片。
 * @returns {boolean} 判断结果。
 */
function isToolCard(card) {
  return card.role === 'tool' || (typeof card.kind === 'string' && card.kind.startsWith('tool'))
}

/**
 * 取文本里第一行有意义的内容（跳过空行、代码围栏、Markdown 装饰）。
 * @param {string} text - 文本。
 * @returns {string} 第一行有效内容（可能为空串）。
 */
function firstMeaningfulLine(text) {
  if (typeof text !== 'string' || text.trim() === '') return ''
  for (const rawLine of text.split(/\r?\n/u)) {
    let line = rawLine.trim()
    if (line === '') continue
    line = line.replace(/^`{3,}.*$/u, '').trim()
    if (line === '') continue
    line = line.replace(/^#{1,6}\s*/u, '')
    line = line.replace(/^[-*+>]\s+/u, '')
    line = line.replace(/^\d+[.)]\s+/u, '')
    line = line.replace(/[*_`~]+/gu, '')
    line = cleanInline(line)
    if (line !== '') return line
  }
  return ''
}

/**
 * 兜底分类：按工具 / 关键词 / role 的优先级给一个合理分类。
 * @param {{ kind: string, role: string, toolNames: string[] }} card - 归一化后的卡片。
 * @param {string} text - 预览文本（已去掉截断标记）。
 * @returns {string} 合法分类 id。
 */
function classifyFallback(card, text) {
  const probe = `${text} ${card.toolNames.join(' ')}`
  if (isToolCard(card)) return 'tooling'
  if (isPureConfirmationText(text)) return 'noise'
  if (ERROR_PATTERN.test(probe)) return 'error'
  if (VERIFY_PATTERN.test(probe)) return 'verify'
  if (CODE_PATTERN.test(probe)) return 'code'
  if (RESEARCH_PATTERN.test(probe)) return 'research'
  if (DECISION_PATTERN.test(probe)) return 'decision'
  if (card.kind === 'user' || card.role === 'user') return 'goal'
  if (card.kind === 'developer' || card.kind === 'system' || card.role === 'developer' || card.role === 'system') {
    return 'decision'
  }
  if (card.kind === 'context' || card.role === 'context') return 'research'
  if (card.toolNames.length > 0) return 'tooling'
  return 'other'
}

/**
 * 兜底标题：优先用卡片自带 title，其次用第一行内容，再次用工具名/分类名。
 * @param {{ title: string, toolNames: string[] }} card - 归一化后的卡片。
 * @param {string} text - 预览文本。
 * @param {string} category - 兜底分类。
 * @returns {string} 非空标题（≤14 个字符）。
 */
function deriveFallbackTitle(card, text, category) {
  const existing = cleanInline(card.title)
  if (existing !== '') return truncateCodePoints(existing, TITLE_MAX_CHARS)
  const line = firstMeaningfulLine(text)
  if (line !== '') return truncateCodePoints(line, TITLE_MAX_CHARS)
  if (card.toolNames.length > 0) {
    const tools = truncateCodePoints(card.toolNames.slice(0, 2).join('/'), TITLE_MAX_CHARS)
    if (tools !== '') return tools
  }
  return truncateCodePoints(CATEGORY_LABEL_BY_ID.get(category) ?? '上下文卡片', TITLE_MAX_CHARS) || '上下文卡片'
}

/**
 * 兜底简介：分类引导语 + 第一行内容摘要，保证非空且不超过 48 个字符。
 * @param {{ toolNames: string[] }} card - 归一化后的卡片。
 * @param {string} text - 预览文本。
 * @param {string} category - 兜底分类。
 * @returns {string} 非空简介。
 */
function deriveFallbackSummary(card, text, category) {
  const lead = SUMMARY_LEAD_BY_CATEGORY[category] ?? SUMMARY_LEAD_BY_CATEGORY.other
  const excerpt = truncateCodePoints(firstMeaningfulLine(text), 40)
  let summary
  if (excerpt !== '') {
    summary = `${lead}：${excerpt}`
  } else if (card.toolNames.length > 0) {
    summary = `${lead}：${card.toolNames.slice(0, 2).join('/')}`
  } else {
    summary = lead
  }
  return truncateCodePoints(summary, SUMMARY_MAX_CHARS) || lead
}

/**
 * 兜底 importanceKind 启发式：给每张卡一个「为什么重要 / 为什么可以精简」的种类。
 *
 * 优先级从高到低：
 * 1. 规则提示 firstUserRequest（会话里最早的用户请求 = 项目整体指示）→ directive；
 * 2. 纯确认/寒暄（整段只有「好的 / 收到 / 谢谢」）→ noise；
 * 3. 小体量的系统提醒/时间戳（用户卡 / 含用户请求的卡豁免）→ noise；
 * 4. 关键语义：约束 → constraint；结构/架构 → architecture；决策/方案 → decision；
 *    交付/验收/结论 → deliverable；
 * 5. 用户整体指示关键词（需用户请求上下文，避免「运行项目代码」被误判）；
 * 6. 用户请求/反馈 → feedback；
 * 7. 工具输出/读取结果 → tool；
 * 8. 其余 → process（分类兜底：goal→feedback、decision→decision、
 *    tooling/research→tool、developer/system→constraint）。
 *
 * @param {{ kind: string, role: string, tokens: number | null, toolNames: string[], firstUserRequest: boolean, hasUserRequest: boolean }} card - 归一化卡片。
 * @param {string} text - 预览文本（已去掉截断标记）。
 * @param {string} category - 兜底分类。
 * @returns {string} 合法 importanceKind。
 */
function deriveFallbackImportanceKind(card, text, category) {
  const tokens = typeof card.tokens === 'number' && Number.isFinite(card.tokens) ? card.tokens : null
  const small = tokens !== null && tokens < 120
  const isUserCard = card.kind === 'user' || card.role === 'user'
  const hasUserRequest = card.hasUserRequest === true
  const firstUserRequest = card.firstUserRequest === true
  // v2 卡片是分组卡（kind=group / role=mixed），因此「用户需求」不能只看 kind=user。
  const userLike = isUserCard || hasUserRequest || card.kind === 'group' || card.role === 'mixed'
  const userIntent = text !== '' && USER_REQUEST_PATTERN.test(text)
  const pureNoise = isPureConfirmationText(text)
  const explicitNoise = text !== '' && NOISY_SIGNAL_PATTERN.test(text)

  // 1) 规则最高优先级：会话里最早的用户请求 = 项目整体指示。
  if (firstUserRequest) return 'directive'

  // 2) 纯确认/寒暄（不是真实用户请求）→ noise。
  if (pureNoise && !hasUserRequest) return 'noise'

  // 3) 明确的系统提醒/时间戳（只在小体量时判噪音）；用户卡片 / 请求语义优先。
  if (small && explicitNoise && !isUserCard && !hasUserRequest && !userIntent) return 'noise'

  // 4) 关键语义：约束 / 结构 / 决策 / 交付。
  if (text !== '' && CONSTRAINT_KIND_PATTERN.test(text)) return 'constraint'
  if (text !== '' && ARCHITECTURE_KIND_PATTERN.test(text)) return 'architecture'
  if (text !== '' && DECISION_KIND_PATTERN.test(text)) return 'decision'
  if (text !== '' && DELIVERABLE_KIND_PATTERN.test(text)) return 'deliverable'

  // 5) 用户整体指示（必须带用户请求上下文，避免把「运行项目代码」误判成 directive）。
  if ((hasUserRequest || isUserCard) && text !== '' && DIRECTIVE_KIND_PATTERN.test(text)) return 'directive'

  // 6) 用户请求 / 反馈。
  if (userLike && userIntent) return 'feedback'
  if (isUserCard) return 'feedback'

  // 7) 工具输出 / 读取结果 / 命令过程。
  if (isToolCard(card) || card.toolNames.length > 0 || (text !== '' && TOOL_KIND_PATTERN.test(text))) return 'tool'

  // 8) 分类兜底（含用户请求的卡仍遵守「用户请求不得 noisy」总则）。
  if (category === 'noise' && !hasUserRequest) return 'noise'
  if (category === 'goal') return 'feedback'
  if (category === 'decision') return 'decision'
  if (category === 'tooling' || category === 'research') return 'tool'
  if (card.kind === 'developer' || card.kind === 'system' || card.role === 'developer' || card.role === 'system') {
    return 'constraint'
  }
  return 'process'
}

/**
 * 兜底 importance：与 importanceKind 保持一致性硬规则。
 * @param {string} kind - 已确定的重要性种类。
 * @param {{ hasUserRequest: boolean }} card - 归一化卡片。
 * @param {string} text - 预览文本。
 * @param {string} category - 兜底分类。
 * @returns {'important'|'keep'|'noisy'} 兜底 importance。
 */
function deriveFallbackImportance(kind, card, text, category) {
  if (IMPORTANT_KINDS.has(kind)) return 'important'
  if (kind === 'noise') return 'noisy'
  if (kind === 'process' || kind === 'tool') return 'keep'
  if (kind === 'feedback') {
    // 用户需求/反馈：含需求/约束/目标等关键词或分类为 goal 时判 important，其余 keep。
    const structural = text !== '' && IMPORTANT_HINT_PATTERN.test(text)
    return structural || category === 'goal' ? 'important' : 'keep'
  }
  return 'keep'
}

/**
 * 转义正则元字符（拼接动态正则时使用）。
 * @param {string} text - 原文。
 * @returns {string} 转义后文本。
 */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * 兜底 importanceReason：给一句 ≤24 字的中文理由，关键种类尽量带上原文摘要。
 * @param {string} kind - 重要性种类。
 * @param {string} text - 预览文本。
 * @returns {string} 非空短理由。
 */
function deriveFallbackImportanceReason(kind, text, title) {
  // 纯确认/寒暄：给出明确、可读的丢弃理由（不写通用「无用元信息」）。
  if (kind === 'noise' && isPureConfirmationText(text)) return '纯确认，可精简'
  const base = KIND_REASON[kind] ?? '上下文片段'
  if ((kind === 'constraint' || kind === 'architecture' || kind === 'decision' || kind === 'deliverable') && text !== '') {
    const prefix = base.split(/[\/或]/u)[0] || base
    // ① 原文里常自带「关键约束：历史不丢可恢复」这类短语：直接抽取标签后的内容，
    //    比取第一行摘要更精确（也避免「关键约束：用户要求……关键约束：……」）。
    try {
      const labelPattern = new RegExp(`${escapeRegExp(prefix)}[：:]\\s*([^。；;，,]{2,40})`, 'u')
      const labeled = labelPattern.exec(text)
      if (labeled !== null && labeled[1] !== undefined) {
        const body = truncateCodePoints(cleanInline(labeled[1]), 12)
        if (body !== '') return truncateCodePoints(`${prefix}：${body}`, IMPORTANCE_REASON_MAX_CHARS) || base
      }
    } catch {
      /* 正则构造失败时退回普通摘要 */
    }
    // ② 没有显式标签：取第一行、剥掉开头同类标签后拼摘要。
    const line = firstMeaningfulLine(text)
    if (line !== '') {
      let body = line
      for (const label of [prefix, base]) {
        if (body.startsWith(label)) {
          body = body.slice(label.length).replace(/^[：:，,。\s]+/u, '')
          break
        }
      }
      body = truncateCodePoints(body, 12)
      if (body !== '') return truncateCodePoints(`${prefix}：${body}`, IMPORTANCE_REASON_MAX_CHARS) || base
    }
  }
  // 兜底理由也必须具体：引用卡片标题，而不是「实现过程，可精简」这类通用文案。
  return buildSpecificReason(kind, title, base)
}

/**
 * 判断 importanceReason 是否是通用/模板化文案（没有引用任何任务或对象）。
 * @param {string} reason - 理由文本。
 * @returns {boolean} 是否通用/为空/过短。
 */
function isGenericReason(reason) {
  const text = normalizeImportanceReason(reason)
  if (text === '') return true
  if (GENERIC_REASONS.has(text)) return true
  return Array.from(text).length < 6
}

/**
 * 生成具体理由：`{种类前缀}：{title}`（按 code point 截断到 24 字）。
 * 标题为空时退回给定的兜底理由 / 种类默认理由。
 * @param {string} kind - 重要性种类。
 * @param {string} title - 卡片标题。
 * @param {string} [fallbackReason] - 兜底理由。
 * @returns {string} 非空的具体理由。
 */
function buildSpecificReason(kind, title, fallbackReason) {
  const prefix = REASON_PREFIX_BY_KIND[kind] ?? '上下文'
  const subject = truncateCodePoints(cleanInline(title), 16)
  if (subject !== '') return truncateCodePoints(`${prefix}：${subject}`, IMPORTANCE_REASON_MAX_CHARS) || prefix
  const fallback = truncateCodePoints(cleanInline(fallbackReason), IMPORTANCE_REASON_MAX_CHARS)
  if (fallback !== '') return fallback
  return truncateCodePoints(KIND_REASON[kind] ?? '上下文片段', IMPORTANCE_REASON_MAX_CHARS) || '上下文片段'
}

/**
 * v13 确定性后处理（解析后、写 entry 前）：
 *
 * 1) 交付/验证结论强特征（全绿/验收/交付/已安装生效/测试通过/完成汇报/交付总结/
 *    验收报告/结论：）且 kind 是 process/tool → 提升为 deliverable/important，
 *    reason 至少「交付结论：{title}」；
 * 2) 过程强特征（等待/调度/读取/修改/检索/探索…）且 kind=deliverable → 降回
 *    process/keep，防止“过程卡被误升为交付结论”；
 * 3) 理由具体化：通用/模板化 reason（如「实现过程，可精简」）替换为
 *    「{种类前缀}：{title}」，满足 v4.1「必须引用任务/对象」的要求。
 *
 * 说明：先按 1) 提升、再按 2) 降级 —— 若一段文本同时命中交付与过程特征，最终
 * 以“过程”为准（任务书要求过程强特征不得被误升）。
 *
 * @param {{ category: string, title: string, summary: string, importance: string, importanceKind: string, importanceReason: string }} analysis - 已补齐的分析。
 * @returns {{ category: string, title: string, summary: string, importance: string, importanceKind: string, importanceReason: string }} 后处理后的分析。
 */
function postprocessDeliveryAnalysis(analysis) {
  const title = typeof analysis.title === 'string' ? analysis.title : ''
  const summary = typeof analysis.summary === 'string' ? analysis.summary : ''
  const text = `${title} ${summary}`
  const hasDeliverable = DELIVERABLE_STRONG_PATTERN.test(text)
  const hasProcess = PROCESS_STRONG_PATTERN.test(text)
  let importanceKind = normalizeImportanceKind(analysis.importanceKind) ?? 'process'
  let importance = normalizeImportance(analysis.importance)
  let importanceReason = normalizeImportanceReason(analysis.importanceReason)

  // 1) 交付/验证结论文本：即使叙述像过程，也提升为 deliverable。
  if ((importanceKind === 'process' || importanceKind === 'tool') && hasDeliverable) {
    importanceKind = 'deliverable'
    importance = 'important'
    const subject = truncateCodePoints(cleanInline(title), 16)
    importanceReason = subject === '' ? '交付结论' : `交付结论：${subject}`
  }

  // 2) 防误升：kind 已是 deliverable，但 title/summary 明显是等待/调度/读取/修改/
  //    检索/探索过程 → 降回 process/keep。
  if (importanceKind === 'deliverable' && hasProcess) {
    importanceKind = 'process'
    importance = 'keep'
    importanceReason = buildSpecificReason('process', title, importanceReason)
  }

  // 3) 理由必须具体：通用模板/空理由 → 「{种类前缀}：{title}」。
  if (isGenericReason(importanceReason)) {
    importanceReason = buildSpecificReason(importanceKind, title, importanceReason)
  }

  return {
    category: analysis.category,
    title,
    summary,
    importance: reconcileImportance(importance, importanceKind),
    importanceKind,
    importanceReason: truncateCodePoints(importanceReason, IMPORTANCE_REASON_MAX_CHARS)
      || buildSpecificReason(importanceKind, title, ''),
  }
}

/**
 * 对「已归一化」的卡片生成确定性兜底分析（内部复用，避免重复归一化）。
 * @param {{ preview: string, title: string, kind: string, role: string, toolNames: string[], tokens: number | null, firstUserRequest: boolean, hasUserRequest: boolean }} card - 归一化卡片。
 * @returns {{ category: string, title: string, summary: string, importance: 'important'|'keep'|'noisy', importanceKind: string, importanceReason: string, source: 'fallback' }} 兜底结果。
 */
function analyzeFallback(card) {
  const text = cleanInline(typeof card.preview === 'string' ? card.preview.split(TRUNCATED_MARK)[0] : '')
  const category = classifyFallback(card, text)
  const importanceKind = deriveFallbackImportanceKind(card, text, category)
  const title = deriveFallbackTitle(card, text, category)
  // v13.3：fallback 也必须过与 AI 相同的交付/过程后处理。模型不可用（降级/超时/解析失败）
  // 时，「task-24 验证全绿报告」「v8 已安装生效」这类交付强特征同样要判
  // deliverable/important 并给出「交付结论：{title}」；等待/调度/读取/检索等过程卡则
  // 保持/降为 process，不得因“交付”字样误升。fallback 不进缓存，因此不影响 hash。
  const analysis = postprocessDeliveryAnalysis({
    category,
    title,
    summary: deriveFallbackSummary(card, text, category),
    importance: deriveFallbackImportance(importanceKind, card, text, category),
    importanceKind,
    importanceReason: deriveFallbackImportanceReason(importanceKind, text, title),
  })
  return { ...analysis, source: 'fallback' }
}

/**
 * 无 AI / AI 失败时的确定性兜底：只根据卡片自身的 kind / role / unitCount /
 * 工具名 / 标题 / 预览 / 规则提示生成合法的分类、非空标题、非空简介、importance、
 * importanceKind 与 importanceReason。同一张卡片每次调用结果完全一致。
 *
 * @param {unknown} card - 卡片对象（字段缺失可容忍）。
 * @returns {{ category: string, title: string, summary: string, importance: 'important'|'keep'|'noisy', importanceKind: string, importanceReason: string, source: 'fallback' }} 兜底结果。
 */
export function fallbackAnalysis(card) {
  return analyzeFallback(normalizeCardForScan(card))
}

/* -------------------------------------------------------------------------- */
/* 模型流读取与取消                                                            */
/* -------------------------------------------------------------------------- */

/**
 * 构造取消错误：优先原样抛出 `signal.reason`（如果它像个错误对象），
 * 否则造一个 `name='AbortError'` 的 Error。
 * @param {AbortSignal | null} signal - 中止信号。
 * @returns {Error | DOMException} 可抛出的取消错误。
 */
function abortErrorFrom(signal) {
  let reason
  try {
    reason = signal !== null && signal !== undefined ? signal.reason : undefined
  } catch {
    reason = undefined
  }
  if (reason !== undefined && reason !== null
    && (reason instanceof Error || (typeof reason === 'object' && typeof reason.name === 'string' && reason.name !== ''))) {
    return reason
  }
  const error = new Error(reason === undefined || reason === null ? '扫描已取消' : `扫描已取消：${String(reason)}`)
  error.name = 'AbortError'
  return error
}

/**
 * 信号已中止时立即抛出取消错误。
 * @param {AbortSignal | null} signal - 中止信号。
 */
function throwIfAborted(signal) {
  if (signal !== null && signal !== undefined && signal.aborted === true) throw abortErrorFrom(signal)
}

/**
 * 只接受「看起来像 AbortSignal」的对象（不可信入参的防御）。
 * @param {unknown} value - 候选值。
 * @returns {AbortSignal | null} 合法信号或 null。
 */
function normalizeAbortSignal(value) {
  if (value === undefined || value === null || typeof value !== 'object') return null
  try {
    if (typeof value.aborted !== 'boolean' || typeof value.addEventListener !== 'function') return null
    return value
  } catch {
    return null
  }
}

/**
 * 让一个 promise 与 AbortSignal 赛跑：signal 一 abort 就立即 reject，不等底层
 * promise 自己反应过来。这样即使某个模型适配器不响应 signal，超时也能生效。
 * @template T
 * @param {Promise<T>} promise - 底层 promise。
 * @param {AbortSignal | null} signal - 中止信号。
 * @returns {Promise<T>} 与信号联动后的 promise。
 */
function raceWithSignal(promise, signal) {
  if (signal === undefined || signal === null || typeof signal.addEventListener !== 'function') return promise
  if (signal.aborted) return Promise.reject(abortErrorFrom(signal))
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      try {
        signal.removeEventListener('abort', onAbort)
      } catch {
        /* 忽略：移除监听失败不影响结果 */
      }
    }
    const onAbort = () => {
      cleanup()
      reject(abortErrorFrom(signal))
    }
    try {
      signal.addEventListener('abort', onAbort, { once: true })
    } catch {
      resolve(promise)
      return
    }
    promise.then(
      value => {
        cleanup()
        resolve(value)
      },
      error => {
        cleanup()
        reject(error)
      },
    )
  })
}

/**
 * 读取异步迭代器的下一步，并与 signal 赛跑。
 * @param {AsyncIterator<unknown>} iterator - 异步迭代器。
 * @param {AbortSignal | null} signal - 中止信号。
 * @returns {Promise<IteratorResult<unknown>>} 迭代结果。
 */
function nextWithSignal(iterator, signal) {
  return raceWithSignal(Promise.resolve().then(() => iterator.next()), signal)
}

/**
 * 可被 signal 打断的 sleep（用于重试退避）。signal 一 abort 立即 reject 取消错误，
 * 不会让调用方白等完整个退避时长。
 * @param {number} ms - 等待毫秒数（<=0 直接返回）。
 * @param {AbortSignal | null} signal - 中止信号。
 * @returns {Promise<void>} 等待结束。
 */
function sleepWithSignal(ms, signal) {
  if (!(typeof ms === 'number' && Number.isFinite(ms) && ms > 0)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    let timer
    const cleanup = () => {
      clearTimeout(timer)
      try {
        if (signal !== null && signal !== undefined && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort)
        }
      } catch {
        /* 移除监听失败不影响结果 */
      }
    }
    const onAbort = () => {
      cleanup()
      reject(abortErrorFrom(signal))
    }
    if (signal !== null && signal !== undefined && typeof signal.addEventListener === 'function') {
      if (signal.aborted) {
        reject(abortErrorFrom(signal))
        return
      }
      try {
        signal.addEventListener('abort', onAbort, { once: true })
      } catch {
        /* 加不上监听就不管取消，退化为普通 sleep */
      }
    }
    timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
  })
}

/**
 * finish reason 里的失败原因文本。
 * @param {unknown} failure - FinishReason.failure。
 * @returns {string} 可读原因。
 */
function failureText(failure) {
  if (typeof failure === 'string' && failure !== '') return failure
  if (isRecord(failure) && typeof failure.message === 'string' && failure.message !== '') return failure.message
  return '未知原因'
}

/**
 * 把 finish reason 翻译成需要抛出的错误；'stop' / 'tool-calls' / 缺失都放行。
 * 缺失 finish 也放行（宽容处理不带 end 标记的简易适配器）。
 * @param {unknown} reason - finish reason。
 * @returns {Error | null} 失败错误或 null。
 */
function finishFailure(reason) {
  if (!isRecord(reason) || typeof reason.kind !== 'string') return null
  switch (reason.kind) {
    case 'error':
      return new Error(`模型返回错误：${failureText(reason.failure)}`)
    case 'aborted':
      return new Error(`模型调用被中止：${failureText(reason.failure)}`)
    case 'max-tokens':
      return new Error('模型输出触达 maxTokens 上限，结果被截断')
    default:
      return null
  }
}

/**
 * 调用注入的 `llm.stream(options)` 并把流里的文本拼起来。
 *
 * options 严格按宿主契约构造（provider / model / messages / maxTokens /
 * temperature / signal），并兼容：
 * - `llm.stream` 同步抛错（转成 batch 失败）；
 * - `llm.stream` 返回 Promise<AsyncIterable>；
 * - 只有 text-delta、没有 finish 的简易流；
 * - 只有 block-end、没有 text-delta 的流；
 * - signal 中止（立即 reject，不依赖适配器配合）。
 *
 * @param {{
 *   streamFn: (options: object) => unknown,
 *   target: { provider: string, model: string },
 *   prompt: string,
 *   maxTokens: number,
 *   temperature: number,
 *   signal: AbortSignal,
 *   sessionId?: string,
 * }} options - 调用参数（sessionId 有值就透传进 GenerateOptions）。
 * @returns {Promise<string>} 模型输出的完整文本。
 */
async function collectModelText(options) {
  const generateOptions = {
    provider: options.target.provider,
    model: options.target.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: options.prompt }] }],
    maxTokens: options.maxTokens,
    temperature: options.temperature,
    signal: options.signal,
  }
  // 宿主用它把辅助调用归到同一 session（网关按 session 头路由/限流）。
  if (typeof options.sessionId === 'string' && options.sessionId !== '') {
    generateOptions.sessionId = options.sessionId
  }
  if (typeof options.reasoningEffort === 'string' && options.reasoningEffort !== '') {
    generateOptions.reasoningEffort = options.reasoningEffort
  }

  let stream
  try {
    stream = options.streamFn(generateOptions)
  } catch (error) {
    // 某些路由不支持显式 reasoningEffort（适配器会直接拒绝）。扫描只是分类，
    // 关不掉 reasoning 就退回“跟随路由默认”，不要因此让整批失败。
    const message = toErrorMessage(error)
    if (typeof generateOptions.reasoningEffort === 'string' && generateOptions.reasoningEffort !== ''
      && /reasoning|effort/i.test(message)) {
      delete generateOptions.reasoningEffort
      try {
        stream = options.streamFn(generateOptions)
      } catch (retryError) {
        throw retryError instanceof Error ? retryError : new Error(toErrorMessage(retryError))
      }
    } else {
      throw error instanceof Error ? error : new Error(message)
    }
  }

  // 兼容返回 Promise<AsyncIterable> 的包装实现。
  if (stream !== null && typeof stream === 'object' && typeof stream.then === 'function'
    && typeof stream[Symbol.asyncIterator] !== 'function') {
    stream = await raceWithSignal(stream, options.signal)
  }

  const iterable = stream
  if (iterable === null || iterable === undefined
    || (typeof iterable !== 'object' && typeof iterable !== 'function')
    || typeof iterable[Symbol.asyncIterator] !== 'function') {
    throw new Error('模型调用接口没有返回可迭代的输出流')
  }

  const iterator = iterable[Symbol.asyncIterator]()
  const textParts = []
  const blockTextParts = []
  let finishReason = null
  let drained = false

  try {
    while (true) {
      const step = await nextWithSignal(iterator, options.signal)
      if (!isRecord(step)) continue
      if (step.done === true) {
        drained = true
        break
      }
      const chunk = step.value
      if (!isRecord(chunk)) continue
      if (chunk.type === 'text-delta') {
        if (typeof chunk.text === 'string' && chunk.text !== '') textParts.push(chunk.text)
        continue
      }
      if (chunk.type === 'block-end') {
        const block = chunk.block
        if (isRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
          blockTextParts.push(block.text)
        }
        continue
      }
      if (chunk.type === 'finish') {
        // finish 是协议终止标记：记下原因后跳出，由 finally 主动关闭迭代器，
        // 让适配器有机会执行自己的清理逻辑（而不是把它挂起到 GC）。
        finishReason = isRecord(chunk.reason) ? chunk.reason : null
        break
      }
      // 其余 chunk（block-start / reasoning-delta / tool-call-delta / usage）与文本无关，忽略。
    }
  } finally {
    if (!drained) {
      // 被中止/抛错/提前看到 finish 时尽量关闭迭代器；不 await（某些实现可能永远不 resolve）。
      try {
        const returned = typeof iterator.return === 'function' ? iterator.return() : undefined
        if (returned !== null && returned !== undefined && typeof returned.then === 'function') {
          returned.then(() => undefined, () => undefined)
        }
      } catch {
        /* 关闭失败不影响结果 */
      }
    }
  }

  const failure = finishFailure(finishReason)
  if (failure !== null) throw failure
  const direct = textParts.join('')
  return direct.trim() === '' ? blockTextParts.join('') : direct
}

/* -------------------------------------------------------------------------- */
/* 缓存 / 结果小工具                                                           */
/* -------------------------------------------------------------------------- */

/**
 * 从 cache 里读一条原始记录（普通对象或 Map 都支持；只读，不修改缓存）。
 * @param {unknown} cache - 缓存对象。
 * @param {string} id - 卡片 id。
 * @returns {Record<string, unknown> | null} 缓存条目或 null。
 */
function readCacheValue(cache, id) {
  try {
    if (cache instanceof Map) {
      const value = cache.get(id)
      return isRecord(value) ? value : null
    }
    if (!isRecord(cache)) return null
    if (!Object.prototype.hasOwnProperty.call(cache, id)) return null
    const value = cache[id]
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

/**
 * 缓存命中判定：hash 必须完全相同，且已有可用的 title/summary（半坏条目重新分析）。
 * @param {unknown} cache - 缓存对象。
 * @param {string} id - 卡片 id。
 * @param {string} hash - 当前内容指纹。
 * @returns {Record<string, unknown> | null} 命中的缓存条目或 null。
 */
function findCachedEntry(cache, id, hash) {
  if (hash === '') return null
  const entry = readCacheValue(cache, id)
  if (entry === null) return null
  if (typeof entry.hash !== 'string' || entry.hash !== hash) return null
  if (typeof entry.title !== 'string' || cleanInline(entry.title) === '') return null
  if (typeof entry.summary !== 'string' || cleanInline(entry.summary) === '') return null
  return entry
}

/**
 * 复制一条缓存条目进本次结果（保持它原来的 at/model/source/importance/kind/reason，
 * 不重复花钱）。旧版缓存缺字段时按兜底规则补齐，保证宿主拿到的条目永远完整。
 * @param {Record<string, unknown>} entry - 缓存条目。
 * @param {string} hash - 当前内容指纹。
 * @param {string} fallbackModel - 缓存缺 model 时的当前模型名。
 * @returns {{ hash: string, category: string, title: string, summary: string, importance: 'important'|'keep'|'noisy', importanceKind: string, importanceReason: string, source: 'ai'|'fallback', at: number, model: string }}
 */
function copyCachedEntry(entry, hash, fallbackModel) {
  const source = entry.source === 'ai' ? 'ai' : 'fallback'
  const importance = normalizeImportance(entry.importance)
  const importanceKind = normalizeImportanceKind(entry.importanceKind) ?? inferImportanceKindFromImportance(importance)
  const importanceReason = normalizeImportanceReason(entry.importanceReason)
    || buildSpecificReason(importanceKind, entry.title)
  return {
    hash,
    category: normalizeCategoryId(entry.category),
    title: entry.title,
    summary: entry.summary,
    importance: reconcileImportance(importance, importanceKind),
    importanceKind,
    importanceReason,
    source,
    at: Number.isFinite(entry.at) ? entry.at : Date.now(),
    model: typeof entry.model === 'string' && entry.model !== '' ? entry.model : fallbackModel,
  }
}

/**
 * 构造一条写入结果集的条目（字段顺序即契约顺序）。
 *
 * 无论来源是 AI 还是 fallback，这里都统一执行一致性硬规则：kind 缺失/非法时按
 * importance 或兜底推断补齐；reason 缺失时按 kind 补默认短理由。
 *
 * @param {string} hash - 内容指纹。
 * @param {{ category: string, title: string, summary: string, importance?: string, importanceKind?: string | null, importanceReason?: string }} analysis - 分析结果。
 * @param {'ai' | 'fallback'} source - 结果来源。
 * @param {number} at - 时间戳。
 * @param {string} model - `${provider}/${model}`。
 * @returns {{ hash: string, category: string, title: string, summary: string, importance: 'important'|'keep'|'noisy', importanceKind: string, importanceReason: string, source: 'ai'|'fallback', at: number, model: string }}
 */
function buildAnalysisEntry(hash, analysis, source, at, model) {
  const importance = normalizeImportance(analysis.importance)
  const importanceKind = normalizeImportanceKind(analysis.importanceKind) ?? inferImportanceKindFromImportance(importance)
  const importanceReason = normalizeImportanceReason(analysis.importanceReason)
    || buildSpecificReason(importanceKind, analysis.title)
  return {
    hash,
    category: analysis.category,
    title: analysis.title,
    summary: analysis.summary,
    importance: reconcileImportance(importance, importanceKind),
    importanceKind,
    importanceReason,
    source,
    at,
    model,
  }
}

/** 是否有自有条目（避免误读原型链上的属性）。 */
function hasEntry(entries, id) {
  return Object.prototype.hasOwnProperty.call(entries, id)
}

/**
 * 安全写结果集：卡片 id 理论上由宿主生成，但仍防御 `__proto__` 这类特殊键。
 * @param {Record<string, object>} entries - 结果集。
 * @param {string} id - 卡片 id。
 * @param {object} entry - 条目。
 */
function putEntry(entries, id, entry) {
  if (id === '__proto__' || id === 'constructor' || id === 'prototype') {
    Object.defineProperty(entries, id, { value: entry, enumerable: true, configurable: true, writable: true })
    return
  }
  entries[id] = entry
}

/**
 * 读取模型目标（provider/model 必须同时存在，否则视为没有可用模型）。
 * @param {unknown} model - 调用方传入的 { provider, model }。
 * @returns {{ provider: string, model: string, label: string } | null} 目标或 null。
 */
function resolveModelTarget(model) {
  const source = isRecord(model) ? model : {}
  const provider = typeof source.provider === 'string' ? source.provider.trim() : ''
  const name = typeof source.model === 'string' ? source.model.trim() : ''
  if (provider === '' || name === '') return null
  return { provider, model: name, label: `${provider}/${name}` }
}

/**
 * 从「看起来像 ctx.llm」的对象里取 stream 调用器（绑定 this）。
 * @param {unknown} llm - 调用方注入的 llm。
 * @returns {((options: object) => unknown) | null} stream 调用器或 null。
 */
function resolveStreamFn(llm) {
  try {
    if (!isRecord(llm) || typeof llm.stream !== 'function') return null
    return options => llm.stream(options)
  } catch {
    return null
  }
}

/**
 * 预处理请求卡片：只保留带合法 id 的对象，按 id 去重（保持原顺序）。
 *
 * 这里刻意**不**按 maxCardsPerPass 截断：缓存命中不花钱、不占预算，应先让全部
 * 卡片命中缓存，再把「本次真正需要 AI 分析」的未命中卡片交给 buildScanBatches
 * 按 maxCardsPerPass 截断。否则超大会话里排在后面的卡片会永远被截掉、每次都
 * 轮不到分析；现在多扫几次就能渐进覆盖全部卡片。
 *
 * @param {unknown} cards - 原始卡片数组。
 * @returns {Array<{ id: string, raw: Record<string, unknown> }>} 待处理卡片。
 */
function prepareRequestedCards(cards) {
  if (!Array.isArray(cards)) return []
  const seen = new Set()
  const items = []
  for (const raw of cards) {
    if (!isRecord(raw)) continue
    let id = ''
    try {
      id = readCardId(raw)
    } catch {
      id = ''
    }
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    items.push({ id, raw })
  }
  return items
}

/* -------------------------------------------------------------------------- */
/* 主入口                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * 扫描主入口：只分析未命中缓存的卡片，分批调用注入的 `llm.stream`。
 *
 * v2 行为契约：
 * - 卡片是「按轮次的语义阶段分组卡」（kind=group / role=mixed，带 unitCount）；
 * - 命中缓存（hash 相同）直接复制条目进 `entries`（含原 importance），不发请求；
 * - 其余卡片按 `batchSize` 分批，最多 `maxConcurrentBatches` 批并发；默认 1，
 *   因为同一 session 的网关通常只允许单并发流；
 * - 每批单独超时（AbortController + setTimeout，`config.timeoutMs`）；
 * - 每批失败（模型 error/aborted finish、超时、解析完全失败、流抛错）按
 *   `config.retries` 重试，退避 `retryDelayMs * 2^(attempt-1)`；调用方 abort
 *   不重试、整次扫描抛出；重试耗尽才整批 `fallbackAnalysis`，**不 reject**；
 * - `beforeBatch`（可选）在每次尝试（含重试）开始前 await 一次；它抛错表示
 *   「现在不该发请求」，整次扫描直接抛出该错误（不做 fallback）。宿主用它
 *   等待 agent 空闲，避免同一 session 的并发流撞上网关限制；
 * - AI 正常返回但个别 id 缺失/无效 → 那些卡片走 `fallbackAnalysis`；
 * - 每批完成后回调 `onProgress({ done, total })`，`total` = 需要请求的批数；
 * - 会抛出的只有两种情况：调用方 `signal` 被 abort（抛 AbortError 或
 *   `signal.reason`），或 `beforeBatch` 抛错（原样抛出）。
 *
 * 预算语义：`maxCardsPerPass` 只限制「本次真正要发 AI 请求」的未命中卡片数，
 * 缓存命中不花钱、也不占预算。因此超大会话第一次扫描可能只分析前
 * `maxCardsPerPass` 张未命中卡片，后续扫描在前面的卡片命中缓存后继续往后覆盖，
 * 直到全部卡片都有分析结果（而不是永远截掉尾部）。
 *
 * `stats.requested` 是传入的有效卡片总数（去重后）；由于上述预算限制，
 * 当未命中卡片超过 `maxCardsPerPass` 时 `fromCache + analyzed + failed`
 * 会小于 `requested`。
 *
 * @param {{
 *   cards?: unknown,
 *   cache?: unknown,
 *   model?: unknown,
 *   llm?: unknown,
 *   config?: unknown,
 *   sessionId?: string,
 *   signal?: AbortSignal,
 *   beforeBatch?: () => Promise<void>,
 *   onProgress?: (progress: { done: number, total: number }) => void,
 * }} [options] - 扫描参数（全部可缺省，缺省时返回空结果而不是抛错）。
 * @returns {Promise<{
 *   entries: Record<string, { hash: string, category: string, title: string, summary: string, importance: 'important'|'keep'|'noisy', importanceKind: string, importanceReason: string, source: 'ai'|'fallback', at: number, model: string }>,
 *   stats: { requested: number, fromCache: number, analyzed: number, failed: number, batches: number, failedBatches: number },
 *   lastError: { batch: number, message: string } | null,
 * }>} 扫描结果。
 * @throws {Error|DOMException} 调用方 signal 被 abort 时抛取消错误；beforeBatch 抛错时原样抛出。
 */
export async function scanCards(options = {}) {
  const params = isRecord(options) ? options : {}
  const config = resolveScanConfig(params.config)
  const callerSignal = normalizeAbortSignal(params.signal)
  const onProgress = typeof params.onProgress === 'function' ? params.onProgress : null
  const beforeBatch = typeof params.beforeBatch === 'function' ? params.beforeBatch : null
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''

  /** @type {Record<string, object>} */
  const entries = {}
  const stats = {
    requested: 0,
    fromCache: 0,
    analyzed: 0,
    failed: 0,
    batches: 0,
    failedBatches: 0,
  }
  /** @type {{ batch: number, message: string } | null} */
  let lastError = null

  /** 记录批次错误：并发下以「批次号更大的那个」为准，保证结果确定。 */
  const recordError = (batchNumber, message) => {
    if (lastError === null || batchNumber >= lastError.batch) {
      lastError = { batch: batchNumber, message: message === '' ? '分析失败' : message }
    }
  }

  /**
   * 致命错误：`beforeBatch` 抛错代表「现在根本不该发请求」，按需求要中止整次扫描
   * 并原样抛出（不做 fallback）。这里同时中止其它在途批次，避免继续占用连接。
   * @type {Error | null}
   */
  let fatalError = null
  /** 在途批次的 AbortController（致命错误时统一中止）。 */
  const activeControllers = new Set()
  /**
   * 标记致命错误并中止在途批次。
   * @param {unknown} error - 原始错误。
   * @returns {Error} 规范化后的致命错误。
   */
  const raiseFatal = error => {
    const normalized = error instanceof Error ? error : new Error(toErrorMessage(error))
    if (fatalError === null) fatalError = normalized
    for (const controller of activeControllers) {
      try {
        controller.abort(fatalError)
      } catch {
        /* 已经中止过了 */
      }
    }
    return fatalError
  }

  // 先收下全部有效卡片（缓存命中不占分析预算），maxCardsPerPass 只在分批时
  // 截断「需要真正发请求」的未命中卡片。
  const items = prepareRequestedCards(params.cards)
  stats.requested = items.length
  const target = resolveModelTarget(params.model)
  const targetLabel = target === null ? '' : target.label
  const streamFn = resolveStreamFn(params.llm)

  /** 把 pending 卡片映射到原始对象（批里再按 id 找回 hash / 兜底素材）。 */
  const pendingById = new Map()
  for (const item of items) pendingById.set(item.id, item)

  /**
   * 内容指纹表：一次扫描内每张卡片只算一次。
   *
   * 注意：AI 成功、AI 失败兜底、无模型兜底三条路径都必须拿到同一个 hash ——
   * 宿主用它判断「这张卡片的分析结果是否仍然新鲜」。缓存命中路径直接复用
   * 缓存里的 hash；其余路径统一走 hashOf()。
   */
  const hashById = new Map()
  const hashOf = item => {
    const known = hashById.get(item.id)
    if (typeof known === 'string' && known !== '') return known
    let hash = ''
    try {
      hash = cardHash(item.raw)
    } catch {
      hash = ''
    }
    hashById.set(item.id, hash)
    return hash
  }

  /** 安全归一化（异常卡片退化成空卡片，仍不打断整批）。 */
  const normalizeSafely = raw => {
    try {
      return normalizeCardForScan(raw, config)
    } catch {
      return normalizeCardForScan({}, config)
    }
  }

  /** 对一张归一化卡片写兜底条目（幂等：已有条目就跳过）。 */
  const applyFallback = (normalized, at) => {
    if (normalized === null || typeof normalized !== 'object' || normalized.id === '') return
    if (hasEntry(entries, normalized.id)) return
    const item = pendingById.get(normalized.id)
    if (item === undefined) return
    const analysis = analyzeFallback(normalized)
    putEntry(entries, normalized.id, buildAnalysisEntry(hashOf(item), analysis, 'fallback', at, targetLabel))
    stats.failed += 1
  }

  /** 对一张原始卡片写兜底条目。 */
  const applyFallbackForRaw = (raw, at) => applyFallback(normalizeSafely(raw), at)

  /**
   * 把 AI 结果补齐成完整分析：kind 缺失/非法时用确定性兜底推断（绝不留给宿主 null），
   * reason 缺失时用「同 kind 的默认理由」或兜底推断出的具体理由补齐。
   * @param {Record<string, unknown>} raw - 原始卡片。
   * @param {{ category: string, title: string, summary: string, importance: string, importanceKind: string | null, importanceReason: string }} result - 解析出的 AI 结果。
   * @returns {{ category: string, title: string, summary: string, importance: string, importanceKind: string, importanceReason: string }} 完整分析。
   */
  const completeAiAnalysis = (raw, result) => {
    const fallback = analyzeFallback(normalizeSafely(raw))
    const providedKind = normalizeImportanceKind(result.importanceKind)
    const importanceKind = providedKind
      ?? inferImportanceKindForAi(normalizeImportance(result.importance), fallback.importanceKind)
    const providedReason = normalizeImportanceReason(result.importanceReason)
    // reason 必须与最终 kind 对齐：AI 没给 kind 且沿用 fallback 推断时用 fallback 的
    // 具体理由；否则用同 kind 的默认理由，避免 reason 与 kind 自相矛盾。
    const importanceReason = providedReason !== ''
      ? providedReason
      : (providedKind === null && importanceKind === fallback.importanceKind
        ? fallback.importanceReason
        : (KIND_REASON[importanceKind] ?? fallback.importanceReason))
    return {
      category: result.category,
      title: result.title,
      summary: result.summary,
      importance: reconcileImportance(result.importance, importanceKind),
      importanceKind,
      importanceReason,
    }
  }

  try {
    if (callerSignal !== null && callerSignal.aborted) throw abortErrorFrom(callerSignal)

    // ── 1. 缓存命中：hash 相同直接复制，不发请求 ─────────────────────────────
    const pendingItems = []
    for (const item of items) {
      if (callerSignal !== null && callerSignal.aborted) throw abortErrorFrom(callerSignal)
      const hash = hashOf(item)
      const cached = findCachedEntry(params.cache, item.id, hash)
      if (cached !== null) {
        putEntry(entries, item.id, copyCachedEntry(cached, hash, targetLabel))
        stats.fromCache += 1
        continue
      }
      pendingItems.push({ id: item.id, raw: item.raw })
    }

    // ── 2. 分批 ────────────────────────────────────────────────────────────
    const batches = buildScanBatches(pendingItems.map(item => item.raw), config)
    stats.batches = batches.length
    if (batches.length === 0) return { entries, stats, lastError }

    // 本次真正会进入批处理的未命中卡片。超过 maxCardsPerPass 的未命中卡片本次
    // 不处理（也不写 fallback），等下一次扫描前面的卡片命中缓存后继续覆盖。
    const processedPendingCount = batches.reduce((total, batch) => total + batch.length, 0)
    const plannedItems = pendingItems.slice(0, processedPendingCount)

    const total = batches.length
    let done = 0
    const reportProgress = () => {
      done += 1
      if (onProgress === null) return
      try {
        onProgress({ done, total })
      } catch {
        /* 进度回调抛错不能影响扫描本身 */
      }
    }

    // ── 3. 没有可用模型/调用接口：全部确定性兜底，不抛错 ────────────────────
    if (target === null || streamFn === null) {
      const message = target === null ? '没有可用的分析模型（缺少 provider/model）' : '模型调用接口不可用（缺少 llm.stream）'
      for (let index = 0; index < batches.length; index += 1) {
        const at = Date.now()
        for (const raw of batches[index]) applyFallbackForRaw(raw, at)
        stats.failedBatches += 1
        reportProgress()
      }
      recordError(1, message)
      return { entries, stats, lastError }
    }

    // ── 4. 执行单批：独立超时 + 重试 + 独立失败兜底 ─────────────────────────
    /**
     * 分析一批卡片：每次尝试独立超时；失败按 config.retries 重试（指数退避），
     * 重试耗尽才整批兜底。除调用方 abort / beforeBatch 抛错外不向外抛错。
     * @param {unknown[]} batchRaws - 本批原始卡片。
     * @param {number} batchNumber - 批次号（1 开始，用于 lastError）。
     */
    const runBatch = async (batchRaws, batchNumber) => {
      throwIfAborted(callerSignal)
      if (fatalError !== null) throw fatalError
      const totalAttempts = config.retries + 1

      for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
        throwIfAborted(callerSignal)
        if (fatalError !== null) throw fatalError

        // 每次尝试（含重试）开始前都先 await 一次宿主钩子：同 session 的网关
        // 通常只允许单并发流，宿主用它等 agent 空闲再发请求。
        // 钩子抛错 → 整次扫描抛出该错误（这是「不该发请求」，不是单批失败）。
        if (beforeBatch !== null) {
          try {
            await beforeBatch()
          } catch (error) {
            if (callerSignal !== null && callerSignal.aborted) throw abortErrorFrom(callerSignal)
            throw raiseFatal(error)
          }
          throwIfAborted(callerSignal)
          if (fatalError !== null) throw fatalError
        }

        const controller = new AbortController()
        activeControllers.add(controller)
        let timedOut = false
        const handleCallerAbort = () => {
          try {
            controller.abort(callerSignal === null ? undefined : callerSignal.reason)
          } catch {
            try {
              controller.abort()
            } catch {
              /* 已经中止过了 */
            }
          }
        }
        if (callerSignal !== null) callerSignal.addEventListener('abort', handleCallerAbort, { once: true })
        const timer = setTimeout(() => {
          timedOut = true
          const error = new Error(`分析请求超时（超过 ${config.timeoutMs}ms）`)
          error.name = 'TimeoutError'
          try {
            controller.abort(error)
          } catch {
            /* 已经中止过了 */
          }
        }, config.timeoutMs)

        try {
          const normalizedBatch = batchRaws.map(normalizeSafely)
          const expectedIds = normalizedBatch.map(card => card.id).filter(id => id !== '')
          const prompt = buildScanPrompt(batchRaws, config)
          const text = await collectModelText({
            streamFn,
            target,
            prompt,
            maxTokens: config.maxTokens,
            temperature: config.temperature,
            reasoningEffort: config.reasoningEffort,
            signal: controller.signal,
            sessionId,
          })
          if (fatalError !== null) throw fatalError
          const parsed = parseScanResponse(text, expectedIds)
          if (parsed.results.length === 0) throw new Error('模型输出中没有任何可用的卡片分析结果')

          const at = Date.now()
          for (const result of parsed.results) {
            const item = pendingById.get(result.id)
            if (item === undefined || hasEntry(entries, result.id)) continue
            // v13 确定性后处理：交付/验证结论识别 + 理由具体化（解析后、写 entry 前）。
            const analysis = postprocessDeliveryAnalysis(completeAiAnalysis(item.raw, result))
            putEntry(entries, result.id, buildAnalysisEntry(hashOf(item), analysis, 'ai', at, targetLabel))
            stats.analyzed += 1
          }
          // AI 正常返回但个别 id 缺失/无效：这些卡片确定性兜底（不算整批失败）。
          for (const id of parsed.invalid) {
            const item = pendingById.get(id)
            if (item === undefined || hasEntry(entries, id)) continue
            applyFallback(normalizeSafely(item.raw), at)
          }
          reportProgress()
          return
        } catch (error) {
          // 调用方主动取消：整次扫描抛出，让上层区分「取消」与「失败」；不重试。
          if (callerSignal !== null && callerSignal.aborted) throw abortErrorFrom(callerSignal)
          // 其它批次触发的致命错误（beforeBatch 抛错）：同样中止，不做兜底。
          if (fatalError !== null) throw fatalError
          const failureMessage = timedOut ? `分析请求超时（超过 ${config.timeoutMs}ms）` : toErrorMessage(error)
          if (attempt < totalAttempts) {
            // 指数退避：retryDelayMs * 2^(attempt-1)；abort 会立刻打断等待。
            await sleepWithSignal(config.retryDelayMs * 2 ** (attempt - 1), callerSignal)
            throwIfAborted(callerSignal)
            continue
          }
          // 重试耗尽：整批兜底，不 reject。
          const at = Date.now()
          for (const raw of batchRaws) applyFallbackForRaw(raw, at)
          stats.failedBatches += 1
          recordError(
            batchNumber,
            config.retries > 0 ? `${failureMessage}（已尝试 ${attempt} 次仍失败）` : failureMessage,
          )
          reportProgress()
          return
        } finally {
          clearTimeout(timer)
          activeControllers.delete(controller)
          if (callerSignal !== null) {
            try {
              callerSignal.removeEventListener('abort', handleCallerAbort)
            } catch {
              /* 忽略 */
            }
          }
        }
      }
    }

    // ── 5. 并发调度：最多 maxConcurrentBatches 个 worker 抄同一份批次队列 ────
    let cursor = 0
    const worker = async () => {
      while (true) {
        if (fatalError !== null) throw fatalError
        throwIfAborted(callerSignal)
        const index = cursor
        cursor += 1
        if (index >= total) return
        await runBatch(batches[index], index + 1)
      }
    }
    const workerCount = Math.max(1, Math.min(config.maxConcurrentBatches, total))
    const workers = []
    for (let index = 0; index < workerCount; index += 1) workers.push(worker())
    const settled = await Promise.allSettled(workers)

    // beforeBatch 抛错 = 致命错误：整次扫描抛出（不做 fallback）。
    if (fatalError !== null) throw fatalError

    // worker 理论上只会因「调用方 abort / 致命错误」reject；其余情况这里再兜一层。
    const rejected = settled.find(result => result.status === 'rejected')
    if (rejected !== undefined) {
      if (callerSignal !== null && callerSignal.aborted) throw abortErrorFrom(callerSignal)
      recordError(stats.batches, toErrorMessage(rejected.reason))
    }
    throwIfAborted(callerSignal)

    // 兜底：本次计划处理的卡片若因意外没有写入结果，都补一份确定性分析
    //（正常情况下为空操作；被 maxCardsPerPass 有意跳过的卡片不在此列）。
    const at = Date.now()
    for (const item of plannedItems) {
      if (hasEntry(entries, item.id)) continue
      applyFallback(normalizeSafely(item.raw), at)
    }
    return { entries, stats, lastError }
  } catch (error) {
    // 调用方取消：按契约抛出（AbortError 或 signal.reason）。
    if (callerSignal !== null && callerSignal.aborted) throw abortErrorFrom(callerSignal)
    // beforeBatch 抛错：按契约抛出该错误（不做 fallback）。
    if (fatalError !== null) throw fatalError
    // 最后兜底：其它意外异常不能让整次扫描 reject。
    const message = toErrorMessage(error)
    if (lastError === null) lastError = { batch: Math.min(1, stats.batches), message }
    const at = Date.now()
    for (const item of items) {
      if (hasEntry(entries, item.id)) continue
      applyFallback(normalizeSafely(item.raw), at)
    }
    return { entries, stats, lastError }
  }
}
