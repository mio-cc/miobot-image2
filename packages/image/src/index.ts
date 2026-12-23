import { normalizeError } from '../../core/src/index.js';
import { LlmProviderError, type ImageArtifact, type ImageResult, type TextCompletionResult } from '../../llm/src/index.js';
import type { ReplyContext, ReplyDispatchResult, ReplyStrategyEngine } from '../../reply/src/index.js';
import type { PackageDescriptor, SerializableError } from '@miobot-v2/shared';

export const IMAGE_PACKAGE: PackageDescriptor = {
  name: '@miobot-v2/image',
  phase: 'P8-image-module',
};

export interface PromptTemplate {
  id: string;
  title: string;
  prompt: string;
}

export interface ParsedImageParams {
  rawInput: string;
  prompt: string;
  size: string;
  count: number;
  quality?: string;
  templateId?: string;
  ratio?: string;
  scale?: string;
  resolution?: string;
  duration?: number;
  tokens: string[];
  warnings: string[];
}

export interface ImageCommandParseOptions {
  defaultSize?: string;
  defaultCount?: number;
  defaultQuality?: string;
  maxCount?: number;
}

export type ImageEditRequestMode = 'auto' | 'json-images' | 'json-image' | 'multipart';

/**
 * Provider-neutral media parameters accepted by the module boundary.
 *
 * routeGroup is a selector for the model client (for example group/image or
 * group/video). It is resolved to the request's model field because
 * ModelClient uses group IDs through that field. When both are present, a
 * caller-selected routeGroup is the effective routing selector; the concrete
 * model is used when no group is selected. Snake-case
 * aliases are accepted at this boundary for tool/channel callers; requests
 * sent downstream always use the canonical camelCase names.
 */
export interface MediaInputOptions {
  model?: string;
  routeGroup?: string;
  route_group?: string;
  size?: string;
  width?: number;
  height?: number;
  aspectRatio?: string;
  aspect_ratio?: string;
  resolution?: string;
  quality?: string;
  count?: number;
  background?: string;
  outputFormat?: string;
  output_format?: string;
  outputCompression?: number;
  output_compression?: number;
  moderation?: string;
  reasoningEffort?: string;
  reasoning_effort?: string;
  seed?: number;
  generateMaxPixels?: number;
  generate_max_pixels?: number;
  resizeMaxPixels?: number;
  resize_max_pixels?: number;
  useSearchTool?: boolean | { value: boolean };
  use_search_tool?: boolean | { value: boolean };
  session?: string;
  conversationHistory?: unknown[];
  assembledHistory?: unknown[];
}

export interface ImageGenerationRequest extends MediaInputOptions {
  model: string;
  prompt: string;
  timeoutMs?: number;
}

export interface ImageEditRequest extends MediaInputOptions {
  model: string;
  prompt: string;
  images: string[];
  mask?: string;
  requestMode?: ImageEditRequestMode;
  request_mode?: ImageEditRequestMode;
  timeoutMs?: number;
}

export type VideoImageRole = 'first-frame' | 'last-frame' | 'reference';
export type VideoPromptExpansionMode = 'disabled' | 'balanced' | 'quality';

export interface VideoGenerationRequest extends MediaInputOptions {
  model: string;
  prompt: string;
  imageUrl?: string;
  imageRole?: VideoImageRole;
  promptExpansionMode?: VideoPromptExpansionMode;
  prompt_expansion_mode?: VideoPromptExpansionMode;
  duration?: number;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
  waitForCompletion?: boolean;
  onExternalTask?: (taskId: string) => void;
  timeoutMs?: number;
}

export interface VideoArtifact {
  kind: 'url' | 'base64';
  data: string;
  mimeType?: string;
  requestId?: string;
  index: number;
}

export interface VideoResult {
  videos: VideoArtifact[];
  raw: unknown;
  status?: number;
  pending?: boolean;
  jobStatus?: string;
}

