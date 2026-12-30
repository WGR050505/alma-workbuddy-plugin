/**
 * 加载随插件分发的 dsh-connect-workbuddy 连接引擎。
 *
 * 这个插件不自己实现 WorkBuddy 的协议。它使用 dsh-connect-workbuddy
 * （MIT，Copyright (c) 2026 LaoDing）构建产物里导出的部件：凭据仓库、上游客户端、
 * 模型目录，以及对外提供 OpenAI 兼容接口的 shim。构建产物随插件放在
 * vendor/dsh-connect-workbuddy/ 里，所以使用这个插件的电脑不需要安装 DSH，
 * 也不需要安装 dsh-connect-workbuddy。
 *
 * 那份构建产物是写给 DSH 宿主加载的，有五处导入在 DSH 之外原样加载不了：
 * 三个依赖只存在于 DSH 宿主内部，磁盘上没有独立的包；另外两个（schemastery 和
 * @earendil-works/pi-ai 的子路径）也是宿主的依赖。这五处全部改写成占位模块。
 *
 * 前四个只被「DSH 适配器」那一半用到，而这里只用 shim，所以占位模块一旦被真正
 * 调用就抛错——静默给出错误答案比明确报错更糟。schemastery 不同：引擎在加载时
 * 就会用它拼装 DSH 的设置界面定义，那些定义在这里用不到，所以占位对象对任何
 * 调用都返回自身，让加载顺利完成。
 *
 * 改写只动 import 语句，代码本身一个字节不改。改写后的副本写在本插件的存储
 * 目录里，vendor 里的原文件不修改。
 */

import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Where the bundled engine lives inside this plugin. */
export interface EngineLocation {
  pluginDir: string
  libPath: string
  version: string
}

export interface LoadedEngine {
  /** The loaded module; typed loosely because it is another project's internal surface. */
  module: any
  version: string
}

/**
 * Find the engine bundled with this plugin under `<pluginDir>/vendor/dsh-connect-workbuddy`.
 * A plugin folder without it is an incomplete install.
 */
export async function locateEngine(pluginDir: string): Promise<EngineLocation> {
  const bundled = join(pluginDir, 'vendor', 'dsh-connect-workbuddy')
  const libPath = join(bundled, 'lib', 'index.js')
  if (!existsSync(libPath)) {
    throw new Error(
      `插件包里缺少随包的连接引擎（vendor/dsh-connect-workbuddy/lib/index.js）。`
      + '插件安装不完整，请重新下载完整的插件包。',
    )
  }
  let version = 'unknown'
  try {
    version = String(JSON.parse(await readFile(join(bundled, 'package.json'), 'utf8')).version ?? 'unknown')
  } catch {
    // A manifest that cannot be read does not stop us: the build output may still load.
  }
  return { pluginDir: bundled, libPath, version }
}

const NOT_ADAPTER = 'Alma only uses the connection engine; this entry belongs to the DSH adapter'

/**
 * The DSH-host-only dependencies, each replaced by a stand-in module.
 *
 * The stand-ins export exactly the names the engine file imports. The engine only
 * calls the first four from its DSH-adapter half, which Alma never runs, so they
 * throw if reached — a silent wrong answer would be worse than a clear error.
 */
