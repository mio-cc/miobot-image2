import { extractTextUsage } from './usage.js';
import { CapabilityRegistry, createCapabilityRegistry } from './capability/registry.js';
import { diagnoseCapabilityRejection } from './capability/memory.js';
import type { ModelParamContract } from './capability/contract.js';
import { contractFromProfile, describeShapedParams } from './capability/shape-request.js';
import { inferProfileByName } from './capability/profiles.js';
import { shapeEditRequest, shapeGenerationRequest, type ShapeProfileHints } from './capability/shape-request-apply.js';
import { applyFix, applyLearned, diagnose, healingKey, rememberFix, type HealingFix } from './capability/healing.js';
import { imageEditTransportsFor } from './capability/params.js';
import { NodeConcurrencyGate } from './gate.js';
import { buildMultipartImageEdit, resolveImageBytes, type ResolvedImage } from './dialects/multipart.js';
import { anthropicDialect } from './dialects/anthropic.js';
import { customDialect } from './dialects/custom.js';
import { cloudbaseDialect, cloudbaseRelayImageDialect, isCloudBaseImageModel } from './dialects/cloudbase.js';
import { falDialect } from './dialects/fal.js';
import { geminiDialect } from './dialects/gemini.js';
import { huggingFaceDialect } from './dialects/huggingface.js';
import { openAiDialect } from './dialects/openai.js';
import { responsesDialect } from './dialects/responses.js';
import { defaultFetchTransport } from './transport.js';
import { buildOpenAiVideoStatus } from './dialects/shared.js';
import { parseContextForRequest } from './dialects/tool-support.js';
import { classifyProviderResponse } from './provider-errors.js';
import { detectDialect } from './dialect-detection.js';
import { buildModelRouteCatalog, type ModelRouteGroup, type ModelRouteTarget, type ModelRouteCatalog } from './routing.js';
import { canonicalModelId } from './model-identity.js';
import {
  ModelError,
  type ChatRequest,
  type Dialect,
  type HttpResponse,
  type ImageEditRequest,
  type ImageGenerationRequest,
  type ImageResult,
  type ModelNode,
  type ModelOperation,
  type ProviderDialect,
  type RequestPlan,
  type TextResult,
  type Transport,
  type VideoArtifact,
  type VideoGenerationRequest,
  type VideoResult,
  type VisionRequest,
} from './ports.js';

/** 视频异步轮询默认：总等待 10 分钟、间隔 5 秒（对齐 xAI REST 示例 / SDK pollTimeout）。 */
const DEFAULT_VIDEO_POLL_TIMEOUT_MS = 600_000;
const DEFAULT_VIDEO_POLL_INTERVAL_MS = 5_000;
/** 单次请求最多因参数问题自愈几轮，防止上游把参数一个个拒过来时打转。 */
const MAX_PARAM_HEALING_ATTEMPTS = 3;

const DIALECTS: Record<ProviderDialect, Dialect> = {
  openai: openAiDialect,
  responses: responsesDialect,
  anthropic: anthropicDialect,
  gemini: geminiDialect,
  huggingface: huggingFaceDialect,
  custom: customDialect,
  fal: falDialect,
  cloudbase: cloudbaseDialect,
};

type DialectDetectionNode = ModelNode & {
  provider?: string;
  /** 装配层保留默认 `dialect: openai` 的旧语义，同时标出它是否真由用户指定。 */
  __dialectExplicit?: boolean;
  __declaredDialect?: string;
};

export function dialectFor(node: ModelNode, model = ''): Dialect {
  const candidate = node as DialectDetectionNode;
  const declaredDialect = candidate.__dialectExplicit === false
    ? undefined
    : candidate.__declaredDialect || candidate.dialect;
  const invocationUrl = modelInvocationUrl(candidate.modelInvocationUrls, model);
  // modelInvocationUrls is a catalog-provided invocation target (currently
  // used by the Fal adapter), not a generic replacement for a node's API base.
  // Only let a Fal target influence protocol selection; otherwise detection
  // could select a dialect that still sends requests to the unrelated baseUrl.
  const falInvocationUrl = isFalUrl(invocationUrl) ? invocationUrl : undefined;
  const detected = detectDialect({
    dialect: declaredDialect,
    provider: candidate.provider,
    url: falInvocationUrl || candidate.inferenceBaseUrl,
    baseUrl: candidate.baseUrl,
    model,
  });
  if (detected.dialect === 'openai' && isCloudBaseImageModel(model)) {
    return cloudbaseRelayImageDialect;
  }
  // A per-node custom mapping is an explicit indication that the endpoint
  // needs the custom adapter when no stronger provider/URL signal exists.
  if (candidate.custom && !declaredDialect && (detected.source === 'default' || detected.source === 'model')) {
    return customDialect;
  }
  return DIALECTS[detected.dialect as ProviderDialect] || openAiDialect;
}

function modelInvocationUrl(urls: Record<string, string> | undefined, model: string): string | undefined {
  const key = String(model || '').trim();
  if (!urls || !key) return undefined;
  if (urls[key]) return urls[key];
  const normalized = key.toLowerCase();
  return Object.entries(urls).find(([name]) => name.toLowerCase() === normalized)?.[1];
}

function isFalUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === 'fal.ai' || host.endsWith('.fal.ai') || host === 'fal.run' || host.endsWith('.fal.run');
  } catch {
    return false;
  }
}

export interface ModelClientLogger {
  warn?: (message: string, meta?: unknown) => void;
  info?: (message: string, meta?: unknown) => void;
  error?: (message: string, meta?: unknown) => void;
}

export interface ModelClientOptions {
  /**
   * 节点表。传函数则**每次访问都现读**——配置热重载后立刻生效。
   *
   * 传数组等于把装配那一刻的值定死：换 key、改 baseUrl、增删节点后
   * 客户端仍然用旧值发请求，而面板还会显示「配置已热重载生效」。
   * 全新部署最惨——快照下来的是空 baseUrl 和空 key，填完节点保存后依旧必然失败。
   */
  nodes: ModelNode[] | (() => ModelNode[]);
  /** 同理：传函数可让 capabilityOverrides 的改动即时生效。 */
  registry?: CapabilityRegistry | (() => CapabilityRegistry);
  /**
   * 参数契约解析器（2026-11-19）。
   * 传了：按契约 snap 尺寸 / 只发契约允许的参数，并在 snap 时打日志。
   * 不传或返回 undefined：保守模式——只发 prompt（+ n），不再裸发 size/quality。
   */
  contracts?: (model: string, node: ModelNode) => ModelParamContract | undefined;
  transport?: Transport;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  failover?: boolean;
  /** failover 选中其它节点后是否回调（用于上层记录，但不强制持久化）。 */
  onFailover?: (info: { op: ModelOperation; model: string; fromIndex: number; toIndex: number; error: unknown }) => void;
  logger?: ModelClientLogger;
  /**
   * 实时读取某节点的并发上限（0/undefined = 不限制）。
   * 单独给一个函数而不是只读 node.concurrency：节点表是构造时的快照，
   * 用户在后台把并发从 4 改成 1 后必须立刻生效，不能等到进程重启。
   */
  getNodeConcurrency?: (nodeIndex: number) => number | undefined;
}

export interface ModelRouteSelection {
  nodeIndex: number;
  model: string;
  targets: ModelRouteTarget[];
}

export interface InterrogateRequest {
  model: string;
  imageUrls: string[];
  prompt?: string;
  timeoutMs?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

const DEFAULT_INTERROGATE_PROMPT = '请分析这张图片，并反推一段适合图像生成模型复现它的提示词。';

export class ModelClient {
  private readonly nodesSource: () => ModelNode[];
  private readonly registrySource: () => CapabilityRegistry;

  // 用 getter 包一层，下面十几处 this.nodes / this.registry 的写法一个字都不用改。
  private get nodes(): ModelNode[] { return this.nodesSource() || []; }
  private get registry(): CapabilityRegistry { return this.registrySource(); }
  private readonly transport: Transport;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly failover: boolean;
  private readonly onFailover?: ModelClientOptions['onFailover'];
  private readonly logger?: ModelClientLogger;
  private readonly getNodeConcurrency?: ModelClientOptions['getNodeConcurrency'];
  private readonly contractsSource?: (model: string, node: ModelNode) => ModelParamContract | undefined;
  private readonly gate = new NodeConcurrencyGate();

