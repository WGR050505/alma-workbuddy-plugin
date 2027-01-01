/**
 * WorkBuddy for Alma
 *
 * 在 Alma 的模型选择器里提供两组模型：WorkBuddy 国内版和 WorkBuddy AI 国际版。
 *
 * 这个插件自己不实现任何与 WorkBuddy 通信的协议。它借用本机已安装的
 * dsh-connect-workbuddy 的连接引擎（见 engine.ts），为每个区域启动一个只监听
 * 本机回环地址的 OpenAI 兼容接口（见 region.ts），再把 Alma 的模型服务商指向这个
 * 接口。读取登录态、发送请求、应对 WorkBuddy 网关的渠道校验、识别每次请求的扣费，
 * 都由那套引擎完成，所以积分按 WorkBuddy 的倍率从你自己的账号真实扣除。
 *
 * 引擎随插件分发（vendor/dsh-connect-workbuddy），所以使用这个插件不需要安装 DSH。
 * 引擎接口是 dsh-connect-workbuddy 的内部接口，不是公开 API；上游更新后需要重新
 * 打包插件才能拿到新的引擎。
 */

import { spawn } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { loadEngine, locateEngine } from './engine'
import { REGION_LABEL, RegionStack, type ProviderModel, type Region, type RegionAccount } from './region'
import { registerMediaTools } from './media-tools'
import { registerSearchTool } from './search-tool'
import { normalizeCliSettings, registerCliBridge, type CliBridgeSettings } from './cli-bridge'
import { oauthCancel, oauthPoll, oauthStart } from './oauth'
import {
  credentialOfTransferRecord,
  mergeTransferRecords,
  parseTransferFile,
  previewTransferFile,
  transferRecordOf,
} from './transfer'

const REGIONS: readonly Region[] = ['cn', 'global']
const PROVIDER_ID: Record<Region, string> = { cn: 'workbuddy', global: 'workbuddy-global' }
const PROVIDER_NAME: Record<Region, string> = { cn: 'WorkBuddy（国内版）', global: 'WorkBuddy AI（国际版）' }
const PROVIDER_DESCRIPTION: Record<Region, string> = {
  cn: '通过本机 WorkBuddy 国内版账号使用模型，按倍率扣除该账号的积分',
  global: '通过本机 WorkBuddy AI 国际版账号使用模型，按倍率扣除该账号的积分',
}

/** How long a cached model list is served before it is read from WorkBuddy again. */
const MODELS_TTL_MS = 6 * 60 * 60 * 1000
/** After a failed refresh, how long later requests reuse the failure instead of retrying. */
const REFRESH_RETRY_MS = 60_000

