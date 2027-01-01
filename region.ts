/**
 * 一个区域（国内版或国际版）的连接栈。
 *
 * 每个区域各自持有一套凭据仓库、上游客户端、模型目录和 shim，与 DSH 插件里两个
 * 供应商各自独立的方式一致：两个区域的账号、网关和模型目录互不相干。
 *
 * 这里不实现任何协议。所有与 WorkBuddy 通信的代码都来自 dsh-connect-workbuddy
 * 的构建产物（见 engine.ts），本文件只负责把它组装起来，并翻译成 Alma 认识的形状。
 */

import { promoLabel } from './promo'
import { registerRelay, unregisterRelay } from './relay'
import { activateGrowth } from './growth-acp'
import { aggregateChatSse } from './sse'

export type Region = 'cn' | 'global'

export interface RegionAdvancedOptions {
  usageIdentity?: boolean
  keepPromptLast?: boolean
  sessionTitle?: { enabled: boolean; model: string }
  extraInjectedPrefixes?: string[]
}

export const REGION_LABEL: Record<Region, string> = { cn: '国内版', global: '国际版' }

/** What the engine reports about one answered request. */
export interface RequestUsage {
  promptTokens?: number
  completionTokens?: number
  cachedTokens?: number
  /** Credits the upstream billed for this request. Absent when the stream did not say. */
  credit?: number
}

export interface RegionEvents {
  /** Fired after the upstream answered, with the counts it reported. */
  onUsage?: (usage: RequestUsage, accountId?: string) => void
  /** Fired for every attempt the upstream refused, before any retry. */
  onAccountFailure?: (accountId: string, failure: { status: number, kind: string, message: string, modelId?: string }) => void
  /** Fired with the shape of the thinking text of each answered request. */
  onReasoningTrace?: (trace: ReasoningTrace) => void
  /** Called before the first attempt of a request, to point the engine at the account that should serve. */
  prepareAccount?: (signal?: AbortSignal, modelId?: string) => Promise<void | number>
  /** Called after a failed attempt, for the next pool account to try; undefined when none is left. */
  failoverAccount?: (triedAccountIds: readonly string[], modelId?: string) => Promise<any | undefined>
  /** Asked after failover found no account, for a line explaining why. */
  failoverShortfall?: () => Promise<string | { message: string, transient: boolean } | undefined>
}

/** One account the engine found on this machine. Carries no token. */
export interface RegionAccount {
  id: string
  /** The account's display name; empty when the desktop app recorded none. */
  name: string
  /** Whether the login came from the WorkBuddy desktop app or from the DSH plugin's own vault. */
  source: 'desktop' | 'dsh'
  /** Who the login belongs to: the desktop app, the DSH plugin, an import, or unknown. */
  owner: 'plugin' | 'desktop' | 'import' | 'unknown'
  expiresAtMs?: number
  issuedAtMs?: number
  enterprise?: boolean
}

/** One model as Alma describes a provider's models. */
export interface ProviderModel {
  id: string
  name: string
  description: string
  contextWindow: number
  maxOutputTokens: number
  /** Official promotion or access-tier label currently attached to the model. */
  promoLabel?: string
  /** The model's credit multiplier; absent when the upstream gave none. */
  creditMultiplier?: number
  capabilities: {
    streaming: boolean
    reasoning: boolean
    functionCalling: boolean
    vision: boolean
    reasoningLevels?: string[]
  }
}

/** Shapes of the thinking text one upstream answer carried, for the plugin's log only. */
export interface ReasoningTrace {
  /** Stream frames that carried thinking text. */
  frames: number
  /** Thinking characters across all frames. */
  chars: number
  /** Frames whose thinking text contains a line break of its own. */
  framesWithLineBreak: number
  /** Line breaks found inside the thinking text. */
  newlines: number
  /** How many different response ids the frames carry; one is the usual answer. */
  distinctIds: number
  /** Which field names carried the thinking text. */
  fields: string[]
}

/**
 * Copy one streamed answer and measure the shape of its thinking text, while the
 * answer itself continues to the engine unchanged.
 */