  constructor(options: ModelClientOptions) {
    const nodes = options.nodes;
    this.nodesSource = typeof nodes === 'function' ? nodes : () => nodes || [];
    const registry = options.registry;
    if (typeof registry === 'function') {
      this.registrySource = registry;
    } else {
      const fixed = registry || createCapabilityRegistry();
      this.registrySource = () => fixed;
    }
    this.transport = options.transport || defaultFetchTransport;
    this.timeoutMs = Math.max(1, Math.trunc(options.timeoutMs ?? 60000));
    this.retries = Math.max(0, Math.trunc(options.retries ?? 0));
    this.retryDelayMs = Math.max(0, Math.trunc(options.retryDelayMs ?? 0));
    this.failover = options.failover !== false;
    this.onFailover = options.onFailover;
    this.logger = options.logger;
    this.getNodeConcurrency = options.getNodeConcurrency;
    this.contractsSource = options.contracts;
  }

  capabilitiesOf(model: string): ModelOperation[] {
    return this.registry.operationsOf(model);
  }

  /**
   * Return the derived model groups from the current live node table. The
   * result is rebuilt on demand so node/model edits and learned capabilities
   * take effect without restarting the bot.
   */
  routeGroups(): ModelRouteGroup[] {
    return this.routeCatalog().groups.map((group) => ({ ...group, members: group.members.map((member) => ({ ...member })) }));
  }

  /** Resolve an exact model, auto/<model>, or capability group to concrete
   * node/model targets. This is also the public surface used by model.probe. */
  routeTargets(model: string, operation?: ModelOperation | string, preferredNodeIndex?: number): ModelRouteTarget[] {
    const normalizedOperation = normalizeRouteOperation(operation);
    return this.routeCatalog().resolveTargets(model, {
      ...(normalizedOperation ? { operation: normalizedOperation } : {}),
      ...(preferredNodeIndex !== undefined ? { preferredNodeIndex } : {}),
    }).map((target) => ({ ...target }));
  }

  private routeCatalog(): ModelRouteCatalog {
    return buildModelRouteCatalog(this.nodes, this.registry, {
      dialectFor: (node, model) => dialectFor(node, model),
    });
  }

  private resolveRoute(nodeIndex: number, model: string, operation: ModelOperation): ModelRouteSelection {
    const requested = String(model || '').trim();
    const targets = requested
      ? this.routeCatalog().resolveTargets(requested, { operation, preferredNodeIndex: nodeIndex })
      : [];
    if (!targets.length) {
      if (isRouteSelector(requested)) {
        throw new ModelError('路由组 "' + requested + '" 不可用，或没有支持 ' + operation + ' 的节点', {
          category: 'validation',
          retryable: false,
          code: 'route_unavailable',
        });
      }
      const resolvedIndex = this.resolveIndex(nodeIndex, requested);
      return { nodeIndex: resolvedIndex, model: requested, targets: [] };
    }
    return { nodeIndex: targets[0].nodeIndex, model: targets[0].model, targets };
  }
  /** 已知支持某操作（严格语义，给 UI / 主脑看事实）。 */
  can(model: string, op: ModelOperation, node?: { baseUrl?: string; dialect?: string }): boolean {
    return this.registry.can(model, op, node);
  }

  /** 是否允许发出该请求：未知模型放行，已知不支持才拒。执行层一律用这个。 */
  shouldAttempt(model: string, op: ModelOperation, node?: { baseUrl?: string; dialect?: string }): boolean {
    return this.registry.shouldAttempt(model, op, node);
  }

  async chat(nodeIndex: number, req: ChatRequest): Promise<TextResult> {
    const route = this.resolveRoute(nodeIndex, req.model, 'chat');
    const routed = route.model === req.model ? req : { ...req, model: route.model };
    return this.run('chat', route.nodeIndex, routed.model, routed.timeoutMs, (d, n, model) => d.buildChat(n, model === routed.model ? routed : { ...routed, model }), ModelClient.withUsage((d, data, n) => {
      const context = parseContextForRequest(routed);
      if (d.id === 'huggingface' && n.requestMode === 'legacy-inference' && routed.toolSpecs?.length) {
        context.toolProtocol = 'json-fallback';
      }
      return d.parseChat(data, context, n);
    }), routed.signal, route.targets);
  }
  /** T3.6：文本类调用统一在解析后补挂 usage（方言未提取时从原始响应兜底抓取）。 */
  private static withUsage(parse: (dialect: Dialect, data: unknown, node: ModelNode) => TextResult): (dialect: Dialect, data: unknown, node: ModelNode) => TextResult {
    return (dialect, data, node) => {
      const result = parse(dialect, data, node);
      return result.usage ? result : { ...result, usage: extractTextUsage(data) };
    };
  }
  async vision(nodeIndex: number, req: VisionRequest): Promise<TextResult> {
    const route = this.resolveRoute(nodeIndex, req.model, 'vision');
    const routed = route.model === req.model ? req : { ...req, model: route.model };
    const resolved = await this.resolveImageUrls(route.nodeIndex, routed.model, routed.imageUrls, routed.timeoutMs ?? this.timeoutMs, routed.signal);
    const r = resolved !== routed.imageUrls ? { ...routed, imageUrls: resolved } : routed;
    return this.run('vision', route.nodeIndex, r.model, r.timeoutMs,
      (d, n, model) => requireBuilder(d, 'buildVision', n, model === r.model ? r : { ...r, model }), ModelClient.withUsage((d, data, n) => d.parseChat(data, undefined, n)), r.signal, route.targets);
  }
  async interrogate(nodeIndex: number, req: InterrogateRequest): Promise<TextResult> {
    const route = this.resolveRoute(nodeIndex, req.model, 'interrogate');
    const routed = route.model === req.model ? req : { ...req, model: route.model };
    const resolved = await this.resolveImageUrls(route.nodeIndex, routed.model, routed.imageUrls, routed.timeoutMs ?? this.timeoutMs, routed.signal);
    const r = resolved !== routed.imageUrls ? { ...routed, imageUrls: resolved } : routed;
    return this.run('interrogate', route.nodeIndex, r.model, r.timeoutMs,
      (d, n, model) => requireBuilder(d, 'buildVision', n, { model, prompt: r.prompt || DEFAULT_INTERROGATE_PROMPT, imageUrls: r.imageUrls, maxTokens: r.maxTokens, timeoutMs: r.timeoutMs }),
      ModelClient.withUsage((d, data, n) => d.parseChat(data, undefined, n)), r.signal, route.targets);
  }
  async generateImages(nodeIndex: number, req: ImageGenerationRequest): Promise<ImageResult> {
    const route = this.resolveRoute(nodeIndex, req.model, 'image.generate');
    // Keep the caller's requested count intact until the actual node is known.
    // A primary and its fallback can speak different protocols and may have
    // different native count limits.
    return this.runImageGeneration(route.nodeIndex, { ...req, model: route.model, count: clampImageCount(req.count) }, route.targets);
  }

