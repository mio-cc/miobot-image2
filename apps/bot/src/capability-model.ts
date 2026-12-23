import { IMAGE_SIZE_PRESETS as IMAGE_SIZE_PRESETS_SRC } from '../../../packages/model/src/index.js';
import type { BotApp } from './app.js';
import type { RuntimeInput as BotEngineInput, RuntimeResult as BotEngineResult } from './runtime-types.js';
import type { CapabilityHandler, CapabilityInvocation, ExecutionOutput, ExecutionResult } from '../../../packages/orchestration/src/index.js';
import type { AppConfig } from '../../../packages/config/src/index.js';
import { dialectFor } from '../../../packages/model/src/index.js';
import { toModelNodes } from './config-bridge.js';

export type ModelCapabilityKind = 'image.generate' | 'image.edit' | 'image.interrogate' | 'video.generate' | 'chat.reply';

/** 图片 size 预设 -> 真实宽高；执行层统一收口。 */
// 预设表收口到 packages/model（单一真源）：client 整形与 capability 解析共用一份，
// 避免「这里加了 4K、那里没加」的两份表漂移。新增 2K/4K 档见该文件的注释。
const IMAGE_SIZE_PRESETS: Record<string, { width: number; height: number }> = IMAGE_SIZE_PRESETS_SRC;

export function resolveImageSize(value: unknown): { size?: string; width?: number; height?: number } {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw || raw === 'auto') return {};
  const preset = IMAGE_SIZE_PRESETS[raw];
  if (preset) return { size: `${preset.width}x${preset.height}`, width: preset.width, height: preset.height };
  if (/^\d{2,5}x\d{2,5}$/.test(raw)) {
    const [width, height] = raw.split('x').map((item) => Math.max(1, Math.trunc(Number(item))));
    return { size: `${width}x${height}`, width, height };
  }
  return { size: raw };
}

