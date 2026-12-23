import type { CapabilityRegistry } from '../../../packages/model/src/index.js';
import type { AppConfig } from '../../../packages/config/src/index.js';
import type { RuntimeDeps } from './deps.js';
import type { RuntimeDecision, RuntimeExplicitEngine, RuntimeExplicitParams, RuntimeInput, RuntimeIntentKind, RuntimeResult } from './runtime-types.js';
import { toModelNodes } from './config-bridge.js';

type MediaOperation = 'image.generate' | 'image.edit' | 'video.generate';

interface RouteGroupInfo {
  id?: unknown;
  operation?: unknown;
}

interface MediaSelection {
  model: string;
  /** True when model is a route alias rather than a concrete provider model. */
  isAlias: boolean;
  explicitModel?: string;
  explicitRouteGroup?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function routeGroupsFrom(value: unknown): RouteGroupInfo[] {
  if (Array.isArray(value)) return value.filter((item): item is RouteGroupInfo => Boolean(item && typeof item === 'object'));
  if (!value || typeof value !== 'object') return [];
  const groups = (value as { groups?: unknown }).groups;
  return Array.isArray(groups)
    ? groups.filter((item): item is RouteGroupInfo => Boolean(item && typeof item === 'object'))
    : [];
}

function targetCountFrom(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (!value || typeof value !== 'object') return 0;
  const targets = (value as { targets?: unknown }).targets;
  return Array.isArray(targets) ? targets.length : 0;
}

function looksLikeRouteAlias(value: string): boolean {
  return /^(?:group|auto)\//i.test(value);
}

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

  private routeGroups(): RouteGroupInfo[] {
    if (typeof this.options.deps.routeGroups !== 'function') return [];
    try {
      return routeGroupsFrom(this.options.deps.routeGroups());
    } catch {
      // Route discovery is an optimization. A broken optional discovery hook
      // must leave the configured model path usable.
      return [];
    }
  }

  private automaticMediaGroup(operation: MediaOperation, groups: RouteGroupInfo[]): string | undefined {
    const match = groups.find((group) => String(group.operation || '').trim().toLowerCase() === operation);
    return nonEmptyString(match?.id);
  }

  private selectMediaModel(
    operation: MediaOperation,
    cfg: AppConfig,
    params: RuntimeExplicitParams,
    fallbackModel: string,
  ): MediaSelection {
    const groups = this.routeGroups();
    const explicitModel = nonEmptyString(params.model);
    const explicitRouteGroup = nonEmptyString(params.routeGroup || params.route_group);
    // routeGroup is the routing selector. It must become the effective model
    // field because ModelClient resolves group IDs through that field.
    const selected = explicitRouteGroup
      || explicitModel
      || this.automaticMediaGroup(operation, groups)
      || nonEmptyString(fallbackModel)
      || '';
    const isAlias = Boolean(explicitRouteGroup)
      || groups.some((group) => nonEmptyString(group.id)?.toLowerCase() === selected.toLowerCase())
      || looksLikeRouteAlias(selected);
    return { model: selected, isAlias, explicitModel, explicitRouteGroup };
  }

  private hasRouteTargets(selection: MediaSelection, operation: MediaOperation, preferredNodeIndex: number): { available: boolean; count: number } {
    if (typeof this.options.deps.routeTargets !== 'function') return { available: false, count: 0 };
    try {
      return {
        available: true,
        count: targetCountFrom(this.options.deps.routeTargets(selection.model, operation, preferredNodeIndex)),
      };
    } catch {
      // A declared alias with no probe result is treated as unavailable. A
      // concrete model can still use the registry's unknown-model policy.
      return { available: true, count: 0 };
    }
  }

  private canUseMediaSelection(
    selection: MediaSelection,
    operation: MediaOperation,
    cfg: AppConfig,
    preferredNodeIndex: number,
  ): boolean {
    const route = this.hasRouteTargets(selection, operation, preferredNodeIndex);
    if (route.count > 0) return true;
    if (selection.isAlias) return !route.available;
    return this.options.registry().shouldAttempt(selection.model, operation, this.capabilityNode(cfg, preferredNodeIndex));
  }

