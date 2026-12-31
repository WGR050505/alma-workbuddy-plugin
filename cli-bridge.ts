/**
 * Optional CodeBuddy CLI bridge for Alma.
 *
 * The CLI runs as a local child process with CODEBUDDY_AUTH_TOKEN taken from
 * the plugin's WorkBuddy vault. Defaults are read-only (dontAsk); writes need an
 * explicit permission mode. This is intentionally a compact Alma adaptation:
 * one headless stream-json turn, bounded by timeout and hourly rate limits.
 */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, realpathSync, statSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { RegionStack, Region } from './region'

export interface CliBridgeSettings {
  enabled: boolean
  binary: string
  model: string
  permissionMode: string
  effort: string
  maxTurns: number
  timeoutSecs: number
  regionOrder: string
  workingDir: string
  allowedDirs: string
  appendSystemPrompt: string
  allowUnattended: boolean
  maxReplyChars: number
  maxTurnsPerSessionHour: number
  maxTurnsPerHour: number
}
export const CLI_DEFAULTS: CliBridgeSettings = {
  enabled: false, binary: '', model: '', permissionMode: 'dontAsk', effort: '', maxTurns: 10, timeoutSecs: 900,
  regionOrder: 'cn,global', workingDir: '', allowedDirs: '', appendSystemPrompt: '', allowUnattended: false,
  maxReplyChars: 60000, maxTurnsPerSessionHour: 6, maxTurnsPerHour: 20,
}
const MODES = ['dontAsk', 'plan', 'default', 'auto', 'acceptEdits', 'bypassPermissions']
function intSetting(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback
  return Math.max(min, Math.min(max, n))
}
export function normalizeCliSettings(raw: any): CliBridgeSettings {
  const quota = (v: unknown, fallback: number) => v === 0 ? 0 : intSetting(v, fallback, 1, 1000)
  return {
    enabled: raw?.enabled === true,
    binary: typeof raw?.binary === 'string' ? raw.binary.trim() : '',
    model: typeof raw?.model === 'string' ? raw.model.trim().slice(0, 120) : '',
    permissionMode: typeof raw?.permissionMode === 'string' && MODES.includes(raw.permissionMode) ? raw.permissionMode : 'dontAsk',
    effort: typeof raw?.effort === 'string' ? raw.effort.trim().slice(0, 20) : '',
    maxTurns: intSetting(raw?.maxTurns, 10, 1, 100),
    timeoutSecs: intSetting(raw?.timeoutSecs, 900, 5, 1800),
    regionOrder: typeof raw?.regionOrder === 'string' && raw.regionOrder.trim() !== '' ? raw.regionOrder.trim() : 'cn,global',
    workingDir: typeof raw?.workingDir === 'string' ? raw.workingDir.trim().slice(0, 500) : '',
    allowedDirs: typeof raw?.allowedDirs === 'string' ? raw.allowedDirs.trim().slice(0, 2000) : '',
    appendSystemPrompt: typeof raw?.appendSystemPrompt === 'string' ? raw.appendSystemPrompt.slice(0, 4000) : '',
    allowUnattended: raw?.allowUnattended === true,
    maxReplyChars: intSetting(raw?.maxReplyChars, 60000, 100, 400000),
    maxTurnsPerSessionHour: quota(raw?.maxTurnsPerSessionHour, 6),
    maxTurnsPerHour: quota(raw?.maxTurnsPerHour, 20),
  }
}
function cliCandidates(): string[] {
  const home = homedir()
  const packagePath = join('@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy')
  const dirs: string[] = []
  if (process.env.APPDATA) dirs.push(join(process.env.APPDATA, 'npm', 'node_modules'))
  dirs.push(join(home, 'AppData', 'Roaming', 'npm', 'node_modules'))
  for (const prefix of [join(home, '.npm-global'), '/usr/local', '/opt/homebrew', join(home, '.local')]) dirs.push(join(prefix, 'lib', 'node_modules'))
  dirs.push(join(home, '.local', 'share', 'pnpm', 'global', '5', 'node_modules'))
  dirs.push(join(home, 'Library', 'pnpm', 'global', '5', 'node_modules'))
  if (process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, 'pnpm', 'global', '5', 'node_modules'), join(process.env.LOCALAPPDATA, 'Yarn', 'Data', 'global', 'node_modules'))
  dirs.push(join(home, '.config', 'yarn', 'global', 'node_modules'))
  return [...new Set(dirs.map(dir => join(dir, packagePath)))]
}
export function resolveCliEntry(binary: string): { ok: boolean; entry: string; reason: string } {
  if (binary !== '') {
    if (process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(binary)) return { ok: false, entry: '', reason: 'CLI 路径不能指向 .cmd/.bat 包装，请指向包内 bin/codebuddy' }
    if (!existsSync(binary)) return { ok: false, entry: '', reason: '指定的 CodeBuddy CLI 路径不存在：' + binary }
    return { ok: true, entry: binary, reason: '' }
  }
  for (const candidate of cliCandidates()) if (existsSync(candidate)) return { ok: true, entry: candidate, reason: '' }
  return { ok: false, entry: '', reason: '没有找到 CodeBuddy CLI，请先安装 @tencent-ai/codebuddy-code，或在高级配置里填写包内 bin/codebuddy 的绝对路径' }
}
function killTree(child: any): void {
  const pid = child?.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {})
    else { try { process.kill(-pid, 'SIGKILL') } catch { child.kill('SIGKILL') } }
  } catch { /* best effort */ }
}
function blocksOf(frame: any): any[] {
  const content = frame?.message?.content ?? frame?.content
  return Array.isArray(content) ? content : []
}
interface CliCredential { token: string; source: string; region: string; expired: boolean }
async function resolveCredentials(stacks: Partial<Record<Region, RegionStack>>, orderText: string): Promise<CliCredential[]> {
  const envToken = process.env.CODEBUDDY_AUTH_TOKEN
  if (typeof envToken === 'string' && envToken.trim() !== '') return [{ token: envToken.trim(), source: 'CODEBUDDY_AUTH_TOKEN', region: 'env', expired: false }]
  const order = orderText.split(',').map(item => item.trim()).filter(Boolean)
  const regions: Region[] = []
  for (const item of order) if ((item === 'cn' || item === 'global') && !regions.includes(item)) regions.push(item)
  for (const item of ['cn', 'global'] as Region[]) if (!regions.includes(item)) regions.push(item)
  const out: CliCredential[] = []
  for (const region of regions) {
    const stack = stacks[region]
    if (!stack) continue
    const list = await stack.cliCredentials().catch(() => [])
    for (const item of list) out.push({ token: item.token, source: region + ' 账号', region, expired: item.expiresAtMs > 0 && item.expiresAtMs <= Date.now() })
  }
  if (out.length === 0) throw new Error('没有可用的 WorkBuddy 登录凭据，请先登录账号')
  return out
}
interface TurnResult { ok: boolean; text: string; errors: string[]; subtype?: string; sessionId?: string; numTurns?: number; toolCounts: Record<string, number>; deniedTools: string[]; elapsedMs: number; usage?: any }
function runOneTurn(settings: CliBridgeSettings, entry: string, cwd: string, prompt: string, token: string, sessionId?: string, permissionOverride?: string): Promise<TurnResult> {
  const args = [entry, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--max-turns', String(settings.maxTurns), '--permission-mode', permissionOverride ?? settings.permissionMode]
  if (settings.model !== '') args.push('--model', settings.model)
  if (settings.effort !== '') args.push('--effort', settings.effort)
  if (settings.appendSystemPrompt !== '') args.push('--append-system-prompt', settings.appendSystemPrompt)
  if (sessionId) args.push('--session-id', sessionId)
  return new Promise<TurnResult>((resolveTurn, rejectTurn) => {
    const started = Date.now()
    const child = spawn(process.execPath, args, { cwd, env: { ...process.env, CODEBUDDY_AUTH_TOKEN: token, CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: '1' }, shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' })
    let settled = false, buffer = '', stderr = '', assistant = '', toolCounts: Record<string, number> = {}, deniedTools: string[] = []
    const cleanup = () => { clearTimeout(timer); clearTimeout(grace) }
    let timer: ReturnType<typeof setTimeout>, grace: ReturnType<typeof setTimeout>
    const settle = (frame: any) => {
      if (settled) return; settled = true; cleanup()
      try { child.stdin.end() } catch {}
      grace = setTimeout(() => killTree(child), 3000); grace.unref?.()
      const errors = Array.isArray(frame.errors) ? frame.errors.filter((v: unknown) => typeof v === 'string').map((v: string) => v.slice(0, 500)) : []
      resolveTurn({ ok: frame.is_error !== true, text: assistant, errors, subtype: typeof frame.subtype === 'string' ? frame.subtype : undefined, sessionId: typeof frame.session_id === 'string' ? frame.session_id : undefined, numTurns: typeof frame.num_turns === 'number' ? frame.num_turns : undefined, toolCounts, deniedTools, elapsedMs: Date.now() - started, usage: frame.usage })
    }
    const fail = (error: Error) => { if (settled) return; settled = true; cleanup(); try { child.stdin.end() } catch {}; killTree(child); rejectTurn(error) }
    timer = setTimeout(() => fail(new Error('CodeBuddy CLI 超过 ' + settings.timeoutSecs + ' 秒超时')), settings.timeoutSecs * 1000); timer.unref?.()
    child.on('error', (error: Error) => fail(error))
    child.stdin.on('error', () => {})
    child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } }) + '\n')
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { stderr += chunk; if (stderr.length > 32000) stderr = stderr.slice(-16000) })
    child.stdout.on('data', (chunk: string) => {
      if (settled) return; buffer += chunk
      const lines = buffer.split('\n'); buffer = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim(); if (!trimmed) continue
        let frame: any; try { frame = JSON.parse(trimmed) } catch { continue }
        if (frame.type === 'control_request') {
          const toolName = typeof frame.request?.tool_name === 'string' ? frame.request.tool_name : ''
          if (toolName) deniedTools.push(toolName)
          const requestId = typeof frame.request_id === 'string' ? frame.request_id : ''
          if (requestId) { try { child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { allowed: false, reason: 'Alma CodeBuddy bridge denies permission requests', ...(toolName === 'ExitPlanMode' ? { interrupt: true } : {}) } } }) + '\n') } catch {} }
          continue
        }
        if (frame.type === 'assistant') for (const block of blocksOf(frame)) {
          if (block.type === 'text' && typeof block.text === 'string') assistant += (assistant ? '\n' : '') + block.text
          else if (block.type === 'tool_use' && typeof block.name === 'string') toolCounts[block.name] = (toolCounts[block.name] ?? 0) + 1
        }
        if (frame.type === 'result') { settle(frame); return }
      }
    })
    child.on('close', (code: number | null) => { if (settled) return; fail(new Error('CodeBuddy CLI 退出码 ' + String(code) + '，未收到结果' + (stderr.trim() ? '\n' + stderr.trim().split('\n').slice(-4).join('\n') : ''))) })
  })
}
function looksAuthFailure(result: TurnResult): boolean { return !result.ok && /\b401\b|Authentication required|\/login|invalid[_-]?api[_-]?key/i.test(result.errors.join('\n') + '\n' + (result.subtype ?? '')) }
function allowedRoots(settings: CliBridgeSettings, workspaceRoot: string | undefined): string[] {
  const roots: string[] = []
  for (const raw of [workspaceRoot ?? '', settings.workingDir, ...settings.allowedDirs.split(',')]) {
    const value = raw.trim(); if (!value) continue
    try { roots.push(realpathSync(value)) } catch { /* skip missing */ }
  }
  return roots
}
function resolveWorkingDir(settings: CliBridgeSettings, requested: string | undefined, workspaceRoot: string | undefined, tempRoot: string): string | undefined {
  const candidate = requested?.trim() || workspaceRoot || settings.workingDir || (settings.allowUnattended ? tempRoot : '')
  if (!candidate) return undefined
  const base = workspaceRoot || settings.workingDir || process.cwd()
  const absolute = isAbsolute(candidate) ? candidate : resolve(base, candidate)
  let real: string
  try { if (!statSync(absolute).isDirectory()) return undefined; real = realpathSync(absolute) } catch { return undefined }
  const roots = allowedRoots(settings, workspaceRoot)
  if (!roots.some(root => real === root || real.startsWith(root.endsWith(sep) ? root : root + sep))) return undefined
  return real
}
function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error) }