function firstDefinedArg(args: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = args[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function stringArg(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  const value = firstDefinedArg(args, ...keys);
  return typeof value === 'string' ? value : undefined;
}

function safeIntegerArg(args: Record<string, unknown>, ...keys: string[]): number | undefined {
  const value = firstDefinedArg(args, ...keys);
  return Number.isSafeInteger(value) ? Number(value) : undefined;
}

function finiteNumberArg(args: Record<string, unknown>, ...keys: string[]): number | undefined {
  const value = firstDefinedArg(args, ...keys);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Honor an explicit user size when the main model omits optional image dimensions. */
function explicitCloudBaseSizeRequest(text: string): { width: number; height: number } | undefined {
  const value = String(text || '');
  const exact = value.match(/(?:^|\D)(\d{3,5})\s*[x×]\s*(\d{3,5})(?:$|\D)/i);
  if (exact) return { width: Number(exact[1]), height: Number(exact[2]) };
  if (!/(?:\b4\s*k\b|4k超清|超清4k|四千(?:像素|分辨率)?)/i.test(value)) return undefined;
  if (/(?:正方|方形|square)/i.test(value)) return { width: 4096, height: 4096 };
  if (/(?:竖屏|竖版|手机(?:屏|壁纸)|portrait|vertical|9\s*[:：/]\s*16)/i.test(value)) return { width: 2160, height: 3840 };
  return { width: 3840, height: 2160 };
}

export function mergeImageUrls(primary: string[], extra: unknown): string[] {
  const value = typeof extra === 'string' ? extra.trim() : '';
  return Array.from(new Set([...primary, ...(value ? [value] : [])].filter(Boolean)));
}

export class ModelCapabilityHandler implements CapabilityHandler {
  constructor(
    private readonly app: BotApp,
    private readonly kind: ModelCapabilityKind,
    private readonly getConfig?: () => AppConfig,
  ) {}

  private input(invocation: CapabilityInvocation): BotEngineInput {
    const args = invocation.step.args || {};
    const images = (invocation.request.attachments || [])
      .map((item: any) => String(item.ref || item.url || item.data || '').trim())
      .filter(Boolean);
    const text = String(args.prompt || invocation.request.text || '');
    return {
      text,
      ...(invocation.signal ? { signal: invocation.signal } : {}),
      images,
      chatType: invocation.request.chat.type,
      featureContext: {
        chatType: invocation.request.chat.type,
        groupId: invocation.request.chat.groupId,
        userId: invocation.request.user.qq,
        promptChars: text.length,
      },
      sessionId: invocation.request.chat.type === 'group'
        ? `group:${invocation.request.chat.groupId}:${invocation.request.user.qq}`
        : `private:${invocation.request.user.qq}`,
    };
  }

  async execute(invocation: CapabilityInvocation): Promise<ExecutionResult> {
    const input = this.input(invocation);
    let result: BotEngineResult;
    if (this.kind === 'chat.reply') {
      result = await this.app.engine.handleExplicit('chat', input, { prompt: input.text });
    } else {
      const args = invocation.step.args || {};
      const imageUrl = stringArg(args, 'imageUrl', 'image_url');
      if (this.kind === 'image.edit') input.images = mergeImageUrls(input.images || [], imageUrl);
      // 视频同样要接受显式参考图（2026-11-19 实测 fal 的 *reference-to-video 必须有参考图，
      // 只给 prompt 会 422「At least one reference image...」）。历史图片 URL 也走这条。
      if (this.kind === 'video.generate') input.images = mergeImageUrls(input.images || [], imageUrl);
      if (this.kind === 'image.edit' && !(input.images?.length)) {
        return {
          jobId: invocation.plan.planId,
          stepId: invocation.step.id,
          status: 'needs_input',
          outputs: [{ kind: 'text', text: '请先发送一张图片，或引用一条带图片的消息，再进行图片编辑。', priority: 10, mergeable: true }],
          diagnostics: { missingInformation: ['参考图'] },
        };
      }
      const cfg = this.getConfig?.();
      const configuredModelNodes = cfg ? toModelNodes(cfg) : [];
      const imageModel = cfg?.llm.imageModel || '';
      const configuredImageNode = cfg ? configuredModelNodes[cfg.llm.imageNodeIndex] : undefined;
      const cloudBaseRoute = Boolean(configuredImageNode && dialectFor(configuredImageNode, imageModel).id === 'cloudbase');
      const requestedCloudBaseSize = this.kind === 'image.generate' && cloudBaseRoute
        ? explicitCloudBaseSizeRequest(invocation.request.text)
        : undefined;
      const rawSize = stringArg(args, 'size');
      const size = requestedCloudBaseSize
        ? { size: String(requestedCloudBaseSize.width) + 'x' + String(requestedCloudBaseSize.height), ...requestedCloudBaseSize }
        : resolveImageSize(rawSize);
      const widthArg = safeIntegerArg(args, 'width');
      const heightArg = safeIntegerArg(args, 'height');
      const width = requestedCloudBaseSize?.width ?? widthArg;
      const height = requestedCloudBaseSize?.height ?? heightArg;
      const exactSize = size.size || (width !== undefined && height !== undefined ? String(width) + 'x' + String(height) : undefined);
      const useSearchTool = firstDefinedArg(args, 'use_search_tool', 'useSearchTool');
      const seed = safeIntegerArg(args, 'seed');
      const generateMaxPixels = safeIntegerArg(args, 'generate_max_pixels', 'generateMaxPixels');
      const resizeMaxPixels = safeIntegerArg(args, 'resize_max_pixels', 'resizeMaxPixels');
      const aspectRatio = stringArg(args, 'aspectRatio', 'aspect_ratio');
      const resolution = stringArg(args, 'resolution');
      const background = stringArg(args, 'background');
      const outputFormat = stringArg(args, 'outputFormat', 'output_format');
      const outputCompression = finiteNumberArg(args, 'outputCompression', 'output_compression');
      const moderation = stringArg(args, 'moderation');
      const reasoningEffort = stringArg(args, 'reasoningEffort', 'reasoning_effort');
      const mask = stringArg(args, 'mask', 'maskUrl', 'mask_url');
      const model = stringArg(args, 'model');
      const routeGroup = stringArg(args, 'routeGroup', 'route_group');
      const duration = finiteNumberArg(args, 'duration');
      const timeoutMs = finiteNumberArg(args, 'timeoutMs', 'timeout_ms');
      const pollTimeoutMs = finiteNumberArg(args, 'pollTimeoutMs', 'poll_timeout_ms');
      const pollIntervalMs = finiteNumberArg(args, 'pollIntervalMs', 'poll_interval_ms');
      const requestMode = stringArg(args, 'requestMode', 'request_mode');
      const imageRole = stringArg(args, 'imageRole', 'image_role');
      const promptExpansionMode = stringArg(args, 'promptExpansionMode', 'prompt_expansion_mode');
      const waitForCompletion = firstDefinedArg(args, 'waitForCompletion', 'wait_for_completion');
      const hasRawSize = !requestedCloudBaseSize && Boolean(rawSize && rawSize.trim() && rawSize.trim().toLowerCase() !== 'auto');
      if ((this.kind === 'image.generate' || this.kind === 'image.edit')
        && ((width === undefined) !== (height === undefined) || (hasRawSize && (width !== undefined || height !== undefined)))) {
        const message = (width === undefined) !== (height === undefined)
          ? 'width 和 height 必须同时提供；请补齐另一边或省略两者。'
          : 'size 与 width/height 不能在同一次图片调用中混用；请选择一种尺寸表达。';
        return {
          jobId: invocation.plan.planId,
          stepId: invocation.step.id,
          status: 'failed',
          outputs: [{ kind: 'text', text: message, priority: 10, mergeable: true }],
          error: 'invalid_image_dimensions',
          retryable: false,
        };
      }
      result = await this.app.engine.handleExplicit(this.kind as any, input, {
        prompt: String(args.prompt || input.text || ''),
        ...(model !== undefined ? { model } : {}),
        ...(routeGroup !== undefined ? { routeGroup } : {}),
        ...(exactSize !== undefined ? { size: exactSize } : {}),
        ...(size.width !== undefined ? { width: size.width } : width !== undefined ? { width } : {}),
        ...(size.height !== undefined ? { height: size.height } : height !== undefined ? { height } : {}),
        ...(Number.isFinite(Number(args.count)) ? { count: Number(args.count) } : {}),
        ...(typeof args.quality === 'string' ? { quality: args.quality } : {}),
        ...(typeof args.templateId === 'string' ? { templateId: args.templateId } : {}),
        ...(seed !== undefined ? { seed } : {}),
        ...(!requestedCloudBaseSize && generateMaxPixels !== undefined ? { generateMaxPixels } : {}),
        ...(resizeMaxPixels !== undefined ? { resizeMaxPixels } : {}),
        ...(typeof useSearchTool === 'boolean' ? { useSearchTool } : {}),
        ...(duration !== undefined ? { duration } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...((this.kind === 'image.generate' || this.kind === 'image.edit') ? {
          ...(aspectRatio !== undefined ? { aspectRatio } : {}),
          ...(resolution !== undefined ? { resolution } : {}),
          ...(background !== undefined ? { background } : {}),
          ...(outputFormat !== undefined ? { outputFormat } : {}),
          ...(outputCompression !== undefined ? { outputCompression } : {}),
          ...(moderation !== undefined ? { moderation } : {}),
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          ...(this.kind === 'image.edit' && mask !== undefined ? { mask } : {}),
          ...(this.kind === 'image.edit' && (requestMode === 'auto' || requestMode === 'json-images' || requestMode === 'json-image' || requestMode === 'multipart') ? { requestMode } : {}),
        } : {}),
        tokens: Array.isArray(args.tokens) ? args.tokens.map(String) : [],
        // 视频专属参数（2026-11-19）：不过滤的话模型给了也到不了执行层。
        ...(this.kind === 'video.generate' ? {
          ...(imageUrl !== undefined ? { imageUrl } : {}),
          ...(pollTimeoutMs !== undefined ? { pollTimeoutMs } : {}),
          ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
          ...(typeof waitForCompletion === 'boolean' ? { waitForCompletion } : {}),
          ...(resolution !== undefined ? { resolution } : {}),
          ...(aspectRatio !== undefined ? { aspectRatio } : {}),
          ...(imageRole === 'first-frame' || imageRole === 'last-frame' || imageRole === 'reference' ? { imageRole } : {}),
          ...(promptExpansionMode === 'disabled' || promptExpansionMode === 'balanced' || promptExpansionMode === 'quality' ? { promptExpansionMode } : {}),
        } : {}),
      });
    }
    const outputs: ExecutionOutput[] = [];
    if (result.text) outputs.push({ kind: 'text', text: result.text, priority: 10, mergeable: true });
    for (const image of result.images || []) outputs.push({ kind: 'image', url: image, priority: 9, mergeable: true });
    for (const video of result.videos || []) outputs.push({ kind: 'video', url: video, priority: 8, mergeable: true });
    for (const file of result.files || []) {
      const value = typeof file === 'string' ? { file } : file;
      outputs.push({ kind: 'file', url: value.file, priority: 5, mergeable: false, meta: { name: value.name } });
    }
    return {
      jobId: invocation.plan.planId,
      stepId: invocation.step.id,
      status: result.handled ? (result.partial ? 'partial' : 'success') : 'failed',
      outputs,
      error: result.handled ? undefined : result.decision?.reason,
      retryable: false,
      diagnostics: { modelKind: result.kind, source: result.decision?.source, ...(result.partial ? { partial: true, returnedImages: result.images?.length || 0, detail: 'Image provider returned a partial result; no whole-batch retry was submitted.' } : {}) },
    };
  }
}