export async function traceReasoning(response: Response): Promise<{ response: Response, trace: Promise<ReasoningTrace> }> {
  if (!response.body) throw new Error('连接引擎返回了空的响应体')
  const [forTrace, forEngine] = response.body.tee()
  const trace = (async (): Promise<ReasoningTrace> => {
    const result: ReasoningTrace = { frames: 0, chars: 0, framesWithLineBreak: 0, newlines: 0, distinctIds: 0, fields: [] }
    const ids = new Set<string>()
    const decoder = new TextDecoder()
    let buffer = ''
    for await (const chunk of forTrace as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk as Uint8Array, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (data === '' || data === '[DONE]') continue
        let parsed: any
        try {
          parsed = JSON.parse(data)
        } catch {
          continue
        }
        const delta = parsed?.choices?.[0]?.delta
        if (!delta || typeof delta !== 'object') continue
        let carried = false
        for (const field of ['reasoning_content', 'reasoning', 'reasoning_text']) {
          const text = delta[field]
          if (typeof text !== 'string' || text === '') continue
          carried = true
          result.chars += text.length
          const newlines = text.split('\n').length - 1
          result.newlines += newlines
          if (newlines > 0) result.framesWithLineBreak += 1
          if (!result.fields.includes(field)) result.fields.push(field)
        }
        if (!carried) continue
        result.frames += 1
        if (typeof parsed.id === 'string') ids.add(parsed.id)
      }
    }
    result.distinctIds = ids.size
    return result
  })()
  return {
    response: new Response(forEngine, { status: response.status, statusText: response.statusText, headers: response.headers }),
    trace,
  }
}

/** Field names a chat stream may use for thinking text. */
const THINKING_FIELDS = ['reasoning_content', 'reasoning', 'reasoning_text'] as const

/** An empty frame that carries no text; sent only to keep the connection active. */
const HEARTBEAT_FRAME = '{"choices":[{"index":0,"delta":{},"finish_reason":""}]}'

/** How long thinking text may be held back before the connection is told it is still alive. */
const THINKING_HEARTBEAT_MS = 15_000

/**
 * Join the thinking text of one streamed answer into as few frames as possible.
 *
 * Alma keeps every frame that carries thinking text as a separate piece and shows
 * each piece on its own line, so a frame-by-frame stream reads as one line per
 * fragment, sometimes breaking in the middle of a word. Measured on 2026-12-30:
 * an answer arrived as 119 fragments holding 2 line breaks and was stored as 119
 * pieces.
 *
 * Thinking frames are therefore held back and sent as one frame, right before the
 * first frame of the answer itself (text, a tool call or the end marker). The text
 * is not changed, only grouped. While nothing is sent, an empty frame goes out now
 * and then so the connection is not treated as stalled.
 */
export function coalesceThinking(response: Response): Response {
  if (!response.body) return response
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()

  let buffer = ''
  let heldField: typeof THINKING_FIELDS[number] | undefined
  let heldText = ''
  let heldChunk: any
  let heartbeat: ReturnType<typeof setInterval> | undefined

  const stopHeartbeat = (): void => {
    if (heartbeat === undefined) return
    clearInterval(heartbeat)
    heartbeat = undefined
  }

  const flush = (enqueue: (chunk: Uint8Array) => void): void => {
    stopHeartbeat()
    if (heldField === undefined) return
    const choice = heldChunk.choices[0]
    const frame = { ...heldChunk, choices: [{ ...choice, delta: { [heldField]: heldText }, finish_reason: '' }] }
    enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
    heldField = undefined
    heldText = ''
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const enqueue = (chunk: Uint8Array): void => controller.enqueue(chunk)

      const handle = (block: string): void => {
        const dataLines = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart())
        let chunk: any
        try {
          chunk = dataLines.length === 0 ? undefined : JSON.parse(dataLines.join('\n'))
        } catch {
          chunk = undefined
        }
        const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : undefined
        const delta = choice?.delta
        const carriesAnswer = (typeof delta?.content === 'string' && delta.content !== '')
          || (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0)
          || Boolean(choice?.finish_reason)
        const field = THINKING_FIELDS.find((name) => typeof delta?.[name] === 'string')
        if (!carriesAnswer && field !== undefined) {
          if (heldField === undefined) {
            heldField = field
            heldChunk = chunk
            heldText = ''
            heartbeat = setInterval(() => enqueue(encoder.encode(`data: ${HEARTBEAT_FRAME}\n\n`)), THINKING_HEARTBEAT_MS)
          }
          heldText += delta[field]
          return
        }
        flush(enqueue)
        enqueue(encoder.encode(block))
      }

      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let boundary = /\r?\n\r?\n/.exec(buffer)
          while (boundary !== null) {
            const end = boundary.index + boundary[0].length
            handle(buffer.slice(0, end))
            buffer = buffer.slice(end)
            boundary = /\r?\n\r?\n/.exec(buffer)
          }
        }
        buffer += decoder.decode()
        if (buffer.trim() !== '') handle(buffer)
        flush(enqueue)
        controller.close()
      } catch (error) {
        controller.error(error)
      } finally {
        stopHeartbeat()
      }
    },
    cancel(reason) {
      stopHeartbeat()
      return reader.cancel(reason)
    },
  })

  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers })
}