export interface ImageLlmClient {
  generateImages(request: ImageGenerationRequest): Promise<ImageResult>;
  editImage(request: ImageEditRequest): Promise<ImageResult>;
  generateVideo?(request: VideoGenerationRequest): Promise<VideoResult>;
  createVision(request: { model: string; prompt: string; imageUrls: string[]; timeoutMs?: number; maxTokens?: number }): Promise<TextCompletionResult>;
}

export interface ImageModuleOptions {
  llm: ImageLlmClient;
  reply?: ReplyStrategyEngine;
  imageModel: string;
  editModel?: string;
  videoModel?: string;
  imageRouteGroup?: string;
  editRouteGroup?: string;
  videoRouteGroup?: string;
  interrogateModel?: string;
  defaultSize?: string;
  defaultCount?: number;
  defaultQuality?: string;
  imageTimeoutMs?: number;
  editTimeoutMs?: number;
  videoTimeoutMs?: number;
  imageEditRequestMode?: ImageEditRequestMode;
  interrogateTimeoutMs?: number;
  promptTemplates?: PromptTemplate[];
  interrogatePromptTemplate?: string;
}

export interface GenerateImageInput {
  rawPrompt: string;
  context?: ReplyContext;
  timeoutMs?: number;
  model?: string;
  routeGroup?: string;
  route_group?: string;
  size?: string;
  width?: number;
  height?: number;
  aspectRatio?: string;
  aspect_ratio?: string;
  resolution?: string;
  quality?: string;
  count?: number;
  background?: string;
  outputFormat?: string;
  output_format?: string;
  outputCompression?: number;
  output_compression?: number;
  moderation?: string;
  reasoningEffort?: string;
  reasoning_effort?: string;
  seed?: number;
  generateMaxPixels?: number;
  generate_max_pixels?: number;
  resizeMaxPixels?: number;
  resize_max_pixels?: number;
  useSearchTool?: boolean | { value: boolean };
  use_search_tool?: boolean | { value: boolean };
  session?: string;
  conversationHistory?: unknown[];
  assembledHistory?: unknown[];
}

export interface EditImageInput {
  rawPrompt: string;
  images: string[];
  mask?: string;
  context?: ReplyContext;
  timeoutMs?: number;
  model?: string;
  routeGroup?: string;
  route_group?: string;
  size?: string;
  width?: number;
  height?: number;
  aspectRatio?: string;
  aspect_ratio?: string;
  resolution?: string;
  quality?: string;
  background?: string;
  outputFormat?: string;
  output_format?: string;
  outputCompression?: number;
  output_compression?: number;
  moderation?: string;
  reasoningEffort?: string;
  reasoning_effort?: string;
  seed?: number;
  generateMaxPixels?: number;
  generate_max_pixels?: number;
  resizeMaxPixels?: number;
  resize_max_pixels?: number;
  useSearchTool?: boolean | { value: boolean };
  use_search_tool?: boolean | { value: boolean };
  session?: string;
  conversationHistory?: unknown[];
  assembledHistory?: unknown[];
  requestMode?: ImageEditRequestMode;
  request_mode?: ImageEditRequestMode;
}

export interface GenerateVideoInput {
  rawPrompt: string;
  imageUrl?: string;
  imageRole?: VideoImageRole;
  context?: ReplyContext;
  model?: string;
  routeGroup?: string;
  route_group?: string;
  aspectRatio?: string;
  aspect_ratio?: string;
  resolution?: string;
  duration?: number;
  promptExpansionMode?: VideoPromptExpansionMode;
  prompt_expansion_mode?: VideoPromptExpansionMode;
  timeoutMs?: number;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
  waitForCompletion?: boolean;
  onExternalTask?: (taskId: string) => void;
}

export interface InterrogateInput {
  imageUrl: string;
  prompt?: string;
  model?: string;
  timeoutMs?: number;
}

