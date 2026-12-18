import type { ImageArtifact, ImageResult, ModelClient, ReasoningEffort, VideoArtifact, VideoResult } from '../../../packages/model/src/index.js';
import type { SessionStore } from '../../../packages/core/src/index.js';
import type { BotRouting } from './config-bridge.js';
import type { ImagePromptPipeline } from './image-pipeline.js';
import type { WebSearchService } from '../../../packages/search/src/index.js';
import type { AppConfig } from '../../../packages/config/src/index.js';
import { generateComfyUiImages } from './comfyui.js';
import { withPurposeFallback, type ModelFallbackController } from './model-fallback.js';
import { reportExternalTaskFromHandler } from '../../../packages/orchestration/src/external-task-context.js';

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
  generateImages(req: { model: string; prompt: string; size?: string; width?: number; height?: number; count?: number; quality?: string; templateId?: string }): Promise<{ images: string[] }>;
  editImage(req: { model: string; prompt: string; images: string[]; size?: string; width?: number; height?: number; quality?: string }): Promise<{ images: string[] }>;
  interrogate(req: { model: string; images: string[]; prompt?: string }): Promise<{ text: string }>;
  generateVideo(req: { model: string; prompt: string; imageUrl?: string; imageRole?: 'first-frame' | 'last-frame' | 'reference'; duration?: number; aspectRatio?: string; resolution?: string; promptExpansionMode?: 'disabled' | 'balanced' | 'quality' }): Promise<{ videos: string[] }>;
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
  return {
    async chat(req) {
      const routing = getRouting();
      const systemPrompt = typeof chatSystemPrompt === 'function' ? chatSystemPrompt(req.groupId) : chatSystemPrompt;
      const nodeIndex = req.nodeIndex ?? routing.chatNodeIndex;
      const rawImages = (req.images || []).filter(Boolean);
      const sanitizedImages = sanitizeModelImageReferences(rawImages);
      const images = sanitizedImages.images;
      if (sanitizedImages.dropped > 0) logger?.warn('模型输入图片引 不安全或不可 ，已丢弃', { dropped: sanitizedImages.dropped, total: rawImages.length });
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
      const canAttempt = (op: 'vision') => (typeof (client as { shouldAttempt?: unknown }).shouldAttempt === 'function'
        ? client.shouldAttempt(req.model, op)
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
      const imageNode = cfg?.llm.apiKeys?.[routing.imageNodeIndex];
      const comfyConfig = imageNode?.comfyui;
      logger?.info('生图节点路由', {
        nodeIndex: routing.imageNodeIndex,
        nodeName: imageNode?.name || '',
        kind: imageNode?.kind || '',
        hasComfyui: Boolean(comfyConfig),
        model: req.model,
      });
      if ((imageNode?.kind === 'comfyui' || comfyConfig) && comfyConfig) {
        const result = await generateComfyUiImages({ getConfig: getConfig!, client, fallback, logger }, {
          nodeIndex: routing.imageNodeIndex,
          profileId: req.model,
          prompt: req.prompt,
          count: req.count,
          width: req.width,
          height: req.height,
          timeoutMs: cfg?.llm.imageTimeoutMs,
        });
        return { images: artifactsToStrings(result) };
      }
      let prompt = req.prompt;
      if (pipeline) {
        try { prompt = await pipeline.prepare({ prompt: req.prompt, templateId: req.templateId }); }
        catch { prompt = req.prompt; }
      }
      // P2 接入点：purpose = 'image'（常量显式，不靠位置推断）。
      // 请求级首调走状态机（主失败 → 立即切备重试本次）；安全改写重试属修复类调用 → turn=false（follow 当前档位，不再切不再计数）。
      // ComfyUI 分支（profileId 语义）不经此包装——它的参数转化另有 purpose = 'comfyui'。
      const callGenerate = (content: string, turn: boolean) => fallback
        ? withPurposeFallback(fallback, 'image',
            { nodeIndex: routing.imageNodeIndex, model: req.model },
            (target) => client.generateImages(target.nodeIndex, {
              model: target.model, prompt: content, size: req.size, count: req.count, quality: req.quality,
              ...(routing.imageTimeoutMs ? { timeoutMs: routing.imageTimeoutMs } : {}),
            }),
            { turn })
        : client.generateImages(routing.imageNodeIndex, {
            model: req.model, prompt: content, size: req.size, count: req.count, quality: req.quality,
            ...(routing.imageTimeoutMs ? { timeoutMs: routing.imageTimeoutMs } : {}),
          });
      try {
        const res = await callGenerate(prompt, true);
        return { images: artifactsToStrings(res) };
      } catch (error) {
        if (pipeline) {
          const safe = await pipeline.safeRewrite(prompt);
          if (safe && safe.trim() && safe !== prompt) {
            const res = await callGenerate(safe, false);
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
      if (editNode?.kind === 'comfyui') throw new Error('ComfyUI 图生图/改图暂未开放，第一版只支持文生图。');
      // P2 接入点：purpose = 'edit'（常量显式）。
      const editCall = (target: { nodeIndex: number; model: string }) => client.editImage(target.nodeIndex, {
        model: target.model, prompt: req.prompt, images: req.images, size: req.size, quality: req.quality,
        ...(routing.imageTimeoutMs ? { timeoutMs: routing.imageTimeoutMs } : {}),
        ...(routing.imageEditRequestMode ? { requestMode: routing.imageEditRequestMode } : {}),
      });
      const res = fallback
        ? await withPurposeFallback(fallback, 'edit', { nodeIndex: routing.editNodeIndex, model: req.model }, editCall)
        : await editCall({ nodeIndex: routing.editNodeIndex, model: req.model });
      return { images: artifactsToStrings(res) };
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
      const videoCall = (target: { nodeIndex: number; model: string }) => client.generateVideo(target.nodeIndex, {
        model: target.model,
        prompt: req.prompt,
        imageUrl: req.imageUrl,
        imageRole: req.imageRole,
        promptExpansionMode: req.promptExpansionMode,
        duration: req.duration,
        aspectRatio: req.aspectRatio,
        resolution: req.resolution,
        timeoutMs: routing.videoTimeoutMs,
        pollTimeoutMs: routing.videoPollTimeoutMs,
        pollIntervalMs: routing.videoPollIntervalMs,
        onExternalTask: (taskId: string) => reportExternalTaskFromHandler(taskId),
      });
      const res = fallback
        ? await withPurposeFallback(fallback, 'video', { nodeIndex: routing.videoNodeIndex, model: req.model }, videoCall)
        : await videoCall({ nodeIndex: routing.videoNodeIndex, model: req.model });
      const videos = videoArtifactsToStrings(res);
      if (!videos.length) {
        throw new Error('视频生成完成但未返回可播放 URL（可能仍 pending 或上游异常）');
      }
      return { videos };
    },
  };
}
