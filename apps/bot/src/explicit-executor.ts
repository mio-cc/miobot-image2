import type { CapabilityRegistry } from '../../../packages/model/src/index.js';
import type { AppConfig } from '../../../packages/config/src/index.js';
import type { RuntimeDeps } from './deps.js';
import type { RuntimeDecision, RuntimeExplicitEngine, RuntimeExplicitParams, RuntimeInput, RuntimeIntentKind, RuntimeResult } from './runtime-types.js';
import { toModelNodes } from './config-bridge.js';

export interface ExplicitExecutorOptions {
  deps: RuntimeDeps;
  getConfig: () => AppConfig;
  registry: () => CapabilityRegistry;
  beforeDispatch?: (decision: RuntimeDecision, input: RuntimeInput) => Promise<(() => void) | void>;
  log?: { info(message: string, data?: Record<string, unknown>): void; warn(message: string, data?: Record<string, unknown>): void; error(message: string, data?: Record<string, unknown>): void };
}

/**
 * 显式执行器只做确定性的模型操作，不做自动意图规划。
 * 自然语言路由由 AgentRuntime 负责；本执行器服务于精确命令、文件读取/生成和审批恢复。
 */
export class ExplicitExecutor implements RuntimeExplicitEngine {
  constructor(private readonly options: ExplicitExecutorOptions) {}

  private capabilityNode(cfg: AppConfig, nodeIndex: number): { baseUrl?: string; dialect?: string } | undefined {
    const node = toModelNodes(cfg)[nodeIndex];
    if (!node) return undefined;
    return { baseUrl: node.baseUrl, ...(node.dialect ? { dialect: node.dialect } : {}) };
  }

  private decision(kind: RuntimeIntentKind, prompt: string, reason: string): RuntimeDecision {
    return { kind, source: 'explicit', confidence: 1, reason, params: { prompt, tokens: [] } };
  }