export interface ImageOperationResult {
  prompt: string;
  params: ParsedImageParams;
  images: string[];
  artifacts: ImageArtifact[];
  reply?: ReplyDispatchResult;
}

export interface InterrogateResult {
  text: string;
  prompt: string;
  timeoutMs: number;
  raw: unknown;
}

export interface VideoOperationResult {
  prompt: string;
  params: ParsedImageParams;
  videos: string[];
  artifacts: VideoArtifact[];
  result: VideoResult;
  reply?: ReplyDispatchResult;
}

export class ImageModuleError extends Error {
  readonly normalized: SerializableError;
  readonly operation: 'generate' | 'edit' | 'video' | 'interrogate';

  constructor(operation: 'generate' | 'edit' | 'video' | 'interrogate', error: unknown) {
    const normalized = extractSerializableError(error);
    super(normalized.message);
    this.name = 'ImageModuleError';
    this.operation = operation;
    this.normalized = normalized;
  }
}

type RuntimeImageModuleOptions = ImageModuleOptions & {
  defaultSize: string;
  defaultCount: number;
  imageTimeoutMs: number;
  editTimeoutMs: number;
  videoTimeoutMs: number;
  imageEditRequestMode: ImageEditRequestMode;
  interrogateTimeoutMs: number;
  promptTemplates: PromptTemplate[];
};

export class ImageModule {
  private readonly options: RuntimeImageModuleOptions;

  constructor(options: ImageModuleOptions) {
    this.options = {
      llm: options.llm,
      reply: options.reply,
      imageModel: options.imageModel,
      editModel: options.editModel,
      videoModel: options.videoModel,
      imageRouteGroup: options.imageRouteGroup,
      editRouteGroup: options.editRouteGroup,
      videoRouteGroup: options.videoRouteGroup,
      interrogateModel: options.interrogateModel,
      defaultSize: options.defaultSize || '1024x1024',
      defaultCount: clampCount(options.defaultCount ?? 1, 4),
      defaultQuality: options.defaultQuality,
      imageTimeoutMs: positiveInt(options.imageTimeoutMs, 300000),
      editTimeoutMs: positiveInt(options.editTimeoutMs, positiveInt(options.imageTimeoutMs, 300000)),
      videoTimeoutMs: positiveInt(options.videoTimeoutMs, positiveInt(options.imageTimeoutMs, 300000)),
      imageEditRequestMode: normalizeImageEditRequestMode(options.imageEditRequestMode),
      interrogateTimeoutMs: positiveInt(options.interrogateTimeoutMs, 300000),
      promptTemplates: options.promptTemplates || [],
      interrogatePromptTemplate: options.interrogatePromptTemplate,
    };
  }

  async generate(input: GenerateImageInput): Promise<ImageOperationResult> {
    const params = parseImageCommand(input.rawPrompt, {
      defaultSize: this.options.defaultSize,
      defaultCount: this.options.defaultCount,
      defaultQuality: this.options.defaultQuality,
    });
    const prompt = applyTemplateById(params.prompt, params.templateId, this.options.promptTemplates);
    try {
      const result = await this.options.llm.generateImages({
        model: resolveMediaModel(input.routeGroup || input.route_group, input.model, this.options.imageModel, this.options.imageRouteGroup),
        prompt,
        ...canonicalMediaParams(input, params, { includeCount: true }),
        timeoutMs: positiveInt(input.timeoutMs, this.options.imageTimeoutMs),
      });
      const images = artifactsToSendableImages(result?.images);
      const reply = input.context && this.options.reply ? await this.options.reply.replyImages(input.context, images) : undefined;
      return { prompt, params: { ...params, prompt }, images, artifacts: result.images, reply };
    } catch (error) {
      throw new ImageModuleError('generate', error);
    }
  }