interface RegionLogger {
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

/** Thinking levels Alma's composer offers, in its own vocabulary and order. */
const ALMA_REASONING_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']

/** How long a "has a usable login" answer is reused before the credentials are read again. */
const CREDENTIAL_CHECK_TTL_MS = 30_000

function growthReason(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error ?? '')).replace(/\s+/g, ' ').trim()
  if (/no active buddy/i.test(text)) return '该账号尚未领养 Buddy'
  if (/read[- ]?only/i.test(text)) return '该账号凭据是只读的，不能执行旅行写入'
  if (/expired|sign in again|session revoked|12153|\b401\b|登录已失效/i.test(text)) return '登录已失效，请重新登录该账号'
  if (/daily|quota|limit|名额/i.test(text)) return '今日次数或名额已用完'
  return text ? text.slice(0, 120) : '未知错误'
}

export class RegionStack {
  readonly region: Region
  private readonly engine: any
  private readonly client: any
  private readonly store: any
  private readonly catalog: any
  private readonly shim: any
  private readonly logger: RegionLogger
  private readonly events: RegionEvents
  private readonly advanced: RegionAdvancedOptions
  private origin = ''
  private relayOrigin = ''
  private credentialKnown = false
  private credentialCheckedAt = 0

  constructor(engine: any, region: Region, logger: RegionLogger, events: RegionEvents = {}, advanced: RegionAdvancedOptions = {}) {
    this.region = region
    this.engine = engine
    this.logger = logger
    this.events = events
    this.advanced = advanced

    const warn = (message: string): void => logger.warn(`[workbuddy:${region}] ${message}`)
    // stableConversationId and globalCatalogMode mirror the DSH plugin's defaults:
    // the first keeps a request's conversation key stable, which the DSH project
    // measured as a large prompt-cache gain; the second is its current catalog policy.
    this.client = new engine.WorkBuddyUpstreamClient(warn, { stableConversationId: true, usageIdentity: advanced.usageIdentity === true }, { globalCatalogMode: 'desktop' })
    this.store = new engine.WorkBuddyCredentialStore({
      region,
      refresh: (credential: any) => this.client.refreshToken(credential),
      // Never renew a still-valid login from here. The DSH plugin may be holding the
      // same login, and two processes rotating one refresh token can invalidate it.
      earlyRefreshEnabled: () => false,
    })
    this.catalog = new engine.WorkBuddyCatalog(region)
    // The engine keeps the real client for everything else; only its chat stream is
    // routed through a measuring copy, so the thinking text can be examined without
    // changing a byte of what the engine reads.
    const measured = Object.create(this.client)
    measured.chatStream = async (...args: unknown[]) => {
      const envelope = await this.client.chatStream(...args)
      if (envelope?.ok !== true || !envelope.response?.body) return envelope
      const { response, trace } = await traceReasoning(envelope.response)
      trace.then((measuredTrace) => this.events.onReasoningTrace?.(measuredTrace)).catch(() => undefined)
      return { ...envelope, response }
    }
    this.shim = engine.createWorkBuddyShim({
      store: this.store,
      client: measured,
      catalog: this.catalog,
      logger: { warn, error: (message: string) => logger.error(`[workbuddy:${region}] ${message}`) },
      channelPerturbation: 'failure',
      keepPromptLast: advanced.keepPromptLast === true,
      extraInjectedPrefixes: advanced.extraInjectedPrefixes ?? [],
      sessionTitle: { enabled: advanced.sessionTitle?.enabled === true, model: advanced.sessionTitle?.model || 'wb-lite' },
      onUpstreamUsage: (usage: RequestUsage, accountId?: string) => this.events.onUsage?.(usage, accountId),
      onAccountFailure: (accountId: string, failure: { status: number, kind: string, message: string, modelId?: string }) =>
        this.events.onAccountFailure?.(accountId, failure),
      prepareAccount: events.prepareAccount,
      failoverAccount: events.failoverAccount,
      failoverShortfall: events.failoverShortfall,
    })
  }

