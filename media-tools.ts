/**
 * WorkBuddy 生图和生视频的 AI 工具。
 *
 * 实际的生图、改图、提交和轮询都由连接引擎完成（region.ts 里的媒体方法）；
 * 这里只负责：选区域、选模型、把输入图读成 data URL、把结果存成本地文件。
 *
 * 每次调用都会真实扣除所选区域账号的积分。工具描述里写明了这一点，
 * 并把引擎返回的 credit（本次扣费）原样带回给模型和用户。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, isAbsolute, join, resolve } from 'node:path'
import { REGION_LABEL, RegionStack, type Region } from './region'

export interface MediaToolDeps {
  context: any
  stacks: Partial<Record<Region, RegionStack>>
  /** The pool account that should serve this region, or undefined when no pool is set. */
  pickPoolAccount: (region: Region) => string | undefined
  hasCredential: (region: Region) => Promise<boolean>
  mediaEnabled?: (region: Region) => Promise<boolean>
  logger: any
}

const MEDIA_MODEL_TTL_MS = 5 * 60 * 1000

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Read a local image (absolute or relative to the workspace) as a data URL. A data URL passes through. */
async function toDataUrl(input: string, workspaceRoot: string | undefined): Promise<string> {
  const text = input.trim()
  if (text.startsWith('data:')) return text
  const path = isAbsolute(text) ? text : resolve(workspaceRoot ?? process.cwd(), text)
  const bytes = await readFile(path)
  const mime = MIME_BY_EXT[extname(path).toLowerCase()] ?? 'image/png'
  return `data:${mime};base64,${bytes.toString('base64')}`
}