interface ModelCache {
  at: number
  models: ProviderModel[]
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function activate(context: any) {
  const { logger, providers, commands, ui, settings, storage, events } = context

  const stacks: Partial<Record<Region, RegionStack>> = {}
  const failedRefreshAt: Partial<Record<Region, number>> = {}
  let loadError: string | undefined
  let engineVersion = ''
  let engineModule: any
  interface AdvancedSettings { usageIdentity: boolean; keepPromptLast: boolean; sessionTitleEnabled: boolean; sessionTitleModel: string; searchAgentic: boolean; searchMaxContentChars: number }
  const normalizeAdvanced = (raw: any): AdvancedSettings => ({
    usageIdentity: raw?.usageIdentity === true,
    keepPromptLast: raw?.keepPromptLast === true,
    sessionTitleEnabled: raw?.sessionTitleEnabled === true,
    sessionTitleModel: typeof raw?.sessionTitleModel === 'string' && raw.sessionTitleModel.trim() !== '' ? raw.sessionTitleModel.trim().slice(0, 80) : 'wb-lite',
    searchAgentic: raw?.searchAgentic === true,
    searchMaxContentChars: Number.isFinite(raw?.searchMaxContentChars) ? Math.max(0, Math.min(200000, Math.trunc(Number(raw.searchMaxContentChars)))) : 30000,
  })
  let advancedSettings: AdvancedSettings = normalizeAdvanced(await storage.local.get('advanced.settings', {}).catch(() => ({})))
  let cliSettings: CliBridgeSettings = normalizeCliSettings(await storage.local.get('cli.settings', {}).catch(() => ({})))

  // ---- Credits ----------------------------------------------------------------

  /** Credit figures kept for one region while the plugin is running. */
  interface RegionCredits {
    balance?: number
    balanceAt?: number
    balanceError?: string
    /** Requests answered since the last finished turn, not yet attributed to one. */
    pending: { requests: number, credit: number, unknown: number }
    /** The turn that finished most recently in this region. */
    lastTurn?: { at: number, modelId?: string, multiplier?: number, credit?: number }
    session: { turns: number, credit: number, unknownTurns: number }
  }
  const emptyPending = (): RegionCredits['pending'] => ({ requests: 0, credit: 0, unknown: 0 })
  const freshCredits = (): RegionCredits => ({
    pending: emptyPending(),
    session: { turns: 0, credit: 0, unknownTurns: 0 },
  })
  const credits: Record<Region, RegionCredits> = { cn: freshCredits(), global: freshCredits() }
  const balanceRefreshing: Partial<Record<Region, boolean>> = {}

  /** How often the remaining credits are re-read; see the plugin setting of the same meaning. */
  const balanceIntervalMs = (): number => {
    const minutes = Number(settings.get('workbuddy.balanceIntervalMinutes', 5))
    return (Number.isFinite(minutes) && minutes >= 1 ? Math.min(minutes, 1440) : 5) * 60 * 1000
  }
  /** How long to wait after a turn for the engine's charge report to arrive. */
  const TURN_REPORT_GRACE_MS = 500

  // ---- Account pool -----------------------------------------------------------

  /** Accounts chosen per region for the pool, in the order they are used. Empty means no pool. */
  const pools: Record<Region, string[]> = { cn: [], global: [] }
  /** What is known about one account: its balance, and whether WorkBuddy refused it for lack of credits. */
  interface AccountHealth { balance?: number, balanceAt?: number, exhausted: boolean; lastFailure?: { kind: string; at: number; retryAt?: number }; lastTest?: { ok: boolean; at: number; modelId: string } }
  interface ModelPauseState { until: number; hits: Record<string, number> }
  const health: Record<Region, Record<string, AccountHealth>> = { cn: {}, global: {} }
  const healthOf = (region: Region, accountId: string): AccountHealth => (health[region][accountId] ??= { exhausted: false })
  const accountExpiries: Record<Region, Record<string, number>> = { cn: {}, global: {} }
  const saveHealth = (region: Region): void => { void storage.local.set('pool.health.' + region, health[region]).catch(() => undefined) }
  const rankedPool = (region: Region): string[] => {
    const now = Date.now()
    const info = (accountId: string) => {
      const state = healthOf(region, accountId)
      const fresh = typeof state.balance === 'number' && state.balanceAt !== undefined && now - state.balanceAt < 10 * 60_000 ? state.balance : -1
      return { balance: fresh, expires: accountExpiries[region][accountId] ?? 0, order: pools[region].indexOf(accountId) }
    }
    return pools[region].slice().sort((left, right) => {
      const a = info(left), b = info(right)
      return b.balance - a.balance || b.expires - a.expires || a.order - b.order
    })
  }
  const modelPauses: Record<Region, Record<string, ModelPauseState>> = { cn: {}, global: {} }
  const pauseUntil = (region: Region, modelId: string | undefined): number => {
    if (region !== 'cn' || !modelId) return 0
    const pause = modelPauses[region][modelId]
    if (!pause) return 0
    if (pause.until <= Date.now()) { delete modelPauses[region][modelId]; return 0 }
    return pause.until
  }
  const coolingDown = (region: Region, accountId: string): boolean => {
    const retryAt = healthOf(region, accountId).lastFailure?.retryAt
    return typeof retryAt === 'number' && retryAt > Date.now()
  }
  const waitForPause = async (region: Region, modelId: string | undefined, signal?: AbortSignal): Promise<number> => {
    if (region !== 'cn' || !modelId) return 0
    const started = Date.now()
    let announced = 0
    for (;;) {
      const until = pauseUntil(region, modelId)
      if (!until) return 0
      if (await storage.local.get('pool.autoWait.cn', false).catch(() => false) !== true) return until
      const deadline = started + 5 * 60 * 60_000
      if (Date.now() >= deadline) return until
      if (until > announced) {
        announced = until
        setTimeout(() => { try { panel?.postMessage({ region, notice: `模型限流冷却中，等待至 ${clock(until)} 后重试…` }) } catch { /* panel may not be ready */ } }, 0)
      }
      const wait = Math.max(500, Math.min(5000, until - Date.now(), deadline - Date.now()))
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait)
        signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      })
      if (signal?.aborted) return 0
    }
  }
  const failureLabel = (kind: string): string => ({ hard_credit: '积分不足', soft_rate: '限流', server: '上游或网络错误', gateway_auth: '网关认证拒绝', credential: '登录失效', model_not_found: '模型不可用', client: '请求无效', channel_reject: '渠道校验拒绝', model_busy: '模型繁忙', model_queue: '排队中' }[kind] ?? '请求失败')
  /** Display names of the accounts last found on this machine. */
  const accountNames: Record<Region, Record<string, string>> = { cn: {}, global: {} }
  const poolKey = (region: Region): string => `pool.${region}`
  const poolAccountName = (region: Region, accountId: string): string => accountNames[region][accountId] ?? '未知账号'

  /** The first pool account not yet tried in this request and not known to be out of credits. */
  const poolFloor: Record<Region, number> = { cn: 0, global: 0 }
  const pickPoolAccount = (region: Region, tried: readonly string[]): string | undefined =>
    rankedPool(region).find((accountId) => {
      const expiry = accountExpiries[region][accountId] ?? 0
      if (expiry > 0 && expiry <= Date.now()) return false
      return !tried.includes(accountId) && !healthOf(region, accountId).exhausted && !coolingDown(region, accountId) && (poolFloor[region] === 0 || (healthOf(region, accountId).balance ?? 0) >= poolFloor[region])
    })

  /** Whether a region has something to serve with: a pool, or a login the store can resolve. */
  const regionHasCredential = async (region: Region): Promise<boolean> => {
    if (pools[region].length > 0) return true
    const stack = stacks[region]
    return stack === undefined ? false : stack.hasCredential()
  }

  // ---- Load the engine and start one local endpoint per region -----------------

  /** Which account each region uses, kept across restarts. Empty means: follow the desktop app's sign-in. */
  const accountKey = (region: Region): string => `account.${region}`

  /**
   * Point a region at the account (or pool) saved for it. Anything saved that is
   * no longer on this machine is dropped, falling back to following the sign-in.
   */
  /**
   * The accounts to show and allow choosing for one region.
   *
   * The DSH plugin keeps its own copy of logins it once imported from the desktop
   * app. When the desktop login is still present, that copy is the same account
   * listed twice, so it is hidden. A copy left alone (desktop login gone) is kept.
   */
  const visibleAccounts = async (region: Region): Promise<RegionAccount[]> => {
    const stack = stacks[region]
    if (stack === undefined) return []
    const accounts = await stack.accounts().catch(() => [])
    const hasDesktop = accounts.some((account) => account.source === 'desktop')
    return accounts.filter((account) => !(hasDesktop && account.source === 'dsh' && account.owner === 'desktop'))
  }

  const restoreAccount = async (region: Region): Promise<void> => {
    const stack = stacks[region]
    if (stack === undefined) return
    const accounts = await visibleAccounts(region)
    const known = new Set<string>()
    for (const [index, account] of accounts.entries()) {
      known.add(account.id)
      accountNames[region][account.id] = account.name.trim() === '' ? `账号 ${index + 1}` : account.name
      accountExpiries[region][account.id] = account.expiresAtMs ?? 0
    }

    const floor = await storage.local.get('pool.floor.' + region, 0)
    poolFloor[region] = typeof floor === 'number' && Number.isFinite(floor) && floor >= 0 ? floor : 0
    const savedPool = await storage.local.get<string[] | undefined>(poolKey(region), []).catch(() => [])
    pools[region] = (Array.isArray(savedPool) ? savedPool : []).filter((accountId) => known.has(accountId))
    const savedHealth = await storage.local.get('pool.health.' + region, {}).catch(() => undefined)
    if (savedHealth && typeof savedHealth === 'object' && !Array.isArray(savedHealth)) {
      for (const [accountId, raw] of Object.entries(savedHealth)) {
        if (!known.has(accountId) || !raw || typeof raw !== 'object') continue
        const entry = raw as any
        health[region][accountId] = {
          exhausted: entry.exhausted === true,
          ...(Number.isFinite(entry.balance) ? { balance: entry.balance } : {}),
          ...(Number.isFinite(entry.balanceAt) ? { balanceAt: entry.balanceAt } : {}),
          ...(entry.lastFailure && typeof entry.lastFailure === 'object' && typeof entry.lastFailure.kind === 'string' ? { lastFailure: entry.lastFailure } : {}),
          ...(entry.lastTest && typeof entry.lastTest === 'object' && typeof entry.lastTest.modelId === 'string' ? { lastTest: entry.lastTest } : {}),
        }
      }
    }
    const saved = String(await storage.local.get(accountKey(region), '').catch(() => '') ?? '')
    if (saved !== '' && !known.has(saved)) {
      stack.selectAccount(undefined)
      await storage.local.delete(accountKey(region)).catch(() => undefined)
      logger.warn(`[workbuddy:${region}] the saved account is no longer on this machine; following the desktop app's sign-in`)
      return
    }
    stack.selectAccount(saved)
  }

  try {
    // The engine is bundled with the plugin (vendor/dsh-connect-workbuddy), so this
    // works on a computer that has never had DSH installed.
    const location = await locateEngine(context.extensionPath)
    const storageRoot = context.globalStoragePath ?? context.storagePath ?? join(homedir(), '.config', 'alma', 'plugins', 'workbuddy')
    const engine = await loadEngine(location, join(storageRoot, 'engine'))
    engineModule = engine.module
    engineVersion = engine.version
    logger.info(`[workbuddy] engine ready: dsh-connect-workbuddy ${engine.version}`)
    const savedPauses = await storage.local.get('pool.pauses.cn', {}).catch(() => undefined)
    if (savedPauses && typeof savedPauses === 'object' && !Array.isArray(savedPauses)) {
      for (const [modelId, pause] of Object.entries(savedPauses)) {
        if (pause && typeof pause === 'object' && Number.isFinite((pause as any).until) && (pause as any).until > Date.now()) modelPauses.cn[modelId] = { until: (pause as any).until, hits: {} }
      }
    }

    for (const region of REGIONS) {
      try {
        const stack = new RegionStack(engine.module, region, logger, {
          // The engine reports each answered request's charge; a turn is the sum of
          // its requests, settled when Alma says the turn has finished.
          onUsage: (usage) => {
            const pending = credits[region].pending
            pending.requests += 1
            if (typeof usage.credit === 'number' && Number.isFinite(usage.credit)) pending.credit += usage.credit
            else pending.unknown += 1
          },
          onReasoningTrace: (trace) => logger.info(
            `[workbuddy:${region}] thinking text as sent by WorkBuddy: frames=${trace.frames} chars=${trace.chars} `
            + `framesWithLineBreak=${trace.framesWithLineBreak} lineBreaks=${trace.newlines} responseIds=${trace.distinctIds} fields=${trace.fields.join(',')}`,
          ),
          // Account pool. The engine asks before each request which account should serve,
          // asks again after a failed attempt for the next one, and asks at the end why
          // nothing was left. Only a lack of credits takes an account out of the pool.
          prepareAccount: async (signal: AbortSignal | undefined, modelId?: string) => {
            const pausedUntil = await waitForPause(region, modelId, signal)
            if (pausedUntil) return pausedUntil
            const target = stacks[region]
            if (target === undefined || pools[region].length === 0) return
            // Every pool account is out of credits: still start on one of them, so the
            // refusal that comes back is about credits rather than about another login.
            const candidate = pickPoolAccount(region, [])
            if (!candidate && poolFloor[region] > 0) return Date.now() + 60_000
            target.setRotatedAccount(candidate ?? pools[region][0])
          },
          failoverAccount: async (tried, modelId?: string) => {
            if (pauseUntil(region, modelId)) return undefined
            const target = stacks[region]
            if (target === undefined || pools[region].length === 0) return undefined
            const excluded = [...tried]
            for (;;) {
              const accountId = pickPoolAccount(region, excluded)
              if (!accountId) return undefined
              const credential = await target.poolCredential(accountId).catch(() => undefined)
              if (credential) return credential
              excluded.push(accountId)
            }
          },
          failoverShortfall: async () => {
            if (pools[region].length === 0) return undefined
            return `账号池里的 ${pools[region].length} 个账号都没有可用积分了`
          },
          onAccountFailure: (accountId, failure) => {
            const state = healthOf(region, accountId)
            const now = Date.now()
            const retryAt = Number.isFinite(failure.retryAtMs) ? failure.retryAtMs : undefined
            state.lastFailure = { kind: failure.kind, at: now, ...(retryAt === undefined ? {} : { retryAt }) }
            saveHealth(region)
            if (failure.kind === 'hard_credit') {
              state.exhausted = true
              void refreshAccountBalance(region, accountId)
            }
            if (region === 'cn' && typeof failure.modelId === 'string' && retryAt !== undefined) {
              const current = modelPauses.cn[failure.modelId] ?? { until: 0, hits: {} }
              const cutoff = now - 30 * 60_000
              for (const [id, at] of Object.entries(current.hits)) if (at < cutoff) delete current.hits[id]
              current.hits[accountId] = now
              const minutes = [5, 10, 20, 40, 60][Math.min(Object.keys(current.hits).length - 1, 4)]
              current.until = Math.max(current.until, now + minutes * 60_000, retryAt)
              modelPauses.cn[failure.modelId] = current
              void storage.local.set('pool.pauses.cn', modelPauses.cn).catch(() => undefined)
              logger.warn(`[workbuddy:cn] model paused after a rate limit until ${new Date(current.until).toLocaleTimeString('zh-CN', { hour12: false })}`)
            }
          },
        }, { usageIdentity: advancedSettings.usageIdentity, keepPromptLast: advancedSettings.keepPromptLast, sessionTitle: { enabled: advancedSettings.sessionTitleEnabled, model: advancedSettings.sessionTitleModel } })
        await stack.start()
        stacks[region] = stack
        logger.info(`[workbuddy:${region}] local endpoint listening at ${stack.baseUrl()}`)
      } catch (error) {
        logger.error(`[workbuddy:${region}] failed to start: ${messageOf(error)}`)
      }
      await restoreAccount(region)
    }
  } catch (error) {
    loadError = messageOf(error)
    logger.error(`[workbuddy] engine unavailable: ${loadError}`)
  }

  // ---- Model lists -----------------------------------------------------------

  // v2: the list now carries the model's price tag in its name and attributes.
  const modelsKey = (region: Region): string => `models.v3.${region}`

  const refreshModels = async (region: Region): Promise<ProviderModel[]> => {
    const stack = stacks[region]
    if (stack === undefined) throw new Error('连接引擎没有启动')
    const models = await stack.refreshModels()
    await storage.local.set(modelsKey(region), { at: Date.now(), models } satisfies ModelCache).catch((error: unknown) => {
      logger.warn(`[workbuddy:${region}] could not cache the model list: ${messageOf(error)}`)
    })
    delete failedRefreshAt[region]
    return models
  }

  /** Serve the cached list, reading a fresh one when the cache is missing or stale. */
  const listModels = async (region: Region): Promise<ProviderModel[]> => {
    const markFailed = (error: unknown): void => {
      failedRefreshAt[region] = Date.now()
      logger.warn(`[workbuddy:${region}] could not read the model list: ${messageOf(error)}`)
    }
    const recentlyFailed = (failedRefreshAt[region] ?? 0) > Date.now() - REFRESH_RETRY_MS

    const cached = await storage.local.get<ModelCache | undefined>(modelsKey(region), undefined).catch(() => undefined)
    if (cached !== undefined && Array.isArray(cached.models)) {
      if (Date.now() - (cached.at ?? 0) >= MODELS_TTL_MS && !recentlyFailed) {
        void refreshModels(region).catch(markFailed)
      }
      return cached.models
    }
    if (recentlyFailed) return []
    try {
      return await refreshModels(region)
    } catch (error) {
      markFailed(error)
      return []
    }
  }

  // ---- Providers -------------------------------------------------------------

  const registerProvider = (region: Region) =>
    providers.register({
      id: PROVIDER_ID[region],
      name: PROVIDER_NAME[region],
      description: PROVIDER_DESCRIPTION[region],
      authType: 'none',
      // Alma defaults a plugin provider to the OpenAI SDK, which sends requests to
      // /v1/responses. The engine only answers /v1/chat/completions, so the provider
      // must be declared OpenAI-compatible, which makes Alma use the chat endpoint.
      sdkType: 'openai-compatible',
      async initialize() {
        // Warm the model list so the picker has real entries the first time it opens.
        const models = await listModels(region)
        const stack = stacks[region]
        if (stack) for (const model of models) {
          const effort = await storage.local.get('effort.' + region + '.' + model.id, '')
          if (typeof effort === 'string' && model.capabilities.reasoningLevels?.includes(effort)) stack.defaultEfforts.set(model.id, effort)
        }
      },
      async isAuthenticated() {
        return regionHasCredential(region)
      },
      async getModels() {
        return listModels(region)
      },
      async fetchModels() {
        try {
          return await refreshModels(region)
        } catch (error) {
          ui.showNotification(`${PROVIDER_NAME[region]}：模型列表读取失败。${messageOf(error)}`, { type: 'error' })
          return listModels(region)
        }
      },
      async getSDKConfig() {
        const stack = stacks[region]
        if (stack === undefined) throw new Error(`WorkBuddy ${REGION_LABEL[region]}的连接引擎没有启动。${loadError ?? ''}`.trim())
        return { apiKey: stack.token(), baseURL: stack.baseUrl(), fetch: stack.fetch }
      },
    })

  const providerDisposables = REGIONS.map((region) => registerProvider(region))

  // ---- Credits: reading and turn accounting -----------------------------------

  /** Read one pool account's remaining credits and update what is known about it. */
  const refreshAccountBalance = async (region: Region, accountId: string): Promise<void> => {
    const stack = stacks[region]
    if (stack === undefined) return
    const state = healthOf(region, accountId)
    try {
      const balance = await stack.readCreditsFor(accountId)
      state.balance = balance
      state.balanceAt = Date.now()
      // Credits again (a top-up, a daily check-in): the account can serve again.
      state.exhausted = balance <= 0
      saveHealth(region)
    } catch (error) {
      logger.warn(`[workbuddy:${region}] could not read the credits of one pool account: ${messageOf(error)}`)
    }
  }

  /** Read one region's remaining credits. A read-only request that costs no credits. */
  const refreshBalance = async (region: Region): Promise<void> => {
    const stack = stacks[region]
    if (stack === undefined || balanceRefreshing[region]) return
    if (pools[region].length === 0 && !(await stack.hasCredential())) return
    balanceRefreshing[region] = true
    try {
      if (pools[region].length > 0) {
        await Promise.all(pools[region].map((accountId) => refreshAccountBalance(region, accountId)))
        const allKnown = pools[region].every((accountId) => healthOf(region, accountId).balance !== undefined)
        credits[region].balance = allKnown
          ? pools[region].reduce((sum, accountId) => sum + (healthOf(region, accountId).balance as number), 0)
          : undefined
        credits[region].balanceAt = Date.now()
        credits[region].balanceError = allKnown ? undefined : '有账号的余额读取失败'
      } else {
        const balance = await stack.readCredits()
        credits[region].balance = balance
        credits[region].balanceAt = Date.now()
        credits[region].balanceError = undefined
      }
    } catch (error) {
      // The engine's own wording for this failure is long and in English; the edge
      // refusal is not a verdict on the login, so say what to do rather than why.
      credits[region].balanceError = /gateway auth rejection/i.test(messageOf(error))
        ? 'WorkBuddy 网关暂时拒绝了请求（HTTP 401）；持续出现时，请在 WorkBuddy 桌面端重新登录'
        : messageOf(error)
      logger.warn(`[workbuddy:${region}] could not read credits: ${credits[region].balanceError}`)
    } finally {
      balanceRefreshing[region] = false
    }
    void renderStatus()
  }

  const refreshBalances = async (): Promise<void> => {
    await Promise.all(REGIONS.map((region) => refreshBalance(region)))
  }

  /** One model's credit multiplier, from the model list last read for its region. */
  const multiplierOf = async (region: Region, modelId: string): Promise<number | undefined> => {
    const cached = await storage.local.get<ModelCache | undefined>(modelsKey(region), undefined).catch(() => undefined)
    const model = Array.isArray(cached?.models) ? cached.models.find((entry) => entry.id === modelId) : undefined
    if (model === undefined) return undefined
    if (typeof model.creditMultiplier === 'number') return model.creditMultiplier
    // Lists cached before the multiplier was stored on its own still carry it in the description.
    const described = /^积分倍率 ×([\d.]+)/.exec(model.description ?? '')
    return described === null ? undefined : Number(described[1])
  }

  const accountState = (region: Region, accountId: string): { text: string; level: string } => {
    const state = healthOf(region, accountId)
    if (state.exhausted) return { text: '积分不足', level: 'warn' }
    const failure = state.lastFailure
    if (failure && typeof failure.retryAt === 'number' && failure.retryAt > Date.now()) return { text: `${failureLabel(failure.kind)}，冷却至 ${clock(failure.retryAt)}`, level: 'warn' }
    if (failure && Date.now() - failure.at < 30 * 60_000) return { text: failureLabel(failure.kind), level: 'warn' }
    if (state.lastTest) return { text: (state.lastTest.ok ? '测试通过' : '测试失败') + ' · ' + clock(state.lastTest.at), level: state.lastTest.ok ? 'ok' : 'warn' }
    return { text: '', level: '' }
  }

  const formatCredits = (value: number): string =>
    (Math.round(value * 100) / 100).toLocaleString('zh-CN', { maximumFractionDigits: 2 })

  const clock = (at: number | undefined): string =>
    at === undefined ? '' : new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })

  /** Which region a request's provider belongs to, when it is one of ours. */
  const regionOfProvider = (providerId: unknown): Region | undefined =>
    REGIONS.find((region) => providerId === `plugin:${context.id}:${PROVIDER_ID[region]}`)

  const modelIdOf = (model: unknown): string | undefined => {
    if (typeof model !== 'string' || model === '') return undefined
    return model.slice(model.lastIndexOf(':') + 1)
  }

  const turnSubscription = events.on('chat.message.didReceive', (input: any) => {
    void (async () => {
      const region = regionOfProvider(input?.providerId)
      if (region === undefined || typeof input?.response !== 'object' || input.response === null) return
      // The engine reports a request's charge as its stream ends; give that report a moment to land.
      await new Promise((resolve) => setTimeout(resolve, TURN_REPORT_GRACE_MS))
      const state = credits[region]
      // Shape of the thinking text Alma kept for this reply, to compare with what
      // WorkBuddy sent: several pieces, or one, and where the line breaks are.
      const thoughts = (Array.isArray(input.message?.parts) ? input.message.parts : [])
        .filter((part: any) => part?.type === 'reasoning' && typeof part.text === 'string')
      logger.info(
        `[workbuddy:${region}] thinking text as Alma stored it: pieces=${thoughts.length} `
        + `chars=${thoughts.reduce((sum: number, part: any) => sum + part.text.length, 0)} `
        + `lineBreaks=${thoughts.reduce((sum: number, part: any) => sum + part.text.split('\n').length - 1, 0)}`,
      )
      const modelId = modelIdOf(input.model)
      const reported = state.pending.requests > 0 && state.pending.unknown === 0
      state.lastTurn = {
        at: Date.now(),
        modelId,
        multiplier: modelId === undefined ? undefined : await multiplierOf(region, modelId),
        ...(reported ? { credit: state.pending.credit } : {}),
      }
      state.session.turns += 1
      if (reported) state.session.credit += state.pending.credit
      else state.session.unknownTurns += 1
      state.pending = emptyPending()
      void renderStatus()
      // The balance moved: read it again so the figure beside the charge is the one after it.
      void refreshBalance(region)
    })().catch((error: unknown) => logger.warn(`[workbuddy:${region}] could not record the turn: ${messageOf(error)}`))
  })

  // ---- Status bar ------------------------------------------------------------

  const statusItem = ui.createStatusBarItem({ id: 'workbuddy', alignment: 'right', priority: 10 })
  statusItem.command = `${context.id}.switchAccount`

  const regionStates = async (): Promise<Array<{ region: Region, state: string, usable: boolean }>> =>
    Promise.all(
      REGIONS.map(async (region) => {
        const stack = stacks[region]
        if (stack === undefined) return { region, state: '未启动', usable: false }
        const usable = await regionHasCredential(region)
        return { region, state: usable ? '已连接' : '未找到登录的账号', usable }
      }),
    )

  const renderStatus = async (): Promise<{ connected: number, detail: string }> => {
    if (loadError !== undefined) {
      statusItem.text = 'WorkBuddy · 引擎未加载'
      statusItem.tooltip = `没有加载到 dsh-connect-workbuddy 的连接引擎。\n${loadError}`
      return { connected: 0, detail: loadError }
    }
    const states = await regionStates()
    const connected = states.filter((state) => state.usable).length

    const balances = states
      .filter((state) => state.usable && credits[state.region].balance !== undefined)
      .map((state) => `${REGION_LABEL[state.region]} ${formatCredits(credits[state.region].balance as number)}`)

    // The item itself stays short; the balances and the last turn's charge are in its tooltip.
    statusItem.text = connected === 0 ? 'WorkBuddy · 未登录' : 'WorkBuddy · 已连接'

    const turnLine = (region: Region): string[] => {
      const turn = credits[region].lastTurn
      if (turn === undefined) return []
      const model = turn.modelId === undefined ? '未知模型' : turn.modelId
      const multiplier = turn.multiplier === undefined ? '' : `，倍率 ×${turn.multiplier}`
      const charge = turn.credit === undefined ? '上游未报告扣费' : `扣 ${formatCredits(turn.credit)} 积分`
      return [`上一轮（${REGION_LABEL[region]}）：${model}${multiplier}，${charge}，${clock(turn.at)}`]
    }
    const session = credits.cn.session.turns + credits.global.session.turns
    const sessionCredit = credits.cn.session.credit + credits.global.session.credit
    const unknownTurns = credits.cn.session.unknownTurns + credits.global.session.unknownTurns

    statusItem.tooltip = [
      `连接引擎：dsh-connect-workbuddy ${engineVersion}`,
      ...states.map((state) => {
        const record = credits[state.region]
        if (!state.usable) return `${REGION_LABEL[state.region]}：${state.state}`
        const pool = pools[state.region]
        if (pool.length > 0) {
          const currentId = stacks[state.region]?.rotatedAccount() ?? pool[0]
          const spent = pool.filter((accountId) => healthOf(state.region, accountId).exhausted).length
          const total = record.balance === undefined ? '读取中' : formatCredits(record.balance)
          return `${REGION_LABEL[state.region]}：账号池 ${pool.length} 个账号`
            + (spent === 0 ? '' : `（${spent} 个积分已用完）`)
            + `，余额合计 ${total}`
            + (record.balanceAt === undefined ? '' : `（${clock(record.balanceAt)} 读取）`)
            + `，当前 ${poolAccountName(state.region, currentId)}`
        }
        if (record.balanceError !== undefined) return `${REGION_LABEL[state.region]}：余额读取失败（${record.balanceError}）`
        return record.balance === undefined
          ? `${REGION_LABEL[state.region]}：余额读取中`
          : `${REGION_LABEL[state.region]}：余额 ${formatCredits(record.balance)}（${clock(record.balanceAt)} 读取）`
      }),
      ...REGIONS.flatMap(turnLine),
      ...(session === 0
        ? []
        : [`本次会话：${session} 轮，共扣 ${formatCredits(sessionCredit)} 积分`
          + (unknownTurns === 0 ? '' : `（其中 ${unknownTurns} 轮上游未报告扣费）`)]),
    ].join('\n')

    return {
      connected,
      detail: states.map((state) => `${REGION_LABEL[state.region]}：${state.state}`).join('；'),
    }
  }

  statusItem.show()
  void renderStatus()
  void refreshBalances()
  let balanceTimer = setInterval(() => void refreshBalances(), balanceIntervalMs())
  const settingsSubscription = settings.onDidChange?.(() => {
    clearInterval(balanceTimer)
    balanceTimer = setInterval(() => void refreshBalances(), balanceIntervalMs())
  })

  // ---- Commands --------------------------------------------------------------

  const statusCommand = commands.register('status', async () => {
    await refreshBalances()
    const { connected, detail } = await renderStatus()
    const balances = REGIONS
      .filter((region) => credits[region].balance !== undefined)
      .map((region) => `${REGION_LABEL[region]}余额 ${formatCredits(credits[region].balance as number)}`)
    const summary = loadError !== undefined
      ? `连接引擎未加载。${detail}`
      : `${connected}/${REGIONS.length} 个区域已连接。${detail}。${balances.length === 0 ? '尚未读到余额' : balances.join('；')}`
    ui.showNotification(summary, { type: loadError !== undefined || connected === 0 ? 'warning' : 'success', duration: 8000 })
    return { connected, detail, balances, engineVersion }
  })

  const switchCommand = commands.register('switchAccount', async () => {
    if (loadError !== undefined) {
      ui.showNotification(`连接引擎未加载，无法切换账号。${loadError}`, { type: 'error', duration: 8000 })
      return { cancelled: true }
    }
    const items: Array<{ label: string, description: string, detail: string, value: string }> = []
    for (const region of REGIONS) {
      const stack = stacks[region]
      if (stack === undefined) continue
      const accounts = await visibleAccounts(region)
      if (accounts.length === 0) continue
      const current = stack.rotatedAccount() ?? stack.selectedAccountId()
      for (const [index, account] of accounts.entries()) {
        const name = account.name.trim() === '' ? `账号 ${index + 1}` : account.name
        accountNames[region][account.id] = name
        // One read-only request per account, so the choice can be made on the balance.
        let balance = '余额读取失败'
        try {
          balance = `余额 ${formatCredits(await stack.readCreditsFor(account.id))}`
        } catch {
          // A balance that cannot be read is reported as such, never as zero.
        }
        // The picker cannot pre-check a row, so the label carries the marks instead.
        const marks = [account.id === current ? '当前' : '', pools[region].includes(account.id) ? '池' : '']
          .filter((part) => part !== '')
        items.push({
          label: `${REGION_LABEL[region]} · ${name}${marks.length === 0 ? '' : `（${marks.join('、')}）`}`,
          description: balance,
          detail: '',
          // Plain text: Alma's picker hands back a value that is not JSON-encoded
          // (measured 2026-12-30: a JSON-array value came back comma-joined).
          value: `${region},${account.id}`,
        })
      }
      items.push({
        label: `${REGION_LABEL[region]} · 跟随桌面端登录`,
        description: pools[region].length === 0 && stack.selectedAccountId() === '' ? '当前' : '',
        detail: '',
        value: `${region},`,
      })
    }
    if (items.length === 0) {
      ui.showNotification('没有找到 WorkBuddy 的登录账号。请先在 WorkBuddy 桌面端登录。', { type: 'warning', duration: 8000 })
      return { cancelled: true }
    }
    const picked: unknown = await ui.showQuickPick(items, {
      title: '选择账号',
      placeholder: '可多选：选多个账号即组成账号池，积分用完自动换下一个',
      canSelectMany: true,
    })
    // The multi-select reply's shape is Alma's, not ours: accept values, whole items,
    // labels and row numbers, and log what actually arrived when it is none of them.
    logger.info(`[workbuddy] account picker returned: ${Array.isArray(picked) ? `array(${picked.length})` : typeof picked}`)
    if (picked === undefined || picked === null) return { cancelled: true }
    const chosen: Array<[Region, string]> = []
    for (const entry of Array.isArray(picked) ? picked : [picked]) {
      let value: string | undefined
      if (typeof entry === 'string') {
        value = entry
      } else if (typeof entry === 'number' && Number.isInteger(entry)) {
        value = items[entry]?.value
      } else if (entry !== null && typeof entry === 'object') {
        const record = entry as { value?: unknown, label?: unknown }
        if (typeof record.value === 'string') value = record.value
        else if (typeof record.label === 'string') value = items.find((item) => item.label === record.label)?.value
      }
      if (value === undefined) continue
      // Accept "cn,<accountId>" (what Alma returns) and a JSON pair (older shape).
      let pair: [Region, string] | undefined
      if (value.startsWith('[')) {
        try {
          const parsed = JSON.parse(value)
          if (Array.isArray(parsed) && (parsed[0] === 'cn' || parsed[0] === 'global') && typeof parsed[1] === 'string') {
            pair = [parsed[0], parsed[1]]
          }
        } catch {
          // Not one of ours.
        }
      } else {
        const comma = value.indexOf(',')
        if (comma > 0) {
          const pickedRegion = value.slice(0, comma)
          if (pickedRegion === 'cn' || pickedRegion === 'global') pair = [pickedRegion, value.slice(comma + 1)]
        }
      }
      if (pair !== undefined) chosen.push(pair)
    }
    if (chosen.length === 0) {
      logger.warn('[workbuddy] the account picker reply could not be read; nothing changed')
      return { cancelled: true }
    }
    const summary: string[] = []
    for (const region of REGIONS) {
      const stack = stacks[region]
      if (stack === undefined) continue
      const ids = chosen
        .filter(([pickedRegion]) => pickedRegion === region)
        .map(([, accountId]) => accountId)
      // A region with nothing picked is left as it was.
      if (ids.length === 0) continue
      const save = async (): Promise<void> => {
        await storage.local.set(poolKey(region), pools[region]).catch(() => undefined)
        await storage.local.set(accountKey(region), stack.selectedAccountId()).catch(() => undefined)
      }
      if (ids.includes('')) {
        // "Follow the desktop app" cannot be combined with named accounts.
        pools[region] = []
        stack.selectAccount(undefined)
        stack.setRotatedAccount(undefined)
        summary.push(`${REGION_LABEL[region]}：跟随桌面端`)
      } else if (ids.length === 1) {
        pools[region] = []
        stack.selectAccount(ids[0])
        stack.setRotatedAccount(undefined)
        summary.push(`${REGION_LABEL[region]}：${poolAccountName(region, ids[0])}`)
      } else {
        pools[region] = ids
        stack.selectAccount(undefined)
        stack.setRotatedAccount(undefined)
        summary.push(`${REGION_LABEL[region]}：账号池 ${ids.length} 个账号`)
      }
      await save()
      await refreshBalance(region)
    }
    if (summary.length === 0) return { cancelled: true }
    const message = `WorkBuddy 已设置：${summary.join('；')}`
    ui.showNotification(message, { type: 'success', duration: 7000 })
    await renderStatus()
    return { message }
  })

  // ---- Sign-in and account transfer ------------------------------------------

  /** The value of the one item a single-choice picker answered, in any shape Alma may send. */
  const singleValue = (picked: unknown): unknown => {
    const first = Array.isArray(picked) ? picked[0] : picked
    return first !== null && typeof first === 'object' ? (first as { value?: unknown }).value : first
  }

  const pickRegion = async (title: string): Promise<Region | undefined> => {
    const value = singleValue(await ui.showQuickPick(
      REGIONS.map((region) => ({ label: REGION_LABEL[region], description: '', detail: '', value: region })),
      { title },
    ))
    return value === 'cn' || value === 'global' ? value : undefined
  }

  /** The accounts chosen in a multi-choice picker, as region and account id. */
  const accountPicksOf = (picked: unknown): Array<[Region, string]> => {
    const picks: Array<[Region, string]> = []
    for (const entry of Array.isArray(picked) ? picked : [picked]) {
      const value = typeof entry === 'string' ? entry : singleValue(entry)
      if (typeof value !== 'string') continue
      const comma = value.indexOf(',')
      const region = value.slice(0, comma)
      if (region === 'cn' || region === 'global') picks.push([region, value.slice(comma + 1)])
    }
    return picks
  }

  /** A path the user typed: absolute, or relative to the workspace (the home folder without one). */
  const resolveInWorkspace = (input: string): string => {
    const root = context.workspace?.rootPath
    return isAbsolute(input) ? input : resolve(root === undefined || root === '' ? homedir() : root, input)
  }

  /** The engine's strict rule for a domain read from a file: a region only when the domain is positively known. */
  const knownRegionOf = (domain: string): Region | undefined => {
    const lowered = domain.trim().toLowerCase()
    if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return 'global'
    if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'global'
    if (lowered === 'workbuddy.cn' || lowered.endsWith('.workbuddy.cn')) return 'cn'
    if (lowered === 'codebuddy.cn' || lowered.endsWith('.codebuddy.cn')) return 'cn'
    return undefined
  }

  const openLoginPage = async (url: string): Promise<boolean> => {
    if (process.platform !== 'win32') return Promise.resolve().then(() => ui.openExternal?.(url)).then(result => result === true, () => false)
    return new Promise(resolve => {
      const browser = spawn(join(process.env.SystemRoot || 'C:/Windows', 'explorer.exe'), [url], { detached: true, stdio: 'ignore', windowsHide: true })
      browser.once('error', () => resolve(false))
      browser.once('spawn', () => { browser.unref(); resolve(true) })
    })
  }
  const loginAttempts: Partial<Record<Region, { loginId?: string }>> = {}
  const loginPanels: Partial<Record<Region, { url?: string; status: string; expiresAt?: number }>> = {}
  const publishLogin = (region: Region, status: string, url?: string, expiresAt?: number) => {
    loginPanels[region] = { status, url, expiresAt }
    panel?.postMessage({ region, login: { status, canCopy: !!url, pending: !!url || status === '正在获取登录地址…', saving: status === '正在保存账号…' } })
  }
  const signInCommand = commands.register('signIn', async (requestedRegion?: unknown) => {
    if (loadError !== undefined) {
      ui.showNotification(`连接引擎未加载，无法登录。${loadError}`, { type: 'error', duration: 8000 })
      return { cancelled: true }
    }
    const region = requestedRegion === 'cn' || requestedRegion === 'global'
      ? requestedRegion : await pickRegion('扫码登录：选择账号属于哪个区域')
    if (region === undefined) return { cancelled: true }
    const stack = stacks[region]
    if (stack === undefined) {
      ui.showNotification(`${REGION_LABEL[region]}的连接引擎没有启动，无法登录。`, { type: 'error', duration: 8000 })
      return { cancelled: true }
    }
    if (loginPanels[region]?.url) {
      const login = loginPanels[region]!
      publishLogin(region, login.status, login.url, login.expiresAt)
      return { region }
    }
    if (loginPanels[region]?.status === '正在获取登录地址…') return { region }
    const attempt: { loginId?: string } = {}
    loginAttempts[region] = attempt
    const isCurrent = () => !disposed && loginAttempts[region] === attempt
    publishLogin(region, '正在获取登录地址…')
    const started = await oauthStart(region).catch(() => ({ error: '无法连接登录服务' }))
    if (!isCurrent()) { if ('loginId' in started) oauthCancel(started.loginId, region); return { cancelled: true } }
    if ('error' in started) {
      publishLogin(region, '无法获取登录地址，请重试。')
      ui.showNotification(`无法开始登录：${started.error}`, { type: 'error', duration: 10000 })
      return { error: started.error }
    }
    attempt.loginId = started.loginId
    const url = URL.canParse(started.verificationUri) ? new URL(started.verificationUri) : undefined
    const allowed = region === 'cn' ? ['www.codebuddy.cn','www.workbuddy.cn'] : ['www.workbuddy.ai','www.codebuddy.ai']
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || !allowed.includes(url.hostname)) {
      oauthCancel(started.loginId, region)
      publishLogin(region, '登录地址无效或不受信任。')
      ui.showError('登录地址不在受信任的 WorkBuddy 域名范围内。')
      return { cancelled: true }
    }
    const minutes = Math.max(1, Math.round(started.expiresIn / 60))
    ui.showNotification(`正在打开 WorkBuddy 登录页。请在页面上扫码并确认，${minutes} 分钟内有效。`, { type: 'info', duration: 12000 })
    const deadline = Date.now() + started.expiresIn * 1000
    publishLogin(region, '等待扫码授权。如果浏览器未打开，请复制链接。', url.href, deadline)
    void openLoginPage(url.href).catch(() => false)
    logger.info(`[workbuddy:${region}] sign-in started`)

    // The command returns at once: waiting for the scan can take minutes, and the
    // answer arrives as a notification.
    void (async () => {
      while (isCurrent() && Date.now() < deadline) {
        await new Promise((settle) => setTimeout(settle, 2500))
        if (!isCurrent() || Date.now() >= deadline) break
        let answer: Awaited<ReturnType<typeof oauthPoll>>
        try {
          answer = await oauthPoll(started.loginId, region)
        } catch {
          continue
        }
        if (!isCurrent()) return
        if (answer.done !== true) continue
        if ('error' in answer) {
          publishLogin(region, /timed out/i.test(answer.error)
            ? '本次扫码链接已过期，已保存的账号不受影响。'
            : '本次授权未完成，已保存的账号不受影响。')
          return
        }
        publishLogin(region, '正在保存账号…')
        const account = answer.account
        try {
          const accountId = await stack.addAccount({
            accessToken: account.accessToken,
            refreshToken: account.refreshToken,
            expiresAtMs: account.expiresAtMs,
            ...account.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs: account.refreshExpiresAtMs },
            domain: account.domain,
            uid: account.uid,
            ...account.nickname === undefined ? {} : { nickname: account.nickname },
            ...account.uin === undefined ? {} : { uin: account.uin },
            ...account.enterpriseId === undefined ? {} : { enterpriseId: account.enterpriseId },
          }, 'plugin')
          publishLogin(region, '登录成功，账号已保存。若是已有账号，会更新原记录。')
          await sendAccounts(region).catch(() => undefined)
          const name = account.nickname?.trim() || 'WorkBuddy 账号'
          ui.showNotification(
            `WorkBuddy 登录成功：${name}（${REGION_LABEL[region]}）。点击输入框下方的 WorkBuddy 状态项可以选用它。`,
            { type: 'success', duration: 12000 },
          )
          logger.info(`[workbuddy:${region}] sign-in finished for account ${String(accountId).slice(0, 6)}…`)
          await refreshBalance(region)
          await renderStatus()
        } catch (error) {
          publishLogin(region, '授权成功，但账号保存失败。')
          ui.showNotification('授权成功，但账号保存失败。', { type: 'error', duration: 12000 })
        }
        return
      }
      if (!isCurrent()) return
      oauthCancel(started.loginId, region)
      publishLogin(region, '本次扫码链接已过期，已保存的账号不受影响。')
    })()
    return { region }
  })

  const exportCommand = commands.register('exportAccounts', async () => {
    if (loadError !== undefined) {
      ui.showNotification(`连接引擎未加载，无法导出。${loadError}`, { type: 'error', duration: 8000 })
      return { cancelled: true }
    }
    const items: Array<{ label: string, description: string, detail: string, value: string }> = []
    for (const region of REGIONS) {
      const stack = stacks[region]
      if (stack === undefined) continue
      for (const [index, account] of (await visibleAccounts(region)).entries()) {
        const name = account.name.trim() === '' ? `账号 ${index + 1}` : account.name
        items.push({ label: `${REGION_LABEL[region]} · ${name}`, description: '', detail: '', value: `${region},${account.id}` })
      }
    }
    if (items.length === 0) {
      ui.showNotification('没有找到 WorkBuddy 的登录账号。', { type: 'warning', duration: 8000 })
      return { cancelled: true }
    }
    const picked: unknown = await ui.showQuickPick(items, {
      title: '导出账号',
      placeholder: '选择要导出的账号。导出的文件里是明文登录凭据，请只保存在你自己的电脑上',
      canSelectMany: true,
    })
    const picks = accountPicksOf(picked)
    if (picks.length === 0) return { cancelled: true }
    const records: unknown[] = []
    for (const [region, accountId] of picks) {
      const credential = await stacks[region]?.poolCredential(accountId)
      if (credential === undefined) continue
      // The document shape sibling credential managers read: the login under `auth`, the identity under `account`.
      records.push(transferRecordOf(credential, {
        auth: {
          accessToken: credential.accessToken,
          refreshToken: credential.refreshToken,
          expiresAt: credential.expiresAtMs > 0 ? Math.floor(credential.expiresAtMs / 1000) : 0,
          ...credential.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAt: Math.floor(credential.refreshExpiresAtMs / 1000) },
          ...credential.lastRefreshAtMs === undefined ? {} : { lastRefreshTime: Math.floor(credential.lastRefreshAtMs / 1000) },
          domain: credential.domain,
        },
        account: {
          uid: credential.uid,
          ...credential.enterpriseId === undefined ? {} : { enterpriseId: credential.enterpriseId },
          ...credential.nickname === undefined ? {} : { nickname: credential.nickname },
          ...credential.uin === undefined ? {} : { uin: credential.uin },
        },
      }))
    }
    if (records.length === 0) {
      ui.showNotification('所选账号的登录信息读取失败，没有导出。', { type: 'error', duration: 8000 })
      return { cancelled: true }
    }
    const typed = await ui.showInputBox({ title: '导出账号', prompt: '保存到哪个文件？', value: 'workbuddy-accounts.json' })
    if (typed === undefined || typed.trim() === '') return { cancelled: true }
    const file = resolveInWorkspace(typed.trim())
    try {
      await writeFile(file, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600 })
    } catch (error) {
      ui.showNotification(`导出失败：${messageOf(error)}`, { type: 'error', duration: 10000 })
      return { error: messageOf(error) }
    }
    ui.showNotification(`已把 ${records.length} 个账号导出到 ${file}。文件里是明文登录凭据，请勿外传。`, { type: 'warning', duration: 15000 })
    return { count: records.length, file }
  })

  const importCommand = commands.register('importAccounts', async () => {
    if (loadError !== undefined) {
      ui.showNotification(`连接引擎未加载，无法导入。${loadError}`, { type: 'error', duration: 8000 })
      return { cancelled: true }
    }
    const typed = await ui.showInputBox({ title: '导入账号', prompt: '账号文件（JSON）的路径', value: 'workbuddy-accounts.json' })
    if (typed === undefined || typed.trim() === '') return { cancelled: true }
    let text: string
    try {
      text = await readFile(resolveInWorkspace(typed.trim()), 'utf8')
    } catch (error) {
      ui.showNotification(`读取文件失败：${messageOf(error)}`, { type: 'error', duration: 10000 })
      return { error: messageOf(error) }
    }
    let records: ReturnType<typeof parseTransferFile>
    try {
      records = parseTransferFile(text)
    } catch (error) {
      ui.showNotification(`账号文件无法读取：${messageOf(error)}`, { type: 'error', duration: 12000 })
      return { error: messageOf(error) }
    }
    const summary: string[] = []
    for (const region of REGIONS) {
      const stack = stacks[region]
      if (stack === undefined) continue
      // Each record goes to the region its own login domain names; other regions skip it.
      const { changes } = mergeTransferRecords(records, records.map((_record, index) => index), region, knownRegionOf)
      for (const credential of changes.values()) {
        await stack.addAccount(credential, 'import').catch((error: unknown) => {
          throw new Error(`账号保存失败：${messageOf(error)}`)
        })
      }
      if (changes.size === 0) continue
      summary.push(`${REGION_LABEL[region]} ${changes.size} 个`)
      await refreshBalance(region)
    }
    await renderStatus()
    const held = previewTransferFile(text).total
    ui.showNotification(
      summary.length === 0
        ? `文件里有 ${held} 个账号，但没有一个属于可识别的登录域名，没有导入。`
        : `已导入 ${summary.join('，')}。点击输入框下方的 WorkBuddy 状态项可以选用。`,
      { type: summary.length === 0 ? 'warning' : 'success', duration: 12000 },
    )
    return { imported: summary, held }
  })

  const multiplierCommand = commands.register('modelMultipliers', async () => {
    const items: Array<{ label: string, description: string, detail: string, value: string }> = []
    for (const region of REGIONS) {
      let models: ProviderModel[] = []
      try {
        models = await listModels(region)
      } catch {
        // A region whose list cannot be read is simply left out.
      }
      for (const model of models) {
        const multiplier = await multiplierOf(region, model.id)
        items.push({
          label: `${REGION_LABEL[region]} · ${model.name}  ${multiplier === undefined ? '未给出倍率' : `×${multiplier}`}`,
          description: model.id,
          detail: multiplier === undefined ? '上游没有给出这个模型的积分倍率' : `上游给出的倍率：×${multiplier}`,
          value: `${region}:${model.id}`,
        })
      }
    }
    if (items.length === 0) {
      ui.showNotification('还没有读到 WorkBuddy 的模型列表。请先运行「WorkBuddy: 刷新模型列表」。', { type: 'warning', duration: 8000 })
      return { count: 0 }
    }
    await ui.showQuickPick(items, { title: 'WorkBuddy 模型积分倍率', placeholder: '查看后按 Esc 关闭' })
    return { count: items.length }
  })

  const refreshCommand = commands.register('refreshModels', async () => {
    const results: string[] = []
    for (const region of REGIONS) {
      try {
        const models = await refreshModels(region)
        results.push(`${REGION_LABEL[region]} ${models.length} 个模型`)
      } catch (error) {
        results.push(`${REGION_LABEL[region]}读取失败（${messageOf(error)}）`)
      }
    }
    const message = `WorkBuddy 模型列表：${results.join('，')}`
    ui.showNotification(message, { type: 'info', duration: 8000 })
    await renderStatus()
    return { message }
  })

  logger.info('[workbuddy] plugin activated')

  let searchToolDisposables: Array<{ dispose(): void }> = []
  try {
    searchToolDisposables = registerSearchTool({ context, stacks, engine: engineModule, logger, agentic: () => advancedSettings.searchAgentic === true, maxContentChars: () => advancedSettings.searchMaxContentChars })
  } catch (error) {
    logger.warn(`[workbuddy] could not register the search tool: ${messageOf(error)}`)
  }
  let cliToolDisposables: Array<{ dispose(): void }> = []
  try {
    cliToolDisposables = registerCliBridge({ context, stacks, settings: cliSettings, logger })
  } catch (error) {
    logger.warn(`[workbuddy] could not register the CodeBuddy CLI bridge: ${messageOf(error)}`)
  }

  // ---- Media tools (image and video generation) -------------------------------

  let mediaToolDisposables: Array<{ dispose(): void }> = []
  try {
    mediaToolDisposables = registerMediaTools({
      context,
      stacks,
      pickPoolAccount: (region) => pickPoolAccount(region, []),
      hasCredential: regionHasCredential,
      mediaEnabled: async (region) => await storage.local.get('media.enabled.' + region, true) !== false,
      logger,
    })
  } catch (error) {
    logger.warn(`[workbuddy] could not register the media tools: ${messageOf(error)}`)
  }

  const panel = ui.createPanel?.({ id: 'accounts', title: 'WorkBuddy 账号', html: `
<style>:root{color-scheme:dark;--wb-bg:#080d1b;--wb-surface:#0e172b;--wb-surface2:#121d35;--wb-surface3:#0a1222;--wb-border:rgba(135,160,210,.18);--wb-border-strong:rgba(135,160,210,.34);--wb-text:#eef4ff;--wb-muted:#8f9dbb;--wb-accent:#7ea4ff;--wb-accent-strong:#a8c1ff;--wb-accent-soft:rgba(126,164,255,.13);--wb-green:#66d6a4;--wb-red:#ff7f8d;--wb-amber:#f0c36a;--wb-radius:14px;--wb-control:10px}
*{box-sizing:border-box}
html,body{margin:0;min-height:100%}
body{font:14px/1.5 "Segoe UI Variable","Segoe UI",system-ui,sans-serif;color:var(--wb-text);background:radial-gradient(1100px 480px at 88% -12%,rgba(126,164,255,.09),transparent 62%),var(--wb-bg);margin:0;padding:20px 18px 40px;min-width:0}
button,select,input{font:inherit;color:inherit}
button{cursor:pointer;border:1px solid var(--wb-border);background:var(--wb-surface2);border-radius:var(--wb-control);padding:8px 12px;line-height:1.2;font-weight:500;transition:background .16s,border-color .16s,color .16s,transform .1s}
button:hover{background:#172544;border-color:var(--wb-border-strong)}
button:active{transform:translateY(1px)}
button:disabled{opacity:.4;cursor:not-allowed;transform:none}
button:focus-visible,select:focus-visible,input:focus-visible{outline:2px solid var(--wb-accent);outline-offset:2px}
select,input[type=number],input[type=text],input[type=search]{background:var(--wb-surface3);border:1px solid var(--wb-border);border-radius:var(--wb-control);padding:8px 10px;color:var(--wb-text);min-width:0}
select:hover,input[type=number]:hover,input[type=text]:hover,input[type=search]:hover{border-color:var(--wb-border-strong)}
input::placeholder{color:#6f7d9a}
p,small{color:var(--wb-muted)}
.wbHeader{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:14px;flex-wrap:wrap}
.wbBrand{display:flex;align-items:center;gap:10px}
.wbMark{width:30px;height:30px;border-radius:10px;background:linear-gradient(145deg,#8aaeff,#5d7fe3);box-shadow:0 8px 22px rgba(86,124,230,.24);display:grid;place-items:center;color:#08101f;font-weight:800;font-size:13px}
.wbBrand strong{display:block;font-size:15px;line-height:1.2;letter-spacing:.01em}
.wbBrand small{display:block;font-size:.72rem;line-height:1.35;color:var(--wb-muted)}
.regionTabs{display:flex;gap:4px;padding:4px;background:var(--wb-surface3);border:1px solid var(--wb-border);border-radius:999px}
.regionTabs button{border:0;background:transparent;border-radius:999px;padding:6px 14px;font-size:.78rem;color:var(--wb-muted)}
.regionTabs button:hover{background:rgba(126,164,255,.08);border-color:transparent}
.regionTabs button[aria-pressed=true]{background:var(--wb-accent-soft);color:var(--wb-accent-strong);box-shadow:inset 0 0 0 1px rgba(126,164,255,.35)}
#balance{font-size:21px;font-weight:650;letter-spacing:-.02em;margin:0 0 16px;padding:15px 18px;border:1px solid var(--wb-border);border-radius:var(--wb-radius);background:linear-gradient(135deg,rgba(126,164,255,.13),rgba(14,23,43,.92) 58%);color:var(--wb-text);min-height:54px}
#balance:empty{display:none}
.featureTabs{display:flex;gap:4px;padding:4px;background:var(--wb-surface3);border:1px solid var(--wb-border);border-radius:999px;margin-bottom:16px;overflow-x:auto;scrollbar-width:none}
.featureTabs::-webkit-scrollbar{display:none}
.featureTabs button{flex:1;min-width:58px;border:1px solid transparent;background:transparent;border-radius:999px;padding:7px 8px;font-size:.8rem;color:var(--wb-muted)}
.featureTabs button:hover{background:rgba(126,164,255,.08)}
.featureTabs button[aria-pressed=true]{background:var(--wb-accent-soft);color:var(--wb-accent-strong);border-color:rgba(126,164,255,.35);font-weight:600}
#notice:empty{display:none}
#notice{margin:0 0 14px;padding:10px 12px;border:1px solid rgba(126,164,255,.25);background:var(--wb-accent-soft);border-radius:12px;color:#cfe0ff;font-size:.8rem}
.wbCard,.infoSection,.modelPanel{background:var(--wb-surface);border:1px solid var(--wb-border);border-radius:var(--wb-radius);padding:16px;min-width:0}
.wbCard{display:grid;gap:13px}
.cardHeader{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}
.cardHeader h2,.infoSection h2,#checkinControls h2,#growthControls h2{font-size:.9rem;line-height:1.3;margin:0;font-weight:650;letter-spacing:.01em;color:#dfe8fb}
.cardHeader small,.hint{font-size:.73rem;color:var(--wb-muted);line-height:1.4}
#accountControls{display:grid;gap:14px;min-width:0}
#accountControls[hidden]{display:none}
.accountActions,.accountSettings,.checkinActions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.accountActions button{font-size:.78rem;padding:7px 11px}
.accountSettings{justify-content:space-between;padding:13px 0;border-top:1px solid var(--wb-border);border-bottom:1px solid var(--wb-border)}
.accountSettings label{display:flex;align-items:center;gap:8px;font-size:.78rem;color:var(--wb-muted);flex:1;min-width:145px}
.accountSettings select{flex:1;width:100%;max-width:none}
.accountSettings input[type=number]{width:78px;text-align:right}
.settingList{display:grid;gap:7px}
.refreshLogin{display:flex;align-items:center;gap:9px;padding:8px 10px;border:1px solid var(--wb-border);border-radius:10px;background:rgba(8,13,27,.35);font-size:.77rem;color:#c5d0e7;line-height:1.35}
#autoWaitLabel[hidden]{display:none}
.refreshLogin input,.account label input,.checkinActions input{width:16px;height:16px;accent-color:var(--wb-accent);flex:none;margin:0}
#accounts{min-width:0}
.account{display:grid;grid-template-columns:minmax(0,1fr) 52px 52px 44px;align-items:center;gap:6px;padding:12px 0;border-bottom:1px solid var(--wb-border);min-width:0}
.account:last-child{border-bottom:0}
.accountHeading{padding:0 0 8px;color:var(--wb-muted);font-size:.7rem}
.accountHeading span:not(:first-child){text-align:center}
.accountHeading span:last-child{grid-column:4}
.accountIdentity{min-width:0}
.account h3{font-size:.87rem;font-weight:600;margin:0;overflow-wrap:anywhere;line-height:1.35}
.account label{display:inline-flex;align-items:center;justify-content:center;margin:0}
.credentialMeta{display:flex;align-items:center;gap:6px;margin-top:4px;font-size:.7rem;color:var(--wb-muted);flex-wrap:wrap}
.credentialMeta.expired,.credentialMeta.warn{color:var(--wb-red)}
.credentialSource{font-size:.65rem;border-radius:999px;padding:1px 6px;background:rgba(126,164,255,.1);color:#9db8f0;border:1px solid rgba(126,164,255,.16)}
.expiryBar{display:inline-block;width:42px;height:4px;border-radius:999px;background:rgba(143,157,187,.22);overflow:hidden}
.expiryBar i{display:block;height:100%;background:var(--wb-accent);border-radius:inherit}
.accountHealth{font-size:.7rem;margin-top:3px;color:var(--wb-muted)}
.accountHealth.warn{color:var(--wb-red)}
.accountHealth.ok{color:var(--wb-green)}
.aliasAccount,.removeAccount{padding:1px 7px;font-size:.67rem;border-radius:999px;border:1px solid var(--wb-border);background:transparent;color:var(--wb-muted)}
.aliasAccount:hover{border-color:var(--wb-border-strong);background:var(--wb-surface2);color:var(--wb-text)}
.removeAccount:hover{color:var(--wb-red);border-color:rgba(255,127,141,.35);background:rgba(255,127,141,.08)}
.accountOrder{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;line-height:1;grid-column:4}
.accountOrder[hidden]{display:none}
.orderRank{font-size:.67rem;color:var(--wb-muted);font-variant-numeric:tabular-nums}
.orderArrows{display:flex;gap:4px}
.accountOrder button{padding:2px 5px;min-width:0;font-size:.62rem;line-height:1.1;border-radius:7px}
#checkinControls,#growthControls{display:grid;gap:12px}
#checkinControls[hidden],#growthControls[hidden]{display:none}
.checkinActions label{display:inline-flex;align-items:center;gap:6px;padding:6px 10px;border:1px solid var(--wb-border);border-radius:999px;background:rgba(8,13,27,.3);font-size:.74rem;color:var(--wb-muted);line-height:1.3}
.checkinActions button{font-size:.76rem;padding:7px 10px}
#checkinResults,#growthResults{list-style:none;padding:0;margin:4px 0 0;display:grid;gap:6px}
#checkinResults li,#growthResults li{padding:8px 10px;border:1px solid var(--wb-border);border-radius:9px;background:rgba(8,13,27,.45);font-size:.77rem;color:#c7d2e8;overflow-wrap:anywhere}
#loginStatus{margin:0;color:var(--wb-muted);font-size:.78rem}
#loginStatus:empty,#checkinResults:empty,#growthResults:empty{display:none}
.saveActions{display:flex;gap:8px;flex-wrap:wrap;padding-top:2px}
#save{background:var(--wb-accent);border-color:transparent;color:#08101f;font-weight:700}
#save:hover{background:var(--wb-accent-strong)}
#discard:hover{border-color:var(--wb-border-strong)}
.modelPanel{display:grid;gap:0;padding:14px 16px}
#info>p{color:var(--wb-muted);padding:4px 2px}
input[type=search]{width:100%;margin-bottom:10px}
.modelRow{display:grid;grid-template-columns:minmax(0,1fr) 46px minmax(72px,auto) 48px;align-items:center;gap:8px;padding:11px 0;border-bottom:1px solid var(--wb-border)}
.modelRow:last-child{border-bottom:0}
.modelRow>span{overflow-wrap:anywhere}
.modelHeader{color:var(--wb-muted);font-size:.69rem;padding-top:0}
.modelRow select{width:100%;max-width:112px;padding:5px 6px;font-size:.75rem}
.modelName{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:.84rem}
.modelFavorite{width:26px;height:26px;padding:0;border:1px solid transparent;border-radius:50%;background:transparent;color:#63708c;font-size:1rem;display:grid;place-items:center}
.modelFavorite:hover{border-color:var(--wb-border);background:var(--wb-surface2)}
.modelFavorite[aria-pressed=true]{color:var(--wb-amber)}
.modelBadge{font-size:.64rem;line-height:1.4;padding:1px 6px;border-radius:999px;white-space:nowrap;font-weight:600}
.modelBadge.promo{background:rgba(126,164,255,.14);color:#a9c3ff}
.modelBadge.pro{background:rgba(102,214,164,.12);color:#7de0b5}
.modelToggle{appearance:none;width:34px;height:20px;border-radius:999px;background:#1a2742;border:1px solid rgba(143,157,187,.4);position:relative;cursor:pointer;margin:auto;padding:0}
.modelToggle:before{content:'';position:absolute;left:3px;top:3px;width:12px;height:12px;border-radius:50%;background:#94a2bc;transition:left .16s,background .16s}
.modelToggle:checked{background:var(--wb-accent);border-color:var(--wb-accent)}
.modelToggle:checked:before{left:17px;background:#08101f}
.modelToggle:disabled{opacity:.45}
.infoPage{display:grid;gap:12px;min-width:0}
.infoSection{padding:16px;display:grid;gap:2px}
.infoSection h2{margin-bottom:8px}
.infoRow{display:flex;justify-content:space-between;align-items:baseline;gap:14px;padding:6px 0}
.infoRow>span:first-child{color:var(--wb-muted);flex:none;font-size:.77rem}
.infoRow>span:last-child{text-align:right;overflow-wrap:anywhere;font-size:.81rem;color:#dbe5f7}
.infoModels{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 2px}
.infoModels span{font-size:.71rem;background:rgba(126,164,255,.1);border:1px solid rgba(126,164,255,.18);border-radius:999px;padding:3px 8px;color:#b8cdf7}
.infoFooter{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:2px 0 0}
.infoFooter small{color:var(--wb-muted);line-height:1.45;font-size:.71rem}
.advancedRow{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid var(--wb-border)}
.advancedRow:last-of-type{border-bottom:0}
.advancedRow label{flex:1}
.advancedRow input[type=checkbox]{width:18px;height:18px;accent-color:var(--wb-accent)}
.advancedPage input[type=text],.advancedPage input[type=number]{width:132px;background:var(--wb-surface3);border:1px solid var(--wb-border);border-radius:9px;padding:7px 9px;color:var(--wb-text)}
.advancedPage .advancedRow span{font-size:.79rem;color:#c8d4ea;flex:1;line-height:1.35}
.advancedNote{display:block;padding:2px 2px 0;line-height:1.5;color:var(--wb-muted);font-size:.73rem}
details{border-bottom:1px solid var(--wb-border);padding:11px 0}summary{cursor:pointer;display:flex;justify-content:space-between;gap:8px;align-items:baseline}summary span:last-child{flex:none;font-size:.72rem;border-radius:999px;padding:2px 8px;background:var(--wb-surface2)}
</style>
<header class="wbHeader"><div class="wbBrand"><span class="wbMark">W</span><div><strong>WorkBuddy</strong><small>账号与模型控制台</small></div></div><nav class="regionTabs" aria-label="区域"><button id="cn">国内版</button><button id="global">国际版</button></nav></header>
<p id="balance"></p>
<nav class="featureTabs" aria-label="功能"><button id="accountPage">账号</button><button id="modelPage">模型</button><button id="capabilityPage">能力</button><button id="diagnosticPage">诊断</button><button id="advancedPage">高级</button></nav>
<p id="notice" role="status"></p>
<section id="info" hidden></section><section id="accountControls">
<div class="wbCard">
  <div class="cardHeader"><div><h2>账号操作</h2><small>登录、刷新与账号池测试</small></div></div>
  <div class="accountActions"><button id="signin">添加账号</button><button id="loginLink" hidden>在浏览器打开</button><button id="copyLogin" hidden>复制链接</button><button id="cancelLogin" hidden>取消添加</button><button id="refresh">刷新</button><button id="rescan">重新检测</button><button id="testPool">测试入池账号</button></div>
  <p id="loginStatus" role="status"></p>
  <div class="accountSettings"><label>当前账号 <select id="current"></select></label><label>入池下限 <input id="floor" type="number" min="0" step="any" value="0"></label></div>
  <div class="settingList"><label class="refreshLogin"><input type="checkbox" id="autoRefresh" disabled> 自动续期即将过期的插件登录</label><label class="refreshLogin" id="autoWaitLabel"><input type="checkbox" id="autoWait" disabled> 自动等待冷却结束再重试（国内版）</label><label class="refreshLogin" id="mediaEnabledLabel"><input type="checkbox" id="mediaEnabled" disabled> 允许 AI 生图与生视频（当前区域）</label></div>
</div>
<div class="wbCard">
  <div class="cardHeader"><div><h2>账号列表</h2><small>勾选后保存，按顺序选择账号</small></div></div>
  <div><div class="account accountHeading"><span>账号</span><span>入池</span><span id="attendanceHeading">签到</span><span>顺序</span></div><div id="accounts"></div></div>
</div>
<div id="checkinControls" class="wbCard">
  <div class="cardHeader"><div><h2>每日签到</h2><small>国内版专属，可查看状态或手动领取</small></div></div>
  <div class="checkinActions"><label><input type="checkbox" id="autoCheckin" disabled> 自动签到（仅 Alma 运行时）</label><button id="checkinStatus">查看签到状态</button><button id="checkinClaim">签到已保存名单</button></div>
  <ul id="checkinResults" aria-live="polite"></ul>
</div>
<div id="growthControls" class="wbCard">
  <div class="cardHeader"><div><h2>成长中心</h2><small>连签、福利与猫猫旅行</small></div></div>
  <div class="checkinActions"><button id="growthStatus">查看成长状态</button><button id="growthRedeem">兑换连签奖励</button><button id="growthTravel">推进猫猫旅行</button><button id="growthBenefits">查看福利活动</button><button id="growthClaimBenefits">领取可用福利</button><label id="autoGrowthRedeemLabel"><input type="checkbox" id="autoGrowthRedeem" disabled> 自动兑换连签奖励</label><label id="autoGrowthTravelLabel"><input type="checkbox" id="autoGrowthTravel" disabled> 自动推进猫猫旅行</label><button id="growthActivity">点亮今日活跃</button><label><input type="checkbox" id="autoGrowthActivity" disabled> 自动点亮今日活跃</label></div>
  <ul id="growthResults" aria-live="polite"></ul>
</div>
<div class="saveActions"><button id="save" disabled>保存选择</button><button id="discard">放弃修改</button></div></section>
<script>
let region = 'cn', snapshot, activePage = 'accounts', pageRequest = 0;
const byId = id => document.getElementById(id);
function send(action, extra = {}) { alma.postMessage({action, region, ...extra}); }
function load() {
  snapshot = undefined;
  byId('accounts').replaceChildren();
  byId('checkinControls').hidden = byId('attendanceHeading').hidden = region !== 'cn';
  byId('growthControls').hidden = false;
  for (const id of ['growthStatus','growthRedeem','growthTravel','growthBenefits','growthClaimBenefits','autoGrowthRedeemLabel','autoGrowthTravelLabel']) byId(id).hidden = region !== 'cn';
  byId('autoWaitLabel').hidden = region !== 'cn';
  byId('checkinResults').replaceChildren();
  byId('growthResults').replaceChildren();
  byId('balance').textContent = '读取中…';
  byId('notice').textContent = '';
  byId('save').disabled = true;
  setPage('accounts');
  for (const key of ['cn','global']) byId(key).setAttribute('aria-pressed', String(key === region));
  send('load');
}
for (const key of ['cn','global']) byId(key).onclick = () => { region = key; load(); };
byId('refresh').onclick = () => send('refresh');
byId('rescan').onclick = () => send('rescanAccounts');
byId('testPool').onclick = () => send('testPoolAccounts');
byId('signin').onclick = () => send('signin');
byId('loginLink').onclick = () => send('loginLink');
byId('copyLogin').onclick = () => send('copyLogin');
byId('cancelLogin').onclick = () => send('cancelLogin');
function credentialSummary(row) {
  const expires = row.expiresAtMs;
  if (!Number.isFinite(expires) || expires <= 0) return { text: '到期时间未知', level: 'unknown', width: null, detail: '未记录登录到期时间' };
  const now = Date.now(), remain = expires - now;
  const date = new Date(expires).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
  const full = new Date(expires).toLocaleString('zh-CN', { hour12: false });
  const issued = row.issuedAtMs;
  const width = Number.isFinite(issued) && expires > issued ? Math.max(0, Math.min(100, Math.round(remain / (expires - issued) * 100))) : null;
  const detail = '到期 ' + full + (Number.isFinite(issued) && issued > 0 ? ' · 上次续期 ' + new Date(issued).toLocaleString('zh-CN', { hour12: false }) : '');
  if (remain <= 0) return { text: '登录已过期', level: 'expired', width: 0, detail };
  const days = Math.floor(remain / 86400000);
  return { text: (days < 1 ? '今天到期' : '剩余 ' + days + ' 天') + ' · ' + date, level: days <= 1 ? 'warn' : 'ok', width, detail };
}
function updateOrderRanks() {
  let remaining = 0;
  for (const row of byId('accounts').children) {
    const checked = row.querySelector('input[name=pool]').checked;
    const order = row.querySelector('.accountOrder');
    if (order) order.hidden = !checked;
    if (!checked) continue;
    remaining += 1;
    row.querySelector('.orderRank').textContent = String(remaining);
  }
  const rows = [...byId('accounts').children].filter(row => row.querySelector('input[name=pool]').checked);
  rows.forEach((row, index) => {
    const buttons = row.querySelectorAll('.accountOrder button');
    buttons[0].disabled = index === 0;
    buttons[1].disabled = index === rows.length - 1;
  });
}
function setPage(page) {
  activePage = page;
  const request = ++pageRequest;
  for (const [key,id] of Object.entries({accounts:'accountPage',models:'modelPage',capabilities:'capabilityPage',diagnostics:'diagnosticPage',advanced:'advancedPage'})) byId(id).setAttribute('aria-pressed',String(page === key));
  byId('accountControls').hidden = page !== 'accounts';
  byId('info').hidden = page === 'accounts';
  byId('info').textContent = page === 'accounts' ? '' : '读取中…';
  if (page !== 'accounts') send(page, {request});
}
byId('accountPage').onclick = () => setPage('accounts');
byId('modelPage').onclick = () => setPage('models');
byId('capabilityPage').onclick = () => setPage('capabilities');
byId('diagnosticPage').onclick = () => setPage('diagnostics');
byId('advancedPage').onclick = () => setPage('advanced');
byId('discard').onclick = load;
byId('autoCheckin').onchange = event => { event.target.disabled = true; send('autoCheckin', {enabled:event.target.checked}); };
byId('autoRefresh').onchange = event => { event.target.disabled = true; send('autoRefreshLogin', {enabled:event.target.checked}); };
byId('autoWait').onchange = event => { event.target.disabled = true; send('autoWait', {enabled:event.target.checked}); };
byId('mediaEnabled').onchange = event => { event.target.disabled = true; send('mediaEnabled', {enabled:event.target.checked}); };
byId('checkinStatus').onclick = () => send('checkinStatus');
byId('checkinClaim').onclick = () => send('checkinClaim');
byId('growthStatus').onclick = () => send('growthStatus');
byId('growthRedeem').onclick = () => send('growthRedeem');
byId('growthTravel').onclick = () => send('growthTravel');
byId('growthBenefits').onclick = () => send('growthBenefits');
byId('growthClaimBenefits').onclick = () => send('growthClaimBenefits');
byId('autoGrowthRedeem').onchange = event => { event.target.disabled = true; send('autoGrowthRedeem', {enabled:event.target.checked}); };
byId('autoGrowthTravel').onchange = event => { event.target.disabled = true; send('autoGrowthTravel', {enabled:event.target.checked}); };
byId('growthActivity').onclick = () => send('growthActivity');
byId('autoGrowthActivity').onchange = event => { event.target.disabled = true; send('autoGrowthActivity', {enabled:event.target.checked}); };
byId('save').onclick = () => {
  const indices = name => [...byId('accounts').querySelectorAll('input[name='+name+']:checked')].map(input => Number(input.value));
  send('save', {snapshot, selected:indices('pool'), attendance:indices('attendance'), current:Number(byId('current').value), floor:Number(byId('floor').value)});
};
function infoSection(title, rows) {
  const box = document.createElement('div'); box.className = 'infoSection';
  const heading = document.createElement('h2'); heading.textContent = title; box.append(heading);
  for (const [label, value] of rows) {
    const line = document.createElement('div'); line.className = 'infoRow';
    const left = document.createElement('span'), right = document.createElement('span');
    left.textContent = label; right.textContent = value === '' || value === undefined ? '—' : String(value);
    line.append(left, right); box.append(line);
  }
  return box;
}
function modelChips(models) {
  const box = document.createElement('div'); box.className = 'infoModels';
  for (const model of models) { const chip = document.createElement('span'); chip.textContent = model.name; chip.title = model.id; box.append(chip); }
  return box;
}
function pageFooter(noteText) {
  const box = document.createElement('div'); box.className = 'infoFooter';
  const button = document.createElement('button'); button.textContent = '重新检查'; button.onclick = () => setPage(activePage);
  const note = document.createElement('small'); note.textContent = noteText;
  box.append(button, note); return box;
}
function renderCapability(data) {
  const page = document.createElement('div'); page.className = 'infoPage';
  page.append(infoSection('连接与对话', [
    ['连接状态', data.connected ? '已连接' : '未连接，请先在账号页登录'],
    ['对话模型', data.stackReady ? data.modelCount + ' 个' : '引擎未启动'],
    ['账号池', data.poolCount ? data.poolCount + ' 个账号' : '未启用'],
  ]));
  const media = infoSection('媒体工具', [
    ['区域授权', data.mediaEnabled ? '已开启' : '已关闭，可在账号页开启'],
    ['生图 / 改图', data.mediaEnabled ? (data.imageModels.length ? data.imageModels.length + ' 个模型' : (data.mediaError || '当前区域没有可用模型')) : '未授权'],
    ['生视频', data.mediaEnabled ? (data.videoModels.length ? data.videoModels.length + ' 个模型' : (data.mediaError || '当前区域没有可用模型')) : '未授权'],
    ['AI 工具', data.stackReady && data.mediaEnabled ? 'workbuddy.draw_image · workbuddy.draw_video' : (data.stackReady ? '已关闭' : '引擎未启动')],
  ]);
  if (data.imageModels.length) { const label = document.createElement('small'); label.textContent = '生图模型'; media.append(label, modelChips(data.imageModels)); }
  if (data.videoModels.length) { const label = document.createElement('small'); label.textContent = '视频模型'; media.append(label, modelChips(data.videoModels)); }
  page.append(media);
  page.append(infoSection('账号功能', [
    ['每日签到', data.checkin ? (data.autoCheckin ? '自动签到已开启' : '自动签到关闭，可在账号页手动签到') : '国际版不支持签到'],
  ]));
  page.append(pageFooter('生图和生视频每次调用会真实扣除积分。'));
  byId('info').replaceChildren(page);
}
function renderAdvanced(data, cli) {
  const page = document.createElement('div'); page.className = 'infoPage advancedPage';
  const section = document.createElement('div'); section.className = 'infoSection';
  const heading = document.createElement('h2'); heading.textContent = '高级行为'; section.append(heading);
  const toggleRow = (id, text, checked) => {
    const row = document.createElement('label'); row.className = 'advancedRow';
    const label = document.createElement('span'); label.textContent = text;
    const input = document.createElement('input'); input.type = 'checkbox'; input.id = id; input.checked = checked === true;
    row.append(label, input); return row;
  };
  const inputRow = (text, id, type, value) => {
    const row = document.createElement('div'); row.className = 'advancedRow';
    const label = document.createElement('span'); label.textContent = text;
    const input = document.createElement('input'); input.type = type; input.id = id; input.value = String(value);
    row.append(label, input); return row;
  };
  section.append(toggleRow('advUsage', '修正用量页客户端标识（usageIdentity）', data.usageIdentity));
  section.append(toggleRow('advKeep', '修正用量页请求列（keepPromptLast）', data.keepPromptLast));
  section.append(toggleRow('advTitle', '会话标题使用轻量模型（sessionTitle）', data.sessionTitleEnabled));
  section.append(inputRow('会话标题模型', 'advTitleModel', 'text', data.sessionTitleModel || 'wb-lite'));
  section.append(toggleRow('advAgentic', '联网搜索综述模式（较慢，可能消耗积分）', data.searchAgentic));
  section.append(inputRow('综述最大字符数（0 不限）', 'advSearchChars', 'number', data.searchMaxContentChars));
  const save = document.createElement('button'); save.textContent = '保存高级配置'; save.onclick = () => send('saveAdvanced', { request: pageRequest, settings: {
    usageIdentity: byId('advUsage').checked,
    keepPromptLast: byId('advKeep').checked,
    sessionTitleEnabled: byId('advTitle').checked,
    sessionTitleModel: byId('advTitleModel').value.trim(),
    searchAgentic: byId('advAgentic').checked,
    searchMaxContentChars: Number(byId('advSearchChars').value),
  } });
  section.append(save); page.append(section);
  const note = document.createElement('small'); note.className = 'advancedNote'; note.textContent = 'usageIdentity 和搜索配置保存后立即生效；keepPromptLast、sessionTitle 需要重载插件或重启 Alma 后生效。';
  page.append(note);
  const unavailable = infoSection('暂不可用（Alma 插件接口限制）', [
    ['channelRejectContinue', 'Alma 插件没有自动发送新回合的接口'],
    ['imageRequestBudgetMiB', 'Alma 没有宿主图片 offload 预算入口'],
  ]);
  page.append(unavailable);
  const cliSection = document.createElement('div'); cliSection.className = 'infoSection';
  const cliHeading = document.createElement('h2'); cliHeading.textContent = 'CodeBuddy CLI 路线'; cliSection.append(cliHeading);
  if (cli) {
    cliSection.append(toggleRow('advCliEnabled', '启用 CodeBuddy CLI 路线（需已安装 CLI）', cli.enabled));
    cliSection.append(inputRow('CLI 入口路径（包内 bin/codebuddy）', 'advCliBinary', 'text', cli.binary));
    cliSection.append(inputRow('CLI 模型（留空用默认）', 'advCliModel', 'text', cli.model));
    cliSection.append(inputRow('权限模式（dontAsk 只读）', 'advCliMode', 'text', cli.permissionMode));
    cliSection.append(inputRow('推理档位（minimal/low/medium/high/xhigh/max）', 'advCliEffort', 'text', cli.effort));
    cliSection.append(inputRow('最大轮数', 'advCliMaxTurns', 'number', cli.maxTurns));
    cliSection.append(inputRow('超时秒数', 'advCliTimeout', 'number', cli.timeoutSecs));
    cliSection.append(inputRow('区域顺序（cn,global）', 'advCliRegionOrder', 'text', cli.regionOrder));
    cliSection.append(inputRow('默认工作目录', 'advCliWorkingDir', 'text', cli.workingDir));
    cliSection.append(inputRow('额外允许目录（逗号分隔）', 'advCliAllowedDirs', 'text', cli.allowedDirs));
    cliSection.append(inputRow('追加系统提示', 'advCliSystemPrompt', 'text', cli.appendSystemPrompt));
    cliSection.append(toggleRow('advCliUnattended', '无工作目录时允许使用临时目录', cli.allowUnattended));
    cliSection.append(inputRow('结果最大字符数', 'advCliMaxReply', 'number', cli.maxReplyChars));
    cliSection.append(inputRow('每会话每小时上限（0 不限）', 'advCliSessionLimit', 'number', cli.maxTurnsPerSessionHour));
    cliSection.append(inputRow('全部每小时上限（0 不限）', 'advCliGlobalLimit', 'number', cli.maxTurnsPerHour));
    const saveCli = document.createElement('button'); saveCli.textContent = '保存 CodeBuddy CLI 配置'; saveCli.onclick = () => send('saveCli', { request: pageRequest, settings: {
      enabled: byId('advCliEnabled').checked, binary: byId('advCliBinary').value.trim(), model: byId('advCliModel').value.trim(),
      permissionMode: byId('advCliMode').value.trim(), effort: byId('advCliEffort').value.trim(),
      maxTurns: Number(byId('advCliMaxTurns').value), timeoutSecs: Number(byId('advCliTimeout').value),
      regionOrder: byId('advCliRegionOrder').value.trim(), workingDir: byId('advCliWorkingDir').value.trim(),
      allowedDirs: byId('advCliAllowedDirs').value.trim(), appendSystemPrompt: byId('advCliSystemPrompt').value,
      allowUnattended: byId('advCliUnattended').checked, maxReplyChars: Number(byId('advCliMaxReply').value),
      maxTurnsPerSessionHour: Number(byId('advCliSessionLimit').value), maxTurnsPerHour: Number(byId('advCliGlobalLimit').value),
    } });
    cliSection.append(saveCli);
    const cliNote = document.createElement('small'); cliNote.className = 'advancedNote'; cliNote.textContent = 'CLI 路线启用、权限和限流配置在保存后需要重载插件或重启 Alma 生效；默认只读 dontAsk，acceptEdits/bypassPermissions 等模式可能修改工作区文件。';
    cliSection.append(cliNote);
  }
  page.append(cliSection);
  byId('info').replaceChildren(page);
}
function renderDiagnostics(data) {
  const page = document.createElement('div'); page.className = 'infoPage';
  const timeText = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '暂无';
  const shortTime = value => value ? new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '暂无';
  const labelText = Object.entries(data.labels || {}).map(([label, count]) => label + ' ' + count).join(' · ') || '无';
  page.append(infoSection('连接', [
    ['引擎', data.stackReady ? '已启动 · dsh-connect-workbuddy ' + data.engineVersion : '未启动'],
    ['登录状态', data.connected ? '已连接' : '未连接'],
    ['本机接口', data.endpoint || '未就绪'],
    ['扫码会话', data.loginBusy ? '等待中' : '无'],
  ]));
  page.append(infoSection('账号与余额', [
    ['账号池', data.poolCount + ' 个成员 · ' + data.eligibleCount + ' 个符合余额条件'],
    ['积分下限', data.floor > 0 ? '低于 ' + data.floor + ' 暂不入池' : '关闭'],
    ['余额读取', data.balanceError ? '最近一次失败' : data.balanceAt ? '成功 · ' + shortTime(data.balanceAt) : '暂无'],
    ['余额数值', data.balanceKnown ? '已获取' : '暂无'],
  ]));
  page.append(infoSection('模型目录', [
    ['缓存模型', data.modelCount + ' 个'],
    ['更新时间', timeText(data.modelAt)],
    ['官方标签', labelText],
  ]));
  page.append(infoSection('后台任务', [
    ['自动签到', data.autoCheckin ? '运行中' : (data.autoPaused ? '已手动暂停' : '关闭')],
    ['签到任务', data.checkinRunning ? '正在执行' : '空闲'],
    ['模型限流暂停', data.pauses?.length ? data.pauses.join('、') : '无'],
    ['自动等待冷却', data.autoWait ? '开启' : '关闭'],
    ['诊断时间', timeText(data.at)],
  ]));
  page.append(pageFooter('仅显示状态与本机接口，不显示账号 ID、令牌或登录文件。'));
  byId('info').replaceChildren(page);
}
alma.onMessage(message => {
  if (!message || message.region !== region) return;
  if (typeof message.copyUrl === 'string') {
    const originalRegion = region;
    const copy = async () => {
      try { await navigator.clipboard.writeText(message.copyUrl); }
      catch {
        const input = document.createElement('textarea');
        input.value = message.copyUrl; document.body.append(input); input.select();
        let copied = false;
        try { copied = document.execCommand('copy'); } finally { input.remove(); }
        if (!copied) throw Error('clipboard unavailable');
      }
      if (region === originalRegion) byId('notice').textContent = '已复制登录链接';
    };
    void copy().catch(() => { if (region === originalRegion) send('copyLoginFallback'); });
    return;
  }
  if (message.login) {
    byId('loginStatus').textContent = message.login.status;
    byId('loginLink').hidden = byId('copyLogin').hidden = !message.login.canCopy;
    byId('cancelLogin').hidden = !message.login.pending;
    byId('signin').disabled = message.login.pending || message.login.saving;
  }
  byId('notice').textContent = message.notice || '';
  if (Array.isArray(message.models) && activePage === 'models' && message.request === pageRequest) {
    const search = document.createElement('input'), list = document.createElement('div');
    search.type = 'search'; search.placeholder = '搜索模型'; search.setAttribute('aria-label', '搜索模型');
    function render() {
      const query = search.value.trim().toLowerCase();
      const matching = message.models.filter(model => (model.name + ' ' + model.id).toLowerCase().includes(query));
      list.replaceChildren(...matching.map(model => {
        const row = document.createElement('div'); row.className = 'modelRow';
        const name = document.createElement('span'), price = document.createElement('span');
        name.className = 'modelName';
        const favorite = document.createElement('button'); favorite.className = 'modelFavorite'; favorite.textContent = '★'; favorite.setAttribute('aria-pressed', String(model.favorite)); favorite.setAttribute('aria-label', model.name + (model.favorite ? '：取消收藏' : '：收藏模型')); favorite.title = model.favorite ? '取消收藏' : '收藏'; favorite.onclick = () => send('modelFavorite', { model:model.id, request:pageRequest });
        name.append(favorite, document.createTextNode(model.name));
        if (model.badge) {
          const badge = document.createElement('span');
          badge.className = 'modelBadge ' + (/pro/i.test(model.badge) ? 'pro' : 'promo');
          badge.textContent = model.badge;
          name.append(badge);
        }
        name.title = model.details || model.id; price.textContent = model.price;
        const enabled = document.createElement('input'); enabled.className = 'modelToggle'; enabled.setAttribute('role','switch'); enabled.setAttribute('aria-label',model.name + '：在 Alma 启用');
        enabled.type = 'checkbox'; enabled.checked = model.enabled; enabled.disabled = model.enabled === null;
        enabled.onchange = () => { enabled.disabled = true; send('modelEnable',{model:model.id, enabled:enabled.checked, request:pageRequest}); };
        const effort = document.createElement('select'); effort.setAttribute('aria-label','默认推理档位');
        effort.append(new Option('跟随模型默认',''), ...model.levels.map(level => new Option(level,level,false,level === model.effort)));
        effort.onchange = () => send('modelEffort',{model:model.id, effort:effort.value, request:pageRequest});
        effort.disabled = !model.levels.length;
        if (!model.levels.length) effort.replaceChildren(new Option('不适用',''));
        row.append(name,price,effort,enabled); return row;
      }));
      if (!matching.length) list.textContent = query ? '没有匹配的模型' : '暂无模型，请刷新模型目录。';
    }
    const heading = document.createElement('div'); heading.className = 'modelRow modelHeader';
    for (const text of ['模型名称','倍率','思考深度','Alma 启用']) { const cell = document.createElement('span'); cell.textContent = text; heading.append(cell); }
    search.oninput = render; const panel = document.createElement('div'); panel.className = 'modelPanel'; panel.append(search,heading,list); byId('info').replaceChildren(panel); render();
  }
  if (message.request === pageRequest && activePage === 'capabilities' && message.capability) renderCapability(message.capability);
  if (message.request === pageRequest && activePage === 'diagnostics' && message.diagnostic) renderDiagnostics(message.diagnostic);
  if (message.request === pageRequest && activePage === 'advanced' && message.advanced) renderAdvanced(message.advanced, message.cli);
  if (message.request === pageRequest && Array.isArray(message.info)) byId('info').replaceChildren(...message.info.map(line => { const item = document.createElement('p'); item.textContent = line; return item; }));
  if (Array.isArray(message.checkin)) byId('checkinResults').replaceChildren(...message.checkin.map(line => { const item = document.createElement('li'); item.textContent = line; return item; }));
  if (Array.isArray(message.growth)) byId('growthResults').replaceChildren(...message.growth.map(line => { const item = document.createElement('li'); item.textContent = line; return item; }));
  if (typeof message.autoCheckin === 'boolean') { byId('autoCheckin').checked = message.autoCheckin; byId('autoCheckin').disabled = false; }
  if (typeof message.autoRefresh === 'boolean') { byId('autoRefresh').checked = message.autoRefresh; byId('autoRefresh').disabled = false; }
  if (typeof message.autoWait === 'boolean') { byId('autoWait').checked = message.autoWait; byId('autoWait').disabled = false; }
  if (typeof message.mediaEnabled === 'boolean') { byId('mediaEnabled').checked = message.mediaEnabled; byId('mediaEnabled').disabled = false; }
  if (typeof message.autoGrowthRedeem === 'boolean') { byId('autoGrowthRedeem').checked = message.autoGrowthRedeem; byId('autoGrowthRedeem').disabled = false; }
  if (typeof message.autoGrowthTravel === 'boolean') { byId('autoGrowthTravel').checked = message.autoGrowthTravel; byId('autoGrowthTravel').disabled = false; }
  if (typeof message.autoGrowthActivity === 'boolean') { byId('autoGrowthActivity').checked = message.autoGrowthActivity; byId('autoGrowthActivity').disabled = false; }
  if (!message.rows) return;
  snapshot = message.snapshot;
  byId('floor').value = String(message.floor ?? 0);
  byId('balance').textContent = message.balance;
  byId('current').replaceChildren(new Option('跟随桌面端','-1'), ...message.rows.map((row,index) => new Option(row.name,String(index),false,row.fixed)));
  byId('accounts').replaceChildren(...message.rows.map((row, index) => {
    const group = document.createElement('article');
    group.className = 'account';
    const identity = document.createElement('div'); identity.className = 'accountIdentity';
    const title = document.createElement('h3');
    title.textContent = row.name + (row.current ? ' · 当前' : '');
    identity.append(title);
    const expiry = credentialSummary(row);
    const meta = document.createElement('div'); meta.className = 'credentialMeta ' + expiry.level; meta.title = expiry.detail;
    const expiryText = document.createElement('span'); expiryText.textContent = expiry.text;
    if (expiry.width !== null) { const bar = document.createElement('span'); bar.className = 'expiryBar'; const fill = document.createElement('i'); fill.style.width = expiry.width + '%'; bar.append(fill); meta.append(expiryText, bar); } else meta.append(expiryText);
    if (row.credentialSource) { const source = document.createElement('span'); source.className = 'credentialSource'; source.textContent = row.credentialSource; source.title = row.credentialSource === '插件自有' ? '由插件自身保存并可自动续期' : '只读凭据，不会由插件自动续期'; meta.append(source); }
    if (row.enterprise) { const enterprise = document.createElement('span'); enterprise.textContent = '企业版'; meta.append(enterprise); }
    const aliasButton = document.createElement('button'); aliasButton.className = 'aliasAccount'; aliasButton.textContent = '别名'; aliasButton.setAttribute('aria-label', row.name + '：设置账号别名'); aliasButton.onclick = () => send('aliasAccount', { snapshot, index });
    const remove = document.createElement('button'); remove.className = 'removeAccount'; remove.textContent = '移除'; remove.setAttribute('aria-label', row.name + '：从插件移除账号'); remove.onclick = () => send('removeAccount', { snapshot, index });
    meta.append(aliasButton, remove);
    if (row.stateText) { const healthLine = document.createElement('div'); healthLine.className = 'accountHealth ' + (row.stateLevel || ''); healthLine.textContent = row.stateText; identity.append(healthLine); }
    identity.append(meta); group.append(identity);
    const order = document.createElement('div'); order.className = 'accountOrder';
    order.hidden = !row.checked;
    const rank = document.createElement('span'); rank.className = 'orderRank';
    const arrows = document.createElement('span'); arrows.className = 'orderArrows';
    order.append(rank, arrows);
    for (const [direction, caption] of [['up','上移'],['down','下移']]) {
      const button = document.createElement('button');
      button.textContent = direction === 'up' ? '▲' : '▼';
      button.setAttribute('aria-label',row.name + '：' + caption + '入池顺序');
      button.onclick = () => {
        const siblingKey = direction === 'up' ? 'previousElementSibling' : 'nextElementSibling';
        let sibling = group[siblingKey];
        while (sibling && !sibling.querySelector('input[name=pool]').checked) sibling = sibling[siblingKey];
        if (sibling) {
          if (direction === 'up') sibling.before(group);
          else sibling.after(group);
          updateOrderRanks();
        }
      };
      arrows.append(button);
    }
    for (const [name,text,checked] of [['pool','加入账号池',row.checked], ...(region === 'cn' ? [['attendance','加入签到名单',row.attendance]] : [])]) {
      const label = document.createElement('label'), input = document.createElement('input');
      input.type = 'checkbox'; input.name = name; input.checked = checked; input.value = String(index);
      if (name === 'pool') input.onchange = () => { order.hidden = !input.checked; updateOrderRanks(); };
      input.setAttribute('aria-label',row.name + '：' + text); label.append(input); group.append(label);
    }
    group.append(order);
    return group;
  }));
  updateOrderRanks();
  byId('save').disabled = false;
});
load();
</script>` })
  const snapshots = new Map<number, { region: Region, ids: string[] }>()
  let snapshotNumber = 0
  const sendAccounts = async (region: Region, notice = '') => {
    const stack = stacks[region]
    if (!stack) { panel?.postMessage({ region, notice: '连接引擎未启动' }); return }
    const poolOrder = pools[region];
    const rank = (id: string) => { const index = poolOrder.indexOf(id); return index === -1 ? Infinity : index };
    const accounts = (await visibleAccounts(region)).slice().sort((left, right) => rank(left.id) - rank(right.id))
    for (const account of accounts) accountExpiries[region][account.id] = account.expiresAtMs ?? 0
    const selected = stack.selectedAccountId()
    const current = stack.rotatedAccount() ?? selected
    const snapshot = ++snapshotNumber
    snapshots.set(snapshot, { region, ids: accounts.map(account => account.id) })
    if (snapshots.size > 32) snapshots.delete(snapshot - 32)
    const record = credits[region]
    const savedAttendance: string[] = region === 'cn' ? await storage.local.get('attendance.cn', []) : []
    const rawAliases = await storage.local.get('aliases.' + region, {})
    const aliases: Record<string, unknown> = rawAliases && typeof rawAliases === 'object' && !Array.isArray(rawAliases) ? rawAliases : {}
    const displayName = (account: RegionAccount, index: number) => { const original = account.name.trim(); const fallback = original || `账号 ${index + 1}`; const alias = typeof aliases[account.id] === 'string' ? String(aliases[account.id]).trim() : ''; return alias ? (original ? alias + ' · ' + original : alias) : fallback }
    panel?.postMessage({ region, snapshot, notice, login: { status: loginPanels[region]?.status ?? '', canCopy: !!loginPanels[region]?.url, pending: !!loginPanels[region]?.url || loginPanels[region]?.status === '正在获取登录地址…', saving: loginPanels[region]?.status === '正在保存账号…' }, floor: poolFloor[region], autoCheckin: region === 'cn' && await storage.local.get('attendance.auto.cn', false) === true, autoRefresh: await storage.local.get('refresh.auto.' + region, true) === true, autoWait: region === 'cn' && await storage.local.get('pool.autoWait.cn', false) === true, mediaEnabled: await storage.local.get('media.enabled.' + region, true) !== false, autoGrowthRedeem: region === 'cn' && await storage.local.get('growth.auto.redeem.cn', false) === true, autoGrowthTravel: region === 'cn' && await storage.local.get('growth.auto.travel.cn', false) === true, autoGrowthActivity: await storage.local.get('growth.auto.activity.' + region, false) === true,
      balance: record.balanceError ? '余额读取失败' : record.balance === undefined ? '余额暂无' : `${pools[region].length ? '账号池总余额' : '余额'} ${formatCredits(record.balance)}`,
      rows: accounts.map((account, index) => ({ name: displayName(account, index),
        checked: pools[region].includes(account.id),
        fixed: account.id === selected, attendance: savedAttendance.includes(account.id),
        current: account.id === current, expiresAtMs: account.expiresAtMs ?? null, issuedAtMs: account.issuedAtMs ?? null, enterprise: account.enterprise === true, credentialSource: account.owner === 'plugin' ? '插件自有' : account.owner === 'desktop' ? '桌面端只读' : account.owner === 'import' ? '导入只读' : '只读凭据', stateText: accountState(region, account.id).text, stateLevel: accountState(region, account.id).level })),
    })
  }
  let checkingIn = false
  let testingAccounts = false
  let growthBusy = false
  let disposed = false
  let autoPaused = false
  const autoEnabled = async () => !disposed && !autoPaused && await storage.local.get('attendance.auto.cn', false) === true
  const runCheckins = async (mode: 'status' | 'manual' | 'auto') => {
    const stack = stacks.cn
    if (checkingIn || !stack || disposed) {
      if (checkingIn && !disposed) panel?.postMessage({ region: 'cn', notice: '签到任务正在进行，请稍后再试。' })
      return
    }
    checkingIn = true
    try {
      if (mode === 'auto' && !await autoEnabled()) return
      const saved = await storage.local.get('attendance.cn', [])
      const accounts = (await visibleAccounts('cn')).filter(account => Array.isArray(saved) && saved.includes(account.id))
      if (!accounts.length) { if (mode !== 'auto') panel?.postMessage({ region: 'cn', checkin: ['请先勾选并保存签到名单。'] }); return }
      if (mode === 'manual' && await ui.showConfirmDialog('为已保存名单领取今日签到奖励？', { title: '确认签到' }) !== true) return
      const results: string[] = []
      let claimed = false
      for (const [index, account] of accounts.entries()) {
        if (disposed || (mode === 'auto' && !await autoEnabled())) break
        const result = await stack.checkin(account.id, mode !== 'status', async () => {
          const current = await storage.local.get('attendance.cn', [])
          if (!Array.isArray(current) || !current.includes(account.id) || disposed || (mode === 'auto' && !await autoEnabled())) return false
          const key = 'attendance.attempt.cn.' + account.id
          const last = await storage.local.get(key, 0)
          const now = Date.now()
          if (mode !== 'manual' && (typeof last !== 'number' || now - last < 86400000)) return false
          await storage.local.set(key, now)
          return !disposed && (mode !== 'auto' || await autoEnabled())
        }).catch(() => '签到状态或本地记录读取失败')
        if (result === '签到成功') claimed = true
        results.push((account.name.trim() || '账号 ' + (index + 1)) + '：' + result)
      }
      if (claimed && !disposed) await refreshBalance('cn')
      if (!disposed) panel?.postMessage({ region: 'cn', checkin: results })
    } finally { checkingIn = false }
  }
  const tickCheckin = () => void runCheckins('auto').catch(() => logger.warn('[workbuddy] 自动签到未完成'))
  const checkinTimer = setInterval(tickCheckin, 30 * 60_000)
  tickCheckin()
  const runExpiryRefresh = async (region: Region) => {
    if (disposed) return
    const stack = stacks[region]
    if (!stack || await storage.local.get('refresh.auto.' + region, true) !== true) return
    let changed = false
    for (const account of await visibleAccounts(region)) {
      if (account.owner !== 'plugin') continue
      try {
        if (await stack.refreshIfExpiring(account.id)) { changed = true; logger.info(`[workbuddy:${region}] refreshed an expiring login`) }
      } catch { logger.warn(`[workbuddy:${region}] an expiring login was not refreshed`) }
    }
    if (changed && !disposed) { await refreshBalance(region).catch(() => undefined); await sendAccounts(region).catch(() => undefined) }
  }
  const refreshLoginTimer = setInterval(() => { for (const region of REGIONS) void runExpiryRefresh(region).catch(() => undefined) }, 30 * 60_000)
  for (const region of REGIONS) void runExpiryRefresh(region).catch(() => undefined)
  const runGrowthAuto = async () => {
    if (growthBusy || disposed) return
    const redeemOn = await storage.local.get('growth.auto.redeem.cn', false).catch(() => false) === true
    const travelOn = await storage.local.get('growth.auto.travel.cn', false).catch(() => false) === true
    if (!redeemOn && !travelOn) return
    const stack = stacks.cn
    if (!stack) return
    const accounts = (await visibleAccounts('cn')).filter(account => pools.cn.includes(account.id))
    if (!accounts.length) return
    growthBusy = true
    let changed = false
    try {
      for (const account of accounts) {
        if (disposed) break
        if (redeemOn && await storage.local.get('growth.auto.redeem.cn', false).catch(() => false) === true) {
          try { const redeemed = await stack.growthRedeem(account.id); if (redeemed.length > 0) changed = true } catch { /* leave account for the next round */ }
        }
        if (travelOn && await storage.local.get('growth.auto.travel.cn', false).catch(() => false) === true) {
          try { const outcome = await stack.growthTravelAdvance(account.id); if (outcome.action === 'claimed' || outcome.action === 'departed') changed = true } catch { /* leave account for the next round */ }
        }
      }
    } finally { growthBusy = false }
    if (changed && !disposed) await refreshBalance('cn').catch(() => undefined)
  }
  const growthTimer = setInterval(() => void runGrowthAuto().catch(() => undefined), 30 * 60_000)
  void runGrowthAuto().catch(() => undefined)
  const activityModelId = async (region: Region): Promise<string> => {
    const models = await listModels(region).catch(() => [])
    const model = models.find(entry => !/auto|router/i.test(entry.id))
    return model?.id ?? (region === 'cn' ? 'hy3' : 'deepseek-v4.1-flash')
  }
  const runActivityAuto = async (region: Region) => {
    if (growthBusy || disposed) return
    if (await storage.local.get('growth.auto.activity.' + region, false).catch(() => false) !== true) return
    const stack = stacks[region]
    if (!stack) return
    const accounts = (await visibleAccounts(region)).filter(account => pools[region].includes(account.id) && account.owner === 'plugin')
    if (!accounts.length) return
    growthBusy = true
    let activated = false
    try {
      const modelId = await activityModelId(region)
      for (const account of accounts) {
        if (disposed) break
        try { const outcome = await stack.growthActivate(account.id, modelId); if (outcome.status === 'activated') activated = true } catch { /* leave for the next round */ }
      }
    } finally { growthBusy = false }
    if (activated && !disposed) await refreshBalance(region).catch(() => undefined)
  }
  const activityTimer = setInterval(() => { for (const region of REGIONS) void runActivityAuto(region).catch(() => undefined) }, 30 * 60_000)
  for (const region of REGIONS) void runActivityAuto(region).catch(() => undefined)
  const panelSubscription = panel?.onMessage(async (message: any) => {
    const region = message?.region
    if (region !== 'cn' && region !== 'global') return
    try {
      if (message.action === 'load') await sendAccounts(region)
      if (message.action === 'refresh') { await refreshBalance(region); await sendAccounts(region) }
      if (message.action === 'cancelLogin') {
        const attempt = loginAttempts[region]
        if (loginPanels[region]?.url || loginPanels[region]?.status === '正在获取登录地址…') {
          delete loginAttempts[region]
          if (attempt?.loginId) oauthCancel(attempt.loginId, region)
          publishLogin(region, '已取消添加账号。')
        }
        return
      }
      if (['loginLink', 'copyLogin', 'copyLoginFallback'].includes(message.action)) {
        const login = loginPanels[region]
        const url = login?.url
        if (!url || (login.expiresAt ?? 0) <= Date.now()) {
          panel?.postMessage({ region, notice: '登录链接已失效，请等本次扫码结束后重新添加账号。' }); return
        }
        if (message.action === 'loginLink') {
          const opened = await openLoginPage(url).catch(() => false)
          panel?.postMessage({ region, notice: opened === true ? '已请求打开默认浏览器。若未弹出，请复制链接。' : '未能打开浏览器，请复制链接。' })
        } else if (message.action === 'copyLogin') panel?.postMessage({ region, copyUrl: url })
        else void ui.showInputBox({ title: 'WorkBuddy 登录', prompt: '无法直接写入剪贴板，请手动复制地址。', value: url }).catch(() => undefined)
        return
      }
      if (message.action === 'signin') {
        panel?.postMessage({region, notice:'正在打开登录页；扫码完成后请刷新账号列表。'})
        await commands.execute(`${context.id}.signIn`, region)
        return
      }
      if (['models','modelEnable','modelEffort','modelTest','modelFavorite'].includes(message.action)) {
        const models = await listModels(region)
        const stack = stacks[region]
        const target = models.find(model => model.id === message.model)
        const port = /^\d+$/.test(process.env.ALMA_PORT ?? '') ? process.env.ALMA_PORT : '23001'
        const providerId = 'plugin:' + context.id + ':' + PROVIDER_ID[region]
        const endpoint = 'http://127.0.0.1:' + port + '/api/providers/' + encodeURIComponent(providerId) + '/models'
        const settingsEndpoint = 'http://127.0.0.1:' + port + '/api/settings'
        const readEnabled = async (): Promise<string[] | null> => {
          const response = await fetch(settingsEndpoint, {signal:AbortSignal.timeout(5000)}).catch(() => null)
          if (response?.ok) {
            const payload = await response.json().catch(() => null)
            const settings = payload?.settings ?? payload?.data?.settings ?? payload?.data ?? payload
            const saved = settings?.['plugin-provider-models:' + providerId]
            if (Array.isArray(saved)) {
              const ids = saved.map((item: any) => typeof item === 'string' ? item : typeof item?.id === 'string' ? item.id : '').filter((id: string) => id.length > 0)
              return ids
            }
          }
          const providers = await fetch('http://127.0.0.1:' + port + '/api/providers', {signal:AbortSignal.timeout(5000)}).catch(() => null)
          if (!providers?.ok) return null
          const payload = await providers.json().catch(() => null)
          const list = Array.isArray(payload) ? payload : (payload?.providers ?? payload?.data ?? [])
          const provider = Array.isArray(list) ? list.find((entry: any) => entry?.id === providerId) : undefined
          return Array.isArray(provider?.models) ? provider.models.filter((id: unknown) => typeof id === 'string') : null
        }
        if (stack) for (const model of models) {
          const saved = await storage.local.get('effort.' + region + '.' + model.id, '')
          if (typeof saved === 'string' && model.capabilities.reasoningLevels?.includes(saved)) stack.defaultEfforts.set(model.id, saved)
        }
        let notice = ''
        let enabled = await readEnabled()
        const rawFavorites = await storage.local.get('model.favorites.' + region, []).catch(() => [])
        let favorites: string[] = Array.isArray(rawFavorites) ? rawFavorites.filter((id): id is string => typeof id === 'string') : []
        if (message.action === 'modelEnable' && target && enabled && typeof message.enabled === 'boolean') {
          const ids = enabled.filter(id => id !== target.id)
          if (message.enabled) ids.push(target.id)
          const response = await fetch(endpoint, {method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({models:ids}),signal:AbortSignal.timeout(5000)})
          notice = response.ok ? '已更新启用状态' : '保存失败，请在 Alma 模型设置中重试'
          enabled = await readEnabled()
        }
        if (message.action === 'modelFavorite' && target) {
          favorites = favorites.includes(target.id) ? favorites.filter(id => id !== target.id) : [...favorites, target.id]
          await storage.local.set('model.favorites.' + region, favorites)
          notice = favorites.includes(target.id) ? '已收藏模型' : '已取消收藏'
        }
        if (message.action === 'modelEffort' && stack && target && typeof message.effort === 'string' && (message.effort === '' || target.capabilities.reasoningLevels?.includes(message.effort))) {
          await storage.local.set('effort.' + region + '.' + target.id, message.effort)
          if (message.effort) stack.defaultEfforts.set(target.id,message.effort)
          else stack.defaultEfforts.delete(target.id)
          notice = '已保存默认推理档位'
        }
        if (message.action === 'modelTest' && stack && target) {
          if (await ui.showConfirmDialog(`用 ${target.name} 发送一次真实体积探测（约 25k token）？可能扣除积分。`, {title:'确认模型测试'}) !== true) return
          const result = await stack.probeCurrent(target.id).catch(() => ({ ok: false, status: 0, outcome: 'unavailable' }))
          notice = result.ok ? '模型真实探测通过' : result.status ? '模型真实探测未通过（HTTP ' + result.status + '）' : '模型真实探测未完成：超时或连接异常'
        }
        if (!enabled && !notice) notice = '无法读取启用列表，请使用 Alma 模型设置。'
        const ordered = [...models].sort((left, right) => {
          const rank = (model: ProviderModel) => (enabled !== null && enabled.includes(model.id) ? 0 : 2) + (favorites.includes(model.id) ? 0 : 1)
          return rank(left) - rank(right)
        })
        panel?.postMessage({ region, request:message.request, notice, models:ordered.map(model => ({ id:model.id, name:model.name.replace(/（(?:免费|×[^）]+)）$/, '').replace(model.promoLabel ? ' · ' + model.promoLabel : '', ''), badge:model.promoLabel ?? '', favorite:favorites.includes(model.id), price:model.creditMultiplier === 0 ? '免费' : model.creditMultiplier === undefined ? '倍率未知' : '×' + model.creditMultiplier, details:model.description, enabled:enabled ? enabled.includes(model.id) : null, effort:stack?.defaultEfforts.get(model.id) ?? '', levels:model.capabilities.reasoningLevels ?? [] })) })
      }
      if (message.action === 'advanced') { panel?.postMessage({ region, request: message.request, advanced: advancedSettings, cli: cliSettings }); return }
      if (message.action === 'saveAdvanced') {
        advancedSettings = normalizeAdvanced(message.settings)
        await storage.local.set('advanced.settings', advancedSettings)
        for (const item of REGIONS) stacks[item]?.setUsageIdentity?.(advancedSettings.usageIdentity)
        panel?.postMessage({ region, request: message.request, advanced: advancedSettings, cli: cliSettings, notice: '已保存高级配置；keepPromptLast 和 sessionTitle 重载插件或重启 Alma 后生效。' })
        return
      }
      if (message.action === 'saveCli') {
        cliSettings = normalizeCliSettings(message.settings)
        await storage.local.set('cli.settings', cliSettings)
        panel?.postMessage({ region, request: message.request, advanced: advancedSettings, cli: cliSettings, notice: '已保存 CodeBuddy CLI 配置；重载插件或重启 Alma 后生效。' })
        return
      }
      if (message.action === 'capabilities') {
        const stack = stacks[region]
        const connected = await regionHasCredential(region)
        const mediaEnabled = await storage.local.get('media.enabled.' + region, true) !== false
        let modelCount = 0
        try { modelCount = (await listModels(region)).length } catch { /* the count is optional here */ }
        let media: any[] = []
        let mediaError = ''
        if (connected && stack && mediaEnabled) {
          try { media = await stack.fetchMediaModels() } catch { mediaError = '媒体模型列表读取失败，可稍后重试' }
        }
        const mediaOf = (kind: string) => media.filter(model => Array.isArray(model?.tags) && model.tags.some((tag: unknown) => typeof tag === 'string' && tag.includes(kind))).map(model => ({ name: String(model.name ?? model.id), id: String(model.id) }))
        panel?.postMessage({ region, request: message.request, capability: {
          connected,
          stackReady: !!stack,
          mediaEnabled,
          modelCount,
          checkin: region === 'cn',
          autoCheckin: region === 'cn' && await autoEnabled(),
          poolCount: pools[region].length,
          imageModels: mediaOf('image'),
          videoModels: mediaOf('video'),
          mediaError,
        } })
      }
      if (message.action === 'diagnostics') {
        const record = credits[region]
        const cached = await storage.local.get<any>(modelsKey(region), undefined).catch(() => undefined)
        const cachedModels: any[] = Array.isArray(cached?.models) ? cached.models : []
        const labels: Record<string, number> = {}
        for (const model of cachedModels) if (typeof model?.promoLabel === 'string' && model.promoLabel) labels[model.promoLabel] = (labels[model.promoLabel] ?? 0) + 1
        const stack = stacks[region]
        const eligible = pools[region].filter(id => !healthOf(region, id).exhausted && (poolFloor[region] === 0 || (healthOf(region, id).balance ?? 0) >= poolFloor[region])).length
        panel?.postMessage({ region, request: message.request, diagnostic: {
          at: Date.now(),
          connected: await regionHasCredential(region),
          stackReady: !!stack,
          engineVersion,
          balanceError: !!record.balanceError,
          balanceKnown: typeof record.balance === 'number' && Number.isFinite(record.balance),
          balanceAt: record.balanceAt ?? null,
          poolCount: pools[region].length,
          eligibleCount: eligible,
          floor: poolFloor[region] || 0,
          modelCount: cachedModels.length,
          modelAt: cached?.at ?? null,
          labels,
          autoCheckin: region === 'cn' && await autoEnabled(),
          autoPaused: region === 'cn' && autoPaused,
          checkinRunning: checkingIn,
          endpoint: stack?.baseUrl() ?? '',
          loginBusy: !!loginPanels[region]?.url,
          pauses: Object.entries(modelPauses[region]).filter(([, pause]) => pause.until > Date.now()).map(([modelId, pause]) => modelId + ' 至 ' + clock(pause.until)),
          autoWait: region === 'cn' && await storage.local.get('pool.autoWait.cn', false) === true,
        } })
      }
      if (region === 'cn' && message.action === 'autoCheckin' && typeof message.enabled === 'boolean') {
        if (!message.enabled) autoPaused = true
        try {
          if (!message.enabled || await ui.showConfirmDialog('仅为已保存签到名单自动领取奖励，是否开启？', {title: '自动签到'}) === true) {
            await storage.local.set('attendance.auto.cn', message.enabled)
            autoPaused = !message.enabled
          }
        } finally { panel?.postMessage({region, autoCheckin: await autoEnabled()}) }
        return
      }
      if (message.action === 'growthActivity') {
        const stack = stacks[region]
        if (!stack) { panel?.postMessage({ region, growth: ['连接引擎未启动'] }); return }
        if (growthBusy) { panel?.postMessage({ region, growth: ['成长中心任务正在进行中。'] }); return }
        const accountIds = pools[region].slice()
        const accounts = (await visibleAccounts(region)).filter(account => accountIds.includes(account.id))
        if (!accounts.length) { panel?.postMessage({ region, growth: ['请先勾选并保存入池账号。'] }); return }
        if (await ui.showConfirmDialog(`为入池的 ${accounts.length} 个账号点亮今日活跃？每个账号会通过控制台 ACP 发送一条简短对话，可能消耗少量积分。`, { title: '确认点亮今日活跃' }) !== true) return
        growthBusy = true
        const results: string[] = []
        let activated = false
        try {
          const modelId = await activityModelId(region)
          for (const [index, account] of accounts.entries()) {
            if (disposed) break
            const label = account.name.trim() || '账号 ' + (index + 1)
            if (account.owner !== 'plugin') { results.push(`${label}：只读凭据，请在 WorkBuddy 中点亮`); continue }
            const outcome = await stack.growthActivate(account.id, modelId).catch(() => ({ status: 'failed', reason: '请求失败' }))
            if (outcome.status === 'already-active') results.push(`${label}：今日已活跃`)
            else if (outcome.status === 'activated') { activated = true; results.push(`${label}：已点亮今日活跃${outcome.score !== undefined ? '（活跃分 ' + outcome.score + '）' : ''}`) }
            else results.push(`${label}：点亮失败（${outcome.reason || '未知原因'}）`)
          }
        } finally { growthBusy = false }
        if (!disposed) panel?.postMessage({ region, growth: results })
        if (activated && !disposed) await refreshBalance(region).catch(() => undefined)
        return
      }
      if (region === 'cn' && ['growthStatus','growthRedeem','growthTravel','growthBenefits','growthClaimBenefits'].includes(message.action)) {
        const stack = stacks.cn
        if (!stack) { panel?.postMessage({ region, growth: ['连接引擎未启动'] }); return }
        if (growthBusy) { panel?.postMessage({ region, growth: ['成长中心任务正在进行中。'] }); return }
        const accountIds = pools.cn.slice()
        const accounts = (await visibleAccounts('cn')).filter(account => accountIds.includes(account.id))
        if (!accounts.length) { panel?.postMessage({ region, growth: ['请先勾选并保存入池账号。'] }); return }
        if (!['growthStatus','growthBenefits'].includes(message.action)) {
          const prompt = message.action === 'growthRedeem' ? `为入池的 ${accounts.length} 个账号兑换可领取的连签奖励？` : message.action === 'growthClaimBenefits' ? `为入池的 ${accounts.length} 个账号领取当前可领的福利活动？` : `为入池的 ${accounts.length} 个账号推进一步猫猫旅行？旅行中只读，回程会先领取奖励再按当日名额决定是否派出。`
          const title = message.action === 'growthRedeem' ? '确认兑换连签奖励' : message.action === 'growthClaimBenefits' ? '确认领取福利' : '确认推进猫猫旅行'
          if (await ui.showConfirmDialog(prompt, { title }) !== true) return
        }
        growthBusy = true
        const results: string[] = []
        try {
          for (const [index, account] of accounts.entries()) {
            if (disposed) break
            const label = account.name.trim() || '账号 ' + (index + 1)
            if (message.action === 'growthStatus') {
              const status = await stack.growthStatus(account.id).catch(() => ({ error: '读取失败' }))
              if (status.error) { results.push(`${label}：${status.error}`); continue }
              const parts: string[] = []
              if (status.streak) parts.push(`连签 ${status.streak.days ?? 0} 天` + (status.streak.availableTiers?.length ? `，可兑换 ${status.streak.availableTiers.join('/')}` : ''))
              if (status.today) parts.push(status.today.isActive ? '今日已活跃' : '今日未活跃')
              if (status.travel) parts.push(status.travel.state === 'traveling' ? `猫猫旅行中${status.travel.location?.name ? ' · ' + status.travel.location.name : ''}` : status.travel.state === 'arrived' ? '猫猫已回程待领奖' : status.travel.state === 'idle' ? '猫猫待命' : '猫猫状态未知')
              results.push(`${label}：${parts.length ? parts.join(' · ') : '未读取到成长数据'}`)
            } else if (message.action === 'growthBenefits') {
              const result = await stack.growthBenefits(account.id).catch(() => ({ error: '读取失败' }))
              if (result.error) { results.push(`${label}：${result.error}`); continue }
              const names: Record<string, string> = { compensation: '服务异常补偿', gift: '新人礼' }
              const summary = (result.benefits ?? []).map((item: any) => `${names[item.kind] ?? item.kind}：${item.claimed ? '已领取' : item.active ? '可领取' + (item.creditNum ? '（' + item.creditNum + ' 积分）' : '') : '不可领取'}`).join('、')
              results.push(`${label}：${summary || '没有福利活动'}`)
            } else if (message.action === 'growthClaimBenefits') {
              try {
                const result = await stack.claimAvailableBenefits(account.id)
                if (result.error) results.push(`${label}：${result.error}`)
                else results.push(`${label}：${result.claimed?.length ? '已领取 ' + result.claimed.join('、') : '没有可领取福利'}`)
              } catch (error) { results.push(`${label}：领取失败（${messageOf(error).replace(/\s+/g, ' ').slice(0, 100)}）`) }
            } else if (message.action === 'growthRedeem') {
              try {
                const redeemed = await stack.growthRedeem(account.id)
                results.push(`${label}：${redeemed.length ? redeemed.map((item: any) => `${item.tier}${item.alreadyClaimed ? ' 已领取' : ' +' + (item.credit ?? 0) + ' 积分'}`).join('、') : '没有可兑换档位'}`)
              } catch (error) { results.push(`${label}：兑换失败（${messageOf(error).replace(/\s+/g, ' ').slice(0, 100)}）`) }
            } else {
              try {
                const outcome = await stack.growthTravelAdvance(account.id)
                if (outcome.action === 'departed') results.push(`${label}：已派出猫猫${outcome.location ? '前往 ' + outcome.location : ''}`)
                else if (outcome.action === 'claimed') results.push(`${label}：已领取回程奖励 +${outcome.credit ?? 0} 积分`)
                else if (outcome.action === 'traveling') results.push(`${label}：猫猫旅行中${outcome.location ? ' · ' + outcome.location : ''}`)
                else results.push(`${label}：${outcome.reason || '已跳过'}`)
              } catch (error) { results.push(`${label}：旅行操作失败（${messageOf(error).replace(/\s+/g, ' ').slice(0, 100)}）`) }
            }
          }
        } finally { growthBusy = false }
        if (!disposed) panel?.postMessage({ region, growth: results })
        if (!['growthStatus','growthBenefits'].includes(message.action) && !disposed) await refreshBalance('cn').catch(() => undefined)
        return
      }
      if (region === 'cn' && (message.action === 'checkinStatus' || message.action === 'checkinClaim')) {
        await runCheckins(message.action === 'checkinClaim' ? 'manual' : 'status')
        return
      }
      if (message.action === 'aliasAccount') {
        const previous = snapshots.get(message.snapshot)
        const stack = stacks[region]
        if (!stack || !previous || previous.region !== region || !Number.isInteger(message.index)) return
        const account = (await visibleAccounts(region)).find(entry => entry.id === previous.ids[message.index])
        if (!account) { await sendAccounts(region, '账号列表已变化，请重试。'); return }
        const rawAliases = await storage.local.get('aliases.' + region, {})
        const aliases: Record<string, string> = rawAliases && typeof rawAliases === 'object' && !Array.isArray(rawAliases) ? { ...rawAliases } : {}
        const answer = await ui.showInputBox({ title: '账号别名', prompt: '输入别名（最多 32 个可见字符），留空恢复原账号名。', value: aliases[account.id] ?? '', placeholder: '例如：工作号' })
        if (answer === undefined) return
        const alias = String(answer).trim()
        if (alias.length > 32 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(alias)) { await sendAccounts(region, '别名无效：最多 32 个字符，且不能包含控制或方向覆盖字符。'); return }
        if (alias) aliases[account.id] = alias; else delete aliases[account.id]
        await storage.local.set('aliases.' + region, aliases)
        await sendAccounts(region, alias ? '已保存账号别名' : '已恢复原账号名')
        return
      }
      if (message.action === 'removeAccount') {
        const previous = snapshots.get(message.snapshot)
        const stack = stacks[region]
        if (!stack || !previous || previous.region !== region || !Number.isInteger(message.index)) return
        const id = previous.ids[message.index]
        const accounts = await visibleAccounts(region)
        const account = accounts.find(entry => entry.id === id)
        if (!account) { await sendAccounts(region, '账号列表已变化，请重试。'); return }
        const label = account.name.trim() || '该账号'
        const confirmed = await ui.showConfirmDialog(`从插件移除「${label}」？只会移除插件中的登录记录，不会退出 WorkBuddy 桌面端。`, { title: '移除账号' })
        if (confirmed !== true) return
        await stack.removeAccount(account.id)
        const nextPool = pools[region].filter(accountId => accountId !== account.id)
        pools[region] = nextPool
        await storage.local.set(poolKey(region), nextPool)
        if (region === 'cn') {
          const savedAttendance = await storage.local.get('attendance.cn', [])
          const nextAttendance = Array.isArray(savedAttendance) ? savedAttendance.filter(accountId => accountId !== account.id) : []
          await storage.local.set('attendance.cn', nextAttendance)
        }
        const rawAliases = await storage.local.get('aliases.' + region, {})
        if (rawAliases && typeof rawAliases === 'object' && !Array.isArray(rawAliases)) { const aliases = { ...rawAliases }; delete aliases[account.id]; await storage.local.set('aliases.' + region, aliases) }
        const saved = String(await storage.local.get(accountKey(region), '') ?? '')
        if (saved === account.id) await storage.local.delete(accountKey(region)).catch(() => undefined)
        await refreshBalance(region).catch(() => undefined)
        await sendAccounts(region, `已从插件移除「${label}」，WorkBuddy 桌面端登录未改动。`)
        return
      }
      if (message.action === 'mediaEnabled' && typeof message.enabled === 'boolean') {
        await storage.local.set('media.enabled.' + region, message.enabled)
        await sendAccounts(region, message.enabled ? '已允许当前区域的 AI 生图与生视频' : '已关闭当前区域的 AI 生图与生视频')
        return
      }
      if (message.action === 'autoGrowthActivity' && typeof message.enabled === 'boolean') {
        await storage.local.set('growth.auto.activity.' + region, message.enabled)
        await sendAccounts(region, message.enabled ? '已开启自动点亮今日活跃' : '已关闭自动点亮今日活跃')
        if (message.enabled) void runActivityAuto(region).catch(() => undefined)
        return
      }
      if (region === 'cn' && ['autoGrowthRedeem','autoGrowthTravel'].includes(message.action) && typeof message.enabled === 'boolean') {
        const key = message.action === 'autoGrowthRedeem' ? 'growth.auto.redeem.cn' : 'growth.auto.travel.cn'
        await storage.local.set(key, message.enabled)
        await sendAccounts(region, message.enabled ? (message.action === 'autoGrowthRedeem' ? '已开启自动兑换连签奖励' : '已开启自动推进猫猫旅行') : '已关闭自动成长任务')
        if (message.enabled) void runGrowthAuto().catch(() => undefined)
        return
      }
      if (region === 'cn' && message.action === 'autoWait' && typeof message.enabled === 'boolean') {
        await storage.local.set('pool.autoWait.cn', message.enabled)
        await sendAccounts(region, message.enabled ? '已开启自动等待冷却' : '已关闭自动等待冷却')
        return
      }
      if (message.action === 'autoRefreshLogin' && typeof message.enabled === 'boolean') {
        await storage.local.set('refresh.auto.' + region, message.enabled)
        await sendAccounts(region, message.enabled ? '已开启自动续期' : '已关闭自动续期')
        if (message.enabled) void runExpiryRefresh(region).catch(() => undefined)
        return
      }
      if (message.action === 'testPoolAccounts') {
        const stack = stacks[region]
        if (!stack) { panel?.postMessage({ region, notice: '连接引擎未启动' }); return }
        if (testingAccounts) { panel?.postMessage({ region, notice: '账号测试正在进行中。' }); return }
        const accountIds = pools[region].slice()
        if (!accountIds.length) { panel?.postMessage({ region, notice: '请先勾选并保存入池账号，再测试。' }); return }
        const accounts = (await visibleAccounts(region)).filter(account => accountIds.includes(account.id))
        const models = await listModels(region).catch(() => [])
        const model = models.find(entry => entry.creditMultiplier === 0) ?? models[0]
        if (!accounts.length || !model) { panel?.postMessage({ region, notice: '没有可测试的账号或模型。' }); return }
        const price = model.creditMultiplier === 0 ? '免费模型' : (model.creditMultiplier === undefined ? '倍率未知，可能扣积分' : '×' + model.creditMultiplier + '，可能扣积分')
        const confirmed = await ui.showConfirmDialog(`对入池的 ${accounts.length} 个账号逐一发送真实体积探测（约 25k token，${model.name}，${price}）？测试会真实发送请求。`, { title: '确认测试账号' })
        if (confirmed !== true) return
        testingAccounts = true
        const previous = stack.rotatedAccount()
        let passed = 0
        try {
          for (const [index, account] of accounts.entries()) {
            if (disposed) break
            panel?.postMessage({ region, notice: `正在测试账号 ${index + 1}/${accounts.length}…` })
            const state = healthOf(region, account.id)
            let ok = false
            try {
              const result = await stack.probeAccount(account.id, model.id)
              ok = result.ok
            } catch { ok = false }
            state.lastTest = { ok, at: Date.now(), modelId: model.id }
            if (ok) { passed += 1; state.exhausted = false; state.lastFailure = undefined } else if (!state.lastFailure) state.lastFailure = { kind: 'server', at: Date.now() }
            saveHealth(region)
          }
        } finally {
          stack.setRotatedAccount(previous)
          testingAccounts = false
        }
        await sendAccounts(region, `账号测试完成：${passed}/${accounts.length} 个通过。`)
        return
      }
      if (message.action === 'rescanAccounts') {
        const stack = stacks[region]
        if (!stack) { panel?.postMessage({ region, notice: '连接引擎未启动' }); return }
        const ok = await stack.clearDismissals()
        await sendAccounts(region, ok ? '已重新检测账号' : '未能重新检测账号，请稍后重试。')
        return
      }
      if (message.action !== 'save') return
      const previous = snapshots.get(message.snapshot)
      const stack = stacks[region]
      if (!stack || previous?.region !== region) return
      const available = new Set((await visibleAccounts(region)).map(account => account.id))
      const resolveIndex = (index: unknown) => typeof index === 'number' && Number.isInteger(index) && available.has(previous.ids[index]) ? previous.ids[index] : undefined
      const decode = (indexes: unknown) => Array.isArray(indexes) ? [...new Set(indexes.map(resolveIndex))] : [undefined]
      const nextPool = decode(message.selected)
      const attendance = region === 'cn' ? decode(message.attendance) : []
      const nextAccount = message.current === -1 ? '' : resolveIndex(message.current)
      if (nextAccount === undefined || nextPool.some(id => id === undefined) || attendance.some(id => id === undefined)) { await sendAccounts(region, '账号列表已变化，请重新选择。'); return }
      if (typeof message.floor !== 'number' || !Number.isFinite(message.floor) || message.floor < 0) { panel?.postMessage({region, notice:'积分下限必须是非负数。'}); return }
      await storage.local.set('pool.floor.' + region, message.floor)
      poolFloor[region] = message.floor
      if (region === 'cn') await storage.local.set('attendance.cn', attendance)
      await storage.local.set(accountKey(region), nextAccount)
      await storage.local.set(poolKey(region), nextPool)
      pools[region] = nextPool
      stack.selectAccount(nextAccount)
      stack.setRotatedAccount(undefined)
      await refreshBalance(region)
      await sendAccounts(region, '已保存')
    } catch {
      panel?.postMessage({ region, notice: '操作失败，请刷新后重试。' })
    }
  })
  const panelCommand = commands.register('openAccounts', async () => {
    if (panel) panel.show()
    else await commands.execute(`${context.id}.switchAccount`)
  })
  statusItem.command = `${context.id}.openAccounts`

  return {
    dispose() {
      disposed = true
      for (const region of REGIONS) {
        const id = loginAttempts[region]?.loginId
        if (id) oauthCancel(id, region)
      }
      clearInterval(checkinTimer)
      clearInterval(refreshLoginTimer)
      clearInterval(growthTimer)
      clearInterval(activityTimer)
      panelSubscription?.dispose()
      panelCommand.dispose()
      panel?.dispose()
      for (const disposable of mediaToolDisposables) disposable.dispose()
      for (const disposable of searchToolDisposables) disposable.dispose()
      for (const disposable of cliToolDisposables) disposable.dispose()
      clearInterval(balanceTimer)
      turnSubscription.dispose()
      settingsSubscription?.dispose?.()
      statusCommand.dispose()
      switchCommand.dispose()
      signInCommand.dispose()
      exportCommand.dispose()
      importCommand.dispose()
      multiplierCommand.dispose()
      refreshCommand.dispose()
      statusItem.dispose()
      for (const disposable of providerDisposables) disposable.dispose()
      for (const region of REGIONS) void stacks[region]?.stop()
      logger.info('[workbuddy] plugin deactivated')
    },
  }
}