  /** Resolve the image dialect for each primary/failover node before choosing
   * its request shape. CloudBase accepts one image per call, while OpenAI-style
   * endpoints accept n; the same model may be served through either protocol. */
  private async runImageGeneration(primary: number, req: ImageGenerationRequest, routeTargets: ModelRouteTarget[] = []): Promise<ImageResult> {
    const primaryNode = this.nodes[primary];
    try {
      if (!this.registry.shouldAttempt(req.model, 'image.generate', primaryNode)) {
        throw new ModelError(`模型 "${req.model}" 不具备能力 image.generate`, { category: 'validation', retryable: false, code: 'capability_unsupported' });
      }
      const result = await this.generateImagesOnNode(primary, req);
      this.registry.learnSupported(primaryNode, req.model, 'image.generate');
      return result;
    } catch (error) {
      const partial = partialImageResult(error);
      const cause = unwrapPartialImageError(error);
      const status = Number((cause as { status?: number })?.status || 0);
      const payload = (cause as { payload?: unknown })?.payload ?? (cause as Error)?.message;
      const rejection = status ? diagnoseCapabilityRejection(status, payload) : undefined;
      if (rejection) this.registry.learnUnsupported(primaryNode, req.model, 'image.generate', rejection.evidence);
      if (req.signal?.aborted) {
        if (partial) return { ...partial, partial: true };
        throw cause;
      }
      if (!this.failover || !isImageFailoverSafe(cause)) {
        if (partial) return { ...partial, partial: true };
        throw cause;
      }

      let accumulated = partial;
      let lastError: unknown = cause;
      const candidates = routeTargets.length
        ? routeTargets.filter((target) => target.nodeIndex !== primary || target.model.toLowerCase() !== req.model.toLowerCase())
        : this.failoverCandidates(primary, req.model).map((index) => ({ nodeIndex: index, model: req.model }));
      for (const target of candidates) {
        const index = target.nodeIndex;
        const remaining = Math.max(0, clampImageCount(req.count) - (accumulated?.images.length || 0));
        if (remaining === 0) break;
        const candidateRequest: ImageGenerationRequest = {
          ...req, model: target.model, count: remaining,
          // CloudBase sessions are scoped to their endpoint. Do not send a primary
          // node's state to an unrelated failover node.
          session: undefined,
          assembledHistory: undefined,
        };
        try {
          const result = await this.generateImagesOnNode(index, candidateRequest);
          this.registry.learnSupported(this.nodes[index], req.model, 'image.generate');
          const combined = withoutImageSession(combineImageResults(accumulated, result));
          this.onFailover?.({ op: 'image.generate', model: req.model, fromIndex: primary, toIndex: index, error: cause });
          this.logger?.warn?.('model failover succeeded', { op: 'image.generate', model: req.model, fromIndex: primary, toIndex: index });
          const { partial: _previousPartial, ...completed } = combined;
          return { ...completed, ...(result.partial || combined.images.length < clampImageCount(req.count) ? { partial: true } : {}) };
        } catch (candidateError) {
          const candidatePartial = partialImageResult(candidateError);
          if (candidatePartial) accumulated = withoutImageSession(combineImageResults(accumulated, candidatePartial));
          const candidateCause = unwrapPartialImageError(candidateError);
          const candidateStatus = Number((candidateCause as { status?: number })?.status || 0);
          const candidatePayload = (candidateCause as { payload?: unknown })?.payload ?? (candidateCause as Error)?.message;
          const candidateRejection = candidateStatus ? diagnoseCapabilityRejection(candidateStatus, candidatePayload) : undefined;
          if (candidateRejection) this.registry.learnUnsupported(this.nodes[index], req.model, 'image.generate', candidateRejection.evidence);
          lastError = candidateCause;
          if (req.signal?.aborted || !isImageFailoverSafe(lastError)) break;
        }
      }
      if (accumulated) {
        this.logger?.warn?.('image generation returned partial results after failover exhaustion', { model: req.model, requested: req.count, received: accumulated.images.length });
        return { ...accumulated, partial: true };
      }
      throw lastError;
    }
  }

  /** Send batches using the selected node's dialect and model contract.
   * Single-image providers are called serially; completed images survive a
   * later batch failure so failover only ever asks for the remainder. */
  private async generateImagesOnNode(index: number, req: ImageGenerationRequest): Promise<ImageResult> {
    const node = this.nodes[index];
    if (!node) throw new ModelError('节点索引 ' + index + ' 不存在', { category: 'validation', retryable: false });
    if (!this.registry.shouldAttempt(req.model, 'image.generate', node)) {
      throw new ModelError('模型 "' + req.model + '" 不具备能力 image.generate', { category: 'validation', retryable: false, code: 'capability_unsupported' });
    }
    const dialect = dialectFor(node, req.model);
    const profile = this.registry.profileOf(req.model);
    const maxPerRequest = dialect.id === 'cloudbase' || dialect.id === 'gemini' || profile.supportsCount === false
      ? 1
      : Math.min(dialect.id === 'fal' ? 4 : 16, Math.max(1, Math.trunc(profile.maxImagesPerRequest ?? 16)));
    const wanted = clampImageCount(req.count);
    const images: ImageResult['images'] = [];
    const raw: unknown[] = [];
    let session = dialect.id === 'cloudbase' ? req.session : undefined;
    let assembledHistory = dialect.id === 'cloudbase' ? req.assembledHistory : undefined;
    let status: number | undefined;

    while (images.length < wanted) {
      if (req.signal?.aborted) {
        const aborted = requestAbortedError();
        if (images.length) throw new PartialImageGenerationError(aborted, { images, raw, ...(session ? { session } : {}), ...(assembledHistory ? { assembledHistory } : {}), partial: true });
        throw aborted;
      }
      const requestedThisCall = Math.min(maxPerRequest, wanted - images.length);
      let result: ImageResult;
      let submittedCount = requestedThisCall;
      try {
        const shaped = this.shapeImageGeneration({
          ...req, count: requestedThisCall,
          ...(dialect.id === 'cloudbase' ? { session, assembledHistory } : {}),
        }, node);
        shaped.count = Math.min(requestedThisCall, clampImageCount(shaped.count, requestedThisCall));
        submittedCount = shaped.count;
        result = await this.execute('image.generate', index, req.model, req.timeoutMs,
          (selectedDialect, selectedNode) => requireBuilder(selectedDialect, 'buildImageGeneration', selectedNode, shaped),
          (selectedDialect, data, selectedNode) => requireImageParser(selectedDialect, data, selectedNode), req.signal);
      } catch (error) {
        if (images.length) {
          throw new PartialImageGenerationError(error, { images, raw, ...(session ? { session } : {}), ...(assembledHistory ? { assembledHistory } : {}), partial: true });
        }
        throw error;
      }
      raw.push(result.raw);
      status = result.status ?? status;
      const available = wanted - images.length;
      const newImages = result.images.slice(0, Math.min(submittedCount, available));
      if (!newImages.length) {
        const empty = new ModelError('Image provider returned no images', { category: 'validation', retryable: false, code: 'empty_image_response' });
        if (images.length) throw new PartialImageGenerationError(empty, { images, raw, ...(session ? { session } : {}), ...(assembledHistory ? { assembledHistory } : {}), partial: true });
        throw empty;
      }
      const offset = images.length;
      images.push(...newImages.map((image, imageIndex) => ({ ...image, index: offset + imageIndex })));
      if (dialect.id === 'cloudbase') {
        session = result.session || session;
        assembledHistory = result.assembledHistory || assembledHistory;
      }
      if (result.partial || newImages.length < submittedCount) {
        return { images, raw: raw.length === 1 ? raw[0] : raw, ...(status !== undefined ? { status } : {}),
          ...(session ? { session } : {}), ...(assembledHistory ? { assembledHistory } : {}), partial: true };
      }
    }

    return { images, raw: raw.length === 1 ? raw[0] : raw, ...(status !== undefined ? { status } : {}),
      ...(session ? { session } : {}), ...(assembledHistory ? { assembledHistory } : {}) };
  }