async function toMediaReference(input: string, workspaceRoot: string | undefined): Promise<string> {
  const value = input.trim()
  if (value.startsWith('data:') || /^https?:\/\//i.test(value)) return value
  return await toDataUrl(value, workspaceRoot)
}

export function registerMediaTools(deps: MediaToolDeps): Array<{ dispose(): void }> {
  const { context, stacks, pickPoolAccount, hasCredential, logger } = deps
  const mediaModels: Partial<Record<Region, { at: number, models: any[] }>> = {}

  const outputDir = (): string => {
    const root = context.workspace?.rootPath
    return root === undefined || root === '' ? join(homedir(), 'workbuddy-output') : join(root, 'workbuddy-output')
  }

  const usePoolAccount = (region: Region): void => {
    const stack = stacks[region]
    if (stack === undefined) return
    const id = pickPoolAccount(region)
    if (id !== undefined) stack.setRotatedAccount(id)
  }

  /** The region a media call should use: the one asked for, else a region that has a login. */
  const isMediaEnabled = async (region: Region): Promise<boolean> => deps.mediaEnabled === undefined ? true : await deps.mediaEnabled(region).catch(() => true)
  const chooseRegion = async (requested: unknown, preferred: Region): Promise<Region | undefined> => {
    const wanted: Region | undefined = requested === 'cn' || requested === 'global' ? requested : undefined
    const order = [...new Set([...(wanted === undefined ? [] : [wanted]), preferred, 'cn', 'global' as Region])]
    for (const region of order) {
      if (stacks[region] !== undefined && await hasCredential(region) && await isMediaEnabled(region)) return region
    }
    return undefined
  }

  const listMedia = async (region: Region): Promise<any[]> => {
    const stack = stacks[region]
    if (stack === undefined) return []
    const cached = mediaModels[region]
    if (cached !== undefined && Date.now() - cached.at < MEDIA_MODEL_TTL_MS) return cached.models
    const models = await stack.fetchMediaModels()
    mediaModels[region] = { at: Date.now(), models }
    return models
  }

  /** Pick the model: the requested one (id or name), else the first one carrying the tag. */
  const pickModel = (models: any[], requested: unknown, tag: string): any | undefined => {
    const wanted = typeof requested === 'string' ? requested.trim().toLowerCase() : ''
    if (wanted !== '') {
      const match = models.find((model) => String(model.id).toLowerCase() === wanted || String(model.name).toLowerCase() === wanted)
      if (match !== undefined) return match
    }
    return models.find((model) => Array.isArray(model.tags) && model.tags.includes(tag))
  }

  // ---- Image -----------------------------------------------------------------

  const imageTool = context.tools.register('draw_image', {
    description:
      '用 WorkBuddy 生图或改图：每次调用只出一张图，真实扣除 WorkBuddy 积分。'
      + '不带 images 是文生图（prompt 写主体、风格、构图、光线）；带 images（本地图片路径或 data URL）是改图。'
      + '国内版模型每张约 5 积分起，国际版约 0.03 积分/张，实际扣费以返回的 credit 为准。'
      + '要几张就调用几次；每次调用前先告诉用户大概要花多少积分，用户同意再调用。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '画面描述：主体、风格、构图、光线，控制在 300 字以内' },
        region: { type: 'string', enum: ['cn', 'global'], description: '用哪个区域生成：cn=国内版，global=国际版。省略时优先国内版' },
        model: { type: 'string', description: '模型 id 或名称，省略时用该区域第一个文生图模型' },
        size: { type: 'string', description: '输出尺寸，如 1024x1024、1024x1536、1536x1024，省略时 1024x1024' },
        images: { type: 'array', items: { type: 'string' }, description: '参考图（本地路径或 data URL）。填了就是改图' },
      },
      required: ['prompt'],
    },
    execute: async (params: any) => {
      const prompt = typeof params?.prompt === 'string' ? params.prompt.trim() : ''
      if (prompt === '') return { ok: false, error: '缺少 prompt' }
      const region = await chooseRegion(params?.region, 'cn')
      if (region === undefined) return { ok: false, error: '没有找到 WorkBuddy 登录账号，请先在 WorkBuddy 桌面端登录' }
      const stack = stacks[region] as RegionStack
      usePoolAccount(region)
      try {
        const models = await listMedia(region)
        const inputs: string[] | undefined = Array.isArray(params?.images) && params.images.length > 0
          ? await Promise.all(params.images.map((item: string) => toDataUrl(item, context.workspace?.rootPath)))
          : undefined
        const model = pickModel(models, params?.model, inputs === undefined ? 'text-to-image' : 'image-to-image')
        if (model === undefined) {
          return { ok: false, error: `WorkBuddy ${REGION_LABEL[region]}没有可用的生图模型` }
        }
        const size = typeof params?.size === 'string' && params.size.trim() !== '' ? params.size.trim() : '1024x1024'
        const api = model.image?.api
        const request = {
          model: String(model.id),
          prompt,
          size,
          ...(api === undefined ? {} : { api }),
        }
        const outcome = inputs === undefined
          ? await stack.generateImage(request)
          : await stack.editImage({ ...request, image: inputs })
        let bytes: Buffer
        if (typeof outcome?.b64 === 'string' && outcome.b64 !== '') {
          bytes = Buffer.from(outcome.b64, 'base64')
        } else if (typeof outcome?.url === 'string' && outcome.url !== '') {
          const download = await fetch(outcome.url)
          if (!download.ok) return { ok: false, error: `图片下载失败：HTTP ${download.status}` }
          bytes = Buffer.from(await download.arrayBuffer())
        } else {
          return { ok: false, error: 'WorkBuddy 没有返回图片数据' }
        }
        const dir = outputDir()
        await mkdir(dir, { recursive: true })
        const file = join(dir, `image-${Date.now()}.png`)
        await writeFile(file, bytes)
        const credit = typeof outcome?.credit === 'number' ? outcome.credit : undefined
        return {
          ok: true,
          path: file,
          region,
          model: String(model.id),
          size,
          ...(credit === undefined ? {} : { credit }),
          note: credit === undefined ? '上游没有报告本次扣费' : `本次扣除 ${credit} 积分`,
        }
      } catch (error) {
        logger.warn(`[workbuddy:${region}] image tool failed: ${messageOf(error)}`)
        return { ok: false, error: messageOf(error) }
      }
    },
  })

  // ---- Video -----------------------------------------------------------------

  const videoTool = context.tools.register('draw_video', {
    description:
      '用 WorkBuddy 生成视频，真实扣除 WorkBuddy 积分。'
      + '不带画面素材是文生视频；带首帧/尾帧或参考素材是图生视频。'
      + '支持首帧 image、尾帧 lastImage、参考图 referenceImages、参考视频 referenceVideos、参考音频 referenceAudios、'
      + '负面提示词 negativePrompt、分辨率 resolution、音轨 enableAudio、画面比例 aspectRatio。'
      + '生成需要几分钟，调用会等到视频完成或超时（最长约 9 分钟）。'
      + '国内版和国际版都可能有视频模型。调用前先告诉用户会消耗积分，用户同意再调用。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '视频画面描述' },
        region: { type: 'string', enum: ['cn', 'global'], description: '用哪个区域生成，省略时优先国际版' },
        model: { type: 'string', description: '模型 id 或名称，省略时自动选择' },
        seconds: { type: 'number', description: '视频时长（秒），省略时 5' },
        aspectRatio: { type: 'string', description: '画面比例，如 16:9、9:16、1:1（文生视频）' },
        resolution: { type: 'string', description: '分辨率，如 720P、1080P，省略使用模型默认' },
        negativePrompt: { type: 'string', description: '不希望出现的内容，最多 2500 字' },
        enableAudio: { type: 'boolean', description: '是否生成音轨，省略使用模型默认' },
        image: { type: 'string', description: '首帧图片（本地路径、data URL 或 http 链接）' },
        lastImage: { type: 'string', description: '尾帧图片（本地路径、data URL 或 http 链接），需与 image 一起使用' },
        referenceImages: { type: 'array', items: { type: 'string' }, description: '参考图片列表（角色、场景、道具等），首尾帧与参考素材不能同时使用' },
        referenceVideos: { type: 'array', items: { type: 'string' }, description: '参考视频列表（本地路径、data URL 或 http 链接）' },
        referenceAudios: { type: 'array', items: { type: 'string' }, description: '参考音频列表（本地路径、data URL 或 http 链接）' },
      },
      required: ['prompt'],
    },
    execute: async (params: any) => {
      const prompt = typeof params?.prompt === 'string' ? params.prompt.trim() : ''
      if (prompt === '') return { ok: false, error: '缺少 prompt' }
      const region = await chooseRegion(params?.region, 'global')
      if (region === undefined) return { ok: false, error: '没有找到 WorkBuddy 登录账号，请先在 WorkBuddy 桌面端登录' }
      const stack = stacks[region] as RegionStack
      usePoolAccount(region)
      try {
        const models = await listMedia(region)
        const root = context.workspace?.rootPath
        const listOf = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : []
        const image = typeof params?.image === 'string' && params.image.trim() !== '' ? await toMediaReference(params.image, root) : undefined
        const lastRaw = typeof params?.lastImage === 'string' ? params.lastImage : params?.last_image
        const lastImage = typeof lastRaw === 'string' && lastRaw.trim() !== '' ? await toMediaReference(lastRaw, root) : undefined
        const refImageInputs = listOf(params?.referenceImages ?? params?.reference_images)
        const refVideoInputs = listOf(params?.referenceVideos ?? params?.reference_videos)
        const refAudioInputs = listOf(params?.referenceAudios ?? params?.reference_audios)
        const referenceImages = await Promise.all(refImageInputs.map(item => toMediaReference(item, root)))
        const referenceVideos = await Promise.all(refVideoInputs.map(item => toMediaReference(item, root)))
        const referenceAudios = await Promise.all(refAudioInputs.map(item => toMediaReference(item, root)))
        if (lastImage !== undefined && image === undefined) return { ok: false, error: '尾帧 lastImage 需要和首帧 image 一起使用' }
        if ((image !== undefined || lastImage !== undefined) && (referenceImages.length || referenceVideos.length || referenceAudios.length)) return { ok: false, error: '首尾帧与参考素材不能同时使用' }
        const negativeRaw = params?.negativePrompt ?? params?.negative_prompt
        const negativePrompt = typeof negativeRaw === 'string' ? negativeRaw.trim() : ''
        if (negativePrompt.length > 2500) return { ok: false, error: 'negativePrompt 最多 2500 字' }
        const hasVisual = image !== undefined || lastImage !== undefined || referenceImages.length > 0 || referenceVideos.length > 0 || referenceAudios.length > 0
        const model = pickModel(models, params?.model, hasVisual ? 'image-to-video' : 'text-to-video')
        if (model === undefined) return { ok: false, error: `WorkBuddy ${REGION_LABEL[region]}没有可用的视频模型` }
        const seconds = Number.isFinite(params?.seconds) && params.seconds > 0 ? Number(params.seconds) : 5
        const aspectRaw = params?.aspectRatio ?? params?.aspect_ratio
        const resolutionRaw = params?.resolution
        const audioRaw = params?.enableAudio ?? params?.enable_audio
        const request: Record<string, unknown> = {
          model: String(model.id),
          prompt,
          seconds,
          ...(image === undefined ? {} : { image }),
          ...(lastImage === undefined ? {} : { lastImage }),
          ...(referenceImages.length ? { referenceImages } : {}),
          ...(referenceVideos.length ? { referenceVideos } : {}),
          ...(referenceAudios.length ? { referenceAudios } : {}),
          ...(negativePrompt === '' ? {} : { negativePrompt }),
          ...(typeof aspectRaw === 'string' && aspectRaw.trim() !== '' ? { aspectRatio: aspectRaw.trim() } : {}),
          ...(typeof resolutionRaw === 'string' && resolutionRaw.trim() !== '' ? { resolution: resolutionRaw.trim() } : {}),
          ...(typeof audioRaw === 'boolean' ? { enableAudio: audioRaw } : {}),
        }
        const submission = await stack.submitVideo(request)
        const taskId = typeof submission?.taskId === 'string' ? submission.taskId : ''
        if (taskId === '') return { ok: false, error: 'WorkBuddy 没有返回视频任务编号' }
        const outcome = await stack.pollVideoTask(taskId)
        const videos: string[] = Array.isArray(outcome?.videos) ? outcome.videos : []
        if (videos.length === 0) return { ok: false, error: 'WorkBuddy 没有返回视频地址' }
        const download = await fetch(videos[0])
        if (!download.ok) return { ok: false, error: `视频下载失败：HTTP ${download.status}` }
        const bytes = Buffer.from(await download.arrayBuffer())
        const dir = outputDir()
        await mkdir(dir, { recursive: true })
        const file = join(dir, `video-${Date.now()}.mp4`)
        await writeFile(file, bytes)
        const credit = typeof outcome?.credit === 'number' ? outcome.credit : undefined
        return {
          ok: true,
          path: file,
          region,
          model: String(model.id),
          seconds,
          ...(credit === undefined ? {} : { credit }),
          note: credit === undefined ? '上游没有报告本次扣费' : `本次扣除 ${credit} 积分`,
        }
      } catch (error) {
        logger.warn(`[workbuddy:${region}] video tool failed: ${messageOf(error)}`)
        return { ok: false, error: messageOf(error) }
      }
    },
  })

  return [imageTool, videoTool]
}