  async edit(input: EditImageInput): Promise<ImageOperationResult> {
    const params = parseImageCommand(input.rawPrompt, {
      defaultSize: this.options.defaultSize,
      defaultCount: 1,
      defaultQuality: this.options.defaultQuality,
    });
    const prompt = applyTemplateById(params.prompt, params.templateId, this.options.promptTemplates);
    const request: ImageEditRequest = {
      model: resolveMediaModel(input.routeGroup || input.route_group, input.model, this.options.editModel || this.options.imageModel, this.options.editRouteGroup),
      prompt,
      images: input.images,
      mask: input.mask,
      ...canonicalMediaParams(input, params),
      timeoutMs: positiveInt(input.timeoutMs, this.options.editTimeoutMs),
      requestMode: input.requestMode || input.request_mode || this.options.imageEditRequestMode,
    };
    try {
      const result = await this.editWithReferenceFallback(request);
      const images = artifactsToSendableImages(result?.images);
      const reply = input.context && this.options.reply ? await this.options.reply.replyImages(input.context, images) : undefined;
      return { prompt, params: { ...params, prompt }, images, artifacts: result.images, reply };
    } catch (error) {
      throw new ImageModuleError('edit', error);
    }
  }

  async video(input: GenerateVideoInput): Promise<VideoOperationResult> {
    const params = parseImageCommand(input.rawPrompt, {
      defaultSize: this.options.defaultSize,
      defaultCount: 1,
      defaultQuality: this.options.defaultQuality,
    });
    const prompt = applyTemplateById(params.prompt, params.templateId, this.options.promptTemplates);
    const generateVideo = this.options.llm.generateVideo;
    if (typeof generateVideo !== 'function') {
      throw new ImageModuleError('video', new LlmProviderError('视频生成客户端未配置', {
        category: 'validation',
        retryable: false,
        code: 'video_client_unavailable',
      }));
    }
    try {
      const result = await generateVideo.call(this.options.llm, {
        model: resolveMediaModel(input.routeGroup || input.route_group, input.model, this.options.videoModel || this.options.imageModel, this.options.videoRouteGroup),
        routeGroup: firstString(input.routeGroup, input.route_group),
        prompt,
        imageUrl: input.imageUrl,
        imageRole: input.imageRole,
        aspectRatio: firstString(input.aspectRatio, input.aspect_ratio, params.ratio),
        resolution: firstString(input.resolution, params.resolution, params.scale),
        duration: input.duration !== undefined ? input.duration : params.duration,
        promptExpansionMode: input.promptExpansionMode || input.prompt_expansion_mode,
        timeoutMs: positiveInt(input.timeoutMs, this.options.videoTimeoutMs),
        pollTimeoutMs: positiveInt(input.pollTimeoutMs, 600000),
        pollIntervalMs: positiveInt(input.pollIntervalMs, 5000),
        waitForCompletion: input.waitForCompletion,
        onExternalTask: input.onExternalTask,
      });
      const videos = artifactsToSendableVideos(result?.videos);
      return { prompt, params: { ...params, prompt }, videos, artifacts: result.videos, result };
    } catch (error) {
      if (error instanceof ImageModuleError) throw error;
      throw new ImageModuleError('video', error);
    }
  }

  private async editWithReferenceFallback(request: Parameters<ImageLlmClient['editImage']>[0]): Promise<ImageResult> {
    try {
      return await this.options.llm.editImage(request);
    } catch (error) {
      if (!shouldRetrySingleReferenceEdit(error, request.images)) throw error;
      return await this.options.llm.editImage({ ...request, images: [request.images[0]] });
    }
  }

  async interrogate(input: InterrogateInput): Promise<InterrogateResult> {
      const promptTemplate = input.prompt || this.options.interrogatePromptTemplate || '请分析这张图片，并反推一段适合图像生成模型复现它的提示词。';
      const prompt = renderPromptTemplate(promptTemplate, { prompt: input.prompt || '', imageUrl: input.imageUrl, image: input.imageUrl }) || promptTemplate;
    const timeoutMs = positiveInt(input.timeoutMs, this.options.interrogateTimeoutMs);
    try {
      const result = await this.options.llm.createVision({
        model: input.model || this.options.interrogateModel || this.options.imageModel,
        prompt,
        imageUrls: [input.imageUrl],
        timeoutMs,
      });
      return { text: result.text, prompt, timeoutMs, raw: result.raw };
    } catch (error) {
      throw new ImageModuleError('interrogate', error);
    }
  }
}