  /** Start the local endpoint. Resolves when it is accepting requests. */
  async start(): Promise<void> {
    await this.shim.ready
    this.origin = this.shim.baseUrl()
    this.relayOrigin = await registerRelay(this.region, this.origin, this.shim.token())
  }

  /** Stop the local endpoint and drop its open connections. */
  async stop(): Promise<void> {
    unregisterRelay(this.region, this.origin, this.shim.token())
    try {
      await this.shim.close()
    } catch {
      // Closing during shutdown is best effort.
    }
  }

  /** The OpenAI-compatible base URL Alma's model client should call. */
  baseUrl(): string {
    return `${this.relayOrigin || this.origin}/v1`
  }

  /** The shared secret the local endpoint requires. It lives in memory only. */
  token(): string {
    return this.shim.token()
  }

  /**
   * The account's remaining credits, as WorkBuddy reports them.
   *
   * A read-only request that costs no credits. It fails when no login is
   * available for the region.
   */
  async readCredits(): Promise<number> {
    const credential = await this.store.resolve()
    const credits = await this.client.fetchCredits(credential)
    const total = Number(credits?.total)
    if (!Number.isFinite(total)) throw new Error('WorkBuddy 返回的余额无法识别')
    return total
  }

  /** One account's remaining credits, whether or not it is the one in use. */
  async readCreditsFor(accountId: string): Promise<number> {
    const credential = await this.store.credentialFor(accountId)
    if (credential === undefined) throw new Error('没有找到这个账号的登录信息')
    const total = Number((await this.client.fetchCredits(credential))?.total)
    if (!Number.isFinite(total)) throw new Error('WorkBuddy 返回的余额无法识别')
    return total
  }

  /**
   * The fetch Alma's model client uses instead of the global one.
   *
   * It adds the local endpoint's secret, and it turns a non-streaming request
   * into a streaming one: the engine only answers with a stream, so the reply is
   * collected back into one JSON object for callers that asked for plain JSON.
   */
  readonly defaultEfforts = new Map<string, string>()

  readonly fetch: typeof globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const headers = new Headers(init?.headers)
    headers.set('Authorization', `Bearer ${this.shim.token()}`)

    let body = init?.body
    let collect = false
    if (typeof body === 'string' && /\/chat\/completions\/?$/.test(url)) {
      try {
        const parsed = JSON.parse(body)
        if (parsed && typeof parsed === 'object') {
          // The engine predates the max_completion_tokens rename.
          if (parsed.max_completion_tokens !== undefined && parsed.max_tokens === undefined) {
            parsed.max_tokens = parsed.max_completion_tokens
            delete parsed.max_completion_tokens
          }
          const effort = this.defaultEfforts.get(parsed.model)
          if (effort && !Object.hasOwn(parsed, 'reasoning_effort') && !Object.hasOwn(parsed, 'reasoning')) parsed.reasoning_effort = effort
          if (parsed.stream !== true) {
            parsed.stream = true
            collect = true
          }
          body = JSON.stringify(parsed)
        }
      } catch {
        // Not JSON: send it unchanged and let the endpoint answer.
      }
    }