export function registerCliBridge(deps: { context: any; stacks: Partial<Record<Region, RegionStack>>; settings: CliBridgeSettings; logger: any }): Array<{ dispose(): void }> {
  const { context, stacks, settings, logger } = deps
  if (!settings.enabled) return []
  const globalTurns: number[] = []
  const sessionTurns = new Map<string, number[]>()
  const trim = (list: number[]) => { const cutoff = Date.now() - 3600000; while (list.length && list[0] < cutoff) list.shift() }
  const ask = async (prompt: string, options: { workingDir?: string; sessionId?: string; permissionOverride?: string } = {}) => {
    const entry = resolveCliEntry(settings.binary)
    if (!entry.ok) return { ok: false, error: entry.reason }
    const tempRoot = join(context.globalStoragePath ?? context.storagePath ?? homedir(), 'codebuddy-tmp')
    const cwd = resolveWorkingDir(settings, options.workingDir, context.workspace?.rootPath, tempRoot)
    if (!cwd) return { ok: false, error: '没有可用的工作目录。请在参数里传 working_dir，或设置 cliBridge.workingDir / allowedDirs。' }
    trim(globalTurns)
    if (settings.maxTurnsPerHour > 0 && globalTurns.length >= settings.maxTurnsPerHour) return { ok: false, error: '已达到每小时 CodeBuddy 调用上限' }
    const sessionKey = options.sessionId || 'default'
    const perSession = sessionTurns.get(sessionKey) ?? []
    trim(perSession)
    if (settings.maxTurnsPerSessionHour > 0 && perSession.length >= settings.maxTurnsPerSessionHour) return { ok: false, error: '当前会话已达到每小时 CodeBuddy 调用上限' }
    let credentials: CliCredential[]
    try { credentials = await resolveCredentials(stacks, settings.regionOrder) } catch (error) { return { ok: false, error: messageOf(error) } }
    let lastError = ''
    for (const credential of credentials) {
      try {
        const result = await runOneTurn(settings, entry.entry, cwd, prompt, credential.token, options.sessionId, options.permissionOverride)
        if (!result.ok && looksAuthFailure(result)) { lastError = result.errors[0] || '凭据被拒绝'; continue }
        globalTurns.push(Date.now()); perSession.push(Date.now()); sessionTurns.set(sessionKey, perSession)
        const text = result.ok ? result.text.slice(0, settings.maxReplyChars) : ''
        return { ...result, text, ...(result.ok ? {} : { error: result.errors.join('\n') || result.subtype || 'CodeBuddy 执行失败' }) }
      } catch (error) { return { ok: false, error: messageOf(error) } }
    }
    return { ok: false, error: lastError || 'CodeBuddy 凭据不可用' }
  }
  const disposables: Array<{ dispose(): void }> = []
  disposables.push(context.tools.register('codebuddy_ask', {
    description: '调用本机 CodeBuddy CLI 在指定工作目录执行一轮代码任务（读文件、跑 git、评审或修改代码），返回结论。'
      + '默认只读 dontAsk；只有高级配置里允许写权限时才会改文件。CodeBuddy CLI 必须已安装并在高级配置启用此路线。',
    parameters: { type: 'object', properties: { prompt: { type: 'string', description: '交给 CodeBuddy CLI 的任务描述' }, working_dir: { type: 'string', description: '可选工作目录，必须在允许的目录范围内' }, session_id: { type: 'string', description: '可选会话标识，用于延续同一 CodeBuddy 会话和每会话限流' } }, required: ['prompt'] },
    execute: async (params: any) => {
      const prompt = typeof params?.prompt === 'string' ? params.prompt.trim() : ''
      if (prompt === '') return { ok: false, error: '缺少 prompt' }
      return await ask(prompt, { workingDir: typeof params?.working_dir === 'string' ? params.working_dir : undefined, sessionId: typeof params?.session_id === 'string' ? params.session_id : undefined })
    },
  }))
  disposables.push(context.commands.register('codebuddy', {
    title: 'WorkBuddy: CodeBuddy CLI',
    async handler(raw?: string) {
      let input = typeof raw === 'string' ? raw.trim() : ''
      if (!input) input = String(await context.ui.showInputBox({ title: 'CodeBuddy CLI', prompt: '输入任务；留空为只读评审当前工作区未提交改动。以 --edit 开头允许修改文件。', placeholder: '例如：审查当前改动 / --edit 修复空指针' }) ?? '').trim()
      if (!input) return { ok: false, error: '已取消' }
      const edit = input.startsWith('--edit')
      const task = edit ? input.slice('--edit'.length).trim() : input
      const prompt = task || '请只读审查当前工作区未提交的改动：自己运行 git diff，只报告确实看见的问题，不要修改文件。'
      const result = await ask(prompt, edit ? { permissionOverride: 'acceptEdits' } : {})
      if (result.ok) {
        try { const dir = join(context.workspace?.rootPath ?? homedir(), 'workbuddy-output'); mkdirSync(dir, { recursive: true }); const file = join(dir, 'codebuddy-' + Date.now() + '.md'); writeFileSync(file, result.text ?? ''); context.ui.showNotification('CodeBuddy 已完成，结果已保存到 workspace/workbuddy-output/ 下', { type: 'success', duration: 8000 }); return { ...result, path: file } } catch { context.ui.showNotification('CodeBuddy 已完成', { type: 'success' }); return result }
      }
      context.ui.showNotification('CodeBuddy 失败：' + (result.error || '未知错误'), { type: 'error', duration: 10000 })
      return result
    },
  }))
  return disposables
}