export function createImageModule(options: ImageModuleOptions): ImageModule {
  return new ImageModule(options);
}

export function parseImageCommand(input: string, options: ImageCommandParseOptions = {}): ParsedImageParams {
  const maxCount = Math.max(1, Math.trunc(options.maxCount ?? 4));
  const tokens: string[] = [];
  const warnings: string[] = [];
  let size = options.defaultSize || '1024x1024';
  let count = clampCount(options.defaultCount ?? 1, maxCount);
  let quality = options.defaultQuality;
  let templateId: string | undefined;
  let ratio: string | undefined;
  let scale: string | undefined;
  let resolution: string | undefined;
  let duration: number | undefined;
  let explicitSize = false;
  const promptParts: string[] = [];

  for (const part of String(input || '').split(/\s+/)) {
    const token = part.trim();
    if (!token) continue;
    if (!token.endsWith('!')) {
      promptParts.push(token);
      continue;
    }
    const body = token.slice(0, -1).trim();
    if (!body) continue;
    const lower = body.toLowerCase();
    if (/^mb_\d+$/i.test(body)) {
      templateId = body;
      tokens.push(token);
      continue;
    }
    if (/^\d{2,5}x\d{2,5}$/i.test(lower)) {
      size = normalizeSize(lower);
      explicitSize = true;
      tokens.push(token);
      continue;
    }
    if (/^\d{1,2}:\d{1,2}$/.test(lower)) {
      ratio = lower;
      if (!explicitSize) size = sizeFromRatio(lower, scale);
      tokens.push(token);
      continue;
    }
    if (/^[124]k$/.test(lower)) {
      scale = lower;
      resolution = lower;
      if (!explicitSize) size = ratio ? sizeFromRatio(ratio, scale) : sizeFromScale(scale);
      tokens.push(token);
      continue;
    }
    if (/^\d+$/.test(lower)) {
      count = clampCount(Number(lower), maxCount);
      tokens.push(token);
      continue;
    }
    if (/^n=\d+$/.test(lower)) {
      count = clampCount(Number(lower.slice(2)), maxCount);
      tokens.push(token);
      continue;
    }
    if (['low', 'medium', 'high', 'auto', 'standard', 'hd'].includes(lower)) {
      quality = lower;
      tokens.push(token);
      continue;
    }
    const durationMatch = lower.match(/^duration=([0-9]+(?:[.][0-9]+)?)$/i) || lower.match(/^([0-9]{1,2})s$/i);
    if (durationMatch) {
      duration = Number(durationMatch[1]);
      tokens.push(token);
      continue;
    }
    if (/^(?:480p|720p|1080p)$/i.test(lower)) {
      resolution = lower;
      tokens.push(token);
      continue;
    }
    // 视频 bang：video! / 视频! / t2v! / i2v! / 6s! / duration=6! / 480p! / 720p! / 1080p!
    if (/^(?:video|视频|t2v|i2v|\d{1,2}s|duration=\d+|480p|720p|1080p)$/i.test(body)) {
      tokens.push(token);
      continue;
    }
    warnings.push(`unknown token ignored: ${token}`);
    promptParts.push(token);
  }

  return {
    rawInput: input,
    prompt: promptParts.join(' ').trim(),
    size,
    count,
    quality,
    templateId,
    ratio,
    scale,
    resolution,
    duration,
    tokens,
    warnings,
  };
}