  /**
   * 改图。请求体形态按模型决定：
   * 官方 /images/edits 只接受 multipart/form-data（JSON 会被直接拒），
   * 而 xAI 官方文档明确说不支持 multipart。顺序排错会让每次改图都先白白失败一轮。
   */
  async editImage(nodeIndex: number, req: ImageEditRequest): Promise<ImageResult> {
    const route = this.resolveRoute(nodeIndex, req.model, 'image.edit');
    if (isExplicitRouteRequest(req.model, route.targets)) {
      return this.editImageAcrossRouteTargets(route.targets, req);
    }
    const routed = route.model === req.model ? req : { ...req, model: route.model };
    const shaped = this.shapeImageEdit(routed, this.nodes[route.nodeIndex]);
    // 解析一次并一路用下去：闸门必须记在**真正会发请求的那个节点**上，
    // 否则传进来的下标指向停用节点时，闸门记到了一个根本不发请求的槽上，
    // 目标节点的并发上限被完全绕过。
    const primary = route.nodeIndex;
    const node = this.nodes[primary];
    const dialect = node ? dialectFor(node, shaped.model) : undefined;
    const resolvedImages = await this.resolveImageUrls(primary, shaped.model, shaped.images, shaped.timeoutMs ?? this.timeoutMs, shaped.signal);
    const resolvedMask = shaped.mask
      ? (await this.resolveImageUrls(primary, shaped.model, [shaped.mask], shaped.timeoutMs ?? this.timeoutMs, shaped.signal))[0]
      : undefined;
    // Keep the caller's original parameters for later candidates. The primary
    // contract may conservatively remove size/quality, but a different
    // protocol (for example CloudBase) may support and require them.
    const candidateBase = resolvedImages !== routed.images || resolvedMask !== routed.mask
      ? { ...routed, images: resolvedImages, ...(routed.mask ? { mask: resolvedMask } : {}) }
      : routed;
    const prepared = resolvedImages !== shaped.images || resolvedMask !== shaped.mask
      ? { ...shaped, images: resolvedImages, ...(shaped.mask ? { mask: resolvedMask } : {}) }
      : shaped;

    // 只有 OpenAI 兼容方言存在 JSON / multipart 之分；其它方言（gemini 原生等）走自己的实现。
    // requestMode 是用户在后台的手动挡：面板上那个下拉框以前对这里完全无效，
    // 中转把形态猜错时用户没有任何办法纠正。
    const mode = prepared.requestMode || 'auto';
    const wantsMultipartFirst = dialect?.id === 'openai'
      && (mode === 'multipart' || (mode === 'auto' && imageEditTransportsFor(prepared.model)[0] === 'multipart'));

    if (wantsMultipartFirst && node) {
      try {
        return await this.editImageMultipart(primary, prepared, node);
      } catch (error) {
        // 用户明确点了 multipart 就别自作主张退回——那会让「我就要 multipart」失去意义，
        // 也会把真正的失败原因掩盖在一次 JSON 重试后面。
        if (mode === 'multipart') throw error;
        // multipart 明确不被接受时退回 JSON；其余错误照常上抛。
        if (!looksLikeShapeRejection(error)) throw error;
        this.logger?.warn?.('image edit multipart rejected, falling back to JSON', {
          model: shaped.model,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return this.run('image.edit', primary, prepared.model, prepared.timeoutMs,
      (d, n, model) => {
        // A route group can cross protocols. Re-shape the request for the
        // selected candidate instead of reusing the first node's contract
        // (for example, an OpenAI-shaped body must become CloudBase-shaped on
        // a successful CloudBase failover).
        const candidate = n === node && model === prepared.model
          ? prepared
          : this.shapeImageEdit({ ...candidateBase, model }, n);
        return requireBuilder(d, 'buildImageEdit', n, candidate);
      }, (d, data, n) => requireImageParser(d, data, n), prepared.signal, route.targets);
  }

  /** Explicit route groups can span image protocols. Choose the transport for
   * each concrete member and only move on after a failover-safe rejection. */
  private async editImageAcrossRouteTargets(
    targets: readonly ModelRouteTarget[],
    req: ImageEditRequest,
  ): Promise<ImageResult> {
    let lastError: unknown;
    const firstNodeIndex = targets[0]?.nodeIndex;

    for (const target of targets) {
      if (req.signal?.aborted) throw requestAbortedError();
      const node = this.nodes[target.nodeIndex];
      if (!node) {
        lastError = new ModelError(`节点索引 ${target.nodeIndex} 不存在`, { category: 'validation', retryable: false });
        continue;
      }

      const model = target.model;
      const timeoutMs = req.timeoutMs ?? this.timeoutMs;
      try {
        const resolvedImages = await this.resolveImageUrls(target.nodeIndex, model, req.images, timeoutMs, req.signal);
        const resolvedMask = req.mask
          ? (await this.resolveImageUrls(target.nodeIndex, model, [req.mask], timeoutMs, req.signal))[0]
          : undefined;
        const candidateBase: ImageEditRequest = {
          ...req,
          model,
          images: resolvedImages,
          ...(req.mask ? { mask: resolvedMask } : {}),
        };
        const candidate = this.shapeImageEdit(candidateBase, node);
        const dialect = dialectFor(node, model);
        const mode = candidate.requestMode || 'auto';
        const wantsMultipart = dialect.id === 'openai'
          && (mode === 'multipart' || (mode === 'auto' && imageEditTransportsFor(model)[0] === 'multipart'));

        const sendJson = () => this.run('image.edit', target.nodeIndex, model, candidate.timeoutMs,
          (selectedDialect, selectedNode, selectedModel) => {
            const selected = selectedNode === node && selectedModel === model
              ? candidate
              : this.shapeImageEdit({ ...candidateBase, model: selectedModel }, selectedNode);
            return requireBuilder(selectedDialect, 'buildImageEdit', selectedNode, selected);
          },
          (selectedDialect, data, selectedNode) => requireImageParser(selectedDialect, data, selectedNode),
          candidate.signal, [target], undefined, 0);

        let result: ImageResult;
        if (wantsMultipart) {
          try {
            result = await this.editImageMultipart(target.nodeIndex, candidate, node);
          } catch (error) {
            // In auto mode, retry with JSON only when the server explicitly
            // rejected the multipart shape. Status/network failures go straight
            // to the next route member to avoid duplicate generation requests.
            if (mode !== 'auto' || !looksLikeShapeRejection(error)) throw error;
            this.logger?.warn?.('image edit multipart rejected, falling back to JSON', {
              model,
              error: error instanceof Error ? error.message : String(error),
            });
            result = await sendJson();
          }
        } else {
          result = await sendJson();
        }

        if (firstNodeIndex !== undefined && target.nodeIndex !== firstNodeIndex) {
          this.onFailover?.({
            op: 'image.edit', model: targets[0].model, fromIndex: firstNodeIndex, toIndex: target.nodeIndex,
            error: lastError,
          });
        }
        return result;
      } catch (error) {
        lastError = error;
        if (req.signal?.aborted) throw requestAbortedError();
        if (!this.failover || isGenerationTimeout('image.edit', error)
          || (!shouldFailover(error) && !looksLikeShapeRejection(error))) throw error;
      }
    }

    if (lastError) throw lastError;
    throw new ModelError('改图路由组没有可用节点', { category: 'validation', retryable: false, code: 'route_unavailable' });
  }

  /** multipart 改图：先把图片解析成字节（异步），再交给纯函数拼装请求。 */
  private async editImageMultipart(nodeIndex: number, req: ImageEditRequest, node: ModelNode): Promise<ImageResult> {
    if (!this.registry.shouldAttempt(req.model, 'image.edit', node)) {
      throw new ModelError(`模型 "${req.model}" 不具备能力 image.edit`, { category: 'validation', retryable: false, code: 'capability_unsupported' });
    }
    const downloadTimeoutMs = Math.max(1, Math.trunc(req.timeoutMs ?? this.timeoutMs));
    const downloadController = new AbortController();
    const abortDownloads = () => downloadController.abort(req.signal?.reason);
    req.signal?.addEventListener('abort', abortDownloads, { once: true });
    if (req.signal?.aborted) abortDownloads();
    let images: ResolvedImage[];
    let mask: ResolvedImage | undefined;
    try {
      images = await Promise.all(req.images.map((ref) => resolveImageBytes(ref, globalThis.fetch, {
        timeoutMs: downloadTimeoutMs,
        signal: downloadController.signal,
      })));
      mask = req.mask ? await resolveImageBytes(req.mask, globalThis.fetch, {
        timeoutMs: downloadTimeoutMs,
        signal: downloadController.signal,
      }) : undefined;
    } catch (error) {
      // 一个参考图失败时，停止同一批次中仍在进行的其它下载，避免悬挂连接继续占用资源。
      downloadController.abort();
      throw error;
    } finally {
      req.signal?.removeEventListener('abort', abortDownloads);
    }
    const plan = buildMultipartImageEdit(node, req, images, mask);

    const response = await this.gated(nodeIndex, () => this.transport({ ...plan, timeoutMs: Math.max(1, Math.trunc(req.timeoutMs ?? this.timeoutMs)), ...(req.signal ? { signal: req.signal } : {}) }), req.signal);
    if (response.status >= 400) throw errorFromResponse(response);
    return requireImageParser(dialectFor(node, req.model), response.data, node);
  }

  /**
   * 视频生成(xAI grok-imagine-video 等)。
   * 1) POST /videos/generations 拿 request_id（或即时 url）
   * 2) 若 pending 且 waitForCompletion !== false：GET /videos/{id} 轮询至 done/failed/expired/超时
   * 对调用方默认表现为「拿到可播放 URL 即完成」；设 waitForCompletion=false 可只拿 requestId。
   */
  async generateVideo(nodeIndex: number, req: VideoGenerationRequest): Promise<VideoResult> {
    const route = this.resolveRoute(nodeIndex, req.model, 'video.generate');
    let selected = { nodeIndex: route.nodeIndex, model: route.model };
    const routed = route.model === req.model ? req : { ...req, model: route.model };
    const initial = await this.run('video.generate', route.nodeIndex, routed.model, routed.timeoutMs,
      (d, n, model) => requireBuilder(d, 'buildVideoGeneration', n, model === routed.model ? routed : { ...routed, model }), (d, data) => requireVideoParser(d, data), routed.signal, route.targets,
      (node, model) => { selected = { nodeIndex: node, model }; });
    const requestId = initial.videos.find((v) => v.requestId)?.requestId || initial.videos[0]?.requestId;
    if (requestId) routed.onExternalTask?.(requestId);
    if (routed.waitForCompletion === false) return initial;
    if (!initial.pending) return initial;
    if (!requestId) {
      throw new ModelError('Video generation pending but missing request_id', { category: 'validation', retryable: false, code: 'video_missing_request_id' });
    }
    return this.pollVideoUntilDone(selected.nodeIndex, { ...routed, model: selected.model }, requestId, initial);
  }

  /**
   * R9：崩溃恢复用的单次视频状态探测，不进入轮询循环。
   * 返回 running/failed/expired 或已完成的可播放产物。
   */
  async probeVideo(nodeIndex: number, requestId: string, timeoutMs = 30_000): Promise<{
    status: 'running' | 'success' | 'failed' | 'expired';
    videos?: VideoArtifact[];
    error?: string;
  }> {
    const primary = this.resolveIndex(nodeIndex);
    const node = this.nodes[primary];
    if (!node) throw new ModelError(`节点索引 ${primary} 不存在`, { category: 'validation', retryable: false });
    const dialect = dialectFor(node, '');
    const plan = typeof dialect.buildVideoStatus === 'function'
      ? dialect.buildVideoStatus(node, requestId)
      : buildOpenAiVideoStatus(node, requestId);
    const response = await this.gated(primary, () => this.transport({ ...plan, timeoutMs: Math.max(1_000, Math.trunc(timeoutMs)) }));
    if (response.status >= 400) throw errorFromResponse(response);
    try {
      const parsed = requireVideoParser(dialect, response.data);
      if (parsed.pending || !parsed.videos.some((video) => String(video.data || '').trim())) return { status: 'running' as const };
      return { status: 'success' as const, videos: parsed.videos };
    } catch (error) {
      if (error instanceof ModelError && error.code === 'video_expired') return { status: 'expired' as const, error: error.message };
      if (error instanceof ModelError && error.code === 'video_failed') return { status: 'failed' as const, error: error.message };
      throw error;
    }
  }

  /**
   * 轮询 GET /videos/{requestId} 直到完成。
   * - done + url → 返回 VideoResult
   * - failed/expired → 抛 ModelError
   * - 超过 pollTimeoutMs → 抛 timeout
   * 有限重试：单次 GET 网络/5xx 可短暂重试，失败态不重试。
   */
  private async pollVideoUntilDone(
    nodeIndex: number,
    req: VideoGenerationRequest,
    requestId: string,
    initial: VideoResult,
  ): Promise<VideoResult> {
    const pollTimeoutMs = Math.max(1_000, Math.trunc(req.pollTimeoutMs ?? DEFAULT_VIDEO_POLL_TIMEOUT_MS));
    const pollIntervalMs = Math.max(200, Math.trunc(req.pollIntervalMs ?? DEFAULT_VIDEO_POLL_INTERVAL_MS));
    const httpTimeoutMs = Math.max(1, Math.trunc(req.timeoutMs ?? this.timeoutMs));
    const deadline = Date.now() + pollTimeoutMs;
    const primary = this.resolveIndex(nodeIndex, req.model);
    const node = this.nodes[primary];
    if (!node) throw new ModelError(`节点索引 ${primary} 不存在`, { category: 'validation', retryable: false });

    let consecutiveTransportErrors = 0;
    const maxTransportErrors = 3;

    while (Date.now() < deadline) {
      await delay(pollIntervalMs);
      if (Date.now() >= deadline) break;

      const dialect = dialectFor(node, req.model);
      const plan = typeof dialect.buildVideoStatus === 'function'
        ? dialect.buildVideoStatus(node, requestId)
        : buildOpenAiVideoStatus(node, requestId);

      try {
        const response = await this.gated(primary, () => this.transport({ ...plan, timeoutMs: httpTimeoutMs }));
        if (response.status >= 400) {
          // 404/429/5xx 短暂可恢复；4xx 其它直接失败。
          const err = errorFromResponse(response);
          if (response.status === 404 || response.status === 429 || response.status >= 500) {
            consecutiveTransportErrors += 1;
            if (consecutiveTransportErrors >= maxTransportErrors) throw err;
            this.logger?.warn?.('video poll transient error', { requestId, status: response.status });
            continue;
          }
          throw err;
        }
        consecutiveTransportErrors = 0;
        const parsed = requireVideoParser(dialect, response.data);
        if (!parsed.pending && parsed.videos.some((v) => String(v.data || '').trim())) {
          // 保留 requestId 便于追踪
          const videos = parsed.videos.map((v, index) => ({
            ...v,
            requestId: v.requestId || requestId,
            index: v.index ?? index,
          }));
          this.logger?.info?.('video poll completed', { requestId, model: req.model });
          return { ...parsed, videos, pending: false };
        }
        // 仍 pending：继续轮询
        this.logger?.info?.('video poll pending', { requestId, jobStatus: parsed.jobStatus });
      } catch (error) {
        // 任务终态 / 不可重试校验错误：立即上抛，勿当瞬时网络错误重试。
        if (error instanceof ModelError) {
          if (error.code === 'video_failed' || error.code === 'video_expired' || error.code === 'video_missing_request_id') {
            throw error;
          }
          if (error.category === 'validation' || error.retryable === false) throw error;
        }
        consecutiveTransportErrors += 1;
        if (consecutiveTransportErrors >= maxTransportErrors) throw error;
        this.logger?.warn?.('video poll error, retrying', {
          requestId,
          attempt: consecutiveTransportErrors,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    throw new ModelError(`Video generation timed out after ${pollTimeoutMs}ms (request_id=${requestId})`, {
      category: 'timeout',
      retryable: true,
      code: 'video_poll_timeout',
    });
  }

  /**
   * 按参数契约规整生图参数（2026-11-19 重写）。
   *
   * 旧实现只看能力档案的 size 白名单：不在白名单就 delete（静默丢画幅），
   * 白名单为空就原样下发（新网关必 400）。现在改成「有契约就 snap、没契约就保守」。
   */
  private shapeImageGeneration(req: ImageGenerationRequest, node?: ModelNode): ImageGenerationRequest {
    // CloudBase has its own size/options contract. The generic unknown-model
    // shaper intentionally drops unverified parameters, including `size`;
    // preserve CloudBase's documented fields and let its dialect whitelist them.
    if (node && dialectFor(node, req.model).id === 'cloudbase') return { ...req };
    const contract = this.resolveContract(req.model, node);
    const profile = this.registry.profileOf(req.model);
    const { request, shaped } = shapeGenerationRequest(req, contract, {
      ...(profile.supportsCount !== undefined ? { supportsCount: profile.supportsCount } : {}),
      ...(profile.maxImagesPerRequest !== undefined ? { maxImagesPerRequest: profile.maxImagesPerRequest } : {}),
    });
    if (shaped.snapped) {
      this.logger?.info?.('image size snapped', {
        op: 'image.generate', model: req.model,
        requested: shaped.requestedSize, sent: shaped.size, reason: shaped.snapReason,
      });
    }
    if (shaped.conservative) {
      this.logger?.warn?.('image request in conservative mode (no param contract)', {
        op: 'image.generate', model: req.model, summary: describeShapedParams(shaped),
      });
    }
    return request;
  }

  /** 改图同理：契约优先，无契约保守（只发 prompt + images）。 */
  private shapeImageEdit(req: ImageEditRequest, node?: ModelNode): ImageEditRequest {
    if (node && dialectFor(node, req.model).id === 'cloudbase') return { ...req };
    const contract = this.resolveContract(req.model, node);
    const profile = this.registry.profileOf(req.model);
    const { request, shaped } = shapeEditRequest(req, contract, {
      ...(profile.supportsMask !== undefined ? { supportsMask: profile.supportsMask } : {}),
    });
    if (shaped.snapped) {
      this.logger?.info?.('image size snapped', {
        op: 'image.edit', model: req.model,
        requested: shaped.requestedSize, sent: shaped.size, reason: shaped.snapReason,
      });
    }
    return request;
  }

  /**
   * 契约里某参数的合法取值（自愈 snap 用）。
   * 返回 undefined 表示契约没这个参数 → 自愈退回 drop。
   */
  private contractCandidates(model: string, node: ModelNode | undefined, param: string): string[] | undefined {
    const contract = this.resolveContract(model, node);
    if (!contract) return undefined;
    const spec = contract.params[param] || contract.params[param.toLowerCase()];
    const values = spec?.enum?.filter((value) => value !== 'auto');
    return values && values.length ? values : undefined;
  }

  /** 取契约；没注入或取不到返回 undefined（调用方走保守模式）。 */
  /**
   * 取参数契约。三级：
   *   1. 真实契约（抓过文档/学过修正）
   *   2. 内置档案合成的弱契约（保住存量行为，例如 gpt-image 的 4 档尺寸）
   *   3. undefined → 调用方走保守模式（只有完全陌生的模型才走到这里）
   */
  private resolveContract(model: string, node: ModelNode | undefined): ModelParamContract | undefined {
    if (this.contractsSource) {
      try {
        const found = this.contractsSource(model, node || ({} as ModelNode));
        if (found) return found;
      } catch { /* 取契约失败按无契约处理 */ }
    }
    try {
      return contractFromProfile(model, this.registry.profileOf(model));
    } catch {
      return undefined;
    }
  }


  private async run<T>(
    op: ModelOperation,
    nodeIndex: number,
    model: string,
    timeoutMs: number | undefined,
    build: (dialect: Dialect, node: ModelNode, model: string) => RequestPlan,
    parse: (dialect: Dialect, data: unknown, node: ModelNode) => T,
    signal?: AbortSignal,
    routeTargets: ModelRouteTarget[] = [],
    onSelected?: (nodeIndex: number, model: string) => void,
    maxRetries = this.retries,
  ): Promise<T> {
    if (signal?.aborted) throw requestAbortedError();
    // 能力校验：只在「我们确实知道这个模型不支持该操作」时本地拦下（快速失败，省一次上游往返）。
    // 不认识的名字不再拦——未知不等于不能。发出去让上游说话，结论由下方 learn 记入能力记忆，
    // 下次才有依据。旧实现把未知当 TEXT_ONLY 直接拒，导致填了新模型却连请求都发不出去。
    const primary = this.resolveIndex(nodeIndex, model);
    const primaryNode = this.nodes[primary];
    if (!this.registry.shouldAttempt(model, op, primaryNode)) {
      throw new ModelError(`模型 "${model}" 不具备能力 ${op}`, { category: 'validation', retryable: false, code: 'capability_unsupported' });
    }
    try {
      const result = await this.execute(op, primary, model, timeoutMs, build, parse, signal, maxRetries);
      onSelected?.(primary, model);
      // 正向证据：真跑通了，记下来（未知模型因此变成「已知支持」）。
      this.registry.learnSupported(primaryNode, model, op);
      return result;
    } catch (error) {
      // 负向证据：上游明确说这个模型/端点是错的 → 记住，别对着它反复重试。
      const status = Number((error as { status?: number })?.status || 0);
      const payload = (error as { payload?: unknown })?.payload ?? (error as Error)?.message;
      const rejection = status ? diagnoseCapabilityRejection(status, payload) : undefined;
      if (rejection) this.registry.learnUnsupported(primaryNode, model, op, rejection.evidence);
      if (signal?.aborted || !this.failover || !shouldFailover(error)) throw error;
      if (isGenerationTimeout(op, error)) throw error;
      const candidates = routeTargets.length
        ? routeTargets
          .filter((target) => target.nodeIndex !== primary || target.model.toLowerCase() !== model.toLowerCase())
        : this.failoverCandidates(primary, model).map((index) => ({ nodeIndex: index, model }));
      let lastError = error;
      for (const target of candidates) {
        const idx = target.nodeIndex;
        try {
          const result = await this.execute(op, idx, target.model, timeoutMs, build, parse, signal, maxRetries);
          this.onFailover?.({ op, model, fromIndex: primary, toIndex: idx, error });
          this.logger?.warn?.('model failover succeeded', { op, model, fromIndex: primary, toIndex: idx });
          onSelected?.(idx, target.model);
          return result;
        } catch (candidateError) {
          lastError = candidateError;
          if (signal?.aborted) break;
        }
      }
      throw lastError;
    }
  }

  private async execute<T>(
    op: ModelOperation,
    nodeIndex: number,
    model: string,
    timeoutMs: number | undefined,
    build: (dialect: Dialect, node: ModelNode, model: string) => RequestPlan,
    parse: (dialect: Dialect, data: unknown, node: ModelNode) => T,
    signal?: AbortSignal,
    maxRetries = this.retries,
  ): Promise<T> {
    if (signal?.aborted) throw requestAbortedError();
    const node = this.nodes[nodeIndex];
    if (!node) throw new ModelError(`节点索引 ${nodeIndex} 不存在`, { category: 'validation', retryable: false });
    const dialect = dialectFor(node, model);
    if (!dialect.supports(op)) {
      throw new ModelError(`方言 ${dialect.id} 不支持操作 ${op}`, { category: 'validation', retryable: false, code: 'dialect_unsupported' });
    }
    const plan = build(dialect, node, model);
    if (op === 'image.generate' || op === 'image.edit') {
      const requestDimensions = imageRequestDimensions(plan.body);
      this.logger?.info?.('model image request route', {
        op, nodeIndex, model, dialect: dialect.id, method: plan.method, route: safeRequestRoute(plan.url),
        ...requestDimensions,
      });
    }
    const resolvedTimeout = Math.max(1, Math.trunc(timeoutMs ?? this.timeoutMs));
    const healKey = healingKey(node, model);

    // 先套用之前学到的结论：这个「节点 + 模型」已知不认识哪些参数、哪些要改名。
    // multipart 的 body 是 FormData，不参与自愈。
    let body = plan.multipart ? plan.body : applyLearned(healKey, plan.body);
    let attempt = 0;
    let healed = 0;

    for (;;) {
      try {
        const response = await this.gated(nodeIndex, () => {
          // A request can be cancelled while waiting for a node's slot.
          if (signal?.aborted) throw requestAbortedError();
          return this.transport({ ...plan, body, timeoutMs: resolvedTimeout, ...(signal ? { signal } : {}) });
        }, signal);
        if (response.status >= 400) {
          // 参数问题：剔除或按上游提示改名后重试，并记住结论，之后不再犯同样的错。
          // 2026-11-19：multipart 也参与自愈了。以前 FormData 一律跳过，
          // gpt-image 的 multipart 端点拒 quality/size 时只能失败。
          // 做法：把 FormData 里的字符串字段拍平成对象交给 diagnose，再按 fix 重建 FormData。
          const flattened = plan.multipart ? formDataToRecord(body) : undefined;
          const fixBody = plan.multipart ? flattened : body;
          const fix = fixBody && typeof fixBody === 'object'
            ? diagnose(response.status, response.data, fixBody, {
                candidatesFor: (param) => this.contractCandidates(model, node, param),
              })
            : undefined;
          if (fix && healed < MAX_PARAM_HEALING_ATTEMPTS) {
            if (signal?.aborted) throw requestAbortedError();
            healed += 1;
            rememberFix(healKey, fix);
            body = plan.multipart
              ? applyFixToFormData(body, fix)
              : applyFix(body, fix);
            this.logger?.warn?.('model param healing', {
              op, model, nodeIndex,
              action: fix.action,
              param: fix.param,
              to: fix.action === 'rename' ? fix.to : undefined,
            });
            continue;
          }
          throw errorFromResponse(response);
        }
        return parse(dialect, response.data, node);
      } catch (error) {
        const safeToRetry = op === 'image.generate' ? isImageRetrySafe(error) : shouldFailover(error);
        if (attempt < maxRetries && safeToRetry) {
          if (signal?.aborted) throw requestAbortedError();
          attempt += 1;
          if (this.retryDelayMs) await delay(this.retryDelayMs, signal);
          if (signal?.aborted) throw requestAbortedError();
          continue;
        }
        throw error;
      }
    }
  }

  /** 所有真正发出去的请求都从这里过一遍节点并发闸门。 */
  private gated<T>(nodeIndex: number, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    // 传解析器而不是当下的数值：请求可能在队列里等很久，期间用户改了上限也要跟着生效。
    return this.gate.run(nodeIndex, () => this.concurrencyOf(nodeIndex), task, signal);
  }

  private concurrencyOf(nodeIndex: number): number {
    const live = this.getNodeConcurrency?.(nodeIndex);
    if (live !== undefined && live !== null) return Number(live) || 0;
    return Number(this.nodes[nodeIndex]?.concurrency) || 0;
  }

  /** 当前各节点的在飞/排队情况，用于排障。 */
  queueSnapshot() {
    return this.gate.snapshot();
  }

  private resolveIndex(index: number, model?: string): number {
    const i = Math.trunc(Number(index) || 0);
    const node = this.nodes[i];
    if (node && node.enabled !== false && String(node.baseUrl || '').trim()) return i;
    const expected = String(model || '').trim().toLowerCase();
    if (expected) {
      const declared = this.nodes.findIndex((candidate) => candidate.enabled !== false
        && String(candidate.baseUrl || '').trim()
        && Array.isArray(candidate.models)
        && candidate.models.some((item) => String(item || '').trim().toLowerCase() === expected));
      if (declared >= 0) return declared;
    }
    const fallback = this.nodes.findIndex((n) => n.enabled !== false && String(n.baseUrl || '').trim());
    return fallback >= 0 ? fallback : i;
  }

  /**
   * Gemini 方言不收 http(s) 图片 URL(只认 fileUri/gs://),需下载转 base64 data URL。
   * 其它方言(OpenAI/Anthropic/custom)直接收 http URL,无需下载。
   * 下载失败时保留原 URL(让上游报错,至少有明确错误信息)。
   */
  private async resolveImageUrls(
    nodeIndex: number,
    model: string,
    imageUrls: string[] | undefined,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<string[]> {
    if (!Array.isArray(imageUrls) || !imageUrls.length) return imageUrls || [];
    const idx = this.resolveIndex(nodeIndex, model);
    const candidateIndexes = [idx, ...this.failoverCandidates(idx, model)];
    const hasGeminiCandidate = candidateIndexes.some((candidateIndex) => {
      const candidate = this.nodes[candidateIndex];
      return Boolean(candidate && dialectFor(candidate, model).id === 'gemini');
    });
    if (!hasGeminiCandidate) return imageUrls;
    if (signal?.aborted) throw requestAbortedError();
    // Gemini: 把 http(s):// URL 下载为 data: base64,非 http 的(data:/base64:/file:)原样保留。
    const needsDownload = imageUrls.some((u) => /^https?:\/\//i.test(String(u || '')));
    if (!needsDownload) return imageUrls;
    const resolved: string[] = [];
    for (const url of imageUrls) {
      const u = String(url || '').trim();
      if (!u) continue;
      if (!/^https?:\/\//i.test(u)) { resolved.push(u); continue; }
      try {
        const image = await resolveImageBytes(u, globalThis.fetch, { timeoutMs, signal });
        resolved.push(`data:${image.mimeType};base64,${Buffer.from(image.bytes).toString('base64')}`);
      } catch (error) {
        if (error instanceof ModelError && error.category === 'timeout') throw error;
        // 下载失败保留原 URL,上游会报错(比静默丢图好)
        resolved.push(u);
      }
    }
    return resolved;
  }

  /** 方言感知 failover：其它启用节点中、声明了同名模型的，按顺序作为候选（各自用自己的方言）。 */
  private failoverCandidates(currentIndex: number, model: string): number[] {
    const expected = String(model || '').trim().toLowerCase();
    if (!expected) return [];
    return this.nodes
      .map((node, index) => ({ node, index }))
      .filter(({ node, index }) => index !== currentIndex
        && node.enabled !== false
        && String(node.baseUrl || '').trim()
        && Array.isArray(node.models)
        && node.models.some((m) => String(m || '').trim().toLowerCase() === expected))
      .map(({ index }) => index);
  }
}

function imageRequestDimensions(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || (typeof FormData !== 'undefined' && body instanceof FormData)) return {};
  const record = body as Record<string, unknown>;
  const fields = ['size', 'width', 'height', 'image_size', 'aspect_ratio', 'resolution', 'generate_max_pixels'];
  return Object.fromEntries(fields.filter((key) => {
    const value = record[key];
    return typeof value === 'string' || typeof value === 'number';
  }).map((key) => [key, record[key]]));
}

function normalizeRouteOperation(value: unknown): ModelOperation | undefined {
  const raw = String(value || '').trim().toLowerCase();
  const aliases: Record<string, ModelOperation> = {
    text: 'chat',
    chat: 'chat',
    vision: 'vision',
    interrogate: 'interrogate',
    image: 'image.generate',
    'image.generate': 'image.generate',
    edit: 'image.edit',
    'image.edit': 'image.edit',
    video: 'video.generate',
    'video.generate': 'video.generate',
  };
  return aliases[raw];
}

export function createModelClient(options: ModelClientOptions): ModelClient {
  return new ModelClient(options);
}

function clampImageCount(count: number | undefined, max?: number): number {
  const limit = Number(max ?? 16);
  const ceiling = Number.isFinite(limit) ? Math.min(16, Math.max(1, Math.trunc(limit))) : 16;
  const value = Number(count ?? 1);
  return Number.isFinite(value) ? Math.min(ceiling, Math.max(1, Math.trunc(value))) : 1;
}

class PartialImageGenerationError extends Error {
  readonly result: ImageResult;
  readonly originalError: unknown;

  constructor(originalError: unknown, result: ImageResult) {
    super(originalError instanceof Error ? originalError.message : String(originalError));
    this.name = 'PartialImageGenerationError';
    this.originalError = originalError;
    this.result = result;
  }
}

function partialImageResult(error: unknown): ImageResult | undefined {
  return error instanceof PartialImageGenerationError ? error.result : undefined;
}

function unwrapPartialImageError(error: unknown): unknown {
  return error instanceof PartialImageGenerationError ? error.originalError : error;
}

/** Combining results from separate endpoints must not leak a provider-scoped
 * CloudBase session/history into the response for images from another node. */
function combineImageResults(previous: ImageResult | undefined, next: ImageResult): ImageResult {
  if (!previous) return next;
  return {
    images: [...previous.images, ...next.images].map((image, index) => ({ ...image, index })),
    raw: [previous.raw, next.raw],
    ...((next.status ?? previous.status) !== undefined ? { status: next.status ?? previous.status } : {}),
    ...(previous.partial || next.partial ? { partial: true } : {}),
  };
}

function withoutImageSession(result: ImageResult): ImageResult {
  const { session: _session, assembledHistory: _history, ...portable } = result;
  return portable;
}

function requestAbortedError(): ModelError {
  return new ModelError('Model request was cancelled', { category: 'cancelled', retryable: false, code: 'request_aborted' });
}

function isImageRetrySafe(error: unknown): boolean {
  return error instanceof ModelError && error.status === 429 && error.retryable;
}

/** Only explicit provider rejections are safe to send to another generator.
 * Timeouts, transport resets and 5xx responses may arrive after generation has
 * started, so replaying those requests can create duplicate paid images. */
function isImageFailoverSafe(error: unknown): boolean {
  if (!(error instanceof ModelError)) return false;
  if (error.code === 'dialect_unsupported' || error.code === 'capability_unsupported') return true;
  return [401, 403, 404, 405, 415, 422, 429].includes(Number(error.status || 0));
}

function applySizeProfile(req: { size?: string }, profile: { supportsSize?: boolean; sizes?: string[] }): void {
  if (profile.supportsSize === false) { delete req.size; return; }
  if (req.size && profile.sizes && profile.sizes.length) {
    const ok = profile.sizes.some((s) => s.toLowerCase() === String(req.size).toLowerCase());
    if (!ok) delete req.size; // 未列入档案的尺寸交给上游默认，避免报错
  }
}

function requireBuilder(
  dialect: Dialect,
  method: 'buildVision' | 'buildImageGeneration' | 'buildImageEdit' | 'buildVideoGeneration',
  node: ModelNode,
  req: any,
): RequestPlan {
  const fn = (dialect as any)[method] as ((n: ModelNode, r: any) => RequestPlan) | undefined;
  if (typeof fn !== 'function') throw new ModelError(`方言 ${dialect.id} 未实现 ${method}`, { category: 'validation', retryable: false, code: 'dialect_unsupported' });
  return fn.call(dialect, node, req);
}

function requireImageParser(dialect: Dialect, data: unknown, node: ModelNode): ImageResult {
  if (typeof dialect.parseImage !== 'function') throw new ModelError(`方言 ${dialect.id} 未实现 parseImage`, { category: 'validation', retryable: false });
  return dialect.parseImage(data, node);
}

function requireVideoParser(dialect: Dialect, data: unknown): VideoResult {
  if (typeof dialect.parseVideo !== 'function') throw new ModelError(`方言 ${dialect.id} 未实现 parseVideo`, { category: 'validation', retryable: false, code: 'dialect_unsupported' });
  return dialect.parseVideo(data);
}

/**
 * 上游是否在抱怨「请求体形态不对」（而不是别的错误）。
 * 只有这种情况才值得换一种形态重试。
 */
function looksLikeShapeRejection(error: unknown): boolean {
  const status = error instanceof ModelError ? Number(error.status || 0) : 0;
  if (![400, 404, 405, 415, 422].includes(status)) return false;
  const text = error instanceof Error ? error.message : String(error);
  return /multipart|form-?data|content[- ]type|unsupported media|invalid.*image|image.*required|unknown parameter|unsupported parameter/i.test(text);
}

/**
 * 出图类操作超时后**不要**换节点重试。
 *
 * 超时基本意味着上游还在算——它并没有拒绝你，只是比客户端的耐心久。
 * 这时候换个节点重试，只会在另一把 key 上再触发一次真实生成：
 * 用户多等一倍时间，最后还是一句超时，而两边的图都已经生成、都已经计费。
 * 网络类错误（连接被拒、DNS 失败）仍然值得换节点，所以只挡 timeout。
 */
function isGenerationTimeout(op: ModelOperation, error: unknown): boolean {
  if (op !== 'image.generate' && op !== 'image.edit' && op !== 'video.generate') return false;
  return error instanceof ModelError && error.category === 'timeout';
}

/** Route selectors are local control-plane values. If one cannot resolve to a
 * concrete target, never let it leak into a provider request as model text. */
function isRouteSelector(value: string): boolean {
  return /^(?:auto(?:\/|$)|group\/)/i.test(String(value || '').trim());
}

/** A declared provider model wins an alias collision; only route selectors
 * that resolve to a different concrete model use the route-member executor. */
function isExplicitRouteRequest(value: string, targets: readonly ModelRouteTarget[]): boolean {
  if (!targets.length || !isRouteSelector(value)) return false;
  const requested = canonicalModelId(value);
  return !targets.some((target) => canonicalModelId(target.model) === requested);
}

function shouldFailover(error: unknown): boolean {
  if (error instanceof ModelError) {
    const s = error.status || 0;
    // Bad credentials / missing models are terminal for the node but still worth
    // trying on another key or endpoint.
    if ([401, 403, 404, 408, 409, 425, 429, 500, 502, 503, 504, 529].includes(s)) return true;
    if (error.category === 'validation') return false;
    if (error.retryable) return true;
    return ['network', 'timeout', 'upstream'].includes(error.category);
  }
  return true; // 未知错误（网络等）默认可转移
}

function errorFromResponse(response: HttpResponse): ModelError {
  const classification = classifyProviderResponse(response.status, response.data);
  return new ModelError(classification.message, {
    category: classification.category,
    retryable: classification.retryable,
    status: response.status,
    code: classification.code || classification.kind,
  });
}

/** Log the resolved request target without credentials or query parameters. */
function safeRequestRoute(value: string): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return String(value || '').split(/[?#]/, 1)[0].slice(0, 500);
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(requestAbortedError());
  const duration = Math.max(0, Math.trunc(ms));
  if (!duration) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(requestAbortedError());
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, duration);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}


/**
 * 生图请求 dry-run（2026-11-19）。
 *
 * 与真实调用**共用** shapeGenerationRequest + 方言 builder，只差最后一步不发网络。
 * 因此面板显示的「将发送」与实际发出的请求必然一致（有测试断言 deepEqual）。
 */
export function explainImageRequest(input: {
  node: ModelNode;
  op: 'image.generate' | 'image.edit';
  request: ImageGenerationRequest | ImageEditRequest;
  contract?: ModelParamContract;
  hints?: ShapeProfileHints;
}): { body: unknown; url: string; summary: string; snapped: boolean; conservative: boolean; dropped: string[] } {
  const dialect = dialectFor(input.node, String((input.request as { model?: string }).model || ''));
  // 与真实调用同一套回退：没给契约时用内置档案合成弱契约，完全陌生才保守。
  const contract = input.contract ?? (() => {
    try {
      const modelName = String((input.request as { model?: string }).model || '');
      const profile = inferProfileByName(modelName);
      return profile ? contractFromProfile(modelName, profile) : undefined;
    } catch {
      return undefined;
    }
  })();
  if (input.op === 'image.generate') {
    const { request, shaped } = shapeGenerationRequest(input.request as ImageGenerationRequest, contract, input.hints || {});
    const plan = requireBuilder(dialect, 'buildImageGeneration', input.node, request);
    return {
      body: plan.body,
      url: plan.url,
      summary: describeShapedParams(shaped),
      snapped: shaped.snapped,
      conservative: shaped.conservative,
      dropped: shaped.dropped,
    };
  }
  const { request, shaped } = shapeEditRequest(input.request as ImageEditRequest, contract, input.hints || {});
  const plan = requireBuilder(dialect, 'buildImageEdit', input.node, request);
  return {
    body: plan.body,
    url: plan.url,
    summary: describeShapedParams(shaped),
    snapped: shaped.snapped,
    conservative: shaped.conservative,
    dropped: shaped.dropped,
  };
}


/**
 * FormData → 普通对象，只保留字符串字段（文件字段不参与参数自愈）。
 * 用途：让 multipart 请求也能走 diagnose()，而不是整条路被跳过。
 */
export function formDataToRecord(body: unknown): Record<string, unknown> | undefined {
  if (typeof FormData === 'undefined' || !(body instanceof FormData)) return undefined;
  const record: Record<string, unknown> = {};
  for (const [key, value] of body.entries()) {
    if (typeof value === 'string') record[key] = value;
  }
  return record;
}

/**
 * 按 fix 重建 FormData：drop/rename/snap 都只作用于字符串字段，文件字段原样保留。
 * 顺序也保留（multipart 的字段顺序对部分上游有意义）。
 */
export function applyFixToFormData(body: unknown, fix: HealingFix): unknown {
  if (typeof FormData === 'undefined' || !(body instanceof FormData)) return body;
  const next = new FormData();
  for (const [key, value] of body.entries()) {
    if (typeof value === 'string' && key === fix.param) {
      if (fix.action === 'rename') next.append(fix.to, value);
      else if (fix.action === 'snap') next.append(key, fix.to);
      // drop：不追加
      continue;
    }
    next.append(key, value as string | Blob);
  }
  return next;
}
