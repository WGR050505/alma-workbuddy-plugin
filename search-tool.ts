/**
 * WorkBuddy web search as an Alma AI tool.
 *
 * Alma has no public search-provider registration API for plugins, so the
 * engine's own WorkBuddy search provider is exposed as a regular tool. It uses
 * the signed-in WorkBuddy account and returns structured snippets with links
 * by default, without changing Alma's search settings.
 */
import { REGION_LABEL, type RegionStack, type Region } from './region'

interface SearchDeps {
  context: any
  stacks: Partial<Record<Region, RegionStack>>
  engine: any
  logger: any
  agentic?: () => boolean
  maxContentChars?: () => number
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function registerSearchTool(deps: SearchDeps): Array<{ dispose(): void }> {
  const { context, stacks, engine, logger } = deps
  if (typeof engine?.createWorkBuddySearchProvider !== 'function') return []
  const provider = engine.createWorkBuddySearchProvider({
    resolveCredential: async (llmProvider?: string) => {
      const preferred: Region | undefined = typeof llmProvider === 'string'
        ? (/global/i.test(llmProvider) ? 'global' : (/workbuddy/i.test(llmProvider) ? 'cn' : undefined))
        : undefined
      const order: Region[] = preferred === undefined ? ['cn', 'global'] : [preferred, preferred === 'cn' ? 'global' : 'cn']
      let lastError: unknown
      for (const region of order) {
        const stack = stacks[region]
        if (!stack) continue
        try { return await stack.resolveCredential() } catch (error) { lastError = error }
      }
      throw lastError ?? new Error('没有可用的 WorkBuddy 登录账号，请先在 WorkBuddy 桌面端登录或扫码登录')
    },
    refreshToken: async (credential: any) => {
      const region: Region = String(credential?.domain ?? '').includes('workbuddy.ai') ? 'global' : 'cn'
      const stack = stacks[region]
      if (!stack) throw new Error('没有可用的 WorkBuddy 连接')
      return await stack.refreshAfterSessionDead(credential)
    },
    cnBase: () => '',
    agentic: () => deps.agentic?.() === true,
    maxContentChars: () => deps.maxContentChars?.() ?? 30000,
    logger,
  })
  const tool = context.tools.register('search', {
    description:
      '用 WorkBuddy 登录账号联网搜索网页，返回结构化摘要和来源链接。默认使用快速摘要模式，不调用对话模型。'
      + '需要最新信息、新闻、网页资料时可用；query 写具体关键词，maxResults 省略时返回引擎默认数量。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词或问题' },
        region: { type: 'string', enum: ['cn', 'global'], description: '使用哪个区域的 WorkBuddy 账号搜索，省略时自动选择' },
        maxResults: { type: 'number', description: '最多返回多少条结果，建议 3–10' },
      },
      required: ['query'],
    },
    execute: async (params: any) => {
      const query = typeof params?.query === 'string' ? params.query.trim() : ''
      if (query === '') return { ok: false, error: '缺少 query' }
      const region = params?.region === 'cn' || params?.region === 'global' ? params.region : undefined
      const maxResults = Number.isFinite(params?.maxResults) ? Math.max(1, Math.min(10, Math.trunc(Number(params.maxResults)))) : undefined
      const request: Record<string, unknown> = { query, ...(maxResults === undefined ? {} : { maxResults }) }
      if (region !== undefined) request.llmProvider = region === 'global' ? 'workbuddy-global' : 'workbuddy'
      try {
        const result = await provider.search(request)
        return { ok: true, region: region ?? 'auto', result }
      } catch (error) {
        logger.warn('[workbuddy] search tool failed: ' + messageOf(error))
        return { ok: false, error: messageOf(error) }
      }
    },
  })
  return [tool]
}