  private async chatFallback(cfg: AppConfig, input: RuntimeInput, prompt: string): Promise<{ text: string }> {
    return this.options.deps.chat({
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
        const selection = this.selectMediaModel('image.generate', cfg, params, cfg.llm.imageModel);
        // Route aliases are validated through actual targets. Passing a group
        // ID to CapabilityRegistry would incorrectly classify it as unknown.
        const canGenerate = this.canUseMediaSelection(selection, 'image.generate', cfg, cfg.llm.imageNodeIndex);
        if (!cfg.llm.imageEnabled || !canGenerate) {
          this.options.log?.warn('image.generate 未执行，回退到 chat', {
            reason: !cfg.llm.imageEnabled ? 'llm.imageEnabled=false' : 'model_capability_unsupported',
            imageEnabled: cfg.llm.imageEnabled === true,
            imageNodeIndex: cfg.llm.imageNodeIndex,
            imageModel: selection.model,
            canGenerate,
          });
          const fallback = await this.chatFallback(cfg, input, prompt);
          return { kind: 'chat', decision, text: fallback.text, handled: true };
        }
        const result = await this.options.deps.generateImages({
          model: selection.model,
          ...(selection.explicitRouteGroup ? { routeGroup: selection.explicitRouteGroup } : {}),
          prompt,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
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
        const selection = this.selectMediaModel('image.edit', cfg, params, cfg.llm.editModel);
        const canEdit = this.canUseMediaSelection(selection, 'image.edit', cfg, cfg.llm.editNodeIndex);
        if (!canEdit) {
          this.options.log?.warn('image.edit 未执行，回退到 chat', {
            reason: 'model_capability_unsupported',
            imageNodeIndex: cfg.llm.editNodeIndex,
            imageModel: selection.model,
          });
          const fallback = await this.chatFallback(cfg, input, prompt);
          return { kind: 'chat', decision, text: fallback.text, handled: true };
        }
        const result = await this.options.deps.editImage({
          model: selection.model,
          ...(selection.explicitRouteGroup ? { routeGroup: selection.explicitRouteGroup } : {}),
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
          requestMode: params.requestMode,
          ...(input.signal ? { signal: input.signal } : {}),
          ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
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
        const configuredVideoModel = nonEmptyString(cfg.llm.videoModel) || cfg.llm.chatModel;
        const videoNodeIndex = nonEmptyString(cfg.llm.videoModel) ? cfg.llm.videoNodeIndex : cfg.llm.chatNodeIndex;
        const selection = this.selectMediaModel('video.generate', cfg, params, configuredVideoModel);
        const canGenerateVideo = this.canUseMediaSelection(selection, 'video.generate', cfg, videoNodeIndex);
        if (!cfg.llm.videoEnabled || !canGenerateVideo) {
          const fallback = await this.chatFallback(cfg, input, prompt);
          return { kind: 'chat', decision, text: fallback.text, handled: true };
        }
        const rawParams = params as Record<string, unknown>;
        // aspectRatio 优先取显式参数；兼容旧调用把 '9:16' 塞在 size 里的写法。
        const explicitAspect = typeof rawParams.aspectRatio === 'string' ? rawParams.aspectRatio : undefined;
        const legacyAspect = params.size && /^\d{1,2}:\d{1,2}$/.test(params.size) ? params.size : undefined;
        const imageRole = typeof rawParams.imageRole === 'string' ? rawParams.imageRole : undefined;
        const result = await this.options.deps.generateVideo({
          model: selection.model,
          ...(selection.explicitRouteGroup ? { routeGroup: selection.explicitRouteGroup } : {}),
          prompt,
          imageUrl: nonEmptyString(rawParams.imageUrl) || input.images?.[0],
          duration: typeof rawParams.duration === 'number' && Number.isFinite(rawParams.duration) ? rawParams.duration : undefined,
          aspectRatio: explicitAspect || legacyAspect,
          resolution: typeof rawParams.resolution === 'string' ? String(rawParams.resolution) : undefined,
          ...(imageRole === 'first-frame' || imageRole === 'last-frame' || imageRole === 'reference' ? { imageRole } : {}),
          ...(typeof rawParams.promptExpansionMode === 'string' ? { promptExpansionMode: rawParams.promptExpansionMode as 'disabled' | 'balanced' | 'quality' } : {}),
          ...(typeof rawParams.timeoutMs === 'number' && Number.isFinite(rawParams.timeoutMs) ? { timeoutMs: rawParams.timeoutMs } : {}),
          ...(typeof rawParams.pollTimeoutMs === 'number' && Number.isFinite(rawParams.pollTimeoutMs) ? { pollTimeoutMs: rawParams.pollTimeoutMs } : {}),
          ...(typeof rawParams.pollIntervalMs === 'number' && Number.isFinite(rawParams.pollIntervalMs) ? { pollIntervalMs: rawParams.pollIntervalMs } : {}),
          ...(typeof rawParams.waitForCompletion === 'boolean' ? { waitForCompletion: rawParams.waitForCompletion } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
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