    const response = await globalThis.fetch(url, { ...init, body, headers })
    if (!response.ok) return response
    // A collected reply is assembled from the whole stream and already holds the
    // thinking text as one string; only a streamed one is grouped frame by frame.
    return collect ? aggregateChatSse(response) : coalesceThinking(response)
  }

  /** Accounts the engine found for this region, without any token material. */
  async accounts(): Promise<RegionAccount[]> {
    const choices = await this.store.accounts()
    return (Array.isArray(choices) ? choices : []).map((choice: any) => ({
      id: String(choice.id),
      name: typeof choice.accountName === 'string' ? choice.accountName : '',
      source: choice.source === 'dsh' ? 'dsh' : 'desktop',
      owner: ['plugin', 'desktop', 'import'].includes(choice.credentialOwner) ? choice.credentialOwner : 'unknown',
      ...(Number.isFinite(choice.tokenExpiresAtMs) ? { expiresAtMs: choice.tokenExpiresAtMs } : {}),
      ...(Number.isFinite(choice.credentialIssuedAtMs) ? { issuedAtMs: choice.credentialIssuedAtMs } : {}),
      ...(choice.enterprise === true ? { enterprise: true } : {}),
    }))
  }

  /** Remove one account from this region's plugin view; desktop auth stays untouched. */
  async removeAccount(accountId: string): Promise<boolean> {
    return await this.store.removeAccount(accountId) === true
  }

  /** Clear dismissed accounts so a later scan lists local desktop logins again. */
  async clearDismissals(): Promise<boolean> {
    return typeof this.store.clearDismissals === 'function' ? await this.store.clearDismissals() === true : false
  }

  /** Real-volume probe for one account and model. The engine owns the request shape. */
  async probeAccount(accountId: string, modelId: string): Promise<{ ok: boolean; status: number; outcome: string }> {
    const credential = await this.store.credentialFor(accountId)
    if (!credential) return { ok: false, status: 0, outcome: 'unavailable' }
    const result = await this.engine.probeModel({ client: this.client, credential, modelId, inputTokens: this.engine.DEFAULT_PROBE_INPUT_TOKENS, nowMs: Date.now(), signal: AbortSignal.timeout(120000) })
    return { ok: result?.outcome === 'ok', status: Number(result?.status ?? 0), outcome: String(result?.outcome ?? 'unavailable') }
  }

  /** Real-volume probe for the currently selected account and model. */
  async probeCurrent(modelId: string): Promise<{ ok: boolean; status: number; outcome: string }> {
    const credential = await this.store.resolve()
    const result = await this.engine.probeModel({ client: this.client, credential, modelId, inputTokens: this.engine.DEFAULT_PROBE_INPUT_TOKENS, nowMs: Date.now(), signal: AbortSignal.timeout(120000) })
    return { ok: result?.outcome === 'ok', status: Number(result?.status ?? 0), outcome: String(result?.outcome ?? 'unavailable') }
  }

  /** Refresh a plugin-owned credential when it is inside the early-renewal window. */
  async refreshIfExpiring(accountId: string): Promise<boolean> {
    const credential = await this.store.credentialFor(accountId)
    if (!credential || !credential.refreshToken || !Number.isFinite(credential.expiresAtMs) || credential.expiresAtMs <= 0) return false
    const now = Date.now()
    const issued = Number.isFinite(credential.lastRefreshAtMs) ? credential.lastRefreshAtMs : 0
    const lifetime = issued > 0 && credential.expiresAtMs > issued ? credential.expiresAtMs - issued : 0
    const margin = Math.min(5 * 86400000, lifetime > 0 ? lifetime * 0.25 : 5 * 86400000)
    if (credential.expiresAtMs > now + margin) return false
    await this.store.refreshNow(credential, 'alma-expiry-refresh')
    return true
  }

  /** Choose which account serves this region. No id means: follow the desktop app's current login. */
  selectAccount(accountId: string | undefined): void {
    this.store.selectAccount(accountId === undefined || accountId === '' ? undefined : accountId)
  }

  /** Point the engine at one pool account for the next request, or clear the rotation. */
  setRotatedAccount(accountId: string | undefined): void {
    this.store.setRotatedAccount(accountId)
  }

  /** The pool account the engine last rotated to, if any. */
  rotatedAccount(): string | undefined {
    return this.store.rotatedAccount()
  }

  /** Toggle the client-identity header format on the live client. */
  setUsageIdentity(enabled: boolean): void {
    if (this.client?.baseIdentity && typeof this.client.baseIdentity === 'object') this.client.baseIdentity.usageIdentity = enabled === true
  }

  /** Credentials available to the optional local CodeBuddy CLI bridge. */
  async cliCredentials(): Promise<Array<{ token: string; expiresAtMs: number }>> {
    const list: any[] = await this.store.accounts().catch(() => [])
    const out: Array<{ token: string; expiresAtMs: number }> = []
    for (const account of Array.isArray(list) ? list : []) {
      const credential = await this.store.credentialFor(account.id).catch(() => undefined)
      if (credential?.accessToken) out.push({ token: String(credential.accessToken), expiresAtMs: Number(credential.expiresAtMs) || 0 })
    }
    return out.sort((left, right) => right.expiresAtMs - left.expiresAtMs)
  }

  /** Resolve the credential that would serve the next request. */
  async resolveCredential(): Promise<any> {
    return await this.store.resolve()
  }

  /** Refresh a credential after the upstream reports its session as dead. */
  async refreshAfterSessionDead(credential: any): Promise<any> {
    return await this.store.refreshAfterSessionDead(credential)
  }

  /** A pool account's credential, ready to use. Undefined when its login is not on this machine. */
  async poolCredential(accountId: string): Promise<any | undefined> {
    return this.store.credentialForUse(accountId)
  }

  /** Save a login that was just signed in or imported into this region's own vault. Returns its account id. */
  async addAccount(credential: Record<string, unknown>, owner: 'plugin' | 'import'): Promise<string> {
    return this.store.addOAuthAccount(credential, owner)
  }

  async checkin(accountId: string, claim = false, reserve?: () => Promise<boolean>): Promise<string> {
    if (this.region !== 'cn') return '该区域不支持签到'
    let credential
    try { credential = await this.store.credentialForUse(accountId) } catch (error) { return '登录不可用：' + growthReason(error) }
    if (!credential || !Number.isFinite(credential.expiresAtMs) || credential.expiresAtMs <= Date.now()) return '登录不可用，请重新登录'
    if (credential.enterpriseId) return '企业账号不支持个人签到'
    const status = await this.client.fetchCheckinStatus(credential).catch(() => undefined)
    if (!status) return '签到状态读取失败，请稍后重试'
    if (status.todayCheckedIn === true) return '今日已签到'
    if (status.active !== true || status.todayCheckedIn !== false) return '暂无可领取的签到奖励'
    if (!claim) return '今日未签到'
    if (reserve && !await reserve()) return '本地记录今天已自动尝试过，结果未确认；请点「查看签到状态」或手动重试'
    try {
      await this.client.claimDailyCheckin(credential)
      return '签到成功'
    } catch {
      return '领取结果未确认，请先刷新签到状态'
    }
  }

  // ---- Media (image and video generation) ------------------------------------

  /** Light up today's growth heatmap through one console ACP session (idempotent). */
  async growthActivate(accountId: string, modelId: string): Promise<{ status: string; score?: number; reason?: string }> {
    let credential
    try { credential = await this.store.credentialForUse(accountId) } catch (error) { return { status: 'failed', reason: growthReason(error) } }
    if (!credential) return { status: 'failed', reason: '登录不可用，请重新登录' }
    if (credential.enterpriseId) return { status: 'failed', reason: '企业账号不支持个人成长中心' }
    const host = String(credential.domain ?? '').includes('workbuddy.ai') ? 'https://www.workbuddy.ai' : 'https://www.codebuddy.cn'
    try {
      return await activateGrowth({
        base: host,
        accessToken: credential.accessToken,
        origin: host,
        model: modelId,
        heatmap: async () => {
          const cell = await this.client.fetchGrowthToday(credential)
          return cell === undefined ? undefined : { isActive: cell.isActive === true, score: cell.score ?? 0 }
        },
      })
    } catch (error) {
      return { status: 'failed', reason: growthReason(error) }
    }
  }

  /** Read benefit campaigns for one account. */
  async growthBenefits(accountId: string): Promise<any> {
    let credential
    try { credential = await this.store.credentialForUse(accountId) } catch (error) { return { error: growthReason(error) } }
    if (!credential) return { error: '登录不可用，请重新登录' }
    if (credential.enterpriseId) return { error: '企业账号不支持个人福利活动' }
    const benefits = await this.client.fetchBenefits(credential).catch(() => undefined)
    return Array.isArray(benefits) ? { benefits } : { error: '福利状态读取失败' }
  }

  /** Read then claim each currently claimable benefit for one account. */
  async claimAvailableBenefits(accountId: string): Promise<any> {
    let credential
    try { credential = await this.store.credentialForUse(accountId) } catch (error) { return { error: growthReason(error), claimed: [] } }
    if (!credential) return { error: '登录不可用，请重新登录', claimed: [] }
    if (credential.enterpriseId) return { error: '企业账号不支持个人福利活动', claimed: [] }
    const before = await this.client.fetchBenefits(credential)
    const claimable = before.filter((item: any) => item?.active === true && item?.claimed !== true)
    const claimed: string[] = []
    for (const item of claimable) {
      await this.client.claimBenefit(credential, item.kind)
      claimed.push(String(item.kind))
    }
    return { claimed }
  }

  /** Growth-center snapshot for one account: heatmap, streak and Buddy travel. */
  async growthStatus(accountId: string): Promise<any> {
    if (this.region !== 'cn') return { error: '国际版不支持成长中心' }
    let credential
    try { credential = await this.store.credentialForUse(accountId) } catch (error) { return { error: growthReason(error) } }
    if (!credential) return { error: '登录不可用，请重新登录' }
    if (credential.enterpriseId) return { error: '企业账号不支持个人成长中心' }
    const [today, streak, travel] = await Promise.all([
      this.client.fetchGrowthToday(credential).catch(() => undefined),
      this.client.fetchGrowthStreak(credential).catch(() => undefined),
      this.client.fetchTravelStatus(credential).catch(() => undefined),
    ])
    return { today: today ?? null, streak: streak ?? null, travel: travel ?? null }
  }

  /** Redeem every streak tier the gateway marks available for one account. */
  async growthRedeem(accountId: string): Promise<any[]> {
    if (this.region !== 'cn') return []
    let credential
    try { credential = await this.store.credentialForUse(accountId) } catch (error) { throw new Error(growthReason(error)) }
    if (!credential) throw new Error('登录不可用，请重新登录')
    if (credential.enterpriseId) return []
    const streak = await this.client.fetchGrowthStreak(credential)
    const tiers: string[] = Array.isArray(streak?.availableTiers) ? streak.availableTiers : []
    const results: any[] = []
    for (const tier of tiers) {
      const result = await this.client.redeemGrowthTier(credential, tier)
      results.push({ tier, credit: result?.credit ?? 0, ...(result?.alreadyClaimed ? { alreadyClaimed: true } : {}) })
    }
    return results
  }

  /** Advance the Buddy travel state machine one safe step for one account. */
  async growthTravelAdvance(accountId: string): Promise<any> {
    if (this.region !== 'cn') return { action: 'skipped', reason: '国际版不支持猫猫旅行' }
    let credential
    try { credential = await this.store.credentialForUse(accountId) } catch (error) { return { action: 'skipped', reason: growthReason(error) } }
    if (!credential) return { action: 'skipped', reason: '登录不可用，请重新登录' }
    if (credential.enterpriseId) return { action: 'skipped', reason: '企业账号不支持猫猫旅行' }
    let status
    try { status = await this.client.fetchTravelStatus(credential) } catch (error) { return { action: 'skipped', reason: '旅行状态读取失败：' + growthReason(error) } }
    if (!status) return { action: 'skipped', reason: '旅行状态读取失败或尚未领养 Buddy' }
    if (status.state === 'traveling') return { action: 'traveling', location: status.location?.name ?? '', arriveAtMs: status.arriveAtMs, serverNowMs: status.serverNowMs }
    if (status.state === 'arrived') {
      try {
        const claim = await this.client.claimTravel(credential, status.recordId)
        if (!claim) return { action: 'skipped', reason: '回程奖励领取未确认' }
        return { action: 'claimed', credit: claim.rewardCredit ?? 0 }
      } catch (error) { return { action: 'skipped', reason: '领取回程奖励失败：' + growthReason(error) } }
    }
    if (status.state === 'idle') {
      if (status.dailyLimitReached === true) return { action: 'skipped', reason: '今日旅行名额已用完' }
      if (status.dailyLimitReached !== false) return { action: 'skipped', reason: '今日旅行名额未知' }
      let locations: any[]
      try { locations = await this.client.fetchTravelConfig(credential) } catch (error) { return { action: 'skipped', reason: '目的地读取失败：' + growthReason(error) } }
      if (!Array.isArray(locations) || locations.length === 0) return { action: 'skipped', reason: '没有可用目的地' }
      const ordered = [...locations].sort((left, right) => (left.sort ?? 1e9) - (right.sort ?? 1e9) || left.id - right.id)
      try {
        const next = await this.client.departTravel(credential, ordered[0].id)
        return { action: 'departed', location: next?.location?.name ?? ordered[0].name ?? '', arriveAtMs: next?.arriveAtMs, serverNowMs: next?.serverNowMs }
      } catch (error) { return { action: 'skipped', reason: '派出失败：' + growthReason(error) } }
    }
    return { action: 'skipped', reason: status.state === '' ? '未领养 Buddy 或该账号不支持旅行' : '未知旅行状态：' + status.state }
  }

  // ---- Media (image and video generation) ------------------------------------

  /** The image and video models WorkBuddy offers for this region. A read-only, free request. */
  async fetchMediaModels(): Promise<any[]> {
    const credential = await this.store.resolve()
    const models = await this.client.fetchMediaModels(credential)
    return Array.isArray(models) ? models : []
  }

  /** Generate one image. Bills the account that serves this region. */
  async generateImage(request: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    const credential = await this.store.resolve()
    return await this.client.generateImage(credential, request, signal)
  }

  /** Edit one or more images. Bills the account that serves this region. */
  async editImage(request: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    const credential = await this.store.resolve()
    return await this.client.editImage(credential, request, signal)
  }

  /** Submit a video task; returns its task id. Bills the account that serves this region. */
  async submitVideo(request: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    const credential = await this.store.resolve()
    return await this.client.submitVideo(credential, request, signal)
  }

  /** Wait for a submitted video task to finish; resolves to the finished videos. */
  async pollVideoTask(taskId: string, signal?: AbortSignal): Promise<any> {
    const credential = await this.store.resolve()
    return await this.client.pollVideoTask(credential, taskId, signal)
  }

  /** The account chosen for this region, or empty when it follows the desktop app. */
  selectedAccountId(): string {
    return String(this.store.selectedAccountId() ?? '')
  }

  /** Whether a login is available for this region. Never throws; answers are reused briefly. */
  async hasCredential(): Promise<boolean> {
    if (this.credentialKnown && Date.now() - this.credentialCheckedAt < CREDENTIAL_CHECK_TTL_MS) return this.credentialKnown
    try {
      this.credentialKnown = (await this.store.current()) !== undefined
    } catch {
      this.credentialKnown = false
    }
    this.credentialCheckedAt = Date.now()
    return this.credentialKnown
  }

  /**
   * Read the model list from WorkBuddy and hand it to both the engine and Alma.
   *
   * This is a read-only request that costs no credits. It fails when no login is
   * available for the region.
   */
  async refreshModels(): Promise<ProviderModel[]> {
    const credential = await this.store.resolve()
    const read = await this.client.fetchModels(credential, undefined, [])
    const models: any[] = Array.isArray(read?.models) ? read.models : []
    if (models.length === 0) throw new Error('WorkBuddy 返回的模型列表为空')
    try {
      this.catalog.set(models, 'upstream', read.degraded)
    } catch {
      // The catalog only backs the endpoint's model listing; an empty list there is harmless.
    }
    return models.map((model) => this.toProviderModel(model))
  }

  private toProviderModel(model: any): ProviderModel {
    const efforts: string[] = Array.isArray(model?.reasoning?.supportedEfforts)
      ? model.reasoning.supportedEfforts.filter((level: unknown): level is string => typeof level === 'string')
      : []
    const reasoningLevels = ALMA_REASONING_LEVELS.filter((level) => efforts.includes(level))

    let vision = false
    try {
      vision = this.engine.nativeModalityOf(model.id) === 'multimodal'
    } catch {
      vision = false
    }

    const contextWindow = Number.isFinite(model?.contextWindow) ? model.contextWindow : 128_000
    const maxOutputTokens = Number.isFinite(model?.maxTokens) ? model.maxTokens : 8_192
    const multiplier = typeof model?.creditMultiplier === 'number' && Number.isFinite(model.creditMultiplier)
      ? model.creditMultiplier
      : undefined
    const free = multiplier === 0
    const functionCalling = model?.supportsToolCall !== false && model?.onlyReasoning !== true

    // The same attributes the DSH card shows for a model: its price, size, input kind,
    // thinking levels and tool support, then the upstream's own description.
    const attributes: string[] = [
      free ? '免费' : multiplier === undefined ? '积分倍率未知' : `积分倍率 ×${multiplier}`,
      `上下文 ${contextWindow.toLocaleString('en-US')}`,
      `最大输出 ${maxOutputTokens.toLocaleString('en-US')}`,
      vision ? '支持图片' : '纯文本',
      efforts.length > 0 ? `思考档位 ${efforts.join('/')}` : '无思考档位',
      functionCalling ? '支持工具调用' : '不支持工具调用',
    ]
    const promo = promoLabel(model?.promos, Date.now())
    const original = typeof model?.description === 'string' ? model.description.trim() : ''
    // The name carries the price tag: 免费, or ×0.79.
    const tag = free ? '（免费）' : multiplier === undefined ? '' : `（×${multiplier}）`

    return {
      id: String(model.id),
      name: `${String(model.name ?? model.id)}${promo ? ` · ${promo}` : ''}${tag}`,
      description: `${attributes.join(' · ')}。${original}`,
      contextWindow,
      maxOutputTokens,
      ...(promo === undefined ? {} : { promoLabel: promo }),
      ...(multiplier === undefined ? {} : { creditMultiplier: multiplier }),
      capabilities: {
        streaming: true,
        reasoning: efforts.length > 0,
        functionCalling,
        vision,
        ...(reasoningLevels.length > 0 ? { reasoningLevels } : {}),
      },
    }
  }
}
