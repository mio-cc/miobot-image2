import type { ImageArtifact, ImageResult, ModelClient, ReasoningEffort, VideoArtifact, VideoResult } from '../../../packages/model/src/index.js';
import type { SessionStore } from '../../../packages/core/src/index.js';
import type { BotRouting } from './config-bridge.js';
import type { ImagePromptPipeline } from './image-pipeline.js';
import type { WebSearchService } from '../../../packages/search/src/index.js';
import type { AppConfig } from '../../../packages/config/src/index.js';
import { dialectFor } from '../../../packages/model/src/index.js';
import { generateComfyUiImages } from './comfyui.js';
import { isContentRejectionError, withPurposeFallback, type ModelFallbackController } from './model-fallback.js';
import { reportExternalTaskFromHandler } from '../../../packages/orchestration/src/external-task-context.js';
import { toModelNodes } from './config-bridge.js';
import { delayWithAbort, runWithAbort, throwIfAborted } from './image-abort.js';

/** 把 model 层的图像产物统一成可直接发送/压缩的字符串（url 原样、base64 转 data URL）。 */
export function artifactToString(artifact: ImageArtifact): string {
  if (artifact.kind === 'url') return artifact.data;
  const mime = artifact.mimeType || 'image/png';
  return `data:${mime};base64,${artifact.data}`;
}

export function artifactsToStrings(result: ImageResult): string[] {
  return (result.images || []).map(artifactToString);
}

/** 视频产物 → 可发 QQ 的 file 引 （url 或 data:video/...;base64）。 */
export function videoArtifactToString(artifact: VideoArtifact): string {
  if (artifact.kind === 'url') return artifact.data;
  const mime = artifact.mimeType || 'video/mp4';
  return `data:${mime};base64,${artifact.data}`;
}

export function videoArtifactsToStrings(result: VideoResult): string[] {
  return (result.videos || []).map(videoArtifactToString).filter((u) => String(u || '').trim());
}