const HOST_INTERNAL_IMPORTS: ReadonlyArray<readonly [specifier: string, module: string]> = [
  ['@earendil-works/pi-ai/api/openai-completions.lazy',
    `export function openAICompletionsApi() { throw new Error(${JSON.stringify(NOT_ADAPTER)}) }`],
  ['@earendil-works/pi-ai',
    'export function createAssistantMessageEventStream() { throw new Error(' + JSON.stringify(NOT_ADAPTER) + ') }\n'
    + 'export function createProvider() { throw new Error(' + JSON.stringify(NOT_ADAPTER) + ') }\n'
    + 'export function isContextOverflow() { return false }'],
  // ReasoningEffortId is called once while the file loads, to brand the "off" tier.
  ['@deepseek-ai/dsh-llm',
    'export const ReasoningEffortId = (value) => value\n'
    + 'export function createUserMessage() { throw new Error(' + JSON.stringify(NOT_ADAPTER) + ') }\n'
    + 'export function resolveRetryPolicy() { throw new Error(' + JSON.stringify(NOT_ADAPTER) + ') }'],
  ['@deepseek-ai/dsh-llm-pi-ai', 'export class PiAiAdapter {}'],
  // Used while the file loads to build the DSH settings schema; any call returns itself.
  ['@deepseek-ai/schemastery',
    'const self = new Proxy(function () {}, {\n'
    + "  get: (_target, key) => (key === 'then' ? undefined : self),\n"
    + '  apply: () => self,\n'
    + '  construct: () => self,\n'
    + '})\n'
    + 'export default self\n'
    + 'export const Schema = self\n'
    + 'export const z = self\n'],
]

function standInUrl(body: string): string {
  return 'data:text/javascript;base64,' + Buffer.from(body, 'utf8').toString('base64')
}

/** Rewrite one `from "<specifier>"` to point elsewhere; refuse if it is not there exactly once. */
function redirectImport(source: string, specifier: string, replacement: string): string {
  const needle = `from "${specifier}"`
  const parts = source.split(needle)
  if (parts.length !== 2) {
    throw new Error(
      `引擎文件里应有且只有一处「import … from "${specifier}"」，实际找到 ${parts.length - 1} 处。`
      + '这通常表示随包的引擎与加载器不匹配，需要更新插件。',
    )
  }
  return parts.join(`from "${replacement}"`)
}

/**
 * Load the engine, building its rewritten copy first when it is missing.
 *
 * The copy is named after the engine version and the engine file's size and
 * modification time, so a plugin update with a new engine gets a fresh copy.
 */
export async function loadEngine(location: EngineLocation, cacheDir: string): Promise<LoadedEngine> {
  const info = await stat(location.libPath)
  const cacheFile = join(cacheDir, `engine-${location.version}-${info.size}-${Math.trunc(info.mtimeMs)}.mjs`)

  if (!existsSync(cacheFile)) {
    let source = await readFile(location.libPath, 'utf8')
    for (const [specifier, standIn] of HOST_INTERNAL_IMPORTS) {
      source = redirectImport(source, specifier, standInUrl(standIn))
    }
    // Chunks split off by the build are referenced relative to the original lib folder.
    const libDirUrl = pathToFileURL(`${location.libPath.replace(/[\\/][^\\/]+$/, '')}/`).href
    source = source.replace(/from "\.\/([^"]+)"/g, (_match, file: string) => `from "${new URL(file, libDirUrl).href}"`)

    await mkdir(cacheDir, { recursive: true })
    const temporary = `${cacheFile}.${process.pid}.${Date.now()}.tmp`
    await writeFile(temporary, source, 'utf8')
    await rename(temporary, cacheFile)
  }

  const module = await import(pathToFileURL(cacheFile).href)
  for (const name of ['WorkBuddyCredentialStore', 'WorkBuddyUpstreamClient', 'WorkBuddyCatalog', 'createWorkBuddyShim']) {
    if (module?.[name] === undefined) {
      throw new Error(`随包的 dsh-connect-workbuddy ${location.version} 没有导出 ${name}，插件需要更新。`)
    }
  }
  // Copies built from earlier engine files are no longer reachable through this name.
  void pruneEngineCache(cacheDir, cacheFile.slice(cacheFile.lastIndexOf('engine-')))
  return { module, version: location.version }
}

/** Delete engine copies left behind by earlier engine versions. Best effort. */
async function pruneEngineCache(cacheDir: string, keep: string): Promise<void> {
  try {
    for (const entry of await readdir(cacheDir)) {
      if (entry.startsWith('engine-') && entry.endsWith('.mjs') && entry !== keep) {
        await rm(join(cacheDir, entry), { force: true })
      }
    }
  } catch {
    // A leftover copy harms nothing beyond some disk space.
  }
}