export function renderPromptTemplate(template: string, values: Record<string, unknown>): string {
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key) => {
    const value = values[key];
    return value === undefined || value === null ? '' : String(value);
  }).trim();
}

export function applyPromptTemplate(rawPrompt: string, template: PromptTemplate | string): string {
  const templateText = typeof template === 'string' ? template : template.prompt;
  const prompt = String(rawPrompt || '').trim();
  const rendered = renderPromptTemplate(templateText, { prompt, rawPrompt: prompt });
  return rendered || prompt;
}

export function applyTemplateById(rawPrompt: string, templateId: string | undefined, templates: PromptTemplate[]): string {
  if (!templateId) return String(rawPrompt || '').trim();
  const template = templates.find((item) => item.id.toLowerCase() === templateId.toLowerCase());
  return template ? applyPromptTemplate(rawPrompt, template) : String(rawPrompt || '').trim();
}

export function artifactsToSendableImages(artifacts: ImageArtifact[]): string[] {
  if (!Array.isArray(artifacts) || !artifacts.length || artifacts.some((artifact) =>
    !artifact || (artifact.kind !== 'base64' && artifact.kind !== 'url') || typeof artifact.data !== 'string' || !artifact.data.trim(),
  )) {
    throw new LlmProviderError('图片服务未返回有效图片', { category: 'upstream', code: 'invalid_image_response', retryable: false });
  }
  return artifacts.map((artifact) => artifact.kind === 'base64' ? `base64://${artifact.data}` : artifact.data);
}

export function artifactsToSendableVideos(artifacts: VideoArtifact[]): string[] {
  if (!Array.isArray(artifacts) || !artifacts.length || artifacts.some((artifact) =>
    !artifact || (artifact.kind !== 'base64' && artifact.kind !== 'url') || typeof artifact.data !== 'string' || !artifact.data.trim(),
  )) {
    throw new LlmProviderError('视频服务未返回有效视频', { category: 'upstream', code: 'invalid_video_response', retryable: false });
  }
  return artifacts.map((artifact) => artifact.kind === 'base64' ? 'base64://' + artifact.data : artifact.data);
}

interface CanonicalMediaParams {
  size?: string;
  routeGroup?: string;
  count?: number;
  quality?: string;
  aspectRatio?: string;
  resolution?: string;
  background?: string;
  outputFormat?: string;
  outputCompression?: number;
  moderation?: string;
  reasoningEffort?: string;
  seed?: number;
  generateMaxPixels?: number;
  resizeMaxPixels?: number;
  useSearchTool?: boolean | { value: boolean };
  session?: string;
  conversationHistory?: unknown[];
  assembledHistory?: unknown[];
}

function canonicalMediaParams(
  input: Partial<MediaInputOptions>,
  params: ParsedImageParams,
  options: { includeCount?: boolean } = {},
): CanonicalMediaParams {
  const width = positiveIntOrUndefined(input.width);
  const height = positiveIntOrUndefined(input.height);
  const explicitSize = firstString(input.size);
  const size = explicitSize || (width !== undefined && height !== undefined ? String(width) + 'x' + String(height) : params.size);
  const requestedCount = input.count !== undefined ? input.count : params.count;
  return {
    size,
    routeGroup: firstString(input.routeGroup, input.route_group),
    ...(options.includeCount ? { count: clampCount(requestedCount, 4) } : {}),
    quality: input.quality !== undefined ? input.quality : params.quality,
    aspectRatio: firstString(input.aspectRatio, input.aspect_ratio, params.ratio),
    resolution: firstString(input.resolution, params.resolution, params.scale),
    background: firstDefined(input.background),
    outputFormat: firstDefined(input.outputFormat, input.output_format),
    outputCompression: firstDefined(input.outputCompression, input.output_compression),
    moderation: firstDefined(input.moderation),
    reasoningEffort: firstDefined(input.reasoningEffort, input.reasoning_effort),
    seed: firstDefined(input.seed),
    generateMaxPixels: firstDefined(input.generateMaxPixels, input.generate_max_pixels),
    resizeMaxPixels: firstDefined(input.resizeMaxPixels, input.resize_max_pixels),
    useSearchTool: firstDefined(input.useSearchTool, input.use_search_tool),
    session: firstString(input.session),
    conversationHistory: firstDefined(input.conversationHistory),
    assembledHistory: firstDefined(input.assembledHistory),
  };
}