export interface RuntimeDeps {
  chat(req: { model: string; text: string; images?: string[]; videos?: string[]; sessionId?: string; groupId?: string | number; nodeIndex?: number; context?: string; timeoutMs?: number; maxTokens?: number; reasoningEffort?: ReasoningEffort; forceSearch?: boolean }): Promise<{ text: string }>;
  generateImages(req: { model: string; routeGroup?: string; prompt: string; size?: string; width?: number; height?: number; count?: number; quality?: string; aspectRatio?: string; resolution?: string; background?: string; outputFormat?: string; outputCompression?: number; moderation?: string; reasoningEffort?: string; seed?: number; generateMaxPixels?: number; resizeMaxPixels?: number; useSearchTool?: boolean; templateId?: string; sessionId?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<{ images: string[]; partial?: boolean }>;
  /** Optional ModelClient route-group discovery, exposed without coupling the runtime to its concrete class. */
  routeGroups?(): unknown;
  /** Optional route target probe used by the explicit executor to validate media aliases. */
  routeTargets?(model: string, operation?: string, preferredNodeIndex?: number): unknown;
  clearSession?(sessionId: string): void;
  editImage(req: { model: string; routeGroup?: string; prompt: string; images: string[]; size?: string; width?: number; height?: number; quality?: string; aspectRatio?: string; resolution?: string; background?: string; outputFormat?: string; outputCompression?: number; moderation?: string; reasoningEffort?: string; mask?: string; seed?: number; generateMaxPixels?: number; resizeMaxPixels?: number; useSearchTool?: boolean; requestMode?: 'auto' | 'json-images' | 'json-image' | 'multipart'; timeoutMs?: number; signal?: AbortSignal }): Promise<{ images: string[] }>;
  interrogate(req: { model: string; images: string[]; prompt?: string }): Promise<{ text: string }>;
  generateVideo(req: { model: string; routeGroup?: string; prompt: string; imageUrl?: string; imageRole?: 'first-frame' | 'last-frame' | 'reference'; duration?: number; aspectRatio?: string; resolution?: string; promptExpansionMode?: 'disabled' | 'balanced' | 'quality'; timeoutMs?: number; pollTimeoutMs?: number; pollIntervalMs?: number; waitForCompletion?: boolean; signal?: AbortSignal }): Promise<{ videos: string[] }>;
}

export interface ModelDepsOptions {
  client: ModelClient;
  getConfig?: () => AppConfig;
  /** 每次调 读取当前路由（支持热重载切节点）。 */
  getRouting: () => BotRouting;
  /** 会话记忆(可选)；提供后 chat 带历史并回存。 */
  sessions?: SessionStore;
  /** chat 系统提示词(可选)。 */
  chatSystemPrompt?: string | ((groupId?: string | number) => string);
  /** 生图提示词流水线(可选)：模板渲染 + 润色 + 失败安全改写。 */
  pipeline?: ImagePromptPipeline;
  /** P2(方案 6-P2)：用途级备用状态机；不传则四个模型出口保持无备用直调（测试兼容）。 */
  fallback?: ModelFallbackController;
  /** 结构化日志器(可选)：记录图片被丢弃等诊断信息。 */
  /** 联网搜索服务；不传则不注入搜索结果。 */
  search?: WebSearchService;
  logger?: { info(message: string, data?: Record<string, unknown>): void; warn(message: string, data?: Record<string, unknown>): void; error(message: string, data?: Record<string, unknown>): void };
}

interface CloudBaseImageContext {
  session?: string;
  assembledHistory?: unknown[];
}

interface CloudBaseSessionEntry {
  accessedAt: number;
  contexts: Map<string, CloudBaseImageContext>;
}

const MAX_IMAGE_RETRIES = 3;
const MAX_CLOUDBASE_SESSIONS = 512;
const MAX_CLOUDBASE_CONTEXTS_PER_SESSION = 16;

function imageErrorIsCancelledOrUncertain(error: Record<string, unknown>, signal?: AbortSignal): boolean {
  const category = String(error.category || '').toLowerCase();
  const code = String(error.code || '').toLowerCase();
  const name = String(error.name || '').toLowerCase();
  const message = String(error.message || '');
  const status = Number(error.status || 0);
  return Boolean(signal?.aborted)
    || name === 'aborterror'
    || category === 'cancelled'
    || code === 'cancelled'
    || code.includes('abort')
    || category === 'timeout'
    || category === 'network'
    || status === 408
    || status >= 500
    || /etimedout/i.test(code)
    || /timeout|timed out|incomplete[_ -].*(response|stream)|truncated.*(response|stream)/i.test(`${code} ${message}`);
}

/** A retry needs an explicit upstream retry marker; network/timeout outcomes are ambiguous. */
function isSafeImageRetryError(error: unknown, signal?: AbortSignal): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as Record<string, unknown>;
  if (imageErrorIsCancelledOrUncertain(record, signal)) return false;
  const status = Number(record.status || 0);
  if (status === 429) return true;
  const code = String(record.code || '').toLowerCase();
  const message = String(record.message || '');
  return /rate[_ -]?limit|too many requests/i.test(code + ' ' + message);
}

function isExplicitImagePromptRejection(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || !error || typeof error !== 'object') return false;
  return !imageErrorIsCancelledOrUncertain(error as Record<string, unknown>, signal)
    && isContentRejectionError(error);
}

function isSafeImageFailoverError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (!error || typeof error !== 'object') return false;
  const record = error as Record<string, unknown>;
  if (imageErrorIsCancelledOrUncertain(record, signal)) return false;
  if (isExplicitImagePromptRejection(error, signal)) return true;
  if (isSafeImageRetryError(error, signal)) return true;
  // These statuses mean the provider rejected this request before generation;
  // routing to the configured backup cannot duplicate a billable image task.
  return [401, 403, 404, 405, 415, 422].includes(Number(record.status || 0));
}

