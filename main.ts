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

import { readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { loadEngine, locateEngine } from './engine'
import { REGION_LABEL, RegionStack, type ProviderModel, type Region, type RegionAccount } from './region'
import { registerMediaTools } from './media-tools'
import { oauthPoll, oauthStart } from './oauth'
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
  interface AccountHealth { balance?: number, balanceAt?: number, exhausted: boolean }
  const health: Record<Region, Record<string, AccountHealth>> = { cn: {}, global: {} }
  const healthOf = (region: Region, accountId: string): AccountHealth => (health[region][accountId] ??= { exhausted: false })
  /** Display names of the accounts last found on this machine. */
  const accountNames: Record<Region, Record<string, string>> = { cn: {}, global: {} }
  const poolKey = (region: Region): string => `pool.${region}`
  const poolAccountName = (region: Region, accountId: string): string => accountNames[region][accountId] ?? '未知账号'

  /** The first pool account not yet tried in this request and not known to be out of credits. */
  const pickPoolAccount = (region: Region, tried: readonly string[]): string | undefined =>
    pools[region].find((accountId) => !tried.includes(accountId) && !healthOf(region, accountId).exhausted)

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
    }

    const savedPool = await storage.local.get<string[] | undefined>(poolKey(region), []).catch(() => [])
    pools[region] = (Array.isArray(savedPool) ? savedPool : []).filter((accountId) => known.has(accountId))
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
    engineVersion = engine.version
    logger.info(`[workbuddy] engine ready: dsh-connect-workbuddy ${engine.version}`)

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
          prepareAccount: async () => {
            const target = stacks[region]
            if (target === undefined || pools[region].length === 0) return
            // Every pool account is out of credits: still start on one of them, so the
            // refusal that comes back is about credits rather than about another login.
            target.setRotatedAccount(pickPoolAccount(region, []) ?? pools[region][0])
          },
          failoverAccount: async (tried) => {
            const target = stacks[region]
            if (target === undefined || pools[region].length === 0) return undefined
            const accountId = pickPoolAccount(region, tried)
            if (accountId === undefined) return undefined
            const credential = await target.poolCredential(accountId)
            if (credential === undefined) {
              healthOf(region, accountId).exhausted = true
              return undefined
            }
            target.setRotatedAccount(accountId)
            logger.info(`[workbuddy:${region}] switching to another pool account after a failed attempt`)
            return credential
          },
          failoverShortfall: async () => {
            if (pools[region].length === 0) return undefined
            return `账号池里的 ${pools[region].length} 个账号都没有可用积分了`
          },
          onAccountFailure: (accountId, failure) => {
            if (failure.kind !== 'hard_credit') return
            healthOf(region, accountId).exhausted = true
            // Confirm from the balance: a top-up or a daily check-in brings the account back.
            void refreshAccountBalance(region, accountId)
          },
        })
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
  const modelsKey = (region: Region): string => `models.v2.${region}`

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
        await listModels(region)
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
    const started = await oauthStart(region)
    if ('error' in started) {
      ui.showNotification(`无法开始登录：${started.error}`, { type: 'error', duration: 10000 })
      return { error: started.error }
    }
    const url: string = started.verificationUri
    const minutes = Math.max(1, Math.round(started.expiresIn / 60))
    ui.showNotification(`正在打开 WorkBuddy 登录页。请在页面上扫码并确认，${minutes} 分钟内有效。`, { type: 'info', duration: 12000 })
    const opened = await Promise.resolve(ui.openExternal?.(url)).catch(() => false)
    if (opened !== true) {
      // The browser could not be opened for the user; hand over the address instead.
      await ui.showInputBox({ title: 'WorkBuddy 登录', prompt: '浏览器没有自动打开。请复制下面的地址，在浏览器里打开并扫码：', value: url })
    }
    logger.info(`[workbuddy:${region}] sign-in started`)

    // The command returns at once: waiting for the scan can take minutes, and the
    // answer arrives as a notification.
    void (async () => {
      const deadline = Date.now() + started.expiresIn * 1000
      while (Date.now() < deadline) {
        await new Promise((settle) => setTimeout(settle, 2500))
        let answer: Awaited<ReturnType<typeof oauthPoll>>
        try {
          answer = await oauthPoll(started.loginId, region)
        } catch {
          continue
        }
        if (answer.done !== true) continue
        if ('error' in answer) {
          ui.showNotification(`WorkBuddy 登录没有完成：${answer.error}`, { type: 'error', duration: 10000 })
          return
        }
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
          const name = account.nickname?.trim() || account.uid
          ui.showNotification(
            `WorkBuddy 登录成功：${name}（${REGION_LABEL[region]}）。点击输入框下方的 WorkBuddy 状态项可以选用它。`,
            { type: 'success', duration: 12000 },
          )
          logger.info(`[workbuddy:${region}] sign-in finished for account ${String(accountId).slice(0, 6)}…`)
          await refreshBalance(region)
          await renderStatus()
        } catch (error) {
          ui.showNotification(`账号已登录，但保存失败：${messageOf(error)}`, { type: 'error', duration: 12000 })
          logger.error(`[workbuddy:${region}] could not save the signed-in account: ${messageOf(error)}`)
        }
        return
      }
      ui.showNotification(`WorkBuddy 登录已超时（${minutes} 分钟）。需要的话请重新运行「WorkBuddy: 扫码登录」。`, { type: 'warning', duration: 10000 })
    })()
    return { region, loginId: started.loginId }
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

  // ---- Media tools (image and video generation) -------------------------------

  let mediaToolDisposables: Array<{ dispose(): void }> = []
  try {
    mediaToolDisposables = registerMediaTools({
      context,
      stacks,
      pickPoolAccount: (region) => pickPoolAccount(region, []),
      hasCredential: regionHasCredential,
      logger,
    })
  } catch (error) {
    logger.warn(`[workbuddy] could not register the media tools: ${messageOf(error)}`)
  }

  const panel = ui.createPanel?.({ id: 'accounts', title: 'WorkBuddy 账号', html: `
<style>
body{font:14px/1.5 system-ui;color:var(--alma-foreground);background:var(--alma-background);margin:18px}nav{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px}button,select,input[type=search]{font:inherit;color:inherit;background:transparent;border:0;border-radius:999px;padding:7px 12px}button{cursor:pointer}button:hover,select,input[type=search],[aria-pressed=true]{background:var(--alma-muted)}button:disabled{opacity:.45;cursor:default}button:focus-visible,select:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid var(--alma-primary);outline-offset:2px}#save{background:var(--alma-primary);color:var(--alma-primary-foreground)}#balance{font-size:1.3rem;font-weight:600;letter-spacing:-.025em}p,small{color:var(--alma-muted-foreground)}.account,details{border-bottom:1px solid var(--alma-border);padding:11px 0;min-width:0}.account h3{font-size:inherit;margin:0 0 5px;overflow-wrap:anywhere}.account label{display:inline-flex;align-items:center;gap:5px;margin-right:14px;font-size:.85rem}.account input{accent-color:var(--alma-primary)}summary{cursor:pointer;display:flex;justify-content:space-between;gap:8px;align-items:baseline;overflow-wrap:anywhere}summary span:last-child{flex:none;font-size:.75rem;border-radius:999px;padding:2px 8px;background:var(--alma-muted)}details p{margin:6px 0 0}input[type=search]{width:100%;box-sizing:border-box;margin-bottom:8px}select{max-width:100%}
</style>
<nav aria-label="区域"><button id="cn">国内版</button><button id="global">国际版</button></nav>
<p id="balance"></p><nav aria-label="功能"><button id="accountPage">账号</button><button id="modelPage">模型</button><button id="capabilityPage">能力</button><button id="diagnosticPage">诊断</button></nav>
<section id="info" hidden></section><section id="accountControls"><label>当前账号 <select id="current"></select></label><div id="accounts"></div>
<p id="notice" role="status"></p>
<button id="save" disabled>保存选择</button><button id="discard">放弃修改</button><button id="signin">扫码登录</button><button id="refresh">刷新</button></section>
<script>
let region = 'cn', snapshot, activePage = 'accounts', pageRequest = 0;
const byId = id => document.getElementById(id);
function send(action, extra = {}) { alma.postMessage({action, region, ...extra}); }
function load() {
  snapshot = undefined;
  byId('accounts').replaceChildren();
  byId('balance').textContent = '读取中…';
  byId('notice').textContent = '';
  byId('save').disabled = true;
  setPage('accounts');
  for (const key of ['cn','global']) byId(key).setAttribute('aria-pressed', String(key === region));
  send('load');
}
for (const key of ['cn','global']) byId(key).onclick = () => { region = key; load(); };
byId('refresh').onclick = () => send('refresh');
byId('signin').onclick = () => send('signin');
function setPage(page) {
  activePage = page;
  const request = ++pageRequest;
  for (const [key,id] of Object.entries({accounts:'accountPage',models:'modelPage',capabilities:'capabilityPage',diagnostics:'diagnosticPage'})) byId(id).setAttribute('aria-pressed',String(page === key));
  byId('accountControls').hidden = page !== 'accounts';
  byId('info').hidden = page === 'accounts';
  byId('info').textContent = '';
  if (page !== 'accounts') send(page, {request});
}
byId('accountPage').onclick = () => setPage('accounts');
byId('modelPage').onclick = () => setPage('models');
byId('capabilityPage').onclick = () => setPage('capabilities');
byId('diagnosticPage').onclick = () => setPage('diagnostics');
byId('discard').onclick = load;
byId('save').onclick = () => {
  const indices = name => [...byId('accounts').querySelectorAll('input[name='+name+']:checked')].map(input => Number(input.value));
  send('save', {snapshot, selected:indices('pool'), attendance:indices('attendance'), current:Number(byId('current').value)});
};
alma.onMessage(message => {
  if (message.region !== region) return;
  byId('notice').textContent = message.notice || '';
  if (Array.isArray(message.models) && activePage === 'models' && message.request === pageRequest) {
    const search = document.createElement('input'), list = document.createElement('div');
    search.type = 'search'; search.placeholder = '搜索模型'; search.setAttribute('aria-label', '搜索模型');
    function render() {
      const query = search.value.trim().toLowerCase();
      const matching = message.models.filter(model => (model.name + ' ' + model.id).toLowerCase().includes(query));
      list.replaceChildren(...matching.map(model => {
        const detail = document.createElement('details'), summary = document.createElement('summary');
        const name = document.createElement('span'), price = document.createElement('span'), meta = document.createElement('p');
        name.textContent = model.name; price.textContent = model.price; meta.textContent = model.details || model.id;
        summary.append(name,price); detail.append(summary,meta); return detail;
      }));
      if (!matching.length) list.textContent = query ? '没有匹配的模型' : '暂无模型，请刷新模型目录。';
    }
    search.oninput = render; byId('info').replaceChildren(search,list); render();
  }
  if (message.request === pageRequest && Array.isArray(message.info)) byId('info').replaceChildren(...message.info.map(line => { const item = document.createElement('p'); item.textContent = line; return item; }));
  if (!message.rows) return;
  snapshot = message.snapshot;
  byId('balance').textContent = message.balance;
  byId('current').replaceChildren(new Option('跟随桌面端','-1'), ...message.rows.map((row,index) => new Option(row.name,String(index),false,row.fixed)));
  byId('accounts').replaceChildren(...message.rows.map((row, index) => {
    const group = document.createElement('article');
    group.className = 'account';
    const title = document.createElement('h3');
    title.textContent = row.name + (row.current ? ' · 当前' : '');
    group.append(title);
    for (const [name,text,checked] of [['pool','加入账号池',row.checked], ...(region === 'cn' ? [['attendance','加入签到名单',row.attendance]] : [])]) {
      const label = document.createElement('label'), input = document.createElement('input');
      input.type = 'checkbox'; input.name = name; input.checked = checked; input.value = String(index);
      label.append(input, document.createTextNode(text)); group.append(label);
    }
    return group;
  }));
  byId('save').disabled = false;
});
load();
</script>` })
  const snapshots = new Map<number, { region: Region, ids: string[] }>()
  let snapshotNumber = 0
  const sendAccounts = async (region: Region, notice = '') => {
    const stack = stacks[region]
    if (!stack) { panel?.postMessage({ region, notice: '连接引擎未启动' }); return }
    const accounts = await visibleAccounts(region)
    const selected = stack.selectedAccountId()
    const current = stack.rotatedAccount() ?? selected
    const snapshot = ++snapshotNumber
    snapshots.set(snapshot, { region, ids: accounts.map(account => account.id) })
    if (snapshots.size > 32) snapshots.delete(snapshot - 32)
    const record = credits[region]
    const savedAttendance: string[] = region === 'cn' ? await storage.local.get('attendance.cn', []) : []
    panel?.postMessage({ region, snapshot, notice,
      balance: record.balanceError ? '余额读取失败' : record.balance === undefined ? '余额暂无' : `${pools[region].length ? '账号池总余额' : '余额'} ${formatCredits(record.balance)}`,
      rows: accounts.map((account, index) => ({ name: account.name.trim() || `账号 ${index + 1}`,
        checked: pools[region].includes(account.id),
        fixed: account.id === selected, attendance: savedAttendance.includes(account.id),
        current: account.id === current })),
    })
  }
  const panelSubscription = panel?.onMessage(async (message: any) => {
    const region = message?.region
    if (region !== 'cn' && region !== 'global') return
    try {
      if (message.action === 'load') await sendAccounts(region)
      if (message.action === 'refresh') { await refreshBalance(region); await sendAccounts(region) }
      if (message.action === 'signin') await commands.execute(`${context.id}.signIn`, region)
      if (message.action === 'models') panel?.postMessage({ region, request: message.request, models: (await listModels(region)).map(model => ({ id: model.id, name: model.name.replace(/（(?:免费|×[^）]+)）$/, ''), price: model.creditMultiplier === 0 ? '免费' : model.creditMultiplier === undefined ? '倍率未知' : `×${model.creditMultiplier}`, details: (model.description ?? '').split(' · ').slice(1).join(' · ') })) })
      if (message.action === 'capabilities') panel?.postMessage({ region, request: message.request, info: ['生图与生视频：通过 WorkBuddy 工具调用，可能扣积分。', region === 'cn' ? '签到：可以保存独立名单；执行入口待确认受支持的接口。' : '国际版不支持签到。'] })
      if (message.action === 'diagnostics') {
        const record = credits[region]
        panel?.postMessage({ region, request: message.request, info: [`连接状态：${await regionHasCredential(region) ? '已连接' : '未连接'}`, `余额刷新：${record.balanceError ? '失败' : record.balanceAt ? clock(record.balanceAt) : '暂无'}`] })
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
      panelSubscription?.dispose()
      panelCommand.dispose()
      panel?.dispose()
      for (const disposable of mediaToolDisposables) disposable.dispose()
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