function resolveMediaModel(
  requestedRouteGroup: unknown,
  explicitModel: unknown,
  fallbackModel: unknown,
  configuredRouteGroup: unknown,
): string {
  // A caller-selected group is the effective model selector because the
  // downstream ModelClient resolves group IDs through its model field. The
  // concrete model remains a valid fallback when no group was selected.
  return firstString(requestedRouteGroup)
    || firstString(explicitModel)
    || firstString(configuredRouteGroup)
    || firstString(fallbackModel)
    || '';
}

function firstDefined<T>(...values: Array<T | undefined>): T | undefined {
  return values.find((value) => value !== undefined);
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function positiveIntOrUndefined(value: unknown): number | undefined {
  const parsed = Math.trunc(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function isUpstreamImageError(error: unknown): boolean {
  return extractSerializableError(error).category === 'upstream';
}

export function shouldRetrySingleReferenceEdit(error: unknown, images: string[]): boolean {
  if (!Array.isArray(images) || images.filter(Boolean).length <= 1) return false;
  const normalized = extractSerializableError(error);
  if (normalized.retryable === false) return false;
  const message = `${normalized.message || ''} ${normalized.code || ''}`.toLowerCase();
  if (normalized.category === 'network' || normalized.category === 'timeout') return true;
  if (normalized.category !== 'upstream') return false;
  return /stream|disconnect|timeout|temporar|internal|overload|gateway|rate/.test(message);
}

function normalizeImageEditRequestMode(value: unknown): ImageEditRequestMode {
  return value === 'json-images' || value === 'json-image' || value === 'multipart' ? value : 'auto';
}

function extractSerializableError(error: unknown): SerializableError {
  const maybe = error as { normalized?: SerializableError } | undefined;
  if (maybe?.normalized) return maybe.normalized;
  return normalizeError(error);
}

function sizeFromRatio(ratio: string, scaleToken?: string): string {
  const [w, h] = ratio.split(':').map((item) => Number(item));
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return '1024x1024';
  if (!scaleToken) {
    const landscape = w / h;
    if (Math.abs(landscape - 1) < 0.08) return '1024x1024';
    return landscape > 1 ? '1536x1024' : '1024x1536';
  }
  const longEdge = scaleLongEdge(scaleToken);
  if (Math.abs(w / h - 1) < 0.08) return `${longEdge}x${longEdge}`;
  if (w > h) return `${longEdge}x${roundToMultiple(longEdge * h / w)}`;
  return `${roundToMultiple(longEdge * w / h)}x${longEdge}`;
}

function sizeFromScale(scaleToken: string): string {
  const edge = scaleLongEdge(scaleToken);
  return `${edge}x${edge}`;
}

function scaleLongEdge(scaleToken = '1k'): number {
  const n = Number(String(scaleToken || '1k').toLowerCase().replace(/k$/, '')) || 1;
  return Math.max(1024, Math.trunc(n) * 1024);
}

function roundToMultiple(value: number, multiple = 64): number {
  return Math.max(multiple, Math.round(value / multiple) * multiple);
}

function normalizeSize(value: string): string {
  const [w, h] = value.toLowerCase().split('x').map((item) => Math.max(1, Math.trunc(Number(item))));
  return `${w}x${h}`;
}

function clampCount(value: number, maxCount: number): number {
  return Math.min(Math.max(1, Math.trunc(Number(value) || 1)), maxCount);
}

function positiveInt(value: unknown, fallback: number): number {
  const parsed = Math.trunc(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}