/** ModelClient group identifiers are deliberately kept out of provider model names. */
export function isMediaRouteAlias(value: unknown): boolean {
  const text = String(value || '').trim();
  return /^auto\/.+/i.test(text) || /^group\/(?:image|image-edit|video)(?:#\d+)?$/i.test(text);
}

/**
 * A video task is safe to switch only before the provider accepted it. Once a
 * request id has been observed, a timeout or network error can mean the task
 * is still running and replaying it may create a second billable job.
 */
function isSafeVideoFailoverError(error: unknown, acceptedTask: boolean): boolean {
  if (acceptedTask || !error || typeof error !== 'object') return false;
  const record = error as Record<string, unknown>;
  const status = Number(record.status || 0);
  if ([401, 403, 404, 405, 415, 422].includes(status)) return true;
  const code = String(record.code || '').toLowerCase();
  return code === 'capability_unsupported' || code === 'dialect_unsupported';
}

function imageRetrySettings(config: AppConfig | undefined): { count: number; delayMs: number } {
  const rawCount = Number(config?.llm?.imageRetryCount);
  const rawDelay = Number(config?.llm?.imageRetryDelayMs);
  const count = Number.isFinite(rawCount) ? Math.max(0, Math.min(MAX_IMAGE_RETRIES, Math.trunc(rawCount))) : 0;
  const delayMs = Number.isFinite(rawDelay) ? Math.max(0, Math.min(30_000, Math.trunc(rawDelay))) : 0;
  return { count, delayMs };
}

/**
 * 用 model 层 + 路由实现显式执行层需要的下游能力 RuntimeDeps。
 * - chat 带图且模型有 vision 能力时自动走 vision；否则走 chat,并按 sessionId 带入/回存会话记忆;
 * - 生图/改图结果统一转成字符串数组交回引擎。
 * 注：templateId 的模板渲染属于 image/enhance 层职责,model 层只收已渲染的 prompt。
 */
function isQqImageHost(image: string): boolean {
  try {
    const host = new URL(image).hostname.toLowerCase();
    return host === 'gchat.qpic.cn' || host.endsWith('.qpic.cn') || host === 'multimedia.nt.qq.com.cn' || host.endsWith('.nt.qq.com.cn');
  } catch {
    return false;
  }
}

/** 模型侧最后一道防线：绝不把 Napcat 本地名或 QQ 签名 CDN URL 当成 image_url 发给上游。 */
export function sanitizeModelImageReferences(images: string[]): { images: string[]; dropped: number } {
  const kept = images.filter((image) => {
    const value = String(image || '').trim();
    if (!value) return false;
    if (/^data:image\//i.test(value)) return true;
    if (/^https?:\/\//i.test(value)) return !isQqImageHost(value);
    return false;
  });
  return { images: kept, dropped: Math.max(0, images.length - kept.length) };
}

export function createModelBackedDeps(options: ModelDepsOptions): RuntimeDeps {
  const { client, getConfig, getRouting, sessions, chatSystemPrompt, pipeline, fallback, search, logger } = options;
  const routeApi = client as unknown as {
    routeGroups?: () => unknown;
    routeTargets?: (model: string, operation?: string, preferredNodeIndex?: number) => unknown;
  };
  const routeGroups = typeof routeApi.routeGroups === 'function'
    ? () => routeApi.routeGroups!.call(client)
    : undefined;
  const routeTargets = typeof routeApi.routeTargets === 'function'
    ? (model: string, operation?: string, preferredNodeIndex?: number) => routeApi.routeTargets!.call(client, model, operation, preferredNodeIndex)
    : undefined;
  const cloudBaseImageSessions = new Map<string, CloudBaseSessionEntry>();
  const cloudBaseSessionEpochs = new Map<string, number>();
  const readCloudBaseContext = (sessionId: string | undefined, contextKey: string, ttlMs: number): CloudBaseImageContext | undefined => {
    if (!sessionId) return undefined;
    const now = Date.now();
    if (ttlMs > 0) {
      for (const [key, value] of cloudBaseImageSessions) {
        if (now - value.accessedAt > ttlMs) cloudBaseImageSessions.delete(key);
      }
    }
    const entry = cloudBaseImageSessions.get(sessionId);
    if (!entry) return undefined;
    entry.accessedAt = now;
    cloudBaseImageSessions.delete(sessionId);
    cloudBaseImageSessions.set(sessionId, entry);
    return entry.contexts.get(contextKey);
  };
  const saveCloudBaseContext = (input: {
    sessionId?: string; contextKey: string; sessionEpoch: number; session?: string; assembledHistory?: unknown[]; ttlMs: number; signal?: AbortSignal;
  }): void => {
    if (!input.sessionId || input.signal?.aborted || (!input.session && !Array.isArray(input.assembledHistory))) return;
    if ((cloudBaseSessionEpochs.get(input.sessionId) || 0) !== input.sessionEpoch) return;
    const now = Date.now();
    if (input.ttlMs > 0) {
      for (const [key, value] of cloudBaseImageSessions) {
        if (now - value.accessedAt > input.ttlMs) cloudBaseImageSessions.delete(key);
      }
    }
    let entry = cloudBaseImageSessions.get(input.sessionId);
    if (!entry) { entry = { accessedAt: now, contexts: new Map() }; }
    const previous = entry.contexts.get(input.contextKey);
    const next: CloudBaseImageContext = {
      ...(input.session || previous?.session ? { session: input.session || previous?.session } : {}),
      ...(Array.isArray(input.assembledHistory) ? { assembledHistory: [...input.assembledHistory] }
        : previous?.assembledHistory ? { assembledHistory: previous.assembledHistory } : {}),
    };
    entry.accessedAt = now;
    entry.contexts.delete(input.contextKey);
    entry.contexts.set(input.contextKey, next);
    while (entry.contexts.size > MAX_CLOUDBASE_CONTEXTS_PER_SESSION) {
      const oldest = entry.contexts.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      entry.contexts.delete(oldest);
    }
    cloudBaseImageSessions.delete(input.sessionId);
    cloudBaseImageSessions.set(input.sessionId, entry);
    while (cloudBaseImageSessions.size > MAX_CLOUDBASE_SESSIONS) {
      const oldest = cloudBaseImageSessions.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      cloudBaseImageSessions.delete(oldest);
    }
  };
  return {
    ...(routeGroups ? { routeGroups } : {}),
    ...(routeTargets ? { routeTargets } : {}),
    async chat(req) {
      const routing = getRouting();
      const systemPrompt = typeof chatSystemPrompt === 'function' ? chatSystemPrompt(req.groupId) : chatSystemPrompt;
      const nodeIndex = req.nodeIndex ?? routing.chatNodeIndex;
      const rawImages = (req.images || []).filter(Boolean);
      const sanitizedImages = sanitizeModelImageReferences(rawImages);
      const images = sanitizedImages.images;
      if (sanitizedImages.dropped > 0) logger?.warn('模型输入图片引用不安全或不可用，已丢弃', { dropped: sanitizedImages.dropped, total: rawImages.length });
      const videos = (req.videos || []).filter(Boolean);
      // 群聊上下文：@bot 时拉取的最近群聊记录，作为 system 前置注入，让 bot 知道在聊什么。
      const contextSystem = req.context
        ? { role: 'system', content: `【群内最近对话上下文】\n${req.context}\n（每条格式为 昵称 [QQ号]: 内容；QQ号是 户唯一身份，不同QQ号是不同的人，绝不能把不同QQ的消息当成同一个人。请结合当前提问 户和上下文判断谁在说话；相关则回复，无关则正常回复，不要生硬搬运上下文内容）` }
        : null;
      let searchSystem: { role: 'system'; content: string } | null = null;
      if (search?.shouldSearch(req.text, req.forceSearch)) {
        try {
          const response = await search.search({ query: req.text.slice(0, 128), oriQuestion: req.text.slice(0, 128), count: undefined });
          searchSystem = { role: 'system', content: search.formatContext(response) };
          logger?.info('已注入联网搜索结果', { provider: response.provider, resultCount: response.results.length, cached: response.cached, durationMs: response.durationMs });
        } catch (error) {
          logger?.warn('联网搜索失败，继续无搜索回答', { error: String((error as Error)?.message || error) });
          searchSystem = { role: 'system', content: '【联网搜索失败】本次没有取得可靠的外部资料。不要编造最新信息或来源；如 户询问实时信息，请明确说明搜索失败。' };
        }
      }
      // 推理模型(gpt-5/o1/o3/o4/codex)需要 reasoning_effort 字段, 否则部分上游代理
      // (如 chatgpt2api) 转发到 /backend-anon/conversation 时会被 OpenAI 拒(403)。
      // 对齐历史 monolith 的 shouldSendReasoningEffort + max_tokens=2000 默认值。
      const maxTokens = req.maxTokens ?? 2000;
      const reasoningEffort = req.reasoningEffort as ReasoningEffort | undefined;
      // 当前对话模型普遍不支持视频理解：把视频 URL 以文字提示注入，避免当图片喂 vision 崩掉。
      const videoNote = videos.length
        ? `\n\n【 户附带了 ${videos.length} 个视频附件，当前模型无法直接解析视频内容；仅保留引 ：${videos.slice(0, 3).map((v, i) => `[${i + 1}] ${String(v).slice(0, 120)}`).join(' ')}】`
        : '';
      // 带图对话走 vision。会话补写文本部分（图片上下文不便持久化，但对话轮次要留，
      // 否则 unifiedContext/多轮记忆缺失带图那轮，后续提问接不上）。
      // shouldAttempt：未知模型的图片也要真的带上（丢掉图片再问等于答非所问）。
      // 注入的 partial client（测试桩/外部实现）可能只实现 can，退回旧语义即可。
      const selectedNode = getConfig ? toModelNodes(getConfig())[nodeIndex] : undefined;
      const capabilityNode = selectedNode
        ? { baseUrl: selectedNode.baseUrl, ...(selectedNode.dialect ? { dialect: selectedNode.dialect } : {}) }
        : undefined;
      const canAttempt = (op: 'vision') => (typeof (client as { shouldAttempt?: unknown }).shouldAttempt === 'function'
        ? client.shouldAttempt(req.model, op, capabilityNode)
        : client.can(req.model, op));
      if (images.length > 0 && canAttempt('vision')) {
        const promptBase = [systemPrompt, contextSystem?.content, searchSystem?.content, req.text].filter(Boolean).join('\n\n');
        const prompt = `${promptBase}${videoNote}`;
        const visionReq: { model: string; prompt: string; imageUrls: string[]; maxTokens: number; reasoningEffort?: ReasoningEffort } = { model: req.model, prompt, imageUrls: images, maxTokens };
        if (reasoningEffort) visionReq.reasoningEffort = reasoningEffort;
        const res = await client.vision(nodeIndex, visionReq);
        if (sessions && req.sessionId) {
          sessions.append(req.sessionId, { role: 'user', content: `[图片×${images.length}] ${req.text}` }, { role: 'assistant', content: res.text });
        }
        return { text: res.text };
      }
      // 模型无 vision 能力：图片不进模型，但**必须告诉模型这件事**。
      // 否则模型会两种翻车：①声称"没收到图片"（用户明明发了）；
      // ②凭文本猜图里有什么。线上真实事故：引用图片让改图，改图走附件通道成功并发出，
      // 但文字回复是"我看不到图片"——就是这里静默丢图造成的。
      let visionUnavailableNote: { role: 'system'; content: string } | null = null;
      if (images.length > 0) {
        logger?.warn('模型无 vision 能力,图片被丢弃', { model: req.model, imageCount: images.length });
        visionUnavailableNote = {
          role: 'system',
          content: '【系统事实】本轮用户带了 ' + images.length + ' 张图片，已作为工具附件可用（改图/参考/反推工具都能拿到它），'
            + '但当前对话模型无法直接查看图像内容。不要声称"用户没有发图片"或"没收到图片"；'
            + '如果用户的请求依赖画面内容，请直接调用 image.interrogate 反推画面，或调用 image.edit 按指令处理，'
            + '并把"我这边看不到画面细节"作为限制说明写进回复。',
        };
      }
      if (videos.length) {
        logger?.info('chat 路径收到视频附件,已降级为文字引 ', { model: req.model, videoCount: videos.length });
      }
      const history = sessions && req.sessionId ? sessions.get(req.sessionId) : [];
      const messages: Array<{ role: string; content: unknown }> = [];
      if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
      // vision 不可用时要显式告知，不能静默丢图（否则模型会说"用户没发图片"）
      if (visionUnavailableNote) messages.push(visionUnavailableNote);
      if (contextSystem) messages.push(contextSystem);
      if (searchSystem) messages.push(searchSystem);
      for (const m of history) messages.push({ role: m.role, content: m.content });
      messages.push({ role: 'user', content: `${req.text}${videoNote}` });
      const chatReq: { model: string; messages: typeof messages; maxTokens: number; reasoningEffort?: ReasoningEffort; timeoutMs?: number } = { model: req.model, messages, maxTokens };
      if (reasoningEffort) chatReq.reasoningEffort = reasoningEffort;
      if (req.timeoutMs) chatReq.timeoutMs = req.timeoutMs;
      const res = await client.chat(nodeIndex, chatReq);
      const answer = res.text;
      if (sessions && req.sessionId) {
        sessions.append(req.sessionId, { role: 'user', content: req.text }, { role: 'assistant', content: answer });
      }
      return { text: answer };
    },
    async generateImages(req) {
      const routing = getRouting();
      const cfg = getConfig?.();
      throwIfAborted(req.signal);
      const retrySettings = imageRetrySettings(cfg);
      const withImageRetries = async <T>(operation: () => Promise<T>): Promise<T> => {
        for (let attempt = 0; ; attempt += 1) {
          throwIfAborted(req.signal);
          try {
            return await runWithAbort(operation, req.signal);
          } catch (error) {
            if (attempt >= retrySettings.count || !isSafeImageRetryError(error, req.signal)) throw error;
            logger?.warn('生图遇到明确可重试的上游错误，将按配置重试', {
              attempt: attempt + 1, maxRetries: retrySettings.count, delayMs: retrySettings.delayMs,
              status: Number((error as { status?: unknown })?.status || 0) || undefined,
              code: String((error as { code?: unknown })?.code || '').slice(0, 80) || undefined,
            });
            await delayWithAbort(retrySettings.delayMs, req.signal);
          }
        }
      };
      const imageNode = cfg?.llm.apiKeys?.[routing.imageNodeIndex];
      const comfyConfig = imageNode?.comfyui;
      logger?.info('生图节点路由', {
        nodeIndex: routing.imageNodeIndex,
        nodeName: imageNode?.name || '',
        kind: imageNode?.kind || '',
        hasComfyui: Boolean(comfyConfig),
        model: req.model,
      });
      // A route alias is resolved by ModelClient. Keep the dedicated ComfyUI
      // profile path for the legacy configured-node case, but do not feed a
      // group/image token to ComfyUI as if it were a profile id.
      if (!isMediaRouteAlias(req.model) && (imageNode?.kind === 'comfyui' || comfyConfig) && comfyConfig) {
        const result = await generateComfyUiImages({ getConfig: getConfig!, client, fallback, logger }, {
          nodeIndex: routing.imageNodeIndex,
          profileId: req.model,
          prompt: req.prompt,
          count: req.count,
          width: req.width,
          height: req.height,
          timeoutMs: cfg?.llm.imageTimeoutMs,
          signal: req.signal,
        });
        return { images: artifactsToStrings(result), partial: result.partial };
      }
      let prompt = req.prompt;
      if (pipeline) {
        try { prompt = await runWithAbort(() => pipeline.prepare({ prompt: req.prompt, templateId: req.templateId, signal: req.signal }), req.signal); }
        catch (error) {
          if (req.signal?.aborted) throw error;
          prompt = req.prompt;
        }
      }
      // P2 接入点：purpose = 'image'（常量显式，不靠位置推断）。
      // 请求级首调走状态机（主失败 → 立即切备重试本次）；安全改写重试属修复类调用 → turn=false（follow 当前档位，不再切不再计数）。
      // ComfyUI 分支（profileId 语义）不经此包装——它的参数转化另有 purpose = 'comfyui'。
      const modelNodes = cfg ? toModelNodes(cfg) : [];
      const cloudBaseContextFor = (nodeIndex: number, model: string) => {
        let effectiveIndex = nodeIndex;
        let node = modelNodes[effectiveIndex];
        if (!node || node.enabled === false || !String(node.baseUrl || '').trim()) {
          effectiveIndex = modelNodes.findIndex((candidate) => candidate.enabled !== false && String(candidate.baseUrl || '').trim());
          node = modelNodes[effectiveIndex];
        }
        if (!req.sessionId || !node || dialectFor(node, model).id !== 'cloudbase') {
          return { contextKey: '', context: undefined as CloudBaseImageContext | undefined };
        }
        const contextKey = [effectiveIndex, model, node.baseUrl || '', node.credentialFingerprint || ''].join('\u001f');
        const ttlMinutes = Math.max(0, Number(cfg?.llm?.sessionTtlMinutes) || 0);
        const context = readCloudBaseContext(req.sessionId, contextKey, ttlMinutes * 60_000);
        return { contextKey, context };
      };
      const generateAtNode = async (target: { nodeIndex: number; model: string }, content: string): Promise<ImageResult> => {
        throwIfAborted(req.signal);
        const sessionEpoch = req.sessionId ? (cloudBaseSessionEpochs.get(req.sessionId) || 0) : 0;
        const cloudBase = cloudBaseContextFor(target.nodeIndex, target.model);
        const size = req.size ?? (req.width !== undefined && req.height !== undefined ? String(req.width) + 'x' + String(req.height) : undefined);
        const result = await client.generateImages(target.nodeIndex, {
          model: target.model, prompt: content, size, count: req.count, quality: req.quality,
          aspectRatio: req.aspectRatio, resolution: req.resolution, background: req.background,
          outputFormat: req.outputFormat, outputCompression: req.outputCompression,
          moderation: req.moderation, reasoningEffort: req.reasoningEffort,
          seed: req.seed, generateMaxPixels: req.generateMaxPixels, resizeMaxPixels: req.resizeMaxPixels,
          useSearchTool: req.useSearchTool,
          ...(req.timeoutMs || routing.imageTimeoutMs ? { timeoutMs: req.timeoutMs || routing.imageTimeoutMs } : {}),
          ...(req.signal ? { signal: req.signal } : {}),
          ...(cloudBase.context?.session ? { session: cloudBase.context.session } : {}),
          ...(cloudBase.context?.assembledHistory !== undefined ? { assembledHistory: cloudBase.context.assembledHistory } : {}),
        });
        if (cloudBase.contextKey) {
          const ttlMinutes = Math.max(0, Number(cfg?.llm?.sessionTtlMinutes) || 0);
          saveCloudBaseContext({
            sessionId: req.sessionId, contextKey: cloudBase.contextKey, session: result.session,
            assembledHistory: result.assembledHistory, ttlMs: ttlMinutes * 60_000, sessionEpoch, signal: req.signal,
          });
        }
        return result;
      };
      const callGenerate = (content: string, turn: boolean) => fallback && !isMediaRouteAlias(req.model)
        ? withPurposeFallback(fallback, 'image',
            { nodeIndex: routing.imageNodeIndex, model: req.model },
            (target) => generateAtNode(target, content),
            { turn, shouldFailover: (error) => isSafeImageFailoverError(error, req.signal) })
        : generateAtNode({ nodeIndex: routing.imageNodeIndex, model: req.model }, content);
      try {
        const res = await withImageRetries(() => callGenerate(prompt, true));
        if (res.partial) logger?.warn('生图接口返回部分成功结果，保留已生成图片且不重复提交整批', { model: req.model, imageCount: res.images.length });
        return { images: artifactsToStrings(res) };
      } catch (error) {
        if (pipeline && isExplicitImagePromptRejection(error, req.signal)) {
          const safe = await pipeline.safeRewrite(prompt, req.signal);
          if (safe && safe.trim() && safe !== prompt) {
            const res = await withImageRetries(() => callGenerate(safe, false));
            if (res.partial) logger?.warn('安全改写后的生图仅返回部分结果，不再提交整批重试', { model: req.model, imageCount: res.images.length });
            return { images: artifactsToStrings(res) };
          }
        }
        throw error;
      }
    },
    async editImage(req) {
      const routing = getRouting();
      const cfg = getConfig?.();
      const editNode = cfg?.llm.apiKeys?.[routing.editNodeIndex];
      logger?.info('改图节点路由', {
        nodeIndex: routing.editNodeIndex,
        nodeName: editNode?.name || '',
        kind: editNode?.kind || '',
        model: req.model,
      });
      // A capability group is resolved by ModelClient and may deliberately
      // leave the configured ComfyUI node for an LLM image-edit node.
      if (editNode?.kind === 'comfyui' && !isMediaRouteAlias(req.model)) throw new Error('ComfyUI 图生图/改图暂未开放，第一版只支持文生图。');
      // P2 接入点：purpose = 'edit'（常量显式）。
      const size = req.size ?? (req.width !== undefined && req.height !== undefined ? String(req.width) + 'x' + String(req.height) : undefined);
      const editCall = (target: { nodeIndex: number; model: string }) => runWithAbort(() => client.editImage(target.nodeIndex, {
          model: target.model, prompt: req.prompt, images: req.images, size, quality: req.quality,
          aspectRatio: req.aspectRatio, resolution: req.resolution, background: req.background,
          outputFormat: req.outputFormat, outputCompression: req.outputCompression,
          moderation: req.moderation, reasoningEffort: req.reasoningEffort, mask: req.mask,
          seed: req.seed, generateMaxPixels: req.generateMaxPixels, resizeMaxPixels: req.resizeMaxPixels,
          useSearchTool: req.useSearchTool,
          ...(req.timeoutMs || routing.imageTimeoutMs ? { timeoutMs: req.timeoutMs || routing.imageTimeoutMs } : {}),
          ...(req.requestMode || routing.imageEditRequestMode ? { requestMode: req.requestMode || routing.imageEditRequestMode } : {}),
          ...(req.signal ? { signal: req.signal } : {}),
        }), req.signal);
      const res = fallback && !isMediaRouteAlias(req.model)
        ? await withPurposeFallback(fallback, 'edit', { nodeIndex: routing.editNodeIndex, model: req.model }, editCall)
        : await editCall({ nodeIndex: routing.editNodeIndex, model: req.model });
      return { images: artifactsToStrings(res) };
    },
    clearSession(sessionId) {
      const key = String(sessionId);
      cloudBaseSessionEpochs.set(key, (cloudBaseSessionEpochs.get(key) || 0) + 1);
      cloudBaseImageSessions.delete(key);
    },
    async interrogate(req) {
      const routing = getRouting();
      const cfg = getConfig?.();
      const interrogateNode = cfg?.llm.apiKeys?.[routing.interrogateNodeIndex];
      logger?.info('图片反推节点路由', {
        nodeIndex: routing.interrogateNodeIndex,
        nodeName: interrogateNode?.name || '',
        kind: interrogateNode?.kind || '',
        model: req.model,
      });
      // P2 接入点：purpose = 'interrogate'（常量显式）。
      // 用户没给反推要求时回退到 bot 配置的默认反推提示词（llm.interrogatePromptTemplate，
      // 提示词注册表 image.interrogate 条目）；再为空才由 ModelClient 落到内置兜底。
      const interrogateCall = (target: { nodeIndex: number; model: string }) => client.interrogate(target.nodeIndex, {
        model: target.model, imageUrls: req.images, prompt: req.prompt || cfg?.llm.interrogatePromptTemplate || undefined,
        ...(routing.interrogateTimeoutMs ? { timeoutMs: routing.interrogateTimeoutMs } : {}),
      });
      const res = fallback
        ? await withPurposeFallback(fallback, 'interrogate', { nodeIndex: routing.interrogateNodeIndex, model: req.model }, interrogateCall)
        : await interrogateCall({ nodeIndex: routing.interrogateNodeIndex, model: req.model });
      return { text: res.text };
    },
    async generateVideo(req) {
      const routing = getRouting();
      // ModelClient.generateVideo 内部完成异步轮询，此处只等最终 URL。
      // P2 接入点：purpose = 'video'（常量显式）。轮询/外部任务上报全部保留在 invoke 内，包装不吞不改。
      let acceptedTask = false;
      const videoCall = (target: { nodeIndex: number; model: string }) => runWithAbort(() => client.generateVideo(target.nodeIndex, {
          model: target.model,
          prompt: req.prompt,
          imageUrl: req.imageUrl,
          imageRole: req.imageRole,
          promptExpansionMode: req.promptExpansionMode,
          duration: req.duration,
          aspectRatio: req.aspectRatio,
          resolution: req.resolution,
          timeoutMs: req.timeoutMs || routing.videoTimeoutMs,
          pollTimeoutMs: req.pollTimeoutMs || routing.videoPollTimeoutMs,
          pollIntervalMs: req.pollIntervalMs || routing.videoPollIntervalMs,
          ...(req.waitForCompletion !== undefined ? { waitForCompletion: req.waitForCompletion } : {}),
          ...(req.signal ? { signal: req.signal } : {}),
          onExternalTask: (taskId: string) => {
            acceptedTask = true;
            reportExternalTaskFromHandler(taskId);
          },
        }), req.signal);
      const res = fallback && !isMediaRouteAlias(req.model)
        ? await withPurposeFallback(fallback, 'video', { nodeIndex: routing.videoNodeIndex, model: req.model }, videoCall, {
          shouldFailover: (error) => isSafeVideoFailoverError(error, acceptedTask),
        })
        : await videoCall({ nodeIndex: routing.videoNodeIndex, model: req.model });
      const videos = videoArtifactsToStrings(res);
      if (!videos.length) {
        throw new Error('视频生成完成但未返回可播放 URL（可能仍 pending 或上游异常）');
      }
      return { videos };
    },
  };
}