  async handleExplicit(kind: RuntimeIntentKind, input: RuntimeInput, params: RuntimeExplicitParams): Promise<RuntimeResult> {
    const cfg = this.options.getConfig();
    const prompt = String(params.prompt || input.text || '');
    const decision = this.decision(kind, prompt, 'explicit_command');
    const before = await this.options.beforeDispatch?.(decision, input);
    try {
      if (kind === 'chat') {
        const enrichedText = [
          prompt,
          input.referenceText ? '【引用消息】\n' + input.referenceText : '',
          input.forwardText ? '【合并转发内容】\n' + input.forwardText : '',
        ].filter(Boolean).join('\n\n');
        const result = await this.options.deps.chat({
          model: cfg.llm.chatModel,
          text: enrichedText,
          images: input.images,
          videos: input.videos,
          sessionId: input.sessionId,
          groupId: input.groupId ?? input.featureContext?.groupId,
          nodeIndex: cfg.llm.chatNodeIndex,
          context: input.context,
          reasoningEffort: cfg.llm.reasoningEffort,
          forceSearch: input.forceSearch,
          timeoutMs: 120_000,
        });
        return { kind: 'chat', decision, text: result.text, handled: true };
      }

      if (kind === 'image.generate') {
        // shouldAttempt：未知模型也走真实请求（拿上游的真实错误），已知不支持才降级。
        const imageNode = this.capabilityNode(cfg, cfg.llm.imageNodeIndex);
        const canGenerate = this.options.registry().shouldAttempt(cfg.llm.imageModel, 'image.generate', imageNode);
        if (!cfg.llm.imageEnabled || !canGenerate) {
          this.options.log?.warn('image.generate 未执行，回退到 chat', {
            reason: !cfg.llm.imageEnabled ? 'llm.imageEnabled=false' : 'model_capability_unsupported',
            imageEnabled: cfg.llm.imageEnabled === true,
            imageNodeIndex: cfg.llm.imageNodeIndex,
            imageModel: cfg.llm.imageModel,
            canGenerate,
          });
          const fallback = await this.options.deps.chat({
            model: cfg.llm.chatModel,
            text: prompt,
            images: input.images,
            videos: input.videos,
            sessionId: input.sessionId,
            groupId: input.groupId ?? input.featureContext?.groupId,
            nodeIndex: cfg.llm.chatNodeIndex,
            context: input.context,
            reasoningEffort: cfg.llm.reasoningEffort,
          });
          return { kind: 'chat', decision, text: fallback.text, handled: true };
        }
        const result = await this.options.deps.generateImages({
          model: cfg.llm.imageModel,
          prompt,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          size: params.size,
          width: params.width,
          height: params.height,
          count: params.count,
          quality: params.quality,
          aspectRatio: params.aspectRatio,
          resolution: params.resolution,
          background: params.background,
          outputFormat: params.outputFormat,
          outputCompression: params.outputCompression,
          moderation: params.moderation,
          reasoningEffort: params.reasoningEffort,
          seed: params.seed,
          generateMaxPixels: params.generateMaxPixels,
          resizeMaxPixels: params.resizeMaxPixels,
          useSearchTool: params.useSearchTool,
          templateId: params.templateId,
        });
        return { kind: 'image.generate', decision, images: result.images, partial: result.partial, handled: true };
      }

      if (kind === 'image.edit') {
        const result = await this.options.deps.editImage({
          model: cfg.llm.editModel,
          prompt,
          images: input.images || [],
          width: params.width,
          height: params.height,
          quality: params.quality,
          size: params.size,
          aspectRatio: params.aspectRatio,
          resolution: params.resolution,
          background: params.background,
          outputFormat: params.outputFormat,
          outputCompression: params.outputCompression,
          moderation: params.moderation,
          reasoningEffort: params.reasoningEffort,
          mask: params.mask,
          seed: params.seed,
          generateMaxPixels: params.generateMaxPixels,
          resizeMaxPixels: params.resizeMaxPixels,
          useSearchTool: params.useSearchTool,
        });
        return { kind: 'image.edit', decision, images: result.images, handled: true };
      }

      if (kind === 'image.interrogate') {
        const result = await this.options.deps.interrogate({
          model: cfg.llm.interrogateModel,
          images: input.images || [],
          prompt,
        });
        return { kind: 'image.interrogate', decision, text: result.text, handled: true };
      }

      if (kind === 'video.generate') {
        // P1 问题二：videoModel 空 = 继承主对话模型（can 判定不支持则自动降级为文字回复）——
        // 与其他模型位"空=跟随"语义一致，消费时解析而非 normalize 物化。
        const videoModel = String(cfg.llm.videoModel || '').trim() || cfg.llm.chatModel;
        const videoNodeIndex = String(cfg.llm.videoModel || '').trim() ? cfg.llm.videoNodeIndex : cfg.llm.chatNodeIndex;
        const canGenerateVideo = this.options.registry().shouldAttempt(videoModel, 'video.generate', this.capabilityNode(cfg, videoNodeIndex));
        if (!cfg.llm.videoEnabled || !canGenerateVideo) {
          const fallback = await this.options.deps.chat({
            model: cfg.llm.chatModel,
            text: prompt,
            images: input.images,
            videos: input.videos,
            sessionId: input.sessionId,
            groupId: input.groupId ?? input.featureContext?.groupId,
            nodeIndex: cfg.llm.chatNodeIndex,
            context: input.context,
            reasoningEffort: cfg.llm.reasoningEffort,
          });
          return { kind: 'chat', decision, text: fallback.text, handled: true };
        }
        const rawParams = params as Record<string, unknown>;
        // aspectRatio 优先取显式参数；兼容旧调用把 '9:16' 塞在 size 里的写法。
        const explicitAspect = typeof rawParams.aspectRatio === 'string' ? rawParams.aspectRatio : undefined;
        const legacyAspect = params.size && /^\d{1,2}:\d{1,2}$/.test(params.size) ? params.size : undefined;
        const imageRole = typeof rawParams.imageRole === 'string' ? rawParams.imageRole : undefined;
        const result = await this.options.deps.generateVideo({
          model: videoModel,
          prompt,
          imageUrl: input.images?.[0],
          duration: Number(rawParams.duration) || undefined,
          aspectRatio: explicitAspect || legacyAspect,
          resolution: typeof rawParams.resolution === 'string' ? String(rawParams.resolution) : undefined,
          ...(imageRole === 'first-frame' || imageRole === 'last-frame' || imageRole === 'reference' ? { imageRole } : {}),
          ...(typeof rawParams.promptExpansionMode === 'string' ? { promptExpansionMode: rawParams.promptExpansionMode as 'disabled' | 'balanced' | 'quality' } : {}),
        });
        return { kind: 'video.generate', decision, videos: result.videos, handled: true };
      }

      return { kind: 'ignore', decision, handled: false };
    } finally {
      before?.();
    }
  }

  clearSession(sessionId: string): void {
    this.options.deps.clearSession?.(sessionId);
  }
}
