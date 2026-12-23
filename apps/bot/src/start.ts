import { NapcatAdapter } from '../../../packages/napcat/src/index.js';
import { createCapabilityRegistry, createModelClient, createReloadableRegistry, dialectFor } from '../../../packages/model/src/index.js';
import { FileModelCapabilityStore } from './model-capability-store.js';
import { FileModelContractStore } from './model-contract-store.js';
import { capabilityKey } from '../../../packages/model/src/capability/memory.js';
import { contractFromOpenApi, extractFalSpecFromHtml } from '../../../packages/model/src/capability/contract-extract.js';
import {
  loadJsonlActionCursor,
  readJsonlActionBatch,
  reconcileJsonlActionOffset,
  saveJsonlActionCursor,
} from './jsonl-action-cursor.js';
import { runtimeQueues } from './queue-gate.js';
import { comfyUiQueueSnapshot } from './comfyui-queue.js';
import { sampleRuntimeQueues, writeRuntimeQueuesSnapshot } from './runtime-queues-snapshot.js';
import { ConfigStore } from '../../../packages/storage/src/index.js';
import { createFileMetricsStore, createMetrics } from '../../../packages/core/src/metrics.js';
import { createDefaultConfig, normalizeConfig, type AppConfig } from '../../../packages/config/src/index.js';
import { ConsoleLogSink, JsonFileLogSink, createLogger, type StructuredLogger } from '../../../packages/logger/src/index.js';
import { createBotApp } from './app.js';
import { createAgentHost } from './agent-host.js';
import { createCapabilityToolBinding, inferCapabilityToolExposure, STATEFUL_CAPABILITY_TOOLS } from './capability-tool-adapter.js';
import { createAgentToolPreflight } from './agent-tool-policy.js';
import { FileToolIdempotencyStore, inferExposure, makeToolError, toolFailure, toolPending, toolSuccess, type ToolResult } from '../../../packages/tool-runtime/src/index.js';
import { ToolJobRuntime, type ToolJobRecord } from './tool-job-runtime.js';
import { resolutionTimeoutBonusMs, resolveAsyncJobTimeoutMs } from './async-job-timeout.js';
import { ReplyPreferenceStore } from './reply-preference-store.js';
import { hasPendingAgentClarification } from './pending-clarification.js';
import { InMemoryAgentSessionManager, type AgentJobRecord, type AgentToolPreflightDecision, type AgentToolPreflightInput } from '../../../packages/agent-runtime/src/index.js';
import { createBotMessageRuntime, handleCodeRenderRequest, handleFileGenerateCommand, handleFileReadCommand, handleWebScreenshotRequest, outboundSendBacklogSnapshot, type BotRuntimeOptions, type FileReference, type NapcatMessageEvent } from './runtime.js';
import { toGroupContextConfig, toModelNodes, toCapabilityOverrides } from './config-bridge.js';
import { CONTENT_REJECTION_PLACEHOLDER } from './content-rejection.js';
import { renderTtsPreprocessPrompt, resolveTtsPreprocessTarget, shouldUseTts, synthesizeSpeech, toSpeechText } from './tts.js';
import type { OwnerCommand } from './owner.js';
import { fetchGroupContext, formatHistoryMessageText, type GroupContextOptions, type NapcatHistoryMessage } from './group-context.js';
import { normalizeForwardPayload } from './message-enrichment.js';
import { FeatureGate } from './feature-gate.js';
import { createOutboundImageCompressor, materializeImagesForNapcat, materializeAudioForNapcat } from './image-output.js';
import { downloadSunoClipMp3 } from './suno-downloader.js';
import { ApprovalRuntime } from './approval-runtime.js';
import { buildCommandIntentPlan, createPermissionPolicyFromDefaults, hashApprovalPayload, resolvePermission, formatFlowCatalogMarker, formatFlowHint, type CapabilityDescriptor, type UserRole } from '../../../packages/orchestration/src/index.js';
import { ApprovalActionConsumer } from './approval-actions.js';
import { CapabilityTestActionConsumer } from './capability-test-actions.js';
import { NodeLatencyActionConsumer, NodeLatencyRecorder, probeAllNodes, wrapClientWithLatency } from './node-latency.js';
import { MemoryActionConsumer } from './memory-actions.js';
import { ProblemReporter } from './problem-reporter.js';
import { PendingJobStore, type PendingJobRecord } from './pending-job-store.js';
import { JobRecoveryService } from './job-recovery.js';
import { FileDeleteCapabilityHandler, ManagedArtifactRegistry, type ArtifactScope } from './managed-artifacts.js';
import { AuditService } from './audit-service.js';
import { ChatMemoryService, type MemoryDocument, type MemoryNamespace } from './memory-service.js';
import { QdrantMemoryService } from './qdrant-memory-service.js';
import { MemoryObserver } from './memory-observer.js';
import { createMemorySearchHandler } from './memory-search-handler.js';
import { FishAudioVoiceService } from './voice-service.js';
import { OwnerRecallCapabilityHandler } from './capability-owner.js';
import { createSentMessageTracker } from './sent-messages.js';
import { OrchestrationEnforcer } from './orchestration-enforce.js';
import { OrchestrationTraceWriter } from './orchestration-trace.js';
import { SchedulerService, buildDailyReport, withinQuietWindow } from './scheduler.js';
import { WebFetchCapabilityHandler } from './capability-web-fetch.js';
import { HttpCapabilityRegistry } from './capability-http-generic.js';
import { fileURLToPath } from 'node:url';
import { assertSafePublicUrl } from '../../../packages/browser-render/src/index.js';
import { TriggerIntentChecker } from './trigger-intent.js';
import { ScheduleCapabilityHandler } from './capability-schedule.js';
import { createCapabilityPluginReloader, pluginManifestPath } from './capability-plugins.js';
import { McpServerManager } from './mcp-server-manager.js';
import { McpCredentialStore } from './mcp-credential-store.js';
import { RuntimeAdapterCapabilityHandler, executionFromBotResult } from './capability-runtime-adapters.js';
import { ImageStitchCapabilityHandler } from './capability-image.js';
import { CanvasGalleryCapabilityHandler } from './capability-canvas.js';
import { MODEL_PROBE_CAPABILITY_DESCRIPTOR, registerModelProbeCapability } from './capability-model-probe.js';
// P0 装配修复：owner.model.list 执行体（isOwner 纵深防御）+ capability.catalog 目录过滤纯函数。
import { OwnerModelListCapabilityHandler, ModelBindingSwitchCapabilityHandler, filterCatalogDescriptors, fitCatalogLines, prioritizeMcpCatalogDescriptors } from './capability-basic.js';
import { isOwner } from './owner.js';
// P1 7a/7b：模型绑定同源服务（/切换 命令与 model.binding.switch 工具共用）。
import { createModelBindingService, MODEL_BINDING_PURPOSES } from './model-binding.js';
import { createModelFallbackController, withPurposeFallback } from './model-fallback.js';
import { createContentRejectionRegistry } from './content-rejection.js';
import { createSanitizeCall, SUNO_LYRICS_SYSTEM_HINT } from './content-repair.js';
import { createErrorTriage } from './error-triage.js';
import { SunoSongHistoryStore } from './suno-song-history.js';
import { CanvasStore } from '../../../packages/canvas-service/src/index.js';
import type { CapabilityHandler, CapabilityInvocation, ExecutionResult } from '../../../packages/orchestration/src/index.js';
import { createWebSearchService } from '../../../packages/search/src/index.js';
import { createBrowserRenderer } from '../../../packages/browser-render/src/index.js';
import { renderReport } from './report-render.js';
import { fetchComfyUiObjectInfo, probeComfyUiPrompt } from '../../../packages/comfyui/src/index.js';
import { SunoClient } from '../../../packages/orchestration/src/suno.js';
import { PendingFileIndex, DEFAULT_FILE_PARSE_LIMITS } from '../../../packages/file-ingest/src/index.js';
import { derivePanelToken } from '../../../packages/web-api/src/index.js';
import { promises as fs, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createCanvasGallerySync } from './canvas-gallery.js';
import {
  createImageInputPreparer,
  createNapcatImageReferenceResolver,
  type NapcatGetImageResponse,
} from './image-input.js';

export interface StartBotOptions {
  /** 配置文件(JSON);不给则用默认配置(无可用节点,仅供连通性冒烟)。 */
  configFilePath?: string;
  logger?: StructuredLogger;
  botName?: string;
  /**
   * 运行指标落盘路径。消息流在 bot 进程，而面板在 web 进程，
   * 两边只能靠这个文件交换数据——不给就不统计。
   */
  metricsFilePath?: string;
  /** 运行时数据目录（文件索引/临时文件）。默认取 config.json 所在目录。 */
  dataDir?: string;
}

export interface RunningBot {
  adapter: NapcatAdapter;
  getConfig: () => AppConfig;
  stop: () => void | Promise<void>;
}

/**
 * A terminal tool job is safe to remove from the session checkpoint only after
 * the result has been handed to the outbound delivery path. In particular,
 * succeeded describes the tool, not the delivery of its follow-up reply.
 */
export function hasConfirmedAgentJobDelivery(job: Pick<ToolJobRecord, 'deliveredAt'> | undefined): boolean {
  return Boolean(job?.deliveredAt);
}

/** Keep an unconfirmed terminal job attached to its session for a later restart. */
export function shouldRetainAgentJobForRecovery(job: Pick<ToolJobRecord, 'status' | 'deliveredAt'> | undefined): boolean {
  return Boolean(job && !hasConfirmedAgentJobDelivery(job) && job.status !== 'cancelled');
}

export type AgentJobResumeAttemptOutcome = 'delivered' | 'uncertain' | 'cancelled' | 'retryable' | 'waiting';

export interface AgentJobResumeRetrySnapshot {
  attempts: number;
  inFlight: boolean;
  retryScheduled: boolean;
  exhausted: boolean;
  uncertain: boolean;
}

export interface AgentJobResumeRetryControllerOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  setTimeout?: (callback: () => void, delayMs: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  onExhausted?: (input: { jobId: string; attempts: number }) => void;
}

/**
 * A small in-memory retry gate for post-completion delivery. The gate is keyed
 * by jobId, releases after a definite failure, and stops after a finite number
 * of attempts. `waiting` does not consume an attempt, which lets a later
 * adapter open event resume work after a delayed connection.
 */
export function createAgentJobResumeRetryController(options: AgentJobResumeRetryControllerOptions = {}) {
  type State = AgentJobResumeRetrySnapshot & {
    operation?: () => AgentJobResumeAttemptOutcome | Promise<AgentJobResumeAttemptOutcome>;
    retryTimer?: unknown;
  };
  const maxAttempts = Math.max(1, Math.trunc(Number(options.maxAttempts) || 5));
  const baseDelayMs = Math.max(0, Math.trunc(Number(options.baseDelayMs) || 5000));
  const maxDelayMs = Math.max(baseDelayMs, Math.trunc(Number(options.maxDelayMs) || 60_000));
  const schedule = options.setTimeout || ((callback: () => void, delayMs: number) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    return timer;
  });
  const cancel = options.clearTimeout || ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const states = new Map<string, State>();

  const clearTimer = (state: State): void => {
    if (!state.retryScheduled) return;
    if (state.retryTimer !== undefined) cancel(state.retryTimer);
    state.retryTimer = undefined;
    state.retryScheduled = false;
  };
  const markExhausted = (jobId: string, state: State): void => {
    if (state.exhausted) return;
    state.exhausted = true;
    clearTimer(state);
    try { options.onExhausted?.({ jobId, attempts: state.attempts }); } catch { /* logging must not affect recovery */ }
  };

  const finish = (jobId: string, state: State, outcome: AgentJobResumeAttemptOutcome): void => {
    const current = states.get(jobId);
    if (current !== state) return;
    state.inFlight = false;
    if (outcome === 'delivered' || outcome === 'cancelled') {
      clearTimer(state);
      states.delete(jobId);
      return;
    }
    if (outcome === 'uncertain') {
      // An uncertain transport result may already have reached QQ. Keep a
      // terminal in-memory lock until the durable deliveredAt check clears it.
      state.uncertain = true;
      state.exhausted = true;
      clearTimer(state);
      return;
    }
    if (outcome === 'waiting') {
      // The attempt never reached the model or transport, so it must not use
      // the finite retry budget. The next adapter open will call run again.
      state.attempts = Math.max(0, state.attempts - 1);
      return;
    }
    if (state.attempts >= maxAttempts) {
      markExhausted(jobId, state);
      return;
    }
    const delayMs = getAgentJobResumeRetryDelay(state.attempts, baseDelayMs, maxDelayMs);
    state.retryScheduled = true;
    state.retryTimer = schedule(() => {
      const currentState = states.get(jobId);
      if (currentState !== state || state.uncertain || state.exhausted) return;
      state.retryScheduled = false;
      state.retryTimer = undefined;
      const operation = state.operation;
      if (operation) void run(jobId, operation);
    }, delayMs);
  };

  const run = (jobIdInput: string, operation: () => AgentJobResumeAttemptOutcome | Promise<AgentJobResumeAttemptOutcome>): boolean => {
    const jobId = String(jobIdInput);
    let state = states.get(jobId);
    if (!state) {
      state = { attempts: 0, inFlight: false, retryScheduled: false, exhausted: false, uncertain: false };
      states.set(jobId, state);
    }
    if (state.inFlight || state.retryScheduled || state.exhausted || state.uncertain) return false;
    if (state.attempts >= maxAttempts) {
      markExhausted(jobId, state);
      return false;
    }
    state.operation = operation;
    state.attempts += 1;
    state.inFlight = true;
    void (async () => {
      let outcome: AgentJobResumeAttemptOutcome = 'retryable';
      try { outcome = await operation(); } catch { /* definite model/transport failure */ }
      finish(jobId, state!, outcome);
    })();
    return true;
  };

  return {
    run,
    has: (jobIdInput: string): boolean => states.has(String(jobIdInput)),
    clear: (jobIdInput: string): void => {
      const jobId = String(jobIdInput);
      const state = states.get(jobId);
      if (!state) return;
      clearTimer(state);
      states.delete(jobId);
    },
    clearAll: (): void => {
      for (const state of states.values()) clearTimer(state);
      states.clear();
    },
    snapshot: (jobIdInput: string): AgentJobResumeRetrySnapshot | undefined => {
      const state = states.get(String(jobIdInput));
      if (!state) return undefined;
      return { attempts: state.attempts, inFlight: state.inFlight, retryScheduled: state.retryScheduled, exhausted: state.exhausted, uncertain: state.uncertain };
    },
  };
}

export function getAgentJobResumeRetryDelay(attempt: number, baseDelayMs = 5000, maxDelayMs = 60_000): number {
  const normalizedAttempt = Math.max(1, Math.trunc(Number(attempt) || 1));
  const base = Math.max(0, Math.trunc(Number(baseDelayMs) || 0));
  const cap = Math.max(base, Math.trunc(Number(maxDelayMs) || base));
  return Math.min(cap, base * (2 ** (normalizedAttempt - 1)));
}

/**
 * 启动 bot(v2 新架构):配置 → ModelClient(已加固方言/能力/规整) → AgentRuntime → runtime → 连 Napcat。
 * 与旧 scripts/bot-runtime.mjs 并行,互不影响;验证通过后再让 miobot-service 指向它。
 */
export function startBot(options: StartBotOptions = {}): RunningBot {
  // R18/日志：dataDir 先于 logger 计算——bot 与面板跨进程，日志必须走文件（bot-logs.jsonl）。
  const dataDir = options.dataDir || (options.configFilePath ? path.dirname(options.configFilePath) : path.resolve('.runtime'));
  const logFilePath = process.env.MIOBOT_LOG_FILE || path.join(dataDir, 'bot-logs.jsonl');
  const logger = options.logger || createLogger({
    scope: 'bot-v2',
    level: (process.env.MIOBOT_LOG_LEVEL as any) || 'info',
    sinks: [new ConsoleLogSink(), new JsonFileLogSink(logFilePath, 5 * 1024 * 1024)],
  });
  const store = options.configFilePath
    ? new ConfigStore<AppConfig>(options.configFilePath, {
        defaultValue: createDefaultConfig(),
        normalize: normalizeConfig,
        onCorrupted: (info) => logger.error('config.json 解析失败', { reason: info.reason, backupPath: info.backupPath }),
      })
    : undefined;
  const config: AppConfig = store ? store.load() : createDefaultConfig();

  // 与 admin 同理：带着默认配置起来的 bot 是「白名单全空 = 谁都能用」，
  // 比起不起来危险得多。
  if (store?.isCorrupted()) {
    throw new Error(`config.json 解析失败，bot 拒绝动动：${store.corruptionReason()}。原文件未被覆盖，修好语法后重动。`);
  }
  // 每次用配置都问一次文件；mtime 没变时 loadIfChanged 直接给缓存，代价只有一次 stat。
  // 这样面板保存后，bot 进程下一条消息就用上新配置，不需要重动——
  // 否则 web 和 bot 是两个进程，面板那句「无需重动」对机器人是假的。
  let lastSyncedConfig: AppConfig = config;
  const getConfig = (): AppConfig => {
    const current = store ? store.loadIfChanged() : config;
    if (current !== lastSyncedConfig) {
      // 方案 B（2026-11-06 拍板）：面板/外部保存热重载后，某用途的主绑定或备用绑定**真的变了**才
      // 经 ModelBindingService.reconcileConfigChange → onBindingChanged 清零该用途状态机计数——
      // 与 /切换 命令同一条通知通道，面板切完立即生效（粘滞即刻解除，不等 120s 探测）；其它字段不误清。
      buildBindingService().reconcileConfigChange(lastSyncedConfig, current);
      lastSyncedConfig = current;
    }
    return current;
  };

  // P1 第三批：备用模型状态机（方案 §6）——进程级单例，按用途独立计数/粘滞。
  // 状态在内存（重启归零，不落盘：避免重启后粘在坏模型上）；绑定/override 每次调用实时读配置。
  const modelFallback = createModelFallbackController({ getConfig, logger });
  // 命令/工具/面板三处共用同一份 ModelBindingService 装配：手动切换模型或档位 → 清零状态机计数（同源联动）。
  const buildBindingService = () => createModelBindingService({
    getConfig,
    store,
    logger,
    onBindingChanged: (purpose) => modelFallback.reset(purpose),
    runtimeStateText: (purpose) => modelFallback.describe(purpose),
  });

  // 能力记忆（2026-11-16）：模型「能干什么」不再只由代码里的名字表决定。上游实测成功/拒绝、
  // 大脑判定结论都落在这里，跨重启生效；认不出的模型按「未知」乐观放行，不再本地硬拒。
  const modelCapabilityStore = new FileModelCapabilityStore({
    filePath: path.join(dataDir, 'model-capabilities.json'),
    logger,
  });
  const logImageRoutingSnapshot = (cfg: AppConfig) => {
    const imageNode = cfg.llm.apiKeys?.[cfg.llm.imageNodeIndex];
    const imageOverrideDisabled = cfg.orchestration.capabilityOverrides?.['image.generate']?.enabled === false;
    const imageFeatureDisabled = cfg.bot.features?.['image.generate']?.enabled === false;
    const imageMasterDisabled = cfg.llm.imageEnabled !== true;
    // 能力档案校验（线上时测 2026-11-16）：开关全开、节点有效，但模型名认不出能力档案时
    // ModelClient 会在本地直接拒掉（capability_unsupported），请求根本不会发出；
    // 旧快照只看开关，于是「配置看起来全对但生图就是不出图」。把 can() 结果一并打出来。
    // 能力判定来自 registry（用户覆盖 > 运行时学习 > 名字启发 > 未知）。
    // 「未知」不再算故障：会真的把请求发出去，由上游回答，结论记入能力记忆。
    const registry = createCapabilityRegistry({
      overrides: toCapabilityOverrides(cfg.llm.capabilityOverrides),
      memory: modelCapabilityStore,
    });
    const imageNodeIndex = cfg.llm.imageNodeIndex;
    const editNodeIndex = cfg.llm.editNodeIndex;
    const videoNodeIndex = String(cfg.llm.videoModel || '').trim() ? cfg.llm.videoNodeIndex : cfg.llm.chatNodeIndex;
    const resolveCapability = (model: string, op: 'image.generate' | 'image.edit' | 'video.generate', nodeIndex: number) => {
      const node = toModelNodes(cfg)[nodeIndex];
      const resolved = registry.resolve(model, node);
      const known = resolved.source !== 'unknown';
      return {
        source: resolved.source,
        can: known ? resolved.operations.includes(op) : undefined,
        willAttempt: known ? resolved.operations.includes(op) : true,
        operations: known ? resolved.operations : [],
        ...(resolved.evidence ? { evidence: resolved.evidence } : {}),
      };
    };
    const imageCapability = resolveCapability(cfg.llm.imageModel, 'image.generate', imageNodeIndex);
    const imageModelNode = toModelNodes(cfg)[imageNodeIndex];
    const imageDialect = imageModelNode ? dialectFor(imageModelNode, cfg.llm.imageModel).id : undefined;
    const editCapability = resolveCapability(cfg.llm.editModel, 'image.edit', editNodeIndex);
    const videoModel = String(cfg.llm.videoModel || '').trim() || cfg.llm.chatModel;
    const videoCapability = resolveCapability(videoModel, 'video.generate', videoNodeIndex);
    const warnings = [
      ...(imageMasterDisabled ? ['llm.imageEnabled=false'] : []),
      ...(imageFeatureDisabled ? ['bot.features.image.generate.enabled=false'] : []),
      ...(imageOverrideDisabled ? ['orchestration.capabilityOverrides.image.generate.enabled=false'] : []),
      // 只有「我们确实知道不支持」才是问题；未知只是待验证。
      ...(!imageCapability.willAttempt ? [`imageModel "${cfg.llm.imageModel}" 已知不支持 image.generate（source=${imageCapability.source}）：会快速失败而不发请求`] : []),
      ...(!editCapability.willAttempt ? [`editModel "${cfg.llm.editModel}" 已知不支持 image.edit（source=${editCapability.source}）`] : []),
      ...(!videoCapability.willAttempt ? [`videoModel "${videoModel}" 已知不支持 video.generate（source=${videoCapability.source}）`] : []),
      ...(imageCapability.source === 'unknown' ? [`imageModel "${cfg.llm.imageModel}" 能力未知：将按生图位意图直接尝试，结论自动记入 model-capabilities.json`] : []),
      ...(videoCapability.source === 'unknown' ? [`videoModel "${videoModel}" 能力未知：将直接尝试并记录结论`] : []),
      ...(cfg.codeRender?.enabled !== false && (imageMasterDisabled || imageFeatureDisabled || imageOverrideDisabled)
        ? ['image.generate 当前不可见/可能回退，普通画图请求可能由 code.render 处理']
        : []),
    ];
    logger.info('image routing snapshot', {
      imageGenerate: {
        available: !imageMasterDisabled && !imageFeatureDisabled && !imageOverrideDisabled,
        llmImageEnabled: cfg.llm.imageEnabled === true,
        featureEnabled: !imageFeatureDisabled,
        capabilityOverrideEnabled: !imageOverrideDisabled,
        nodeIndex: cfg.llm.imageNodeIndex,
        nodeKind: imageNode?.kind || '',
        nodeName: imageNode?.name || '',
        model: cfg.llm.imageModel,
        provider: imageNode?.kind === 'comfyui' || imageNode?.comfyui ? 'comfyui' : 'model',
        dialect: imageDialect,
        ...imageCapability,
      },
      imageEdit: { nodeIndex: cfg.llm.editNodeIndex, model: cfg.llm.editModel, ...editCapability },
      video: { nodeIndex: videoNodeIndex, model: videoModel, ...videoCapability },
      imageInterrogate: { nodeIndex: cfg.llm.interrogateNodeIndex, model: cfg.llm.interrogateModel },
      codeRender: { enabled: cfg.codeRender?.enabled !== false, nodeIndex: cfg.codeRender?.nodeIndex, model: cfg.codeRender?.model },
      canvasImage: { nodeIndex: cfg.canvas.imageNodeIndex, model: cfg.canvas.imageModel },
      warnings,
    });
  };
  logImageRoutingSnapshot(getConfig());
  if (Number(getConfig().toolRegistry?.maxToolsPerTurn || 0) < 8) {
    logger.warn('工具露出上限过小：domain 工具可能被裁掉', {
      maxToolsPerTurn: getConfig().toolRegistry?.maxToolsPerTurn,
      recommended: 24,
      examplesAtRisk: ['code.render', 'browser.render', 'canvas.gallery', 'file.generate'],
    });
  }
// (dataDir 已在上方提前计算)
    const sunoSongHistory = new SunoSongHistoryStore({ filePath: path.join(dataDir, "suno-song-history.json"), maxRecords: () => getConfig().orchestration.suno.historyMaxRecords || 100, logger });
  const auditService = new AuditService({
    filePath: process.env.MIOBOT_AUDIT_FILE || path.join(dataDir, 'audit.jsonl'),
    enabled: () => getConfig().orchestration.audit.enabled,
    retentionDays: () => getConfig().orchestration.audit.retentionDays,
    logger,
  });
  const voiceService = new FishAudioVoiceService({
    getConfig,
    preferenceFile: path.join(dataDir, 'voice-preferences.json'),
    logger,
  });
  const tempFileDir = path.join(dataDir, 'tmp-files');
  const fileIndex = new PendingFileIndex({ filePath: path.join(dataDir, 'pending-files.json'), ttlMs: () => Math.max(1, getConfig().bot.files.indexTtlMinutes || 1440) * 60_000, maxPerChat: () => Math.max(10, getConfig().bot.files.maxIndexPerChat || 200) });
  fileIndex.loadSync();
  void fs.mkdir(tempFileDir, { recursive: true }).catch(() => undefined);

  async function downloadIncomingFile(ref: FileReference, maxBytes = DEFAULT_FILE_PARSE_LIMITS.maxBytes): Promise<string> {
    const tempPath = path.join(tempFileDir, `${Date.now()}-${randomUUID()}-${path.basename(ref.name || 'file')}`);
    if (ref.size > maxBytes) throw new Error(`文件 ${ref.name} 大小 ${ref.size} bytes，超过上限 ${maxBytes} bytes`);
    if (ref.fileId || ref.file) {
      if (ref.size > 8 * 1024 * 1024 || String(process.env.MIOBOT_FILE_STREAM || '') === '1') {
        try {
          const streamed = await adapter.downloadFileStream({
            fileId: ref.fileId,
            file: ref.file,
            outputPath: tempPath,
            timeoutMs: 10 * 60 * 1000,
            onProgress: ({ receivedBytes, fileSize }) => logger.info('文件流式下载进度', { name: ref.name, receivedBytes, fileSize }),
          });
          if (streamed.totalBytes > maxBytes) throw new Error(`流式下载文件超过上限 ${maxBytes} bytes`);
          logger.info('文件流式下载完成', { name: ref.name, bytes: streamed.totalBytes });
          return tempPath;
        } catch (error) {
          logger.warn('文件流式下载失败，回退 get_file', { name: ref.name, error: String((error as Error)?.message || error) });
          await fs.unlink(tempPath).catch(() => undefined);
        }
      }
    }
    let response: any = null;
    if (ref.fileId || ref.file) {
      const params: Record<string, unknown> = ref.fileId ? { file_id: ref.fileId } : { file: ref.file };
      response = await adapter.callAction<any>('get_file', params, 120_000);
    }
    const data = response?.data || {};
    let base64 = String(data.base64 || data.data || '').trim();
    if (base64.startsWith('data:')) base64 = base64.slice(base64.indexOf(',') + 1);
    if (base64.startsWith('base64://')) base64 = base64.slice('base64://'.length);
    if (base64) {
      const buffer = Buffer.from(base64, 'base64');
      if (buffer.length > maxBytes) throw new Error(`下载文件超过上限 ${maxBytes} bytes`);
      await fs.writeFile(tempPath, buffer);
      return tempPath;
    }
    const sourceUrl = String(data.url || data.file_url || ref.url || '').trim();
    if (sourceUrl) {
      const res = await fetch(sourceUrl, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`下载文件失败 HTTP ${res.status}`);
      const length = Number(res.headers.get('content-length') || 0);
      if (length > maxBytes) throw new Error(`下载文件超过上限 ${maxBytes} bytes`);
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length > maxBytes) throw new Error(`下载文件超过上限 ${maxBytes} bytes`);
      await fs.writeFile(tempPath, buffer);
      return tempPath;
    }
    const localPath = String(data.file || ref.file || '').trim();
    if (localPath && !/^https?:/i.test(localPath)) {
      try {
        const stat = await fs.stat(localPath);
        if (stat.size > maxBytes) throw new Error(`本地文件超过上限 ${maxBytes} bytes`);
        await fs.copyFile(localPath, tempPath);
        return tempPath;
      } catch (error: any) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
    throw new Error('Napcat get_file 没有返回 base64、URL 或可访问的本地路径；请确认 enableLocalFile2Url 已开动');
  }

  // 指标写文件，web 进程读同一个文件。不配路径就不统计。
  const generatedFileDir = path.join(dataDir, 'generated-files');
  void fs.mkdir(generatedFileDir, { recursive: true }).catch(() => undefined);
  const managedArtifacts = new ManagedArtifactRegistry({
    filePath: process.env.MIOBOT_MANAGED_ARTIFACTS_FILE || path.join(dataDir, 'managed-artifacts.json'),
    roots: [generatedFileDir, tempFileDir],
  });
  const uploadedLocalByUrl = new Map<string, { localPath: string; name: string; mime?: string }>();
  async function cleanupOldFiles(dir: string, maxAgeMs: number): Promise<void> {
    try {
      const entries = await fs.readdir(dir).catch(() => [] as string[]);
      const now = Date.now();
      await Promise.all(entries.map(async (name) => {
        const file = path.join(dir, name);
        try {
          const stat = await fs.stat(file);
          if (stat.isFile() && now - stat.mtimeMs > maxAgeMs) await fs.unlink(file);
        } catch { /* best effort */ }
      }));
    } catch { /* best effort */ }
  }
  void cleanupOldFiles(tempFileDir, 60 * 60 * 1000);
  void cleanupOldFiles(generatedFileDir, 3 * 24 * 60 * 60 * 1000);
  // T2.5：临时/生成文件清理从"仅动动一次"改为每日巡检，防长运行进程磁盘无界增长。
  const fileCleanupTimer = setInterval(() => {
    void cleanupOldFiles(tempFileDir, 60 * 60 * 1000);
    void cleanupOldFiles(generatedFileDir, 3 * 24 * 60 * 60 * 1000);
  }, 24 * 60 * 60 * 1000);
  fileCleanupTimer.unref?.();

  async function uploadGeneratedFile(localPath: string, name: string, mime: string): Promise<string> {
    const buffer = await fs.readFile(localPath);
    if (buffer.length > 20 * 1024 * 1024) throw new Error('生成文件超过 20MiB，无法上传');
    const cfg = getConfig();
    const syncUrl = String(process.env.MIOBOT_CANVAS_SYNC_URL || '').trim();
    let uploadEndpoint: string;
    try {
      uploadEndpoint = syncUrl
        ? new URL('/canvas-api/bot/files', new URL(syncUrl).origin).toString()
        : `http://127.0.0.1:${process.env.MIOBOT_PORT || process.env.MIOBOT_VERIFY_PORT || cfg.panel.port}/canvas-api/bot/files`;
    } catch {
      uploadEndpoint = `http://127.0.0.1:${process.env.MIOBOT_PORT || process.env.MIOBOT_VERIFY_PORT || cfg.panel.port}/canvas-api/bot/files`;
    }
    const token = derivePanelToken(String(cfg.panel.passwordSeed || ''));
    const response = await fetch(uploadEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ name, mime, base64: buffer.toString('base64') }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`文件上传失败 HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    const body = await response.json() as { file?: { url?: string } };
    const assetUrl = String(body.file?.url || '').trim();
    if (!assetUrl) throw new Error('文件上传响应缺少 URL');
    const publicBase = String(process.env.MIOBOT_PUBLIC_BASE_URL || `http://127.0.0.1:${process.env.MIOBOT_PORT || process.env.MIOBOT_VERIFY_PORT || cfg.panel.port}`).replace(/\/+$/, '');
    if (!process.env.MIOBOT_PUBLIC_BASE_URL) logger.warn('MIOBOT_PUBLIC_BASE_URL 未配置，生成文件 URL 只能本机访问；Napcat 容器可能下载失败');
    const finalUrl = assetUrl.startsWith('http://') || assetUrl.startsWith('https://') ? assetUrl : publicBase + assetUrl;
    uploadedLocalByUrl.set(finalUrl, { localPath, name, mime });
    if (uploadedLocalByUrl.size > 500) uploadedLocalByUrl.delete(uploadedLocalByUrl.keys().next().value as string);
    return finalUrl;
  }

  const artifactScope = (invocation: CapabilityInvocation): ArtifactScope => ({
    chatType: invocation.request.chat.type,
    groupId: invocation.request.chat.groupId,
    userId: invocation.request.user.qq,
  });
  const registerResultArtifacts = (invocation: CapabilityInvocation, result: ExecutionResult): ExecutionResult => {
    const scope = artifactScope(invocation);
    const outputs = (result.outputs || []).map((output) => {
      if (!['file', 'image', 'video'].includes(output.kind) || !output.url) return output;
      const uploaded = uploadedLocalByUrl.get(output.url);
      if (!uploaded) return output;
      try {
        const artifact = managedArtifacts.register({
          scope,
          localPath: uploaded.localPath,
          publicUrl: output.url,
          name: String(output.meta?.name || uploaded.name),
          mime: output.mime || uploaded.mime,
          source: invocation.step.capability,
        });
        return { ...output, meta: { ...(output.meta || {}), artifactId: artifact.artifactId } };
      } catch {
        return output;
      }
    });
    return { ...result, outputs };
  };
  const metrics = options.metricsFilePath
    ? createMetrics({ store: createFileMetricsStore(options.metricsFilePath) })
    : undefined;

  // 参数契约存储（2026-11-19）：抓到的文档参数面落在这里，
  // 供 ModelClient 整形（snap 尺寸 / 只发契约允许的参数）与面板读取。
  const modelContractStore = new FileModelContractStore({
    filePath: path.join(dataDir, 'model-contracts.json'),
    logger,
  });
  // 契约动作轮询（2026-11-19）：面板不直接抓取、也不直接改 bot 的状态文件，
  // 只往 model-contract-actions.jsonl 追加一行，这里消费。
  // 与节点延迟采集同构：动作文件 + 游标，重启后不会重放已完成的行。
  const contractActionCursorPath = path.join(dataDir, 'model-contract-actions.cursor.json');
  let contractActionTimer: NodeJS.Timeout | undefined;
  const startContractActionPoller = (): void => {
    const actionFile = process.env.MIOBOT_MODEL_CONTRACT_ACTIONS || path.join(dataDir, 'model-contract-actions.jsonl');
    let offset = 0;
    let running = false;
    void (async () => {
      const saved = await loadJsonlActionCursor(contractActionCursorPath).catch(() => ({ ids: [], offset: 0 }));
      offset = Number(saved?.offset) || 0;
      const reconciled = await reconcileJsonlActionOffset(actionFile, { ids: [], offset }).catch(() => ({ ids: [], offset }));
      offset = Number(reconciled?.offset) || offset;
    })();
    const tick = async (): Promise<void> => {
      if (running) return;
      running = true;
      try {
        const batch = await readJsonlActionBatch<{ action?: string; key?: string; model?: string; nodeIndex?: number }>(actionFile, offset);
        if (batch.actions.length) {
          offset = batch.nextOffset;
          for (const action of batch.actions) {
            const key = String(action?.key || '').trim();
            if (!key) continue;
            if (action.action === 'delete') {
              const removed = modelContractStore.delete(key);
              modelContractStore.flush();
              logger.info('模型参数契约已按面板请求删除', { key, removed });
              continue;
            }
            if (action.action === 'refresh') {
              // 只支持 fal 文档页（当前唯一提供内嵌 OpenAPI 的渠道）；其余来源需要主脑读文档生成。
              const contract = await fetchFalContract(key, String(action.model || ''));
              if (!contract) {
                logger.warn('模型参数契约刷新失败（未取到 schema）', { key, model: action.model });
                continue;
              }
              modelContractStore.set(contract);
              modelContractStore.flush();
              logger.info('模型参数契约已刷新', { key, model: contract.model, params: Object.keys(contract.params).length });
            }
          }
          await saveJsonlActionCursor(contractActionCursorPath, { ids: [], offset });
        }
      } catch (error) {
        logger.warn('契约动作轮询失败', { error: String((error as Error)?.message || error) });
      } finally {
        running = false;
      }
    };
    contractActionTimer = setInterval(() => { void tick(); }, 5000);
    contractActionTimer.unref?.();
  };
  startContractActionPoller();

  const getRegistry = createReloadableRegistry(
    () => toCapabilityOverrides(getConfig().llm.capabilityOverrides),
    { memory: modelCapabilityStore },
  );
  const client = createModelClient({
    nodes: () => toModelNodes(getConfig()),
    registry: getRegistry,
    logger,
    getNodeConcurrency: (i) => getConfig().llm.apiKeys?.[i]?.concurrency,
    // 参数契约按「网关+凭据+模型」隔离：换 key / 换网关自然失效，不会串味。
    contracts: (model, node) => modelContractStore.get(capabilityKey(node, model)),
  });
  // 节点延迟被动采集：包装 chat/vision，每次真实调用按节点记录耗时/成败 → node-latency.json（面板可读）。
  const nodeLatencyRecorder = new NodeLatencyRecorder({ filePath: path.join(dataDir, 'node-latency.json'), logger });
  wrapClientWithLatency(client, nodeLatencyRecorder, (nodeIndex) => getConfig().llm.apiKeys?.[nodeIndex]?.name);
  // 方案 1/D（2026-11-06 拍板）：内容审核被拒登记表（内存 + 落盘，TTL 7 天、上限 500 条）
  // + 审核修复调用器（sanitize 用途，独立节点+模型+自己的备用；sanitizeModel 空 = 不启用修复，仅占位剥离）。
  const contentRejections = createContentRejectionRegistry({ filePath: path.join(dataDir, 'content-rejections.json'), logger });
  const sanitizeCall = createSanitizeCall(client, getConfig, modelFallback, logger);
  // 记忆数据目录：service 与观察队列共用一处（pending.jsonl 与索引同目录）。
  const memoryRootDir = (): string => getConfig().orchestration.memory.dataDir || path.join(dataDir, 'memory');
  const memoryBackend = String(process.env.MIOBOT_MEMORY_BACKEND || 'orama').toLowerCase();
const summarizeForQdrant = async ({ namespace, messages }: { namespace: MemoryNamespace; messages: MemoryDocument[] }) => {
  const cfg = getConfig();
  const transcript = messages.map((item) => (item.role === 'assistant' ? '助手' : '用户') + '(' + item.userId + '): ' + item.text).join('\n');
  const prompt = '你是会话记忆摘要器。请把以下聊天记录压缩成不超过 300 字的事实摘要，保留人物、偏好、未完成事项和重要上下文；不同 QQ 号是不同用户，不能合并；只输出摘要文本。\n范围：' + namespace.kind + '\n聊天记录：\n' + transcript.slice(0, 12000);
  const result = await client.chat(Number(cfg.llm.chatNodeIndex || 0), {
    model: String(cfg.llm.chatModel || ''),
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.1,
    maxTokens: 500,
  });
  return String(result.text || '').trim();
};
const memoryService = memoryBackend === 'qdrant'
  ? new QdrantMemoryService({
      rootDir: memoryRootDir,
      getConfig,
      fallback: modelFallback,
      logger,
      summarize: summarizeForQdrant,
      isRejectedMessageId: (messageId) => contentRejections.isRejected({ messageId }),
    })
  : new ChatMemoryService({
    rootDir: memoryRootDir,
    getConfig,
    // P2(方案 6-P2)：embedding 出口接 purpose = 'memory' 的用途级备用。
    fallback: modelFallback,
    // 方案 2（2026-11-06 拍板）：被拒登记的消息从检索/摘要/巩固的输入侧排除（与 removeByMessageId 清理双保险）。
    isRejectedMessageId: (messageId) => contentRejections.isRejected({ messageId }),
    logger,
    summarize: async ({ namespace, messages }) => {
      const cfg = getConfig();
      const transcript = messages.map((item) => (item.role === 'assistant' ? '助手' : '用户') + '(' + item.userId + '): ' + item.text).join('\n');
      const prompt = '你是会话记忆摘要器。请把以下聊天记录压缩成不超过 300 字的事实摘要，保留人物、偏好、未完成事项和重要上下文；不同 QQ 号是不同用户，不能合并；只输出摘要文本。\n范围：' + namespace.kind + '\n聊天记录：\n' + transcript.slice(0, 12000);
      const result = await client.chat(Number(cfg.llm.chatNodeIndex || 0), {
        model: String(cfg.llm.chatModel || ''),
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1,
        maxTokens: 500,
      });
      return String(result.text || '').trim();
    },
    // T3.4：夜间巩固重要性评分（LLM 批量打分 0-10，每批 50 条）。
    scoreImportance: async ({ documents }) => {
      const cfg = getConfig();
      const scores: number[] = [];
      for (let offset = 0; offset < documents.length; offset += 50) {
        const batch = documents.slice(offset, offset + 50);
        const lines = batch.map((doc, index) => offset + index + ': ' + (doc.role === 'assistant' ? '助手' : '用户') + ': ' + doc.text.slice(0, 120));
        const prompt = '你是记忆重要性评分器。给每条聊天记忆打 0-10 分（10=长期重要：人物偏好/事实承诺/未完成事项/关键决定；0=寒暄闲聊/无信息量）。只输出一个 JSON 数字数组，长度与输入条数一致，不要任何其他文字。\n' + lines.join('\n');
        const result = await client.chat(Number(cfg.llm.chatNodeIndex || 0), {
          model: String(cfg.llm.chatModel || ''),
          messages: [{ role: 'user', content: prompt.slice(0, 16000) }],
          temperature: 0,
          maxTokens: 2000,
        });
        const match = String(result.text || '').match(/\[[\s\S]*\]/);
        if (!match) throw new Error('memory_score_parse_failed');
        const values = JSON.parse(match[0]);
        if (!Array.isArray(values)) throw new Error('memory_score_not_array');
        for (const value of values) scores.push(Number(value) || 0);
      }
      return scores;
    },
  });
  // Harness Memory Layer 观察链路：所有消息先入观察队列（有界/批量 embedding/失败进 pending.jsonl
  // 持久重试），再走触发路由。rootDir 与 memoryService 同源，pending 与索引同目录。
  const memoryObserver = new MemoryObserver({
    getConfig,
    rootDir: memoryRootDir,
    ingestBatch: (items) => memoryService.ingestBatch(items),
    logger,
    maxPendingRetryItems: 512,
  });
  void memoryObserver.retryPending().catch(() => undefined);
  memoryObserver.startRetryLoop();
  // 注意别传 registry：createBotApp 一旦收到实例就退化成 `() => 该实例`，
  // 把它自己那条可热重载的分支整个绕过去。BotEngine 判断「这个模型支不支持生图/视频」
  // 用的就是这份注册表，于是用户在面板上加了能力覆盖、提示热重载成功，
  // bot 那边照旧回「当前模型不支持」，重动才认。
  // T0.2：能力默认配额（面板未显式配置时按 costClass 兜底；answer 类对话能力不限，
  // 防刷屏只针对副作用能力——生图/视频/音乐/语音/搜索等）。
  // T2.9a：成本断路器（轻量版）——群日限即单群场景的全局日限近似：
  // 免费模型/上游故障被刷爆时当日自动熔断（静默降级+problem 上报），面板可覆盖。
  const CAPABILITY_GATE_DEFAULTS: Record<string, { cooldownSec: number; userDailyLimit: number; groupDailyLimit: number }> = {
    free: { cooldownSec: 3, userDailyLimit: 0, groupDailyLimit: 0 },
    low: { cooldownSec: 10, userDailyLimit: 100, groupDailyLimit: 200 },
    medium: { cooldownSec: 30, userDailyLimit: 30, groupDailyLimit: 60 },
    high: { cooldownSec: 60, userDailyLimit: 10, groupDailyLimit: 20 },
  };
  let describeCapabilityForGate: ((id: string) => { enabled: boolean; costClass?: string; effect?: string } | undefined) | undefined;
  const featureGate = new FeatureGate({
    getConfig,
    resolveDefaultSetting: (featureId) => {
      const info = describeCapabilityForGate?.(featureId);
      if (!info || !info.enabled) return undefined;
      if (info.effect === 'answer' || info.effect === 'unknown' || !info.effect) return undefined;
      const limits = CAPABILITY_GATE_DEFAULTS[String(info.costClass || '')];
      if (!limits) return undefined;
      return { enabled: true, aliases: [], scopes: ['private', 'group'] as const, groupActivation: 'mention-or-reply' as const, naturalLanguage: true, limits: { cooldownSec: limits.cooldownSec, userDailyLimit: limits.userDailyLimit, groupDailyLimit: limits.groupDailyLimit } };
    },
  });
  const searchService = createWebSearchService({
    getConfig,
    logger,
    // T3.5 agentic：主 provider 空结果时用聊天模型改写查询重试一次（小 maxTokens，改写失败不影响原搜索）。
    rewriteQuery: async ({ query, oriQuestion }) => {
      try {
        const cfg = getConfig();
        const result = await client.chat(cfg.llm.chatNodeIndex, {
          model: cfg.llm.chatModel,
          messages: [
            { role: 'system', content: '你是搜索查询改写器。给搜索引擎的查询没有返回结果。请输出一个更容易命中的改写查询：换成更常见的表述、补全关键词、必要时改写为英文。只输出改写后的查询本身，不要任何解释或引号。' },
            { role: 'user', content: '用户问题：' + String(oriQuestion || '').slice(0, 200) + '\n没有结果的查询：' + query + '\n改写查询：' },
          ],
          maxTokens: 120,
          temperature: 0,
          timeoutMs: 15000,
        });
        return String(result.text || '').trim().replace(/^["'\s]+|["'\s]+$/g, '');
      } catch {
        return undefined;
      }
    },
  });
  const browserRenderer = createBrowserRenderer({ getConfig, logger });
  const app = createBotApp({
    getConfig,
    client,
    // P2(方案 6-P2)：用途级备用状态机——enhance 等管线经 pipeline 接入（main 链在 agentHost 单独注入）。
    fallback: modelFallback,
    search: searchService,
    log: logger,
    beforeDispatch: async (decision, input) => {
      const featureId = input.featureId || (decision.kind === 'image.generate' ? 'image.generate'
        : decision.kind === 'image.edit' ? 'image.edit'
          : decision.kind === 'image.interrogate' ? 'image.interrogate'
            : decision.kind === 'video.generate' ? 'video.generate'
              : undefined);
      if (!featureId) return undefined;
      return featureGate.acquire({
        featureId,
        chatType: input.featureContext?.chatType || input.chatType,
        groupId: input.featureContext?.groupId,
        userId: input.featureContext?.userId,
        promptChars: input.featureContext?.promptChars,
      });
    },
  });

  // T2.3：会话持久化——动动恢复快照、每 60s 落盘、退出 flush，重动不再失忆。
  const sessionsFile = path.join(dataDir, 'sessions.json');
  try {
    const parsed = JSON.parse(readFileSync(sessionsFile, 'utf8'));
    const restored = app.sessions?.restore?.(parsed) || 0;
    if (restored > 0) logger?.info('会话快照已恢复', { restored });
  } catch { /* 首次动动或快照损坏 */ }
  const writeSessionsSnapshot = async (): Promise<void> => {
    try {
      const dump = app.sessions?.dump?.();
      if (!dump) return;
      await fs.mkdir(path.dirname(sessionsFile), { recursive: true });
      const temp = sessionsFile + '.tmp';
      await fs.writeFile(temp, JSON.stringify(dump), 'utf8');
      await fs.rename(temp, sessionsFile);
    } catch (error) {
      logger?.warn('会话快照写入失败', { error: error instanceof Error ? error.message : String(error) });
    }
  };
  const sessionPersistTimer = setInterval(() => { void writeSessionsSnapshot(); }, 60_000);
  sessionPersistTimer.unref?.();

  const canvasGallerySync = createCanvasGallerySync({ getConfig, logger });

  const nap = config.napcat;
  const adapter = new NapcatAdapter({
    wsUrl: nap.wsUrl,
    token: nap.token || undefined,
    actionTimeoutMs: nap.actionTimeoutMs,
    textSendTimeoutMs: nap.textSendTimeoutMs,
    imageSendTimeoutMs: nap.imageSendTimeoutMs,
    forwardSendTimeoutMs: nap.forwardSendTimeoutMs,
    getMessageTimeoutMs: nap.getMessageTimeoutMs,
    // 这三个面板上能改、config 里也归一化了，但以前压根没传给适配器，
    // 于是「文件发送超时/重试次数/重试间隔」改了重动也不生效。
    // videoSendTimeoutMs 的 fallback 链也依赖 fileSendTimeoutMs。
    fileSendTimeoutMs: nap.fileSendTimeoutMs,
    fileSendRetryCount: nap.fileSendRetryCount,
    fileSendRetryDelayMs: nap.fileSendRetryDelayMs,
    // ENOENT 回退：file:// 容器路径 → 宿主路径映射（NapCat 打不开共享目录文件时
    // 由 bot 进程读回并转 base64 重发一次，消息不丢）。
    resolveLocalFile: (uri) => {
      const current = getConfig().napcat;
      // miohh：与 bot 同机运行，直接使用宿主路径，不做容器目录映射。
      if ((current.backend || 'napcat') === 'miohh') return null;
      const container = String(current.mountOutputContainerDir || '').replace(/\/+$/, '');
      const hostDir = String(current.mountOutputDir || '').replace(/\/+$/, '');
      if (!container || !hostDir || !uri.startsWith('file://' + container + '/')) return null;
      return path.join(hostDir, uri.slice(('file://' + container + '/').length));
    },
    logger,
  });

  // miohh 的历史/引用查询只是上下文增强，不应在后端变慢时无限并发或无限排队。
  // 有界队列满/等待超时会退化为不带该上下文，原始消息仍继续正常路由。
  const napcatReadConcurrency = 2;
  const napcatReadQueueLimit = 8;
  const napcatReadQueueTimeoutMs = 1500;
  type NapcatReadWaiter = {
    resolve: (release: () => void) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  let activeNapcatReads = 0;
  const pendingNapcatReads: NapcatReadWaiter[] = [];
  let napcatReadBusyLogAt = 0;
  let napcatReadBusyCount = 0;
  const makeNapcatReadRelease = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = pendingNapcatReads.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(makeNapcatReadRelease());
      } else {
        activeNapcatReads = Math.max(0, activeNapcatReads - 1);
      }
    };
  };
  const acquireNapcatRead = (): Promise<() => void> => {
    if (activeNapcatReads < napcatReadConcurrency) {
      activeNapcatReads += 1;
      return Promise.resolve(makeNapcatReadRelease());
    }
    if (pendingNapcatReads.length >= napcatReadQueueLimit) {
      return Promise.reject(new Error('Napcat 读取队列已满'));
    }
    return new Promise((resolve, reject) => {
      const waiter: NapcatReadWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = pendingNapcatReads.indexOf(waiter);
          if (index < 0) return;
          pendingNapcatReads.splice(index, 1);
          reject(new Error('Napcat 读取排队超时'));
        }, napcatReadQueueTimeoutMs),
      };
      waiter.timer.unref?.();
      pendingNapcatReads.push(waiter);
    });
  };
  const runNapcatRead = async <T>(action: string, fallback: T, operation: () => Promise<T>): Promise<T> => {
    let release: (() => void) | undefined;
    try {
      release = await acquireNapcatRead();
    } catch (error) {
      napcatReadBusyCount += 1;
      const now = Date.now();
      if (now - napcatReadBusyLogAt >= 10_000) {
        logger.warn('Napcat 读取繁忙，跳过可选上下文', {
          action, skippedSinceLastLog: napcatReadBusyCount, active: activeNapcatReads, queued: pendingNapcatReads.length,
          error: String((error as Error)?.message || error),
        });
        napcatReadBusyLogAt = now;
        napcatReadBusyCount = 0;
      }
      return fallback;
    }
    const startedAt = Date.now();
    try {
      return await operation();
    } finally {
      release();
      const durationMs = Date.now() - startedAt;
      // miohh serves history through a local bridge and commonly takes 4–6s;
      // keep the warning useful for real stalls instead of logging normal
      // bridge latency on every context lookup.
      const slowReadWarnMs = (getConfig().napcat.backend || 'napcat') === 'miohh' ? 8000 : 2000;
      if (durationMs >= slowReadWarnMs) logger.warn('Napcat 读取调用较慢', { action, durationMs, thresholdMs: slowReadWarnMs });
    }
  };

  // 群历史是上下文增强，miohh/桥接后端一次读取可能需要数秒。短 TTL 共享最近
  // 结果和同一群的在途请求，避免同一波消息为相同历史重复打远端；runtime 仍会
  // 按当前消息 id 过滤锚点，所以不会把当前触发消息误注入上下文。
  const groupHistoryCache = new Map<string, { at: number; messages: NapcatHistoryMessage[] }>();
  const groupHistoryInflight = new Map<string, { anchor: string; promise: Promise<NapcatHistoryMessage[]> }>();
  const groupHistoryCacheTtlMs = 300;
  const groupHistoryCacheLimit = 256;
  const pruneGroupHistoryCache = (now: number): void => {
    for (const [key, entry] of groupHistoryCache) {
      if (now - entry.at > groupHistoryCacheTtlMs * 4) groupHistoryCache.delete(key);
    }
    while (groupHistoryCache.size > groupHistoryCacheLimit) {
      const oldest = groupHistoryCache.keys().next().value;
      if (oldest === undefined) break;
      groupHistoryCache.delete(oldest);
    }
  };

  logger.info('OneBot 适配器初始化', {
    backend: (nap.backend || 'napcat'),
    wsUrl: nap.wsUrl,
  });
  const resolveLocalImageReference = createNapcatImageReferenceResolver({
    // 超时跟随后台「通用 action」配置（此前被硬顶 30s，配置调大不生效）。
    callGetImage: (file) => adapter.callAction<NonNullable<NapcatGetImageResponse['data']>>('get_image', { file }, getConfig().napcat.actionTimeoutMs),
    logger,
  });
  const prepareInputImages = createImageInputPreparer({
    logger,
    resolveLocalImage: resolveLocalImageReference,
  });

  /**
   * 把面板上改过的 napcat 配置推给适配器。
   *
   * 每条消息前调一次：getConfig 是 store.loadIfChanged（带 mtime+size 门控），
   * 文件没变时根本不会重读；applyOptions 也只是几个字段赋值，开销可忽略。
   * wsUrl / token 变了必须重连——连接就是照着它们建的。
   */
  const syncNapcat = () => {
    const next = getConfig().napcat;
    const { reconnectRequired } = adapter.applyOptions({
      wsUrl: next.wsUrl,
      token: next.token || undefined,
      actionTimeoutMs: next.actionTimeoutMs,
      textSendTimeoutMs: next.textSendTimeoutMs,
      imageSendTimeoutMs: next.imageSendTimeoutMs,
      forwardSendTimeoutMs: next.forwardSendTimeoutMs,
      getMessageTimeoutMs: next.getMessageTimeoutMs,
      fileSendTimeoutMs: next.fileSendTimeoutMs,
      fileSendRetryCount: next.fileSendRetryCount,
      fileSendRetryDelayMs: next.fileSendRetryDelayMs,
    });
    if (!reconnectRequired) return;
    logger.info('napcat 连接参数已变更，重连中', { wsUrl: next.wsUrl });
    adapter.disconnect();
    adapter.connect();
  };

  let jobRecoveryService: JobRecoveryService | undefined;
  let resumeAgentApproval: ((approval: { approvalId: string; status: string }) => Promise<void>) | undefined;
  let resumeAgentJob: ((job: ToolJobRecord) => Promise<void>) | undefined;
  const resumedAgentApprovals = new Set<string>();
  let approvalPersistQueue: Promise<void> = Promise.resolve();
  const approvalFile = process.env.MIOBOT_APPROVAL_FILE || path.join(dataDir, 'orchestration-approvals.json');
  let initialApprovals: any[] = [];
  try {
    const raw = readFileSync(approvalFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.approvals)) initialApprovals = parsed.approvals;
  } catch { /* first run or corrupt file: start empty */ }

  const approvalRuntime = new ApprovalRuntime({
    adminQqIds: () => getConfig().orchestration.approval.adminQqIds,
    ownerQqIds: () => getConfig().bot.ownerQQs,
    allowGroupReply: () => getConfig().orchestration.approval.allowGroupReply,
    allowedGroupIds: () => getConfig().orchestration.approval.allowedGroupIds,
    sendPrivate: async (qq, text) => {
      const result = await adapter.sendPrivateText(qq, text);
      return { success: result.success, messageId: result.messageId, uncertain: result.uncertain, error: result.error };
    },
    sendGroup: async (groupId, text) => {
      const result = await adapter.sendGroupText(groupId, text);
      return { success: result.success, messageId: result.messageId, uncertain: result.uncertain, error: result.error };
    },
    logger,
    initialApprovals,
    maxPendingPerUser: () => getConfig().orchestration.approval.maxPendingPerUser,
    maxPendingGlobal: () => getConfig().orchestration.approval.maxPendingGlobal,
    resendIntervalMs: () => getConfig().orchestration.approval.resendIntervalMs,
    maxResend: () => getConfig().orchestration.approval.maxResend,
    onDecision: (approval) => {
      try { jobRecoveryService?.onDecision(approval); } catch { /* recovery failure must not affect approval */ }
      if (approval.status !== 'pending' && !resumedAgentApprovals.has(approval.approvalId)) {
        resumedAgentApprovals.add(approval.approvalId);
        void resumeAgentApproval?.(approval).catch((error) => logger.warn('agent approval resume failed', { approvalId: approval.approvalId, error: String((error as Error)?.message || error) }));
      }
    },
    audit: (record) => auditService.append(record as any),
    persist: (approvals) => {
      const payload = JSON.stringify({ approvals }, null, 2);
      const tempFile = approvalFile + '.tmp';
      approvalPersistQueue = approvalPersistQueue
        .then(async () => {
          await fs.mkdir(path.dirname(approvalFile), { recursive: true });
          await fs.writeFile(tempFile, payload, 'utf8');
          await fs.rename(tempFile, approvalFile);
        })
        .catch(() => undefined);
    },
  });

  const approvalActionFile = process.env.MIOBOT_APPROVAL_ACTION_FILE || path.join(dataDir, 'orchestration-approval-actions.jsonl');
  const approvalActionConsumer = new ApprovalActionConsumer({
    actionFile: approvalActionFile,
    processedFile: path.join(dataDir, 'orchestration-approval-actions.done.json'),
    logger,
    onAction: async (action) => {
      approvalRuntime.decideFromPanel(action.code, action.decision, action.actor || 'panel');
    },
  });
  void approvalActionConsumer.start().catch((error) => logger.warn('审批面板文件监听动动失败', { error: String((error as Error)?.message || error) }));

  const problemReporter = new ProblemReporter({
    adminQqIds: () => getConfig().orchestration.approval.adminQqIds,
    ownerQqIds: () => getConfig().bot.ownerQQs,
    sendPrivate: async (qq, text) => {
      const result = await adapter.sendPrivateText(qq, text);
      return { success: result.success, messageId: result.messageId, uncertain: result.uncertain, error: result.error };
    },
    logger,
  });

  // 错误首诊通道（2026-11-06 二轮）：turn 失败时按分类表给用户可读说明；副模型自身失败推管理员（problemReporter 私聊链）。
  const errorTriage = createErrorTriage({
    getConfig,
    sanitize: sanitizeCall,
    reportProblem: async (input) => {
      await problemReporter.report({ kind: input.kind, error: input.error, chatType: 'private', message: input.message });
    },
    logger,
  });

  const traceFile = process.env.MIOBOT_TRACE_FILE || path.join(dataDir, 'orchestration-traces.jsonl');
  const traceWriter = new OrchestrationTraceWriter(traceFile, 2 * 1024 * 1024, {
    retentionDays: () => getConfig().orchestration.audit.retentionDays,
    maxEntries: 100000,
    maxBytes: 2 * 1024 * 1024,
  });

  // T4.3：定时提醒的 scheduler 引用（在下方 handlers 注册时尚未构造，声明在前闭包晚绑定）。
  let schedulerForSchedule: SchedulerService | undefined;
  // T3.1：调度器 + 每日聚合日报（§11.5 静默观测闭环；默认关，面板/配置开动）。
  const scheduler = new SchedulerService({
    filePath: path.join(dataDir, 'scheduled-jobs.json'),
    logger,
    run: async (job) => {
      // T4.3：定时提醒到点——合成消息走完整消息链（编排层可规划后续动作，如“提醒我查天气”），与 jobRecovery 同款注入方式。
      if (job.type === 'reminder') {
        const payload = (job.payload || {}) as { remindText?: string; chatType?: string; groupId?: string; userId?: string };
        const text = `提醒：${String(payload.remindText || '')}`;
        const chatType = payload.chatType === 'group' ? 'group' : 'private';
        const botQq = String(getConfig().bot.botQqId || adapter.selfQqId || '');
        const rawMessage = chatType === 'group' && botQq ? `[CQ:at,qq=${botQq}] ${text}` : text;
        const message = chatType === 'group'
          ? [...(botQq ? [{ type: 'at', data: { qq: botQq } }] : []), { type: 'text', data: { text: ' ' + text } }]
          : [{ type: 'text', data: { text } }];
        await runtime.handleMessageEvent({
          post_type: 'message',
          message_type: chatType,
          group_id: payload.groupId === undefined ? undefined : Number(payload.groupId) || payload.groupId,
          user_id: Number(payload.userId) || payload.userId,
          self_id: Number(botQq) || botQq || undefined,
          message_id: 'schedule_' + job.id + '_' + Date.now(),
          time: Math.floor(Date.now() / 1000),
          raw_message: rawMessage,
          message,
          sender: { user_id: payload.userId },
        } as any);
        return text;
      }
      // T3.4：记忆夜间巩固（03:30）——评分 + 归并 + 淘汰；retention 删除已移交 memory-retention 任务。
      if (job.type === 'memory-consolidate') {
        // 安静窗口（03:00–06:30）外不跑：模型密集后台任务白天触发（含部署补跑）会打满免费档拖垮交互。
        if (!withinQuietWindow(new Date())) {
          logger?.info('记忆巩固在安静窗口外触发，跳过（顺延至次日 03:30 窗口）', { hour: new Date().getHours() });
          return null;
        }
        const stats = await memoryService.consolidate();
        if (stats.namespaces || stats.merged || stats.evicted) {
          logger?.info('记忆夜间巩固完成', stats as unknown as Record<string, unknown>);
        }
        return null;
      }
      // Harness Memory Layer：保留清理（唯一自动删除路径）——每 cleanupIntervalDays 天执行一次，
      // 滚动保留 retentionDays 个自然日桶。纯本地 IO（无模型调用），白天补跑安全；
      // lastRetentionRunAt 持久化在 memory 数据目录，重启不重复执行。
      if (job.type === 'memory-retention') {
        const cfgRetention = getConfig().orchestration.memory.retention;
        const result = await memoryService.retentionCleanup({ dryRun: false, backup: true });
        if (result.ran) {
          logger?.info('记忆保留清理完成', { removed: result.removed, cutoffDay: result.cutoffDay, intervalDays: cfgRetention.cleanupIntervalDays, backupFile: result.backupFile });
        }
        return null;
      }
      if (job.type !== 'daily-report') return null;
      const text = await buildDailyReport({ traceFile, dataDir });
      const targets = getConfig().bot.ownerQQs || [];
      for (const ownerQq of targets) {
        try {
          const sent = await adapter.sendPrivateText(Number(ownerQq) || ownerQq, text);
          if (!sent.success) logger?.warn('日报发送失败', { ownerQq, error: sent.error });
        } catch { /* 单个目标失败不影响其他 */ }
      }
      return targets.length ? text : null;
    },
  });
  if (getConfig().bot.dailyReport?.enabled) {
    scheduler.register({ id: 'daily-report', kind: 'daily', type: 'daily-report', hour: getConfig().bot.dailyReport.hour, minute: getConfig().bot.dailyReport.minute, enabled: true });
  }
  schedulerForSchedule = scheduler;
  // T3.4：记忆夜间巩固——固定 03:30 低峰执行；memory 未动用时 consolidate 自身返回零计数。
  scheduler.register({ id: 'memory-consolidate', kind: 'daily', type: 'memory-consolidate', hour: 3, minute: 30, enabled: true });
  // Harness Memory Layer：保留清理调度——默认每 3 天执行、滚动保留 3 天（orchestration.memory.retention 可配）。
  scheduler.register({
    id: 'memory-retention',
    kind: 'daily',
    type: 'memory-retention',
    hour: getConfig().orchestration.memory.retention.cleanupHour,
    minute: getConfig().orchestration.memory.retention.cleanupMinute,
    enabled: true,
  });
  void scheduler.start();

  const pendingJobFile = process.env.MIOBOT_PENDING_JOB_FILE || path.join(dataDir, 'orchestration-pending-jobs.json');
  let initialPendingJobs: any[] = [];
  try {
    const parsed = JSON.parse(readFileSync(pendingJobFile, 'utf8'));
    if (Array.isArray(parsed?.jobs)) initialPendingJobs = parsed.jobs;
  } catch { /* first run */ }
  let pendingJobPersistQueue: Promise<void> = Promise.resolve();
  const pendingJobStore = new PendingJobStore((jobs) => {
    const payload = JSON.stringify({ jobs }, null, 2);
    const tempFile = pendingJobFile + '.tmp';
    pendingJobPersistQueue = pendingJobPersistQueue
      .then(async () => {
        await fs.mkdir(path.dirname(pendingJobFile), { recursive: true });
        await fs.writeFile(tempFile, payload, 'utf8');
        await fs.rename(tempFile, pendingJobFile);
      })
      .catch(() => undefined);
  });
  pendingJobStore.restore(initialPendingJobs);
  const runRetention = async (): Promise<void> => {
    const retentionDays = getConfig().orchestration.audit.retentionDays;
    const protectedApprovals = pendingJobStore.listActive().map((job) => job.approvalId).filter(Boolean) as string[];
    await Promise.allSettled([
      auditService.prune(),
      traceWriter.pruneNow(),
      // 记忆库的删除已收敛到 memory-retention 调度任务（retentionCleanup，按 lastRetentionRunAt 节流）；
      // 这里不再每日全量 prune，避免与保留策略"每 3 天清理一次"的语义打架。
    ]);
    approvalRuntime.pruneTerminal(retentionDays, Date.now(), protectedApprovals);
  };
  const retentionTimer = setInterval(() => { void runRetention(); }, 24 * 60 * 60 * 1000);
  retentionTimer.unref?.();
  void runRetention();

  const sentMessages = createSentMessageTracker();
  const canvasStore = new CanvasStore({
    filePath: process.env.MIOBOT_CANVAS_STATE_FILE || process.env.MIOBOT_CANVAS_STATE_PATH || path.join(dataDir, 'canvas-state.json'),
    maxHistory: () => getConfig().canvas?.maxHistory,
  });


  const runtimeAdapterOptions = {
    app,
    reply: adapter,
    getConfig,
    featureGate,
    generatedFileDir,
    uploadFile: uploadGeneratedFile,
    browserRenderer,
    fileIndex,
    downloadFile: downloadIncomingFile,
    logger,
  } as BotRuntimeOptions;
  const orchestrationHandlers = new Map<string, CapabilityHandler>();
  // model.probe is an internal Agent tool: it is available to the main model,
  // but its descriptor is marked internal so capability.catalog never lists it.
  const modelProbeHandler = registerModelProbeCapability(orchestrationHandlers, {
    client,
    getConfig,
    getRegistry,
    logger,
    getNodeHealth: () => nodeLatencyRecorder.apiSnapshot(),
  });
  // T4.3：定时提醒——schedule 回调运行时才用 scheduler（其构造在上方），闭包晚绑定。
  orchestrationHandlers.set('task.schedule', new ScheduleCapabilityHandler({
    schedule: async ({ remindText, runAt, target }) => {
      const id = `remind_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      schedulerForSchedule?.register({ id, kind: 'once', hour: 0, minute: 0, runAt, type: 'reminder', enabled: true, payload: { remindText, chatType: target.chatType, ...(target.groupId !== undefined ? { groupId: target.groupId } : {}), userId: target.userId } });
      return { id };
    },
    logger,
  }));
  const handlerFailure = (invocation: any, message: string) => ({
    jobId: invocation.plan.planId,
    stepId: invocation.step.id,
    status: /失败|未动用|缺少|不可用|不支持|不存在|异常|failed|failure|error|timeout|unsupported|not supported/i.test(message) ? 'failed' as const : 'needs_input' as const,
    outputs: [],
    error: message,
    diagnostics: { missingInformation: [message] },
  });
  const runOwnerPlan = async (invocation: any, allowedActions: Set<string>) => {
    const action = String(invocation.step.args?.ownerAction || '');
    if (!allowedActions.has(action)) return handlerFailure(invocation, '配置/权限操作失败：不支持的 action');
    let command: OwnerCommand | null = null;
    if (action === 'switchModel') command = { command: 'switchModel', code: String(invocation.step.args?.code || ''), purpose: String(invocation.step.args?.purpose || 'main'), slot: invocation.step.args?.slot === 'secondary' ? 'secondary' : 'primary' };
    else if (action === 'ttsOn') command = { command: 'ttsOn' };
    else if (action === 'ttsOff') command = { command: 'ttsOff' };
    else if (action === 'switchTtsVoice') command = { command: 'switchTtsVoice', index: Math.max(1, Math.trunc(Number(invocation.step.args?.index) || 1)) };
    else if (action === 'blacklist') command = { command: 'blacklist', targetUserId: String(invocation.step.args?.targetUserId || '') };
    else if (action === 'whitelist') command = { command: 'whitelist', targetUserId: String(invocation.step.args?.targetUserId || '') };
    if (!command) return handlerFailure(invocation, '配置/权限操作失败：不支持的 action');
    const text = await handleOwnerCommand(command, {
      chatType: invocation.request.chat.type,
      groupId: invocation.request.chat.groupId,
      userId: invocation.request.user.qq,
    }, { getConfig, store, logger, fallback: modelFallback });
    if (!text) return handlerFailure(invocation, '主人命令执行失败：没有返回结果');
    return {
      jobId: invocation.plan.planId,
      stepId: invocation.step.id,
      status: 'success' as const,
      outputs: [{ kind: 'text' as const, text, priority: 10, mergeable: true }],
    };
  };
  // P0 装配修复：owner.model.list 执行体换成带 isOwner 纵深防御的实现——
  // owner 会话经 agent-loop 的 extraToolNames 装配后可调；非 owner 即使意外拿到工具也会在执行层被拒。
  orchestrationHandlers.set('owner.model.list', new OwnerModelListCapabilityHandler({
    getConfig,
    isOwnerUser: (userId) => isOwner(userId, getConfig().bot.ownerQQs),
    buildText: async () => {
      const text = await handleOwnerCommand({ command: 'modelList' }, {
        chatType: 'private',
        groupId: undefined,
        userId: undefined,
      }, { getConfig, store, logger, fallback: modelFallback });
      return text || '模型列表不可用。';
    },
    logger,
  }));
  // P1 7b：模型切换工具——与 /切换 命令共用同一个 ModelBindingService（同一份校验/写入/审计）。
  // 工具对所有人可见（模型可发现），执行层 isOwner 校验：非 owner 得到 permission_denied 结构化拒绝 + 审计。
  orchestrationHandlers.set('model.binding.switch', new ModelBindingSwitchCapabilityHandler({
    isOwnerUser: (userId) => isOwner(userId, getConfig().bot.ownerQQs),
    service: buildBindingService(),
    logger,
  }));
  orchestrationHandlers.set('config.update', new RuntimeAdapterCapabilityHandler(async (invocation) => (
    runOwnerPlan(invocation, new Set(['switchModel', 'ttsOn', 'ttsOff', 'switchTtsVoice']))
  )));
  orchestrationHandlers.set('permission.update', new RuntimeAdapterCapabilityHandler(async (invocation) => (
    runOwnerPlan(invocation, new Set(['blacklist', 'whitelist']))
  )));  orchestrationHandlers.set('code.render', new RuntimeAdapterCapabilityHandler(async (invocation) => {
    const outcome = await handleCodeRenderRequest(runtimeAdapterOptions, invocation.request.text, invocation.request.chat.type, invocation.request.chat.groupId, invocation.request.user.qq, `orchestration:${invocation.request.requestId}`);
    if (outcome.message) return handlerFailure(invocation, outcome.message);
    return registerResultArtifacts(invocation, executionFromBotResult(invocation, outcome.result));
  }));
  orchestrationHandlers.set('report.render', new RuntimeAdapterCapabilityHandler(async (invocation) => {
    try {
      const args = (invocation.step.args || {}) as Record<string, unknown>;
      const nestedSpec = args.spec && typeof args.spec === 'object' ? args.spec as Record<string, unknown> : {};
      logger.info('report.render 请求快照', {
        keys: Object.keys(args).slice(0, 20),
        specKeys: Object.keys(nestedSpec).slice(0, 20),
        rowsCount: Array.isArray(args.rows) ? args.rows.length : Array.isArray(nestedSpec.rows) ? nestedSpec.rows.length : undefined,
        blocksCount: Array.isArray(args.blocks) ? args.blocks.length : Array.isArray(nestedSpec.blocks) ? nestedSpec.blocks.length : undefined,
        htmlChars: typeof args.html === 'string' ? args.html.length : typeof nestedSpec.html === 'string' ? nestedSpec.html.length : 0,
        blockKinds: (Array.isArray(args.blocks) ? args.blocks : Array.isArray(nestedSpec.blocks) ? nestedSpec.blocks : []).slice(0, 12).map((block: any) => String(block?.kind || block?.type || '')),
        dataKeys: (Array.isArray(args.blocks) ? args.blocks : Array.isArray(nestedSpec.blocks) ? nestedSpec.blocks : []).slice(0, 12).map((block: any) => Object.keys(block || {}).filter((key) => /data|row|item|value/i.test(key))),
      });
      const result = await renderReport(args, {
        browserRenderer: runtimeAdapterOptions.browserRenderer,
        outputDir: runtimeAdapterOptions.generatedFileDir || generatedFileDir,
        uploadFile: runtimeAdapterOptions.uploadFile || uploadGeneratedFile,
        logger,
      });
      const outputs = result.images.map((url, index) => ({
        kind: 'image' as const,
        url,
        priority: 9,
        mergeable: true,
        meta: { name: `report-${index + 1}-${result.pages}.png`, page: index + 1, pages: result.pages, pageHeight: result.pageHeights[index], warnings: result.warnings },
      }));
      return registerResultArtifacts(invocation, {
        jobId: invocation.plan.planId,
        stepId: invocation.step.id,
        status: 'success',
        outputs,
        diagnostics: { reportPages: result.pages, reportRows: result.rows, reportPageHeights: result.pageHeights, warnings: result.warnings },
      });
    } catch (error) {
      const message = String((error as Error)?.message || error);
      // 数据缺失是可修正的输入问题，不是任务失败；引导模型先查数据再用 report.render，
      // 不要因为一次空 spec 就改走 code.render 或向用户道歉。
      if (message.includes('缺少报告数据行')) {
        return handlerFailure(invocation, '缺少报告数据行：请先调用上游数据工具并把结果放进 rows/data 后再调用 report.render；不要改用 code.render 制作数据表。');
      }
      return handlerFailure(invocation, `数据报告渲染失败：${message}`);
    }
  }));
  orchestrationHandlers.set('browser.render', new RuntimeAdapterCapabilityHandler(async (invocation) => {
    const outcome = await handleWebScreenshotRequest(runtimeAdapterOptions, invocation.request.text, invocation.request.chat.type, invocation.request.chat.groupId, invocation.request.user.qq);
    if (outcome.message) return handlerFailure(invocation, outcome.message);
    return registerResultArtifacts(invocation, executionFromBotResult(invocation, outcome.result));
  }));
  orchestrationHandlers.set('file.generate', new RuntimeAdapterCapabilityHandler(async (invocation) => {
    const event = { message_id: '', group_id: invocation.request.chat.groupId, user_id: invocation.request.user.qq, message: [], raw_message: invocation.request.text } as unknown as NapcatMessageEvent;
    const decision = { kind: 'command', command: 'fileGenerate', args: invocation.request.text, commandText: invocation.request.text } as any;
    const outcome = await handleFileGenerateCommand(runtimeAdapterOptions, decision, event, invocation.request.chat.type, `orchestration:${invocation.request.requestId}`, invocation.request.user.qq);
    if (outcome.message) return handlerFailure(invocation, outcome.message);
    return registerResultArtifacts(invocation, executionFromBotResult(invocation, outcome.result));
  }));
  orchestrationHandlers.set('owner.recall', new OwnerRecallCapabilityHandler({
    tracker: sentMessages,
    deleteMessage: (id) => adapter.deleteMessage(id),
  }));
  orchestrationHandlers.set('canvas.gallery', new CanvasGalleryCapabilityHandler(canvasStore));
  // R15/V-2①：job.cancel——模型可调用的异步任务取消工具。幂等语义（F-6）：
  // pending/running 才真取消；已完成/已取消返回当前状态不报错。
  // R16/14.2：能力目录——模型侧发现工具（结果回填模型，不直达用户）。
  orchestrationHandlers.set('web.fetch', new WebFetchCapabilityHandler({
    logger,
    allowPrivateHosts: () => Boolean(getConfig().browserRender?.allowPrivateHosts),
    timeoutMs: () => Math.max(5000, Math.trunc(Number(getConfig().browserRender?.timeoutMs) || 20000)),
    maxChars: () => 12000,
  }) as any);
  // R17/4.3：通用 HTTP 三方 API 注册器——描述符驱动，新接入零代码（改 capabilities-http.json 即可）。
  const httpRegistry = new HttpCapabilityRegistry({
    getConfig: () => getConfig(),
    logger,
    assertSafeUrl: assertSafePublicUrl,
  });
  let loadedHttpCapabilities = 0;
  try {
    const httpJsonPath = fileURLToPath(new URL('./capabilities-http.json', import.meta.url));
    const raw = JSON.parse(readFileSync(httpJsonPath, 'utf8')) as { descriptors?: unknown[] };
    loadedHttpCapabilities = httpRegistry.load((raw.descriptors || []) as any);
  } catch (error) {
    logger?.warn('capabilities-http.json load failed; no http capabilities registered', { error: String((error as Error)?.message || error) });
  }
  for (const descriptor of httpRegistry.list()) {
    orchestrationHandlers.set(descriptor.id, new RuntimeAdapterCapabilityHandler(async (invocation) => {
      const result = await httpRegistry.execute(
        descriptor.id,
        (invocation.step.args || {}) as Record<string, unknown>,
        invocation.signal,
      );
      return {
        jobId: invocation.plan.planId, stepId: invocation.step.id, status: 'success',
        outputs: result.outputs as any,
      };
    }));
  }
  if (loadedHttpCapabilities) logger.info('http capabilities registered', { count: loadedHttpCapabilities });

  // P2-MCP（D19）：检索索引引用——MCP 子项（mcp.<server>.<tool>）经 capability.catalog 关键字命中；
  // manager 在下方 MCP 装配区创建后注入实现（初始空 = 无 MCP 服务器时不影响目录）。
  let mcpSearchIndex: () => Array<{ rootId: string; childName: string; displayName?: string; summary: string }> = () => [];
  orchestrationHandlers.set('capability.catalog', new RuntimeAdapterCapabilityHandler(async (invocation) => {
    const args = (invocation.step.args || {}) as Record<string, unknown>;
    const keyword = String(args.keyword || '').trim().toLowerCase();
    const category = String(args.category || '').trim();
    const CATEGORY_PATTERNS: Array<[string, RegExp]> = [
      ['MCP', /^mcp\./],
      ['生成', /^(image|video|audio|code|report)/],
      ['解析', /^(file|memory|ocr|interrogate)/],
      ['信息', /^(web|search|render|browser)/],
      ['输入', /^(session|reply|tts)/],
    ];
    const categoryOf = (key: string) => CATEGORY_PATTERNS.find(([, re]) => re.test(key))?.[0] || '其他';
    // P0 装配修复（模型实证 2026-11-03："目录里登记了、工具里没有调用入口"）：
    // 目录只列"装配链完整且对当前上下文可见"的能力——无 handler、hidden（owner/config/permission/
    // session.clear）、searchable 未开检索（chat.reply/help/file.delete）、有意不装配的（tts.speak）
    // 一律不列，与 agent loadout 同源（例外：owner 上下文放行只读的 owner.model.list）。
    const allCapabilities = orchestrationEnforcer.listCapabilities();
    const isOwnerContext = isOwner(invocation.request.user.qq, getConfig().bot.ownerQQs);
    let descriptors = filterCatalogDescriptors(allCapabilities, {
      hasHandler: (id) => Boolean(orchestrationEnforcer.getCapabilityHandler(id)),
      isHiddenFromModel: (id) => {
        const descriptor = allCapabilities.find((item) => item.id === id);
        const configuredExposure = getConfig().toolRegistry?.exposure?.[id] as 'core' | 'domain' | 'searchable' | 'hidden' | undefined;
        const exposure = inferCapabilityToolExposure(descriptor || ({ id } as any), configuredExposure)
          ?? inferExposure(id, descriptor?.enabled !== false, (descriptor?.riskLevel as 'low' | 'medium' | 'high' | 'critical') || 'low');
        if (exposure === 'hidden') return true;
        // searchable 且未开工具检索 = 默认 loadout 拿不到，目录同样不列（chat.reply/help/file.delete 等）。
        return exposure === 'searchable'
          && !String(id).startsWith('mcp.')
          && getConfig().toolRegistry?.toolSearchEnabled !== true;
      },
      isOwnerContext,
    });
    if (category) descriptors = descriptors.filter((d) => categoryOf(String(d.id)) === category);
    if (keyword) {
      descriptors = descriptors.filter((d) =>
        `${d.id} ${d.name} ${d.description || ''}`.toLowerCase().includes(keyword));
    }
    // MCP roots are appended after built-ins/plugins. Put them first before any budget cut.
    descriptors = prioritizeMcpCatalogDescriptors(descriptors);
    // P2-MCP（D19）：子项命中渲染为「根工具 → 子项」并给出精确 action 名（≤10 行，防膨胀）。
    const mcpLines = keyword
      ? mcpSearchIndex()
        .filter((entry) => `${entry.rootId} ${entry.childName} ${entry.displayName || ''} ${entry.summary}`.toLowerCase().includes(keyword))
        .slice(0, 10)
        .map((entry) => `- ${entry.rootId} → ${entry.childName}${entry.displayName ? `（${entry.displayName}）` : ''}：${entry.summary}｜调用 ${entry.rootId} 并传 action=${entry.childName}`)
      : [];
    const renderedLines = descriptors.map((d) => {
      // enabled 语义与 loadout 同源（实测障碍 #1 修复，2026-11-07）：目录读 descriptor 的有效值
      // （内置=覆盖后默认；MCP 根=覆盖 ?? false 默认 deny），不再读原始 override——否则默认 deny 的
      // MCP 根在目录里不带「已停用」标记，模型会看到「目录有、工具无」的矛盾。
      const enabled = d.enabled !== false;
      // 流程编排：目录行尾链标记（发现时可见；紧凑形式 >2 步截断）。
      const flowMarker = formatFlowCatalogMarker(String(d.id), getConfig().orchestration?.capabilityFlows || {});
      const known = DEDICATED_CAP_PAGES.has(String(d.id));
      return `- ${d.id}（${d.name}）：${String(d.description || '').slice(0, 80)}${d.presentationHint ? '【展示方式推荐：' + String(d.presentationHint).slice(0, 600) + '】' : ''}${known ? '［有专属配置页］' : ''}${flowMarker}${enabled ? '' : '［已停用］'}`;
    });
    // 当前 66 项能力全文约 4.3k 字符，远低于 12k 预算；不再按固定 40 行硬截断。
    const fitted = fitCatalogLines(renderedLines);
    const lines = fitted.lines;
    const omittedHint = fitted.omitted
      ? `\n（目录较长：当前显示 ${lines.length}/${descriptors.length} 项，另有 ${fitted.omitted} 项未显示；请用 keyword 或 category 缩小检索范围。）`
      : '';
    const text = lines.length || mcpLines.length
      ? `可用能力目录（${descriptors.length} 项${mcpLines.length ? `，另含 ${mcpLines.length} 个 MCP 子操作` : ''}）：\n${[...lines, ...mcpLines].join('\n')}${omittedHint}`
      : '没有匹配的能力。';
    return {
      jobId: invocation.plan.planId, stepId: invocation.step.id, status: 'success',
      outputs: [{ kind: 'text', text, priority: 10, mergeable: true }],
    };
  }));
  // Harness Memory Layer：内部记忆技能 handler——只对 Agent 暴露（descriptor internal=true，
  // 用户目录/help/命令均过滤）。作用域由服务端绑定，模型传越权参数 → forbidden_scope（见 memory-search-handler.ts）。
  orchestrationHandlers.set('memory.search', createMemorySearchHandler({
    memoryService,
    getConfig,
    resolveBotId: () => String(getConfig().bot.botQqId || adapter.selfQqId || 'unknown'),
  }));
  orchestrationHandlers.set('job.cancel', new RuntimeAdapterCapabilityHandler(async (invocation) => {
    const args = (invocation.step.args || {}) as Record<string, unknown>;
    const jobIdArg = String(args.jobId || '').trim();
    let pendingIds = jobIdArg ? [jobIdArg] : toolJobRuntime.snapshot()
      .filter((job) => job.status === 'queued' || job.status === 'running')
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .map((job) => job.jobId);
    if (!jobIdArg) {
      // 无 jobId 时按会话范围过滤（同 session 的未完成任务）
      const sessionKey = invocation.request.chat.type === 'group'
        ? `group:${invocation.request.chat.groupId}:${invocation.request.user.qq}`
        : `private:${invocation.request.user.qq}`;
      const session = agentSessions.load(sessionKey);
      const sessionPending = (session?.pendingJobs || []).map((p) => p.jobId);
      pendingIds = pendingIds.filter((id) => !sessionPending.length || sessionPending.includes(id));
    }
    if (!pendingIds.length) {
      return {
        jobId: invocation.plan.planId, stepId: invocation.step.id, status: 'success',
        outputs: [{ kind: 'text', text: '当前没有进行中的异步任务，无需取消。', priority: 10, mergeable: true }],
      };
    }
    const lines = [];
    for (const id of pendingIds.slice(0, 5)) {
      const record = toolJobRuntime.cancel(id, String(args.reason || '用户要求取消'));
      const status = record?.status || 'unknown';
      const friendly = status === 'cancelled'
        ? `已取消任务 ${id}`
        : status === 'queued' || status === 'running'
          ? `任务 ${id} 已请求取消（${status}）`
          : `任务 ${id} 当前状态为 ${status}，无需取消`;
      lines.push(friendly);
    }
    return {
      jobId: invocation.plan.planId, stepId: invocation.step.id, status: 'success',
      outputs: [{ kind: 'text', text: lines.join('\n'), priority: 10, mergeable: true }],
    };
  }));
  orchestrationHandlers.set('image.stitch', new ImageStitchCapabilityHandler({
    getConfig,
    generatedFileDir,
    uploadFile: uploadGeneratedFile,
  }));
  orchestrationHandlers.set('file.delete', new FileDeleteCapabilityHandler(managedArtifacts, (record) => auditService.append(record as any)));
  orchestrationHandlers.set('file.list', new RuntimeAdapterCapabilityHandler(async (invocation) => {
    const files = fileIndex?.list(invocation.request.chat.type, invocation.request.chat.groupId, invocation.request.user.qq, 10) || [];
    const artifacts = managedArtifacts.list(artifactScope(invocation), 10);
    const lines = [
      ...files.map((item: any) => `- ${item.code || item.fileId || '-'}: ${item.name || '文件'}`),
      ...artifacts.map((item) => `- ${item.artifactId}: ${item.name}`),
    ];
    const text = lines.length
      ? ['最近文件:', ...lines].join('\n')
      : '当前没有可读取的文件记录。';
    return {
      jobId: invocation.plan.planId, stepId: invocation.step.id, status: 'success',
      outputs: [{ kind: 'text', text, priority: 10, mergeable: true }],
    };
  }));
  orchestrationHandlers.set('file.read', new RuntimeAdapterCapabilityHandler(async (invocation) => {
    const event = { message_id: '', group_id: invocation.request.chat.groupId, user_id: invocation.request.user.qq, message: [], raw_message: invocation.request.text } as unknown as NapcatMessageEvent;
    const baseFiles = (invocation.request.attachments || []).filter((item: any) => item.kind === 'file').map((item: any) => ({
      type: 'file', file: item.file || item.ref, url: item.url, name: item.name || 'file', size: Number(item.size || 0), mime: String(item.mime || 'application/octet-stream'),
    })) as FileReference[];
    const decision = { kind: 'command', command: 'fileRead', args: invocation.request.text, commandText: invocation.request.text } as any;
    const outcome = await handleFileReadCommand(runtimeAdapterOptions, decision, event, invocation.request.chat.type, invocation.request.user.qq, undefined, null, baseFiles, `orchestration:${invocation.request.requestId}`);
    if (outcome.message) return handlerFailure(invocation, outcome.message);
    return registerResultArtifacts(invocation, executionFromBotResult(invocation, outcome.result));
  }));

  // R16：有专属后台配置页的能力（能力目录里标注用）。
  const DEDICATED_CAP_PAGES = new Set(['image.generate', 'image.edit', 'image.interrogate', 'audio.music.generate', 'tts.speak', 'file.read', 'file.list', 'memory.search', 'web.search', 'browser.render', 'code.render', 'report.render']);
  // R13：Suno 迟到投递——等待超时但远端任务仍在跑时不丢弃，登记后由轮询补投。
  const sunoLateDeliveries = new Map<string, { invocation: import('../../../packages/orchestration/src/index.js').CapabilityInvocation; composed?: unknown; rawUserText: string; registeredAt: number; delivered: boolean; jobId?: string }>();
  const registerSunoLateDelivery = (taskId: string, input: { invocation: import('../../../packages/orchestration/src/index.js').CapabilityInvocation; composed?: unknown; rawUserText: string }) => {
    // 把 tool job 绑定到迟到投递，发送成功后 markDelivered，和恢复通道共享同一幂等账本。
    const job = toolJobRuntime?.snapshot().find((record) => record.externalTaskIds.includes(taskId));
    sunoLateDeliveries.set(taskId, { ...input, registeredAt: Date.now(), delivered: false, ...(job?.jobId ? { jobId: job.jobId } : {}) });
  };
  // R15/C-4+V-2②：迟到投递轮询器——每 60s 探测已登记任务；幂等与取消前置：
  // 已投递/超龄(>1h)登记直接清掉；投递走 deliverExternalOutputs→onExternalDeliver
  // →sendAgentOutcome（复用出站队列）。与 resume 恢复通道按 jobId 幂等互斥。
  const SUNO_LATE_DELIVERY_MAX_AGE_MS = 60 * 60 * 1000;
  const pollSunoLateDeliveries = async (): Promise<void> => {
    for (const [taskId, entry] of [...sunoLateDeliveries.entries()]) {
      if (entry.delivered) { sunoLateDeliveries.delete(taskId); continue; }
      if (Date.now() - entry.registeredAt > SUNO_LATE_DELIVERY_MAX_AGE_MS) {
        sunoLateDeliveries.delete(taskId);
        logger.warn('suno late delivery expired', { taskId, ageMs: Date.now() - entry.registeredAt });
        continue;
      }
      try {
        if (entry.jobId) {
          const currentJob = toolJobRuntime.get(entry.jobId);
          if (currentJob?.deliveredAt || currentJob?.status === 'cancelled') {
            sunoLateDeliveries.delete(taskId);
            continue;
          }
        }
        const probe = await orchestrationEnforcer.probeExternalTask('audio.music.generate', taskId);
        if (probe?.status !== 'success') continue;
        await orchestrationEnforcer.deliverExternalOutputs(entry.invocation, (probe.outputs || []) as any, { source: 'suno_late_delivery' });
        if (entry.jobId) toolJobRuntime.markDelivered(entry.jobId);
        entry.delivered = true;
        sunoLateDeliveries.delete(taskId);
        logger.info('suno late delivery completed', { taskId, userId: entry.invocation.request.user.qq });
      } catch (error) {
        logger.warn('suno late delivery poll failed', { taskId, error: String((error as Error)?.message || error) });
      }
    }
  };
  const sunoLateDeliveryTimer = setInterval(() => { void pollSunoLateDeliveries(); }, 60_000);
  sunoLateDeliveryTimer.unref?.();
  // 会话收尾固化（auto-compact 式）：session.clear（编排 enforce 命令路径）与 /clear 旧命令路径共用。
  // 会话真身在 agentSessions（Agent 主运行时）；旧引擎 turns 仅作回退；memory 关闭时空操作。
  const consolidateSessionMemory = async (input: {
    sessionId: string;
    chatType: 'group' | 'private';
    groupId?: number | string;
    userId: number | string;
    legacyTurns?: Array<{ role: 'system' | 'user' | 'assistant'; content: unknown }>;
  }): Promise<void> => {
    try {
      const memoryCfg = getConfig().orchestration.memory;
      const agentMessages = agentSessions.load(input.sessionId)?.messages || [];
      logger?.info('会话收尾固化触发', { sessionId: input.sessionId, agentMessages: agentMessages.length, legacyTurns: input.legacyTurns?.length || 0, enabled: memoryCfg.enabled, autoIngest: memoryCfg.autoIngest });
      if (!memoryCfg.enabled || !memoryCfg.autoIngest) return;
      const turns = agentMessages.length
        ? agentMessages.map((m) => ({ role: m.role, content: String(m.content ?? '') }))
        : (input.legacyTurns || []);
      const messages = turns
        .filter((turn) => turn.role === 'user' || turn.role === 'assistant')
        .map((turn) => ({
          role: (turn.role === 'assistant' ? 'assistant' : 'user') as 'assistant' | 'user',
          text: String(typeof turn.content === 'string' ? turn.content : JSON.stringify(turn.content ?? '')).slice(0, 4000),
          userId: String(input.userId || ''),
        }))
        .filter((item) => item.text.trim() && !item.text.includes('【Miobot 问题上报】'));
      if (messages.length < 2) return;
      const outcome = await memoryService.summarizeSession({
        botId: String(getConfig().bot.botQqId || adapter.selfQqId || 'unknown'),
        chatType: input.chatType,
        groupId: input.groupId === undefined ? undefined : String(input.groupId),
        userId: String(input.userId || ''),
        messages,
      });
      if (outcome.ok) logger?.info('会话收尾摘要已写入记忆库', { sessionId: input.sessionId, summaryChars: outcome.summaryChars });
      else if (outcome.error !== 'not_enough_turns') logger?.warn('会话收尾摘要失败（不影响清屏）', { sessionId: input.sessionId, error: outcome.error });
    } catch (error) {
      logger?.warn('会话收尾固化异常（不影响清屏）', { error: String((error as Error)?.message || error) });
    }
  };
  // 清理回调默认直接删除；Agent host 创建后替换为会等待 Shadow 回合收尾的版本。
  // orchestrationEnforcer 在 agentHost 之前装配，所以这里用可更新闭包避免初始化顺序问题。
  let waitAgentSession = async (_sessionId: string): Promise<void> => undefined;
  let clearAgentSession = async (sessionId: string): Promise<void> => {
    agentSessions.delete(sessionId);
  };

  const orchestrationEnforcer = new OrchestrationEnforcer({
    onSessionClear: async (input) => {
      await waitAgentSession(input.sessionId);
      await consolidateSessionMemory(input);
    },
    clearAgentSession: (sessionId) => clearAgentSession(sessionId),
    // 目录能力标注：主脑看目录就知道每个模型「能干什么、结论从哪来」，不用靠猜名字。
    describeModelCapability: (model, nodeIndex) => {
      // 能力记忆写入的是 toModelNodes() 生成的节点（含 credentialFingerprint）。
      // 查询必须使用同一份转换，否则 learned-call 会因为 key 不同而丢失。
      const node = toModelNodes(getConfig())[nodeIndex];
      const resolved = getRegistry().resolve(model, node);
      return { operations: resolved.operations, source: resolved.source };
    },
    // 能力记忆写入口（2026-11-16）：主脑判定「这个模型能干什么」后落库，
    // 加新模型不再需要改 profiles.ts。
    registerModelCapability: {
      isOwnerUser: (qq) => isOwner(qq, getConfig().bot.ownerQQs),
      locate: (model, nodeIndex) => {
        const cfg = getConfig();
        const nodes = toModelNodes(cfg);
        const hits: Array<{ nodeIndex: number; model: string; node?: { baseUrl?: string; dialect?: string } }> = [];
        if (nodeIndex !== undefined) {
          const node = nodes[nodeIndex];
          const matched = (node?.models || []).some((m) => String(m || '').trim() === model);
          if (node) hits.push({ nodeIndex, model, ...(matched ? { node } : {}) });
          return hits;
        }
        for (let i = 0; i < nodes.length; i += 1) {
          const node = nodes[i];
          if (!(node?.models || []).some((m) => String(m || '').trim() === model)) continue;
          hits.push({ nodeIndex: i, model, node });
        }
        return hits;
      },
      remember: ({ model, nodeIndex, operations, note }) => {
        const cfg = getConfig();
        const nodes = toModelNodes(cfg);
        const targets: Array<{ nodeIndex: number; model: string; node?: { baseUrl?: string; dialect?: string } }> = [];
        if (nodeIndex !== undefined) {
          const node = nodes[nodeIndex];
          if (node) targets.push({ nodeIndex, model, node });
        } else {
          for (let i = 0; i < nodes.length; i += 1) {
            const node = nodes[i];
            if (!(node?.models || []).some((m) => String(m || '').trim() === model)) continue;
            targets.push({ nodeIndex: i, model, node });
          }
        }
        for (const target of targets) {
          getRegistry().rememberJudgement(target.node, model, operations as any[], note || 'model.capability.set');
        }
        modelCapabilityStore.flush();
        if (targets.length) logger.info('模型能力已登记', { model, operations, nodeIndexes: targets.map((t) => t.nodeIndex) });
        return { updated: targets.map((t) => ({ nodeIndex: t.nodeIndex, model: t.model })) };
      },
    },
    registerSunoLateDelivery,
    onExternalDeliver: async (invocation, result) => {
      // R13：迟到投递的发送——复用 sendAgentOutcome 的发送队列与 ReplyPlan 处理。
      const chatType = invocation.request.chat.type === 'group' ? 'group' : 'private';
      const groupId = invocation.request.chat.type === 'group' ? invocation.request.chat.groupId : undefined;
      const userId = invocation.request.user.qq;
      const replyPlan = (result as { replyPlan?: unknown }).replyPlan as import('../../../packages/orchestration/src/index.js').ReplyPlan | undefined;
      await runtime.sendAgentOutcome({
        chatType,
        ...(groupId !== undefined ? { groupId } : {}),
        userId,
        ...(result.text ? { text: String(result.text) } : {}),
        ...(replyPlan ? { replyPlan } : {}),
        reason: 'suno_late_delivery',
      });
    },
    getConfig,
    app,
    client,
    approvalRuntime,
    pendingJobs: pendingJobStore,
    voiceService,
      sunoHistory: sunoSongHistory,
    // P2(方案 6-P2)：suno composer 出口接 purpose = 'suno' 的用途级备用。
    fallback: modelFallback,
    // 批 3（2026-11-06 拍板）：Suno 歌词 400 审核修复（复用 sanitize 修复模型，歌词专用提示约束）。
    sunoRepairLyrics: async ({ lyrics }) => sanitizeCall(lyrics, { systemHint: SUNO_LYRICS_SYSTEM_HINT }),
    logger,
    featureGate,
    handlers: orchestrationHandlers,
    trace: (trace) => traceWriter.append(trace),
    // T2.8：崩溃恢复对账——Suno 查 statusPath，ComfyUI 查 /history/{promptId}；
    // 成功则带回输出补投递，未完成/失败维持 interrupted（防双计费不重放）。
    externalTaskProbe: async ({ capability, taskId }) => {
      const cfg = getConfig();
      if (capability.startsWith('audio.music')) {
        if (!cfg.orchestration.suno.enabled) return undefined;
        const client = new SunoClient({
          baseUrl: cfg.orchestration.suno.baseUrl,
          apiKey: cfg.orchestration.suno.apiKey,
          model: cfg.orchestration.suno.model,
          requestMode: cfg.orchestration.suno.requestMode,
          callbackUrl: cfg.orchestration.suno.callbackUrl,
          createPath: cfg.orchestration.suno.createPath,
          statusPath: cfg.orchestration.suno.statusPath,
          authHeader: cfg.orchestration.suno.authHeader,
          authPrefix: cfg.orchestration.suno.authPrefix,
          timeoutMs: cfg.orchestration.suno.timeoutMs,
          pollIntervalMs: cfg.orchestration.suno.pollIntervalMs,
        });
        try {
          const task = await client.get(taskId);
          if (task.status === 'success') {
            // 与 SunoCapabilityHandler 同款映射：Suno 原始输出 → 编排 ExecutionOutput。
            const outputs = task.outputs
              .filter((item) => Boolean(item.url))
              .map((item) => ({
                kind: 'audio' as const,
                url: item.url,
                priority: 10,
                mergeable: false,
                meta: { title: item.title, lyrics: item.lyrics, audioId: item.audioId, duration: item.duration, provider: 'suno-official' },
              }));
            return outputs.length ? { status: 'success' as const, outputs } : { status: 'failed' as const, error: 'suno_task_no_audio' };
          }
          if (task.status === 'failed') return { status: 'failed' as const, error: 'suno_task_failed' };
          return { status: 'running' as const };
        } catch { return undefined; }
      }
      if (capability.startsWith('image.')) {
        const node = cfg.llm.apiKeys?.[cfg.llm.imageNodeIndex];
        if (!node || node.kind !== 'comfyui') return undefined;
        try {
          const probed = await probeComfyUiPrompt({ baseUrl: node.baseUrl, apiKey: node.key, headers: node.headers, promptId: taskId, timeoutMs: 30000 });
          if (probed.status !== 'success') return { status: probed.status, error: probed.error };
          const outputs = probed.images.map((image) => ({ kind: 'image' as const, url: `data:${image.mime};base64,${image.buffer.toString('base64')}` }));
          return outputs.length ? { status: 'success' as const, outputs } : { status: 'running' as const };
        } catch { return undefined; }
      }
      if (capability.startsWith('video.')) {
        const nodeIndex = cfg.llm.videoNodeIndex;
        const node = cfg.llm.apiKeys?.[nodeIndex];
        if (!node || node.kind === 'comfyui') return undefined;
        try {
          const probed = await client.probeVideo(nodeIndex, taskId, 30000);
          if (probed.status === 'running') return { status: 'running' as const };
          if (probed.status === 'failed' || probed.status === 'expired') return { status: 'failed' as const, error: probed.error || `video_task_${probed.status}` };
          const outputs = (probed.videos || [])
            .filter((video) => Boolean(String(video.data || '').trim()))
            .map((video) => ({
              kind: 'video' as const,
              url: video.kind === 'base64' ? `data:${video.mimeType || 'video/mp4'};base64,${video.data}` : video.data,
              priority: 8,
              mergeable: true,
              meta: { requestId: video.requestId, mimeType: video.mimeType },
            }));
          return outputs.length ? { status: 'success' as const, outputs } : { status: 'running' as const };
        } catch { return undefined; }
      }
      return undefined;
    },
  });
  // The handler is passed into the initial handler map above; this second
  // registration also installs its descriptor into the live capability
  // registry, which is what builds the Agent tool binding.
  orchestrationEnforcer.registerCapability(MODEL_PROBE_CAPABILITY_DESCRIPTOR, modelProbeHandler);
  // HTTP descriptor 本身也必须进入 registry；只塞 handler 会让 listCapabilities() 看不到它们，
  // Agent loadout 随后把没有 descriptor 的能力过滤掉。
  for (const descriptor of httpRegistry.list()) {
    const capability = httpRegistry.toCapabilityDescriptor(descriptor.id) as CapabilityDescriptor | undefined;
    const handler = orchestrationHandlers.get(descriptor.id);
    if (capability && handler) orchestrationEnforcer.registerCapability(capability, handler);
  }
  logger.info('http capability descriptors registered', { count: httpRegistry.list().length });
  // 编排器就绪后接入能力默认配额解析（featureGate 先于 enforcer 创建，用闭包晚绑定）。
  describeCapabilityForGate = (id) => orchestrationEnforcer.describeCapabilityForGate(id);
  let capabilityPluginReloader: ReturnType<typeof createCapabilityPluginReloader> | undefined;
  let capabilityPluginsReady: Promise<void> = Promise.resolve();
  let botStopping = false;
  // T4.2：插件目录加载（dataDir/capabilities/*.mjs，工厂 (ctx) => {descriptor, handler}）；
  // 清单 plugins.json 供 web 面板进程展示（面板可见）。单个失败只告警不拖垮动动。
  capabilityPluginsReady = (async () => {
    const capabilitiesDir = path.join(dataDir, 'capabilities');
    // 内置插件目录兜底：部署脚本通常会把 plugins/*.mjs 复制到 dataDir/capabilities；
    // 如果直接运行源码或漏跑部署钩子，启动时也自动补装，且不覆盖已有同名插件。
    const bundledPluginsDir = path.resolve(process.env.MIOBOT_BUNDLED_PLUGINS_DIR || path.join(process.cwd(), 'plugins'));
    try {
      const entries = await fs.readdir(bundledPluginsDir);
      await fs.mkdir(capabilitiesDir, { recursive: true });
      for (const file of entries.filter((name) => name.endsWith('.mjs')).sort()) {
        const target = path.join(capabilitiesDir, file);
        try { await fs.access(target); } catch {
          await fs.copyFile(path.join(bundledPluginsDir, file), target);
          logger.info('内置能力插件已安装', { file, target });
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') logger.warn('内置能力插件安装检查失败', { error: String((error as Error)?.message || error) });
    }
    capabilityPluginReloader = createCapabilityPluginReloader(capabilitiesDir, { getConfig, client, logger, dataDir }, (plugin) => {
      orchestrationEnforcer.registerCapability(plugin.descriptor, plugin.handler);
    }, (capabilityId) => {
      orchestrationEnforcer.unregisterCapability(capabilityId);
    }, { logger });
    const manifest = await capabilityPluginReloader.reload();
    capabilityPluginReloader.watch();
    if (manifest.length) logger.info('能力插件加载完成', { count: manifest.length, manifestFile: pluginManifestPath(capabilitiesDir) });
  })().catch((error) => {
    logger.warn('能力插件目录加载异常', { error: String((error as Error)?.message || error) });
  });
  // P2/P3-MCP：MCP servers——McpServerManager 接管（树形根工具：一服务器一根、预算按根计、默认 deny；
  // 状态机 / 目录缓存失效 / 配置 diff 热重载，方案 §4.1/§4.3）。reload() 幂等（无变化 no-op）。
  // P3：OAuth 凭据存储（独立 secret 文件，不进 config.json）+ 状态快照（面板进程读取）+
  // 即时热重载通道（watch config.json 与 mcp-trigger.json——面板保存/OAuth 完成秒级生效，30s 巡检兜底）。
  const mcpCredentialStore = new McpCredentialStore({
    filePath: process.env.MIOBOT_MCP_CREDENTIALS_FILE || path.join(dataDir, 'mcp-credentials.json'),
    logger,
  });
  // L2（2026-11-10，box MCP 接入）：指南按需递送——模型 action=guide 时才读全文。
  // 解析顺序：dataDir/mcp-guides/<id>.md（用户可改，优先）→ 仓库 docs（内置兜底，box 预设对应 BOX-MCP-GUIDE.md）。
  // 同步读：registerRoot 在连接路径上调用，避免与异步拷贝竞态。
  const bundledGuidesDir = path.resolve(process.env.MIOBOT_BUNDLED_GUIDES_DIR || path.join(process.cwd(), 'docs'));
  const resolveMcpGuide = (serverId: string): string | undefined => {
    const targets = [
      path.join(dataDir, 'mcp-guides', `${serverId}.md`),
      path.join(bundledGuidesDir, `${serverId}.md`),
      ...(serverId === 'box' ? [path.join(bundledGuidesDir, 'BOX-MCP-GUIDE.md')] : []),
    ];
    for (const target of targets) {
      try { return readFileSync(target, 'utf8'); } catch { /* 试下一个 */ }
    }
    return undefined;
  };
  const mcpManager = new McpServerManager({
    getConfig,
    registerCapability: (descriptor, handler) => orchestrationEnforcer.registerCapability(descriptor, handler),
    unregisterCapability: (capabilityId) => orchestrationEnforcer.unregisterCapability(capabilityId),
    logger,
    credentialStore: mcpCredentialStore,
    statusFilePath: path.join(dataDir, 'mcp-status.json'),
    guideResolver: resolveMcpGuide,
  });
  mcpSearchIndex = () => mcpManager.searchIndex();
  void mcpManager.reload().catch((error) => logger.warn('MCP 初始装配失败', { error: String((error as Error)?.message || error) }));
  // 句柄保留：stop() 时关闭 watch 与巡检定时器，配合 mcpManager.close()（断开 stdio 子进程/通知流）——
  // 否则停机后 fs.watch 句柄泄漏、stdio 子进程残留。
  const mcpWatchCloser = mcpManager.watchDataFiles({
    configPath: options.configFilePath || process.env.MIOBOT_CONFIG_FILE || path.join(dataDir, 'config.json'),
    triggerPath: path.join(dataDir, 'mcp-trigger.json'),
  });
  const mcpPollTimer = setInterval(() => {
    void mcpManager.reload()
      .then(() => mcpManager.refreshStale())
      .catch((error) => logger.warn('MCP 巡检失败', { error: String((error as Error)?.message || error) }));
  }, 30_000);
  mcpPollTimer.unref();

  const memoryActionFile = process.env.MIOBOT_MEMORY_ACTION_FILE || path.join(dataDir, 'orchestration-memory-actions.jsonl');
  const memoryResultFile = process.env.MIOBOT_MEMORY_RESULT_FILE || path.join(dataDir, 'orchestration-memory-results.json');
  const memoryActionConsumer = new MemoryActionConsumer({
    actionFile: memoryActionFile,
    resultFile: memoryResultFile,
    processedFile: path.join(dataDir, 'orchestration-memory-actions.done.json'),
    logger,
    onAction: async (action) => {
      const botId = String(action.botId || getConfig().bot.botQqId || adapter.selfQqId || 'unknown');
      if (action.type === 'list') {
        const namespaces = (await memoryService.listNamespaces()).filter((item) =>
          (!action.botId || String(item.namespace.botId) === String(action.botId))
          && (!action.groupId || String(item.namespace.groupId || '') === String(action.groupId))
          && (!action.userId || String(item.namespace.userId || '') === String(action.userId)));
        return { ok: true, namespaces };
      }
      if (action.type === 'search') {
        if (!action.chatType || !action.userId) throw new Error('memory_search_scope_required');
        const result = await memoryService.retrieve({
          botId,
          chatType: action.chatType,
          groupId: action.groupId,
          userId: String(action.userId),
          query: String(action.query || ''),
        });
        return { ok: true, result };
      }
      if (action.type === 'clear_group') {
        if (!action.groupId) throw new Error('memory_group_id_required');
        await memoryService.clearNamespace({ kind: 'group', botId, groupId: String(action.groupId) });
        return { ok: true, cleared: 'group_and_personal_group' };
      }
      if (action.type === 'clear_user') {
        if (!action.userId) throw new Error('memory_user_id_required');
        const removed = await memoryService.clearUser(botId, String(action.userId), action.groupId);
        return { ok: true, removed };
      }
      if (action.type === 'retention_now') {
        // admin 手动触发：force 跳过调度节流（面板"立即清理"不应被 cleanupIntervalDays 挡住）。
        const result = await memoryService.retentionCleanup({ dryRun: action.dryRun === true, backup: true, force: true });
        return { ok: true, ...result };
      }
      if (action.type === 'observer_stats') {
        return { ok: true, observer: memoryObserver.statsSnapshot(), retention: await memoryService.retentionState() };
      }
      throw new Error('memory_action_unknown');
    },
  });
  void memoryActionConsumer.start().catch((error) => logger.warn('记忆管理消费者动动失败', { error: String((error as Error)?.message || error) }));
  const capabilityTestActionFile = process.env.MIOBOT_CAPABILITY_TEST_ACTION_FILE || path.join(dataDir, 'orchestration-capability-test-actions.jsonl');
  const capabilityTestResultFile = process.env.MIOBOT_CAPABILITY_TEST_RESULT_FILE || path.join(dataDir, 'orchestration-capability-test-results.json');
  const capabilityTestConsumer = new CapabilityTestActionConsumer({
    actionFile: capabilityTestActionFile,
    resultFile: capabilityTestResultFile,
    processedFile: path.join(dataDir, 'orchestration-capability-test-actions.done.json'),
    logger,
    onAction: (action) => orchestrationEnforcer.testCapability(action),
  });
  void capabilityTestConsumer.start().catch((error) => logger.warn('能力测试消费者动动失败', { error: String((error as Error)?.message || error) }));
  // 节点延迟主动检测消费者：面板「测延迟」→ JSONL 动作 → 逐动用节点发最小 ping。
  const nodeLatencyConsumer = new NodeLatencyActionConsumer({
    actionFile: process.env.MIOBOT_NODE_LATENCY_ACTION_FILE || path.join(dataDir, 'node-latency-actions.jsonl'),
    resultFile: process.env.MIOBOT_NODE_LATENCY_RESULT_FILE || path.join(dataDir, 'node-latency-results.json'),
    processedFile: path.join(dataDir, 'node-latency-actions.done.json'),
    logger,
    onAction: async () => {
      const startedAt = Date.now();
      const nodes = toModelNodes(getConfig());
      const results = await probeAllNodes(client, nodes, 10000);
      return { results, durationMs: Date.now() - startedAt };
    },
  });
  void nodeLatencyConsumer.start().catch((error) => logger.warn('节点延迟检测消费者动动失败', { error: String((error as Error)?.message || error) }));
  const agentUserRole = (cfg: AppConfig, userId?: string | number): UserRole => {
    const id = String(userId ?? '');
    if ((cfg.bot.ownerQQs || []).map(String).includes(id)) return 'owner';
    if ((cfg.orchestration.approval.adminQqIds || []).map(String).includes(id)) return 'admin';
    return 'user';
  };

  // R5.1：先只把信息型/只读能力暴露给 Agent Runtime。生成、发送、删除和配置类工具
  // 仍由旧链路独占，直到新发送层能完整承接 ReplyPlan、审批和异步任务。
  type AgentToolQueueEntry = {
    job: ToolJobRecord;
    run: (signal: AbortSignal) => Promise<ToolResult>;
    timeoutMs: number;
  };
  type AgentToolQueueState = { activeJobId?: string; pending: AgentToolQueueEntry[] };
  const agentToolQueues = new Map<string, AgentToolQueueState>();
  const agentToolJobLifecycle = new Map<string, { key: string; executionSettled: boolean; deliverySettled: boolean }>();
  const agentToolQueueKey = (sessionKey: string, toolName: string) => sessionKey + '\u0000' + toolName;
  let toolJobRuntime!: ToolJobRuntime;
  const startQueuedAgentToolJob = (key: string): void => {
    const state = agentToolQueues.get(key);
    if (!state || state.activeJobId) return;
    let next: AgentToolQueueEntry | undefined;
    while (state.pending.length && !next) {
      const candidate = state.pending.shift();
      if (candidate && toolJobRuntime.get(candidate.job.jobId)?.status === 'queued') next = candidate;
    }
    if (!next) {
      agentToolQueues.delete(key);
      return;
    }
    state.activeJobId = next.job.jobId;
    logger.info('异步工具任务出队', { toolName: next.job.toolName, jobId: next.job.jobId, queued: state.pending.length });
    void toolJobRuntime.run(next.job.jobId, next.run, next.timeoutMs);
  };
  const advanceAgentToolQueueIfSettled = (jobId: string): void => {
    const lifecycle = agentToolJobLifecycle.get(jobId);
    if (!lifecycle || !lifecycle.executionSettled || !lifecycle.deliverySettled) return;
    agentToolJobLifecycle.delete(jobId);
    const state = agentToolQueues.get(lifecycle.key);
    if (state?.activeJobId === jobId) state.activeJobId = undefined;
    startQueuedAgentToolJob(lifecycle.key);
  };
  const agentJobDeadLetterFile = process.env.MIOBOT_AGENT_JOB_DEAD_LETTER_FILE || path.join(dataDir, 'agent-tool-job-dead-letters.json');
  const recordAgentJobDeadLetter = (job: ToolJobRecord, reason: string): void => {
    try {
      let records: unknown[] = [];
      try {
        const parsed = JSON.parse(readFileSync(agentJobDeadLetterFile, 'utf8'));
        if (Array.isArray(parsed?.records)) records = parsed.records;
      } catch { /* first run */ }
      records.push({ jobId: job.jobId, toolName: job.toolName, callId: job.callId, sessionKey: job.sessionKey, reason, createdAt: job.createdAt, deadLetteredAt: new Date().toISOString() });
      mkdirSync(path.dirname(agentJobDeadLetterFile), { recursive: true });
      const temp = agentJobDeadLetterFile + '.tmp';
      writeFileSync(temp, JSON.stringify({ version: 1, records: records.slice(-200) }, null, 2), 'utf8');
      try { renameSync(temp, agentJobDeadLetterFile); } catch { writeFileSync(agentJobDeadLetterFile, JSON.stringify({ version: 1, records: records.slice(-200) }, null, 2), 'utf8'); }
    } catch (error) {
      logger.warn('agent job dead-letter write failed', { jobId: job.jobId, error: String((error as Error)?.message || error) });
    }
  };
  const resumedAgentJobs = createAgentJobResumeRetryController({
    maxAttempts: Math.max(1, Math.trunc(Number(process.env.MIOBOT_AGENT_JOB_RESUME_MAX_ATTEMPTS) || 5)),
    baseDelayMs: Math.max(0, Math.trunc(Number(process.env.MIOBOT_AGENT_JOB_RESUME_RETRY_DELAY_MS) || 5000)),
    maxDelayMs: Math.max(1000, Math.trunc(Number(process.env.MIOBOT_AGENT_JOB_RESUME_RETRY_MAX_DELAY_MS) || 60_000)),
    onExhausted: ({ jobId, attempts }) => {
      const job = toolJobRuntime.get(jobId);
      if (job && !job.deliveredAt && job.status !== 'cancelled') recordAgentJobDeadLetter(job, `resume_retry_exhausted:${attempts}`);
      logger.warn('agent tool job resume retries exhausted', { jobId, attempts });
    },
  });
  // Assigned after resumeAgentJob is assembled; ToolJobRuntime may complete a
  // fast job before the adapter has opened, so keep the callback replaceable.
  let queueAgentJobResume: (job: ToolJobRecord, onSettled?: () => void) => void = () => undefined;
  toolJobRuntime = new ToolJobRuntime({
    filePath: process.env.MIOBOT_TOOL_JOB_FILE || path.join(dataDir, 'agent-tool-jobs.json'),
    maxRecords: 2000,
    onComplete: (job) => {
      if (job.status === 'queued') return;
      const queueKey = agentToolQueueKey(job.sessionKey, job.toolName);
      const state = agentToolQueues.get(queueKey);
      // A cancelled queued entry never owned the session slot; remove it so it
      // cannot start later. Active work keeps the slot until its real handler
      // settles, even if the user has already received a timeout/cancel result.
      if (state && state.activeJobId !== job.jobId) {
        const index = state.pending.findIndex((entry) => entry.job.jobId === job.jobId);
        if (index >= 0) state.pending.splice(index, 1);
      }
      agentToolJobLifecycle.set(job.jobId, {
        key: queueKey,
        executionSettled: state?.activeJobId !== job.jobId || !toolJobRuntime.isExecuting(job.jobId),
        deliverySettled: false,
      });
      queueAgentJobResume(job, () => {
        const lifecycle = agentToolJobLifecycle.get(job.jobId);
        if (lifecycle) lifecycle.deliverySettled = true;
        advanceAgentToolQueueIfSettled(job.jobId);
      });
    },
    onExecutionSettled: (job) => {
      const lifecycle = agentToolJobLifecycle.get(job.jobId);
      if (lifecycle) lifecycle.executionSettled = true;
      advanceAgentToolQueueIfSettled(job.jobId);
    },
    onError: (error) => logger.warn('tool job persistence failed', { error: String((error as Error)?.message || error) }),
  });
  const resolveAgentJob = (record: AgentJobRecord) => {
    const job = toolJobRuntime.get(record.jobId);
    if (!job) {
      return {
        jobId: record.jobId,
        status: 'failed' as const,
        error: makeToolError({ code: 'tool_execution_failed', message: '异步任务记录不存在。', toolName: record.toolName }),
      };
    }
    return {
      jobId: job.jobId,
      status: job.status,
      ...(job.result ? { result: job.result } : {}),
      ...(job.error ? {
        error: makeToolError({
          code: 'tool_execution_failed' as const,
          message: job.error.message,
          toolName: job.toolName,
          details: { jobErrorCode: job.error.code },
        }),
      } : {}),
    };
  };
  let warnedToolRegistryDisabled = false;
  const agentToolBindings = () => {
    const cfg = getConfig();
    if (!cfg.toolRegistry.enabled) {
      if (!warnedToolRegistryDisabled) {
        warnedToolRegistryDisabled = true;
        logger.warn('tool registry disabled: Agent enforce will run without external tools', { toolRegistryEnabled: false });
      }
      return [];
    }
    // P1-6（R9 修复）：不做静态白名单过滤——所有已注册能力（含 MCP/插件/session.clear 等动态注册）
    // 一律生成 ToolSpec；hidden exposure 由 ToolRegistry.loadout 侧过滤。toolRegistry.defaultTimeoutMs
    // 作为未声明 timeout 工具的缺省超时（P1-9）。
    return orchestrationEnforcer.listCapabilities()
    .flatMap((descriptor) => {
      const handler = orchestrationEnforcer.getCapabilityHandler(descriptor.id);
      if (!handler) return [];
      // P1-C（R10 修复）：后台 toolRegistry.exposure 覆盖优先于静态推导；
      // stateful 能力缺省 core，其余由 descriptor 推导，后台显式配置最终生效。
      const configuredExposure = cfg.toolRegistry?.exposure?.[descriptor.id];
      // tts.speak 是底层合成工具，不是回复方式开关；Agent 语音偏好走 reply.presentation。
      if (descriptor.id === 'tts.speak' && !configuredExposure) return [];
      const inferredExposure = inferCapabilityToolExposure(descriptor, configuredExposure as 'core' | 'domain' | 'searchable' | 'hidden' | undefined);
      // 流程编排（2026-11-07）：默认调用链尾拼进工具 description——模型偏离链直调时描述仍在场；
      // 同源派生（formatFlowHint），与目录行标记一致。纯提示：不进执行路径，零运行时状态。
      const flowHint = formatFlowHint(descriptor.id, cfg.orchestration?.capabilityFlows || {});
      const binding = createCapabilityToolBinding(flowHint ? { ...descriptor, description: `${descriptor.description || ''}\n${flowHint}` } : descriptor, handler, {
        ...(inferredExposure ? { exposure: inferredExposure } : {}),
        ...(!descriptor.timeoutMs ? { timeoutMs: Math.max(1000, cfg.toolRegistry.defaultTimeoutMs) } : {}),
      });
      if (descriptor.mode !== 'async_job') return [binding];
      const original = binding.handler;
      binding.handler = async (call, spec, context) => {
        const queueKey = agentToolQueueKey(context.sessionKey, call.name);
        const existingQueue = agentToolQueues.get(queueKey);
        const queueState = existingQueue || { pending: [] as AgentToolQueueEntry[] };
        if (!existingQueue) agentToolQueues.set(queueKey, queueState);
        // 前一个 job 已完成、resume 尚在投递时，不能让新请求越过已经排队的 entry。
        if (!queueState.activeJobId && queueState.pending.length) startQueuedAgentToolJob(queueKey);
        const shouldQueue = Boolean(queueState.activeJobId || queueState.pending.length);
        const job = toolJobRuntime.create({
          toolName: call.name,
          callId: call.id,
          sessionKey: context.sessionKey,
          status: shouldQueue ? 'queued' : 'running',
        });
        const baseJobTimeoutMs = resolveAsyncJobTimeoutMs(getConfig(), call.name, spec.timeoutMs);
        // 1080P/768P 视频更慢：按 resolution 加档；base 为 0（无超时）时不干预。
        const bonus = resolutionTimeoutBonusMs(call.name, call.arguments);
        const jobTimeoutMs = baseJobTimeoutMs > 0 && bonus > 0 ? baseJobTimeoutMs + bonus : baseJobTimeoutMs;
        // 队列类别（spec.queue：image/video/audio/search/file/default）。
        // 之前这个字段被映射进 ToolSpec 却没人消费，是死字段；现在它是真正的类级别并发闸。
        // 默认上限 0 = 不限制，行为与旧版一致；toolRegistry.queueConcurrency.image=2 才会生效。
        const queueClass = String(spec.queue || 'default');
        const queueLimit = Math.max(0, Math.trunc(Number(getConfig().toolRegistry?.queueConcurrency?.[queueClass]) || 0));
        const run = (signal: AbortSignal) => Promise.resolve()
          .then(async () => {
            if (queueLimit <= 0) return () => undefined;
            // 等类级别名额期间把 job 标成 queued——否则日志/面板会显示 running 却什么都没跑。
            const release = await runtimeQueues.toolQueues.acquire('tool:' + queueClass, queueLimit, {
              signal,
              onQueued: () => {
                toolJobRuntime.markQueued(job.jobId, '排队等待 ' + queueClass + ' 队列名额');
                logger.info('异步工具任务等待队列类别名额', { toolName: call.name, jobId: job.jobId, queueClass, queueLimit });
              },
            });
            toolJobRuntime.markRunning(job.jobId);
            return release;
          })
          .then((release) => Promise.resolve()
            .then(() => original(call, spec, {
              ...context,
              signal,
              metadata: {
                ...(context.metadata || {}),
                reportExternalTask: (taskId: string) => toolJobRuntime.recordExternalTask(job.jobId, taskId),
              },
            }))
            .finally(() => release()))
          .then((raw): ToolResult => {
            const value = raw as any;
            if (value && typeof value.callId === 'string' && typeof value.ok === 'boolean') return value as ToolResult;
            if (value?.ok === false) {
              return toolFailure(call.id, value.error || makeToolError({
                code: 'tool_execution_failed',
                message: '异步工具失败：' + call.name,
                callId: call.id,
                toolName: call.name,
              }), { toolName: call.name, content: value?.content, meta: value?.meta });
            }
            return toolSuccess(call.id, call.name, {
              content: value?.content,
              outputs: value?.outputs,
              meta: value?.meta,
            });
          });
        if (shouldQueue) {
          queueState.pending.push({ job, run, timeoutMs: jobTimeoutMs });
          logger.info('异步工具任务排队', { toolName: call.name, jobId: job.jobId, position: queueState.pending.length });
          return toolPending(call.id, job.jobId, {
            toolName: call.name,
            content: '任务已排队，等待同一会话的前序任务完成。',
            meta: { asyncJob: true, queued: true, sessionKey: context.sessionKey, queuePosition: queueState.pending.length },
          });
        }
        queueState.activeJobId = job.jobId;
        logger.info('异步工具任务登记', { toolName: call.name, jobId: job.jobId, timeoutMs: jobTimeoutMs });
        void toolJobRuntime.run(job.jobId, run, jobTimeoutMs);
        return toolPending(call.id, job.jobId, {
          toolName: call.name,
          meta: { asyncJob: true, sessionKey: context.sessionKey },
        });
      };
      return [binding];
    });
  };
  const agentPreflightToolCall = createAgentToolPreflight({ getConfig, approvalRuntime, resolveRole: agentUserRole, approvalMode: 'suspend' });

  const agentSessionsFile = process.env.MIOBOT_AGENT_SESSIONS_FILE || path.join(dataDir, 'agent-sessions.json');
  let initialAgentSessions: any[] = [];
  try {
    const parsed = JSON.parse(readFileSync(agentSessionsFile, 'utf8'));
    initialAgentSessions = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.sessions) ? parsed.sessions : [];
  } catch { /* first run or corrupt session file */ }
  let agentSessionsPersistTimer: ReturnType<typeof setTimeout> | undefined;
  let latestAgentSessionsSnapshot: any[] | undefined;
  let agentSessionsPersistRunning = false;
  const persistLatestAgentSessions = () => {
    if (agentSessionsPersistRunning || !latestAgentSessionsSnapshot) return;
    const sessions = latestAgentSessionsSnapshot;
    latestAgentSessionsSnapshot = undefined;
    agentSessionsPersistRunning = true;
    try {
      mkdirSync(path.dirname(agentSessionsFile), { recursive: true });
      const payload = JSON.stringify({ version: 1, sessions });
      const tempFile = agentSessionsFile + '.tmp';
      writeFileSync(tempFile, payload, 'utf8');
      try { renameSync(tempFile, agentSessionsFile); } catch { writeFileSync(agentSessionsFile, payload, 'utf8'); }
    } catch (error) {
      logger.warn('agent session persistence failed', { error: String((error as Error)?.message || error) });
    } finally {
      agentSessionsPersistRunning = false;
      if (latestAgentSessionsSnapshot) scheduleAgentSessionsPersist();
    }
  };
  const scheduleAgentSessionsPersist = () => {
    if (agentSessionsPersistTimer) return;
    agentSessionsPersistTimer = setTimeout(() => {
      agentSessionsPersistTimer = undefined;
      persistLatestAgentSessions();
    }, 200);
    agentSessionsPersistTimer.unref?.();
  };
  const agentSessions = new InMemoryAgentSessionManager({
    getLimits: () => {
      const cfg = getConfig();
      const cp = cfg.contextPolicy;
      return {
        maxSessions: 2000,
        maxMessagesPerSession: Math.max(4, cp.historyMaxRounds * 4),
        // 上限语义清理（A，2026-11-07）：historyMaxChars 的第二重身份——兼作 agent 会话
        // 存储的单会话字符上限（与模型请求总预算同源取值，两处语义都已在配置注释说明）。
        maxCharsPerSession: Math.max(cp.historyMaxChars, 1000),
        ttlMs: Math.max(0, Number(cfg.llm.sessionTtlMinutes || 0) * 60_000),
      };
    },
    initialSessions: initialAgentSessions,
    persist: (sessions) => {
      latestAgentSessionsSnapshot = sessions;
      scheduleAgentSessionsPersist();
    },
  });
  const resolveAgentApproval = (record: { approvalId: string }) => {
    const broker = approvalRuntime.getBroker();
    broker.expire();
    const approval = broker.get(record.approvalId);
    return approval
      ? { approvalId: approval.approvalId, status: approval.status, payloadHash: approval.payloadHash }
      : { approvalId: record.approvalId, status: 'expired' as const };
  };
  const replyPreferenceStore = new ReplyPreferenceStore({
    filePath: process.env.MIOBOT_REPLY_PREFERENCES_FILE || path.join(dataDir, 'reply-preferences.json'),
    maxRecords: 5000,
    onError: (error) => logger.warn('reply preference persistence failed', { error: String((error as Error)?.message || error) }),
  });
  const toolIdempotencyStore = new FileToolIdempotencyStore({
    filePath: process.env.MIOBOT_TOOL_IDEMPOTENCY_FILE || path.join(dataDir, 'tool-idempotency.json'),
    maxRecords: 5000,
    maxAgeMs: 24 * 60 * 60 * 1000,
    onError: (error) => logger.warn('tool idempotency persistence failed', { error: String((error as Error)?.message || error) }),
  });
  const agentHost = createAgentHost({
    getConfig,
    client,
    logger,
    sessions: agentSessions,
    resolveApproval: resolveAgentApproval,
    resolveJob: resolveAgentJob,
    idempotencyStore: toolIdempotencyStore,
    replyPreferenceStore,
    spillDir: path.join(dataDir, 'tool-results'),
    toolBindings: agentToolBindings,
    preflightToolCall: agentPreflightToolCall,
    // P1 第三批：备用模型状态机接管 agent 主对话链的档位决策（方案 §6；无备用时整体旁路）。
    fallback: modelFallback,
    // 方案 D（2026-11-06 拍板）：审核修复管线包装 agent modelPort（切备失败后的审核拒绝 → 修复一次 → 重试一次）。
    contentRepair: {
      registry: contentRejections,
      sanitize: sanitizeCall,
      // 二分裁切开关（llm.sanitizeBisectEnabled）：改写/占位重试仍拒时逐段二分定位元凶（≤4 次探测）。
      bisectEnabled: () => getConfig().llm.sanitizeBisectEnabled,
      logger,
    },
  });
  waitAgentSession = (sessionId) => agentHost.waitForSession(sessionId);
  clearAgentSession = (sessionId) => agentHost.clearSession(sessionId);

  // 记忆命中组装（从 runtime 注入回调里抽出，供正常回合与续跑回合共用）。
  type MemoryRetrieveResult = Awaited<ReturnType<ChatMemoryService['retrieve']>>;
  const memoryRetrieveCache = new Map<string, { at: number; promise: Promise<MemoryRetrieveResult> }>();
  const memoryRetrieveCacheTtlMs = 750;
  const memoryRetrieveCacheLimit = 256;
  const buildMemoryContext = async (input: {
    chatType: 'group' | 'private';
    groupId?: string | number;
    userId: string | number;
    query: string;
    excludeMessageIds?: Array<string | number>;
    excludeTexts?: string[];
  }): Promise<string | undefined> => {
    const botId = String(getConfig().bot.botQqId || adapter.selfQqId || 'unknown');
    const memoryCfg = getConfig().contextPolicy;
    const memoryKey = JSON.stringify({
      botId, chatType: input.chatType, groupId: input.groupId === undefined ? '' : String(input.groupId),
      userId: String(input.userId), query: input.query, topK: memoryCfg.memoryTopK,
      minScore: memoryCfg.memoryMinScore, maxContextChars: memoryCfg.memoryMaxChars,
      excludeMessageIds: [...(input.excludeMessageIds || [])].map(String).sort(),
      excludeTexts: [...(input.excludeTexts || [])].map(String).sort(),
    });
    const now = Date.now();
    let cached = memoryRetrieveCache.get(memoryKey);
    if (!cached || now - cached.at > memoryRetrieveCacheTtlMs) {
      const promise = memoryService.retrieve({
      botId,
      chatType: input.chatType,
      groupId: input.groupId === undefined ? undefined : String(input.groupId),
      userId: String(input.userId),
      query: input.query,
      topK: memoryCfg.memoryTopK,
      minScore: memoryCfg.memoryMinScore,
      maxContextChars: memoryCfg.memoryMaxChars,
      // 跨通道互斥（P0 注入去重，2026-11-07 拍板）：本轮消息 + 群上下文已含 id / 会话历史已含文本，
      // 检索输入侧整条排除——同一内容不再以「记忆 + 群历史/会话历史」双份注入。
      excludeMessageIds: input.excludeMessageIds,
      excludeTexts: input.excludeTexts,
      });
      cached = { at: now, promise };
      memoryRetrieveCache.set(memoryKey, cached);
      while (memoryRetrieveCache.size > memoryRetrieveCacheLimit) {
        const oldest = memoryRetrieveCache.keys().next().value;
        if (oldest === undefined) break;
        memoryRetrieveCache.delete(oldest);
      }
      void promise.catch(() => {
        if (memoryRetrieveCache.get(memoryKey)?.promise === promise) memoryRetrieveCache.delete(memoryKey);
      });
    }
    const result = await cached.promise;
    const voiceScope = {
      chatType: input.chatType,
      groupId: input.groupId === undefined ? undefined : String(input.groupId),
      userId: String(input.userId),
    };
    const voiceCandidates = voiceService.listCandidates(voiceScope);
    const voiceContext = voiceCandidates.length ? voiceService.formatCandidates(voiceCandidates) : '';
    return [result.context, voiceContext].filter(Boolean).join('\n\n') || undefined;
  };

  // 续跑上下文组装（线上时测 2026-11-15）：resume 分支此前只把 originalText 当输入，
  // 群历史与记忆命中整段缺失。用户「引用上一条」时模型只能看到会话历史里更早的无关内容，
  // 于是把上一轮自身的能力状态报告当成数据源画成图。这里复用与正常回合同一套两段式组装
  // （记忆 + 群历史），不做第二份逻辑。
  const buildResumeContext = async (input: {
    text: string;
    chatType: 'group' | 'private';
    groupId?: string | number;
    userId: string | number;
    anchorMessageId?: string | number;
    sessionTexts?: string[];
  }): Promise<{ groupContext?: string; memoryContext?: string }> => {
    const cfg = getConfig();
    const parts: string[] = [];
    let memoryContext: string | undefined;
    try {
      const memory = await buildMemoryContext({
        chatType: input.chatType,
        ...(input.groupId !== undefined ? { groupId: input.groupId } : {}),
        userId: input.userId,
        query: input.text,
        ...(input.sessionTexts?.length ? { excludeTexts: input.sessionTexts } : {}),
      });
      if (memory) memoryContext = memory;
    } catch (error) {
      logger.warn('续跑上下文：记忆命中失败', { error: String((error as Error)?.message || error) });
    }
    const gcConfig = toGroupContextConfig(cfg);
    if (input.chatType === 'group' && gcConfig.enabled && input.groupId !== undefined) {
      try {
        const ctxOptions: GroupContextOptions = {
          messageCount: gcConfig.messageCount,
          skipForward: gcConfig.skipForward,
          includeImages: gcConfig.includeImages,
          maxChars: gcConfig.maxChars,
        };
        const rawContext = await fetchGroupContext({
          fetchHistory: async (groupId, anchorMessageId, count): Promise<NapcatHistoryMessage[]> => {
            try {
              const params: Record<string, unknown> = { group_id: groupId, count };
              if (anchorMessageId !== undefined && anchorMessageId !== null && String(anchorMessageId).trim() !== '') {
                params.message_id = anchorMessageId;
              }
              const resp = await runNapcatRead('get_group_msg_history', null, () => adapter.callAction('get_group_msg_history', params));
              const data = (resp?.data ?? {}) as { messages?: NapcatHistoryMessage[] };
              return Array.isArray(data.messages) ? data.messages : [];
            } catch (error) {
              logger.warn('get_group_msg_history failed', { groupId, error: String((error as { message?: string })?.message || error) });
              return [];
            }
          },
          groupId: input.groupId,
          // 续跑轮次没有触发消息 → 不传锚点，按群最近历史取（不能拿空串占位）。
          ...(input.anchorMessageId !== undefined && String(input.anchorMessageId).trim() !== ''
            ? { anchorMessageId: input.anchorMessageId }
            : {}),
          selfId: cfg.bot.botQqId || adapter.selfQqId,
          options: ctxOptions,
          isRejected: (msg: NapcatHistoryMessage) => contentRejections.isRejected({ messageId: String(msg.message_id ?? '') })
            || contentRejections.isRejected({ text: formatHistoryMessageText(msg, ctxOptions) }),
          placeholder: CONTENT_REJECTION_PLACEHOLDER,
        });
        if (rawContext.context) parts.push(rawContext.context);
      } catch (error) {
        logger.warn('续跑上下文：群历史拉取失败', { error: String((error as Error)?.message || error) });
      }
    }
    return {
      ...(parts.length ? { groupContext: parts.join('\n\n') } : {}),
      ...(memoryContext ? { memoryContext } : {}),
    };
  };
  const runtime = createBotMessageRuntime({
    app,
    reply: adapter,
    // P2(方案 6-P2)：代码画图出口接 purpose = 'codeRender' 的用途级备用。
    fallback: modelFallback,
    // 方案 1/2/D（2026-11-06 拍板）：被拒登记表（群历史/连发窗口占位剥离 + 耗尽告知）
    // + 记忆按 messageId 精确清理。
    contentRejection: {
      registry: contentRejections,
      purgeMemory: (messageId) => memoryService.removeByMessageId(messageId),
    },
    // 错误首诊通道：turn 失败给用户可读说明（progress 类不回复、鉴权/限流规则零调用、真失败首诊一次）。
    errorTriage,
    getConfig: () => { syncNapcat(); return getConfig(); },
    // 追问等待中的会话：用户后续无触发消息（含纯图答案）转入澄清合并，不再被忽略。
    hasPendingClarification: ({ chatType, groupId, userId }) => orchestrationEnforcer.hasPendingClarification(chatType, groupId, userId) || hasPendingAgentClarification(agentSessions, { chatType, groupId, userId }),
    selfId: () => adapter.selfQqId || undefined,
    // T2.2b：好友请求自动通过等需要的通用 action 通道。
    callNapcatAction: (action, params) => adapter.callAction(action, params),
    sentMessages,
    triggerIntentChecker: new TriggerIntentChecker({
      getConfig,
      client,
      // P2(方案 6-P2)：触发/延续判定出口接 purpose = 'trigger' 的用途级备用。
      fallback: modelFallback,
      logger,
      trace: (entry) => traceWriter.append(entry as any),
      getRequestId: () => orchestrationEnforcer?.currentRequestId || '',
    }),
    botName: options.botName || 'Miobot',
    syncImagesToGallery: canvasGallerySync.syncImages,
    prepareInputImages,
    logger,
    // 群聊上下文：@bot 时通过 napcat get_group_msg_history 拉取最近群聊记录。
    handleApprovalReply: (input) => approvalRuntime.handleReply(input),
    reportProblem: (input) => problemReporter.report(input),
    loadMemoryContext: (input) => buildMemoryContext({
      chatType: input.chatType,
      ...(input.groupId !== undefined ? { groupId: input.groupId } : {}),
      userId: input.userId,
      query: input.query,
      excludeMessageIds: input.excludeMessageIds,
      excludeTexts: input.excludeTexts,
    }),
    observeMemory: (input) => {
      const botId = String(getConfig().bot.botQqId || adapter.selfQqId || 'unknown');
      memoryObserver.observe({
        botId,
        chatType: input.chatType,
        groupId: input.groupId === undefined ? undefined : input.groupId,
        userId: input.userId,
        authorName: input.authorName,
        role: input.role,
        text: input.text,
        messageId: input.messageId === undefined ? undefined : input.messageId,
        eventTime: input.eventTime,
        attachments: input.attachments,
      });
    },
    // 连发消息合并窗口：触发回合收集同会话窗口内的相邻用户消息（observer 爆发缓冲）。
    collectBurst: (input) => memoryObserver.collectBurst(input),
    // 跨通道互斥（P0 注入去重）：会话历史文本由 agentSessions 提供，记忆检索按内容排除
    // 已在会话历史里的内容；load(sessionKey) 返回克隆，读档不产生副作用。
    getSessionHistoryTexts: (sessionId) => {
      const session = agentSessions.load(sessionId);
      if (!session?.messages?.length) return [];
      return session.messages
        .filter((message) => message.role === 'user' || message.role === 'assistant')
        .map((message) => String(message.content ?? ''))
        .filter(Boolean);
    },
    // 会话收尾固化：委托共享实现（真身在 agentSessions，编排 session.clear 与旧命令路径共用）。
    consolidateSession: (input) => consolidateSessionMemory({ ...input, legacyTurns: input.turns }),
    waitAgentSession: (sessionId) => waitAgentSession(sessionId),
    clearAgentSession: (sessionId) => clearAgentSession(sessionId),
    agentRuntime: async (input) => {
      const cfg = getConfig();
      const mode = cfg.agent?.enabled ? cfg.agent.mode : 'off';
      if (mode === 'shadow') {
        const userRole = agentUserRole(cfg, input.userId);
        void agentHost({ ...input, userRole })
          .then((outcome) => logger.info('agent shadow turn', {
            status: outcome.status,
            handled: outcome.handled,
            reason: outcome.reason,
            modelRounds: outcome.turn?.usage?.modelRounds,
            toolRounds: outcome.turn?.usage?.toolRounds,
          }))
          .catch((error) => logger.warn('agent shadow error', { error: String((error as Error)?.message || error) }));
        return { handled: false, reason: 'agent_shadow_dispatched', meta: { shadow: true } };
      }
      const userRole = agentUserRole(cfg, input.userId);
      const outcome = await agentHost({ ...input, userRole });
      const toolNames = Array.from(new Set((outcome.turn?.toolResults || []).map((item) => String(item.toolName || '')).filter(Boolean)));
      const imageToolNames = toolNames.filter((name) => ['image.generate', 'image.edit', 'image.interrogate', 'image.stitch', 'code.render', 'browser.render'].includes(name));
      if (imageToolNames.length) {
        const imageNode = cfg.llm.apiKeys?.[cfg.llm.imageNodeIndex];
        logger.info('agent image route', {
          tools: imageToolNames,
          llmImageEnabled: cfg.llm.imageEnabled === true,
          imageGenerateFeature: cfg.bot.features?.['image.generate']?.enabled !== false,
          imageGenerateCapability: cfg.orchestration.capabilityOverrides?.['image.generate']?.enabled !== false,
          imageNodeIndex: cfg.llm.imageNodeIndex,
          imageNodeKind: imageNode?.kind || '',
          imageModel: cfg.llm.imageModel,
          codeRenderEnabled: cfg.codeRender?.enabled !== false,
          codeRenderNodeIndex: cfg.codeRender?.nodeIndex,
          codeRenderModel: cfg.codeRender?.model,
        });
      }
      logger.info('agent runtime turn', {
        mode: outcome.mode,
        status: outcome.status,
        handled: outcome.handled,
        reason: outcome.reason,
        modelRounds: outcome.turn?.usage?.modelRounds,
        toolRounds: outcome.turn?.usage?.toolRounds,
        safeTextFallback: outcome.turn?.meta?.safeTextFallback === true,
        partial: outcome.turn?.meta?.partial === true,
        timedOut: outcome.turn?.meta?.timedOut === true,
        imageDegraded: outcome.turn?.meta?.imageDegraded === true,
        errorCode: outcome.turn?.error?.code,
        errorMessage: outcome.turn?.error?.message,
        toolResultCount: outcome.turn?.toolResults?.length,
        toolNames,
        terminal: outcome.terminal === true,
        replyPlanMessages: outcome.replyPlan?.messageCount,
      });
      return {
        handled: outcome.handled,
        ...(outcome.text ? { text: outcome.text } : {}),
        ...(outcome.replyPlan ? { replyPlan: outcome.replyPlan } : {}),
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        ...(outcome.silent ? { silent: true } : {}),
        ...(outcome.problem ? { problem: outcome.problem } : {}),
        meta: {
          status: outcome.status,
          mode: outcome.mode,
          ...(outcome.turn?.usage ? { usage: outcome.turn.usage } : {}),
          ...(outcome.turn?.error ? { error: outcome.turn.error } : {}),
          ...(outcome.turn?.meta?.partial ? { partial: true, timedOut: true } : {}),
          ...(outcome.turn?.toolResults ? { toolResultCount: outcome.turn.toolResults.length } : {}),
          ...(toolNames.length ? { toolNames } : {}),
        },
      };
    },
    commandOrchestration: async (input) => {
      const plan = buildCommandIntentPlan({
        requestId: `cmd_${Date.now()}`,
        command: input.command,
        args: input.args,
        commandText: input.commandText,
      });
      if (!plan) return { handled: false, reason: 'command_not_mapped' };
      return orchestrationEnforcer.handle({
        text: input.text || input.args || '',
        chatType: input.chatType,
        groupId: input.groupId,
        userId: input.userId,
        images: input.images,
        files: input.files,
        groupContext: input.groupContext,
        sessionId: input.sessionId,
        plan,
      });
    },
    fetchGroupHistory: async (groupId, anchorMessageId, count): Promise<NapcatHistoryMessage[]> => {
      const normalizedCount = Math.max(1, Math.trunc(Number(count) || 1));
      const anchorKey = String(anchorMessageId ?? '').trim();
      const baseKey = `${String(groupId)}:${normalizedCount}`;
      const cacheKey = `${baseKey}:${anchorKey}`;
      const now = Date.now();
      const cached = groupHistoryCache.get(cacheKey);
      if (cached && now - cached.at <= groupHistoryCacheTtlMs) return cached.messages;
      const inflight = groupHistoryInflight.get(baseKey);
      if (inflight?.anchor === anchorKey) return inflight.promise;
      pruneGroupHistoryCache(now);
      const request = (async (): Promise<NapcatHistoryMessage[]> => {
        let messages: NapcatHistoryMessage[] = [];
      try {
        // 锚点为空时必须整条参数省略：napcat 对 message_id:"" 回 retcode=1400
        // 「message_id: expected an integer」，群上下文会静默变成空。
        const params: Record<string, unknown> = { group_id: groupId, count };
        if (anchorMessageId !== undefined && anchorMessageId !== null && String(anchorMessageId).trim() !== '') {
          params.message_id = anchorMessageId;
        }
        const resp = await runNapcatRead('get_group_msg_history', null, () => adapter.callAction('get_group_msg_history', params));
        const data = (resp?.data ?? {}) as { messages?: NapcatHistoryMessage[] };
        messages = Array.isArray(data.messages) ? data.messages : [];
      } catch (error) {
        logger.warn('get_group_msg_history failed', { groupId, error: String((error as { message?: string })?.message || error) });
      }
        groupHistoryCache.set(cacheKey, { at: Date.now(), messages });
        pruneGroupHistoryCache(Date.now());
        return messages;
      })();
      groupHistoryInflight.set(baseKey, { anchor: anchorKey, promise: request });
      void request.finally(() => {
        if (groupHistoryInflight.get(baseKey)?.promise === request) groupHistoryInflight.delete(baseKey);
      }).catch(() => undefined);
      return request;
    },
    // 引用消息富化:回复一张图片时,get_msg 取回引用消息,把图片带给模型并判定是否回复的是 bot。
    fetchReferencedMessage: async (replyId): Promise<NapcatMessageEvent | null> => {
      try {
        // 超时完全跟随后台「消息获取超时」配置（此前被硬顶 15s，配置调大不生效）。
        const data = await runNapcatRead<NapcatMessageEvent | null>(
          'get_msg',
          null,
          async () => (await adapter.getMessage(replyId, getConfig().napcat.getMessageTimeoutMs)) as NapcatMessageEvent | null,
        );
        return (data ?? null) as NapcatMessageEvent | null;
      } catch (error) {
        logger.warn('get_msg (referenced) failed', { replyId, error: String((error as { message?: string })?.message || error) });
        return null;
      }
    },
    // 合并转发富化:get_forward_msg 展开转发节点,文本/图片送模型,避免 [CQ:forward] 被剥离后内容丢失。
    fetchForwardMessage: async (forwardId): Promise<NapcatHistoryMessage[] | null> => {
      try {
        const data = await adapter.getForwardMessage(forwardId);
        return normalizeForwardPayload(data);
      } catch (error) {
        logger.warn('get_forward_msg failed', { forwardId, error: String((error as { message?: string })?.message || error) });
        return null;
      }
    },
    metrics,
    progressMessages: true,
    featureGate,
    fileIndex,
    generatedFileDir,
    uploadFile: uploadGeneratedFile,
    browserRenderer,
    compressImages: createOutboundImageCompressor({ getConfig, uploadFile: uploadGeneratedFile, logger }),
    materializeImages: async (images) => {
      const napcat = getConfig().napcat;
      const backend = napcat.backend === 'miohh' ? 'miohh' : 'napcat';
      const hostDir = String(napcat.mountOutputDir || '').replace(/\/+$/, '');
      // miohh 与 bot 同机：容器目录即宿主目录（runtime 直接读宿主路径）。
      const containerDir = backend === 'miohh' ? hostDir : String(napcat.mountOutputContainerDir || '').replace(/\/+$/, '');
      if (!hostDir || !containerDir) return images;
      return materializeImagesForNapcat(images, { hostDir, containerDir, logger });
    },
    materializeAudio: async (audios) => {
      const napcat = getConfig().napcat;
      const backend = napcat.backend === 'miohh' ? 'miohh' : 'napcat';
      const hostDir = String(napcat.mountOutputDir || '').replace(/\/+$/, '');
      const containerDir = backend === 'miohh' ? hostDir : String(napcat.mountOutputContainerDir || '').replace(/\/+$/, '');
      if (!hostDir || !containerDir) return audios;
      return materializeAudioForNapcat(audios, { hostDir, containerDir, logger });
    },
    // Suno 歌曲：下载解密为本地 mp3 走文件发送；失败返回 null，发送链路自动降级分享链接。
    downloadSunoAudio: async ({ clipId, title }) => {
      const napcat = getConfig().napcat;
      try {
        const result = await downloadSunoClipMp3({ clipId, title }, {
          cacheDir: path.join(dataDir, 'suno-audio'),
          logger,
        });
        const name = path.basename(result.filePath);
        const backend = napcat.backend === 'miohh' ? 'miohh' : 'napcat';
        const sunoHostRoot = String(napcat.mountOutputDir || '').replace(/\/+$/, '');
        const sunoContainerRoot = backend === 'miohh' ? sunoHostRoot : String(napcat.mountOutputContainerDir || '').replace(/\/+$/, '');
        if (sunoHostRoot && sunoContainerRoot) {
          try {
            const hostDir = path.join(sunoHostRoot, 'suno-audio');
            await fs.mkdir(hostDir, { recursive: true });
            await fs.copyFile(result.filePath, path.join(hostDir, name));
            const containerDir = sunoContainerRoot;
            return { fileRef: `file://${containerDir}/suno-audio/${name}`, name };
          } catch (error) {
            logger.warn('Suno mp3 写入 Napcat 共享目录失败，改用本地路径', {
              clipId,
              error: String((error as Error)?.message || error),
            });
          }
        }
        return { fileRef: result.filePath, name };
      } catch (error) {
        logger.warn('Suno 音频下载失败，降级分享链接', {
          clipId,
          title,
          code: (error as { code?: string })?.code,
          error: String((error as Error)?.message || error),
        });
        return null;
      }
    },
    deleteMessage: (messageId) => adapter.deleteMessage(messageId),
    downloadFile: downloadIncomingFile,
    fileParseLimits: DEFAULT_FILE_PARSE_LIMITS,
    voice: async (text, voiceCtx) => {
      const tts = voiceService.effectiveTts(getConfig().bot.tts, {
        chatType: voiceCtx.chatType,
        groupId: voiceCtx.groupId === undefined ? undefined : String(voiceCtx.groupId),
        userId: String(voiceCtx.userId || ''),
      });
      // TTS 前的文本闸（2026-11-19）：文字回复里的链接/表格/代码/占位符照常显示，
      // 但朗读只念净化后的内容。此前 speakText = text，原文直送合成，于是会念出
      // 「https 冒号 斜杠 斜杠…」。净化后没剩内容就不发语音（别合成一段纯符号）。
      const speechSource = toSpeechText(text);
      if (!speechSource) {
        logger?.info('tts 跳过：净化后无可用语音文本', { originalChars: text.length });
        return null;
      }
      // 长度门控按「要念的字数」判断，而不是按原始 markdown 长度。
      if (!shouldUseTts(tts, speechSource)) return null;
      let speakText = speechSource;
      const pre = tts.preprocess;
      // 「跟随」语义：pre.model 为空 = 用户在用途表点了「恢复跟随」，节点与模型都跟主对话走
      // （resolveTtsPreprocessTarget，与 trigger-intent.ts chatNode() 同款）；此前空模型直接跳过
      // 改写，与用途表「未选择 → 回落主对话」承诺割裂。
      const preTarget = resolveTtsPreprocessTarget(pre, getConfig());
      if (pre?.enabled && preTarget.model) {
        try {
          const rendered = renderTtsPreprocessPrompt(String(pre.promptTemplate || ''), speechSource);
          // P2 接入点：purpose = 'tts'（常量显式）。备用取 bot.tts.preprocess.fallback*；
          // 主/备都失败仍按原语义处理（fallbackToOriginal ? 用原文合成 : 放弃语音）。
          const preprocessCall = (target: { nodeIndex: number; model: string }) => client.chat(target.nodeIndex, { model: target.model, messages: [{ role: 'user', content: rendered }] });
          const res = await withPurposeFallback(modelFallback, 'tts', preTarget, preprocessCall);
          const out = String(res.text || '').trim();
          if (out) {
            speakText = out.slice(0, Math.max(1, Number(pre.maxOutputChars || 1000)));
            // Harness 观测：把前置转化（fish-audio 标签）的输入输出落日志，供面板/排查查看打了什么标签。
            logger?.info('tts 前置转化输出', { originalChars: text.length, speechChars: speechSource.length, taggedChars: speakText.length, original: text.slice(0, 300), speech: speechSource.slice(0, 300), tagged: speakText.slice(0, 600) });
          } else if (!pre.fallbackToOriginal) return null;
          else logger?.warn('tts 前置转化输出为空，已回退净化文本合成', { originalChars: text.length, speechChars: speechSource.length });
        } catch (error) {
          // 此前静默回退原文，用户只听到「提示词改了没效果」，无从区分没启用/失败/输出空——补观测不改行为。
          logger?.warn('tts 前置转化失败' + (pre.fallbackToOriginal ? '，已回退原文合成' : '，放弃语音'), { error: String((error as { message?: string })?.message || error) });
          if (!pre.fallbackToOriginal) return null;
        }
      } else if (pre?.enabled) {
        logger?.warn('tts 前置转化已启用，但改写模型与主对话模型均为空，跳过改写', { preprocessModel: String(pre?.model || ''), mainModel: preTarget.model });
      }
      try {
        const audio = await synthesizeSpeech(tts, speakText, { logger });
        const delayMs = Math.max(0, Math.min(30000, Math.trunc(Number(pre?.delayMs || 0))));
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        // 次要优化（2026-10-24 实测）：auto-TTS 的 record 也走共享目录 file:// 路径，
        // 省 99KB base64 的 WS 上行（实测 4.6s）；失败回退 base64 原样发送。
        try {
          const napcat = getConfig().napcat;
          const backend = napcat.backend === 'miohh' ? 'miohh' : 'napcat';
          const hostDir = String(napcat.mountOutputDir || '').replace(/\/+$/, '');
          const containerDir = backend === 'miohh' ? hostDir : String(napcat.mountOutputContainerDir || '').replace(/\/+$/, '');
          if (audio.file && hostDir && containerDir) {
            const [materialized] = await materializeAudioForNapcat([audio.file], {
              hostDir,
              containerDir,
              logger,
            });
            return materialized || audio.file;
          }
        } catch { /* 物化失败回退 base64 */ }
        return audio.file;
      } catch (error) {
        logger.warn('tts synthesize failed', { error: String((error as { message?: string })?.message || error) });
        void problemReporter.report({ kind: 'tts-synthesize-error', error, chatType: 'private', message: 'TTS 合成失败' });
        return null;
      }
    },
    voiceEligible: (text, voiceCtx) => {
      const tts = voiceService.effectiveTts(getConfig().bot.tts, {
        chatType: voiceCtx.chatType,
        groupId: voiceCtx.groupId === undefined ? undefined : String(voiceCtx.groupId),
        userId: String(voiceCtx.userId || ''),
      });
      return shouldUseTts(tts, text);
    },
    owner: {
      ownerQQs: () => getConfig().bot.ownerQQs,
      handle: (command, ownerCtx) => handleOwnerCommand(command, ownerCtx, { getConfig, store, logger, fallback: modelFallback }),
    },
  });
  // P0-1（R9 修复）：旧自然语言链路已物理删除，Agent 是唯一主运行时。
  // 显式关闭 Agent 时阻止 bot 消息处理（Napcat 连接保持但消息按未处理丢弃会让用户困惑，
  // 也不允许给每个用户发固定提示）——启动即报管理员并阻止接入；面板照常可用以便修配置。
  {
    const bootCfg = getConfig();
    const agentOff = !bootCfg.agent?.enabled || bootCfg.agent.mode === 'off';
    const shadowOnly = bootCfg.agent?.enabled && bootCfg.agent.mode === 'shadow';
    if (agentOff) {
      const error = new Error('配置阻止启动：Agent 已显式关闭，而旧自然语言链路已移除（无回退路径）。请在后台开启 Agent enforce 后重启 bot。');
      logger.error('bot 启动被配置阻断', { agentEnabled: bootCfg.agent?.enabled, agentMode: bootCfg.agent?.mode });
      void problemReporter.report({ kind: 'agent-disabled-boot-block', error, chatType: 'private', message: 'Agent 已显式关闭且旧链路已删除，bot 拒绝启动；请在后台开启 Agent enforce。' }).catch(() => {});
      throw error;
    }
    if (shadowOnly) {
      logger.warn('Agent 运行于 shadow 模式：自然语言不会回复用户（也不会发送固定提示）。验收前请切到 enforce。', { agentMode: 'shadow' });
    }
  }
  runtime.attach(adapter);
  resumeAgentApproval = async (approval) => {
    const session = agentSessions.snapshot().find((candidate) =>
      candidate.pendingApprovals?.some((item) => item.approvalId === approval.approvalId),
    );
    if (!session) return;
    let chatType: 'group' | 'private';
    let groupId: string | undefined;
    let userId: string;
    if (session.sessionKey.startsWith('private:')) {
      chatType = 'private';
      userId = session.sessionKey.slice('private:'.length);
    } else if (session.sessionKey.startsWith('group:')) {
      const rest = session.sessionKey.slice('group:'.length);
      const separator = rest.indexOf(':');
      if (separator <= 0) return;
      chatType = 'group';
      groupId = rest.slice(0, separator);
      userId = rest.slice(separator + 1);
    } else {
      return;
    }
    if (!userId) return;
    const cfg = getConfig();
    const userRole = agentUserRole(cfg, userId);
    const outcome = await agentHost({
      text: '审批结果已确定，请根据工具结果继续完成原操作。',
      // Approval continuation is an internal resume turn. The marker keeps it
      // from consuming an unrelated pending async job, while agent-loop uses
      // the existing resumeJob metadata to keep the notification out of the
      // applicant's ordinary user history.
      resumeJob: true,
      resumeJobId: 'approval:' + approval.approvalId,
      systemNotices: ['审批结果已确定，请根据工具结果继续完成原操作。'],
      chatType,
      ...(groupId !== undefined ? { groupId } : {}),
      userId,
      sessionId: session.sessionKey,
      requestId: `approval_${approval.approvalId}`,
      userRole,
    });
    if (!outcome.handled) {
      logger.warn('agent approval resume not handled', { approvalId: approval.approvalId, reason: outcome.reason });
      return;
    }
    await runtime.sendAgentOutcome({
      chatType,
      ...(groupId !== undefined ? { groupId } : {}),
      userId,
      ...(outcome.text ? { text: outcome.text } : {}),
      ...(outcome.replyPlan ? { replyPlan: outcome.replyPlan } : {}),
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    });
  };
  resumeAgentJob = async (job) => {
    let session = agentSessions.snapshot().find((candidate) =>
      candidate.pendingJobs?.some((item) => item.jobId === job.jobId),
    );
    // Fast jobs may complete before AgentRuntime persists pendingJobs. Wait briefly.
    for (let attempt = 0; !session && attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      session = agentSessions.snapshot().find((candidate) =>
        candidate.pendingJobs?.some((item) => item.jobId === job.jobId),
      );
    }
    if (!session) {
      recordAgentJobDeadLetter(job, 'session_not_found');
      toolJobRuntime.markDelivered(job.jobId);
      logger.warn('agent tool job orphaned', { jobId: job.jobId, toolName: job.toolName, sessionKey: job.sessionKey });
      return;
    }
    let chatType: 'group' | 'private';
    let groupId: string | undefined;
    let userId: string;
    if (session.sessionKey.startsWith('private:')) {
      chatType = 'private';
      userId = session.sessionKey.slice('private:'.length);
    } else if (session.sessionKey.startsWith('group:')) {
      const rest = session.sessionKey.slice('group:'.length);
      const separator = rest.indexOf(':');
      if (separator <= 0) return;
      chatType = 'group';
      groupId = rest.slice(0, separator);
      userId = rest.slice(separator + 1);
    } else {
      return;
    }
    if (!userId) return;
    const cfg = getConfig();
    const userRole = agentUserRole(cfg, userId);
    const resumeNotice = '异步任务结果已就绪，请根据工具结果继续完成原操作。';
    const userMessages = (session.messages || [])
      .filter((message): message is Extract<(typeof session.messages)[number], { role: 'user' }> => message.role === 'user')
      .filter((message) => String(message.content || '').trim() && message.meta?.internal !== true && String(message.content || '').trim() !== resumeNotice);
    const pendingRecord = session.pendingJobs?.find((item) => item.jobId === job.jobId);
    const originalUser = userMessages.at(-1);
    const stripAsyncStatus = (value: unknown) => String(value || '').replace(/\n\n【系统状态】[\s\S]*$/g, '').trim();
    const originalText = stripAsyncStatus(pendingRecord?.meta?.originalUserText || originalUser?.content);
    const originalAttachments = Array.isArray(pendingRecord?.meta?.originalAttachments)
      ? pendingRecord.meta.originalAttachments as any[]
      : Array.isArray(originalUser?.attachments) ? originalUser.attachments : [];
    const originalImages = originalAttachments.filter((item) => item.kind === 'image').map((item) => item.ref);
    const originalVideos = originalAttachments.filter((item) => item.kind === 'video').map((item) => item.ref);
    const originalAudios = originalAttachments.filter((item) => item.kind === 'audio').map((item) => item.ref);
    const otherPendingToolNames = new Set((session.pendingJobs || [])
      .filter((item) => item.jobId !== job.jobId)
      .map((item) => String(item.toolName || ''))
      .filter(Boolean));
    const jobFailed = job.status !== 'succeeded';
    // 生成任务失败后不要立刻换同族工具无限重试；先让模型向用户说明失败。
    const failedFamilyPrefix = jobFailed
      ? (job.toolName.startsWith('audio.music.') ? 'audio.music.'
        : job.toolName.startsWith('image.') ? 'image.'
        : job.toolName.startsWith('video.') ? 'video.' : '')
      : '';
    const availableToolNames = agentToolBindings()
      .map((binding) => binding.spec.name)
      .filter((name) => name !== job.toolName && !otherPendingToolNames.has(name))
      .filter((name) => !failedFamilyPrefix || !name.startsWith(failedFamilyPrefix));
    logger.info('agent tool job resume', {
      jobId: job.jobId,
      toolName: job.toolName,
      // 任务结局必须记下来（线上时测 2026-11-19）：image.generate 在 1.5 秒内失败，
      // 但日志里只有 jobId 和原始文本，没有任何失败原因，只能靠猜。
      status: job.status,
      ...(job.error ? { errorCode: job.error.code } : {}),
      ...(job.error?.message ? { errorMessage: String(job.error.message).slice(0, 500) } : {}),
      ...(job.error ? { errorRaw: JSON.stringify(job.error).slice(0, 800) } : {}),
      ...(job.externalTaskIds?.length ? { externalTaskIds: job.externalTaskIds } : {}),
      ...(job.probeAttempts ? { probeAttempts: job.probeAttempts } : {}),
      latencyMs: job.updatedAt && job.createdAt ? Date.parse(job.updatedAt) - Date.parse(job.createdAt) : undefined,
      originalTextLength: originalText.length,
      originalTextPreview: originalText.slice(0, 160),
      availableToolNames,
    });
    // 续跑同样注入群历史 + 记忆命中（2026-11-15）：只给 originalText 时，用户「引用上一条」
    // 只能命中会话里更早的无关内容，模型会把上一轮自己的状态报告当成数据源。
    const sessionTexts = (session.messages || [])
      .filter((message) => message.role === 'user' || message.role === 'assistant')
      .map((message) => String(message.content || '').trim())
      .filter(Boolean)
      .slice(-20);
    let resumeContext: { groupContext?: string; memoryContext?: string } = {};
    try {
      resumeContext = await buildResumeContext({
        text: originalText || '继续',
        chatType,
        ...(groupId !== undefined ? { groupId } : {}),
        userId,
        sessionTexts,
      });
    } catch (error) {
      logger.warn('续跑上下文组装失败', { jobId: job.jobId, error: String((error as Error)?.message || error) });
    }
    logger.info('续跑上下文组装', {
      jobId: job.jobId,
      memoryChars: resumeContext.memoryContext?.length || 0,
      groupChars: resumeContext.groupContext?.length || 0,
    });
    const outcome = await agentHost({
      text: (originalText || '请根据已完成工具结果处理原请求。') + (jobFailed
        ? '\n\n【系统状态】上一轮异步任务执行失败。请直接向用户说明本次失败，不要再次调用同类生成工具或自动重试。'
        : ''),
      ...(resumeContext.groupContext ? { groupContext: resumeContext.groupContext } : {}),
      ...(resumeContext.memoryContext ? { memoryContext: resumeContext.memoryContext } : {}),
      resumeJob: true,
      resumeJobId: job.jobId,
      ...(pendingRecord?.meta?.originalReplyPreference ? { replyPreference: pendingRecord.meta.originalReplyPreference as any } : {}),
      ...(typeof pendingRecord?.meta?.originalReplyPreferenceSessionKey === 'string' ? { replyPreferenceSessionKey: pendingRecord.meta.originalReplyPreferenceSessionKey } : {}),
      availableToolNames,
      ...(originalImages.length ? { images: originalImages } : {}),
      ...(originalVideos.length ? { videos: originalVideos } : {}),
      ...(originalAudios.length ? { audios: originalAudios } : {}),
      chatType,
      ...(groupId !== undefined ? { groupId } : {}),
      userId,
      sessionId: session.sessionKey,
      requestId: `job_${job.jobId}`,
      userRole,
    });
    if (!outcome.handled) {
      recordAgentJobDeadLetter(job, 'resume_not_handled:' + String(outcome.reason || 'unknown'));
      logger.warn('agent tool job resume not handled', { jobId: job.jobId, reason: outcome.reason });
      if (jobFailed) {
        const fallbackDelivery = await runtime.sendAgentOutcome({
          chatType,
          ...(groupId !== undefined ? { groupId } : {}),
          userId,
          text: '这次生成任务没有完成，请稍后再试。',
          reason: 'agent_job_failed',
        });
        if (fallbackDelivery.handled) toolJobRuntime.markDelivered(job.jobId);
      }
      return;
    }
    const delivery = await runtime.sendAgentOutcome({
      chatType,
      ...(groupId !== undefined ? { groupId } : {}),
      userId,
      ...(outcome.text ? { text: outcome.text } : {}),
      ...(outcome.replyPlan ? { replyPlan: outcome.replyPlan } : {}),
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    });
    if (!delivery.handled) {
      recordAgentJobDeadLetter(job, 'resume_delivery_failed:' + String(delivery.reason || 'unknown'));
      logger.warn('agent tool job delivery failed; leaving it recoverable', { jobId: job.jobId, reason: delivery.reason });
      return;
    }
    toolJobRuntime.markDelivered(job.jobId);
  };
  queueAgentJobResume = (job, onSettled) => {
    const jobId = String(job.jobId);
    const current = toolJobRuntime.get(jobId);
    const notifySettled = (() => {
      let called = false;
      return () => {
        if (called) return;
        called = true;
        try { onSettled?.(); } catch { /* queue bookkeeping must not affect recovery */ }
      };
    })();
    if (!current || current.deliveredAt || current.status === 'cancelled') {
      resumedAgentJobs.clear(jobId);
      notifySettled();
      return;
    }
    // A completed job can wait in memory while Napcat is offline. Do not
    // consume retry budget until a later adapter open starts a real attempt.
    if (!adapter.getConnectionSnapshot().connected) {
      notifySettled();
      return;
    }
    const accepted = resumedAgentJobs.run(jobId, async () => {
      try {
        const latest = toolJobRuntime.get(jobId);
        if (!latest || latest.deliveredAt) return 'delivered';
        if (latest.status === 'cancelled') return 'cancelled';
        if (!adapter.getConnectionSnapshot().connected) return 'waiting';
        if (!resumeAgentJob) return 'retryable';
        await resumeAgentJob(latest);
      } catch (error) {
        logger.warn('agent tool job resume failed', { jobId, error: String((error as Error)?.message || error) });
        return 'retryable';
      } finally {
        notifySettled();
      }
      const after = toolJobRuntime.get(jobId);
      if (!after || after.deliveredAt) return after ? 'delivered' : 'cancelled';
      if (after.status === 'cancelled') return 'cancelled';
      // resumeAgentJob returns normally for a definite model or send failure;
      // let the controller release the lock and apply bounded backoff.
      return 'retryable';
    });
    if (!accepted) notifySettled();
  };

  const interruptedProbeInFlight = new Set<string>();
  const interruptedProbeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const clearInterruptedProbeState = (jobId: string): void => {
    const timer = interruptedProbeTimers.get(jobId);
    if (timer) clearTimeout(timer);
    interruptedProbeTimers.delete(jobId);
    interruptedProbeInFlight.delete(jobId);
  };
  const recoverInterruptedToolJob = async (job: ToolJobRecord, attempt = 0, forceProbe = false): Promise<void> => {
    const jobId = String(job.jobId);
    attempt = Math.max(attempt, Math.max(0, Math.trunc(Number(job.probeAttempts) || 0)));
    // R15/V-2②：恢复通道投递幂等与取消前置——已投递/已取消的 job 不再进入恢复投递
    //（与 suno 迟到投递轮询器通过 deliveredAt 互斥，防双投递）。
    const currentJob = toolJobRuntime.get(jobId);
    if (!currentJob || currentJob.deliveredAt || currentJob.status === 'cancelled') {
      clearInterruptedProbeState(jobId);
      logger.info('agent tool job resume skipped (delivered or cancelled)', { jobId, status: currentJob?.status, delivered: Boolean(currentJob?.deliveredAt) });
      return;
    }
    if (interruptedProbeInFlight.has(jobId)) return;
    const pendingProbeTimer = interruptedProbeTimers.get(jobId);
    if (pendingProbeTimer) {
      if (!forceProbe) return;
      clearTimeout(pendingProbeTimer);
      interruptedProbeTimers.delete(jobId);
    }
    const finish = (record: ToolJobRecord | undefined): void => {
      if (record) queueAgentJobResume(record);
    };
    if (job.error?.code !== 'tool_job_interrupted' || !job.externalTaskIds.length || !orchestrationEnforcer.probeExternalTask) {
      finish(currentJob);
      return;
    }
    interruptedProbeInFlight.add(jobId);
    try {
      let probe;
      try {
        for (const taskId of job.externalTaskIds) {
          probe = await orchestrationEnforcer.probeExternalTask(job.toolName, taskId);
          if (probe) break;
        }
      } catch (error) {
        logger.warn('agent tool job probe failed', { jobId, error: String((error as Error)?.message || error) });
        finish(currentJob);
        return;
      }
      if (probe?.status === 'running' && attempt < 20) {
        const nextAttempt = toolJobRuntime.recordProbeAttempt(jobId);
        const timer = setTimeout(() => {
          interruptedProbeTimers.delete(jobId);
          void recoverInterruptedToolJob(job, nextAttempt).catch((error) => logger.warn('agent tool job probe failed', { jobId, error: String((error as Error)?.message || error) }));
        }, 30_000);
        timer.unref?.();
        interruptedProbeTimers.set(jobId, timer);
        return;
      }
      if (probe?.status === 'success') {
        const result = toolSuccess(job.callId, job.toolName, {
          jobId,
          outputs: (probe.outputs || []) as any,
        });
        finish(toolJobRuntime.reconcileInterrupted(jobId, result));
        return;
      }
      if (probe?.status === 'failed') {
        const result = toolFailure(job.callId, makeToolError({
          code: 'tool_execution_failed',
          message: probe.error || '异步任务执行失败。',
          callId: job.callId,
          toolName: job.toolName,
        }), { toolName: job.toolName });
        finish(toolJobRuntime.reconcileInterrupted(jobId, result));
        return;
      }
      finish(currentJob);
    } finally {
      interruptedProbeInFlight.delete(jobId);
    }
  };
  const waitForAdapterConnected = async (timeoutMs = 60000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!adapter.getConnectionSnapshot().connected) {
      if (Date.now() >= deadline) throw new Error('napcat_not_connected_for_job_recovery');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const scanAgentJobRecovery = async (waitForConnection: boolean, forceProbe = false): Promise<void> => {
      if (waitForConnection) await waitForAdapterConnected();
      else if (!adapter.getConnectionSnapshot().connected) return;
      const broker = approvalRuntime.getBroker();
      broker.expire();
      for (const session of agentSessions.snapshot()) {
        for (const pending of session.pendingApprovals || []) {
          if (resumedAgentApprovals.has(pending.approvalId)) continue;
          const current = broker.get(pending.approvalId);
          if (!current || current.status === 'pending') continue;
          resumedAgentApprovals.add(pending.approvalId);
          await resumeAgentApproval?.(current);
        }
      }
      const sessions = agentSessions.snapshot();
      for (const job of toolJobRuntime.snapshot()) {
        if (job.deliveredAt || job.status === 'cancelled') {
          resumedAgentJobs.clear(job.jobId);
          clearInterruptedProbeState(job.jobId);
          continue;
        }
        if (job.status === 'running' || job.status === 'queued') continue;
        const hasPendingSession = sessions.some((session) =>
          session.pendingJobs?.some((pending) => pending.jobId === job.jobId),
        );
        if (!hasPendingSession) continue;
        // deliveredAt 是投递确认账本；未确认的成功 job 也要尝试续跑，避免进程
        // 在渲染完成和消息送达之间退出时丢掉结果。
        if (job.status === 'succeeded') {
          if (!resumedAgentJobs.has(job.jobId)) logger.info('retrying unconfirmed terminal agent job after restart', { jobId: job.jobId, toolName: job.toolName, status: job.status });
          queueAgentJobResume(job);
          continue;
        }
        if (job.status === 'failed' && job.error?.code !== 'tool_job_interrupted') {
          if (!resumedAgentJobs.has(job.jobId)) recordAgentJobDeadLetter(job, 'terminal_failed_job_notify_after_restart');
          if (!resumedAgentJobs.has(job.jobId)) logger.warn('terminal failed agent job notify after restart', { jobId: job.jobId, toolName: job.toolName, status: job.status });
          queueAgentJobResume(job);
          continue;
        }
        await recoverInterruptedToolJob(job, 0, forceProbe);
      }
      // 清理旧版本/已投递 job 留在 session.pendingJobs 里的死记录，防止下一次重启或 resume 再次拾取。
      const jobRecords = new Map(toolJobRuntime.snapshot().map((job) => [job.jobId, job]));
      let cleanedSessions = 0;
      for (const session of sessions) {
        const pendingJobs = session.pendingJobs || [];
        if (!pendingJobs.length) continue;
        const stale = pendingJobs.filter((pending) => {
          const record = jobRecords.get(pending.jobId);
          // A terminal tool status says that execution finished. It does not
          // confirm that the follow-up message reached the user. Keep every
          // unconfirmed record recoverable; an explicit cancellation is the
          // only terminal state that is safe to discard without delivery.
          return Boolean(record && !shouldRetainAgentJobForRecovery(record));
        });
        if (!stale.length) continue;
        const staleIds = new Set(stale.map((job) => job.jobId));
        const staleCallIds = new Set(stale.map((job) => String(job.callId || '')).filter(Boolean));
        const remainingJobs = pendingJobs.filter((job) => !staleIds.has(job.jobId));
        const remainingCalls = (session.pendingToolCalls || []).filter((call) => !staleCallIds.has(String(call.id || '')));
        agentSessions.save({
          ...session,
          pendingJobs: remainingJobs.length ? remainingJobs : undefined,
          pendingToolCalls: remainingCalls.length ? remainingCalls : undefined,
        });
        cleanedSessions += 1;
      }
      if (cleanedSessions) logger.info('agent stale pending jobs cleaned', { sessions: cleanedSessions });
  };
  let activeAgentRecoveryScan: Promise<void> | undefined;
  const requestAgentJobRecoveryScan = (waitForConnection: boolean, forceProbe = false): void => {
    if (activeAgentRecoveryScan) return;
    const scan = scanAgentJobRecovery(waitForConnection, forceProbe).catch((error) => {
      logger.warn('persisted agent recovery failed', { error: String((error as Error)?.message || error) });
    });
    activeAgentRecoveryScan = scan.finally(() => { activeAgentRecoveryScan = undefined; });
  };
  requestAgentJobRecoveryScan(true);
  // 运行期队列快照（2026-11-19）：每 5s 写一次 data/runtime-queues.json，面板读它。
  // 用 unref 定时器，不阻止进程退出；单次采样失败不影响主链路。
  {
    const queuesFile = process.env.MIOBOT_RUNTIME_QUEUES_FILE || path.join(dataDir, 'runtime-queues.json');
    const flush = () => {
      try {
        const snapshot = sampleRuntimeQueues({
          agentTurns: () => runtimeQueues.turns.snapshot(),
          toolQueues: () => runtimeQueues.toolQueues.snapshot(),
          // 出站发送是「每会话串行链」，用真实积压计数而不是闸快照。
          outbound: () => outboundSendBacklogSnapshot(),
          agentSessions: () => agentSessions.snapshot().filter((session) => (session.messages?.length || 0) > 0).length,
          toolJobs: () => {
            const records = toolJobRuntime.snapshot();
            return {
              queued: records.filter((job) => job.status === 'queued').length,
              running: records.filter((job) => job.status === 'running').length,
              total: records.length,
            };
          },
          comfyui: () => comfyUiQueueSnapshot().map((item) => ({ key: item.queue, running: item.running, queued: item.queued, limit: item.limit })),
        });
        writeRuntimeQueuesSnapshot(queuesFile, snapshot);
        const warnAt = Math.max(0, Math.trunc(Number(getConfig().napcat?.sendQueueWarnLength ?? 0)));
        if (warnAt > 0) {
          const worst = snapshot.outbound.reduce((max, item) => Math.max(max, item.running + item.queued), 0);
          if (worst >= warnAt) logger.warn('出站发送队列积压', { worst, warnAt, chats: snapshot.outbound.length });
        }
      } catch (error) {
        logger.warn('运行期队列快照写入失败', { error: String((error as Error)?.message || error) });
      }
    };
    flush();
    const timer = setInterval(flush, Math.max(1000, Math.trunc(Number(process.env.MIOBOT_RUNTIME_QUEUES_INTERVAL_MS) || 5000)));
    timer.unref?.();
  }

  const resumePersistedJob = async (job: PendingJobRecord): Promise<void> => {
    await waitForAdapterConnected();
    const chat = job.originalRequest?.chat;
    if (!chat?.type || !chat.userId) throw new Error('recovered_job_missing_chat_context');
    const botQq = String(getConfig().bot.botQqId || adapter.selfQqId || '');
    const chatType = chat.type;
    const text = '继续';
    const rawMessage = chatType === 'group'
      ? (botQq ? `[CQ:at,qq=${botQq}] ${text}` : text)
      : text;
    const message = chatType === 'group'
      ? [
          ...(botQq ? [{ type: 'at', data: { qq: botQq } }] : []),
          { type: 'text', data: { text: ' ' + text } },
        ]
      : [{ type: 'text', data: { text } }];
    await runtime.handleMessageEvent({
      post_type: 'message',
      message_type: chatType,
      group_id: chat.groupId === undefined ? undefined : Number(chat.groupId) || chat.groupId,
      user_id: Number(chat.userId) || chat.userId,
      self_id: Number(botQq) || botQq || undefined,
      message_id: 'recover_' + String(job.jobId || job.key) + '_' + Date.now(),
      time: Math.floor(Date.now() / 1000),
      raw_message: rawMessage,
      message,
      sender: { user_id: chat.userId },
    } as any);
  };
  jobRecoveryService = new JobRecoveryService({
    jobs: pendingJobStore,
    approvals: approvalRuntime,
    resume: resumePersistedJob,
    logger,
  });

  adapter.on('open', () => {
    logger.info('bot connected to napcat', { wsUrl: nap.wsUrl });
    jobRecoveryService?.start();
    // Initial recovery may have timed out while Napcat was still offline.
    // Every later open, including an automatic reconnect, re-scans terminal
    // ToolJobRuntime records; the retry controller makes this jobId-idempotent.
    requestAgentJobRecoveryScan(false, true);
  });
  adapter.on('close', (data) => { logger.warn('napcat connection closed', data as Record<string, unknown>); });
  adapter.on('error', (error) => {
    logger.error('napcat connection error', { error: String((error as { message?: string })?.message || error) });
    void problemReporter.report({ kind: 'napcat-adapter-error', error, chatType: 'private', message: 'Napcat 连接异常' });
  });

  // 会话记忆空闲清理：按 sessionTtlMinutes 周期性清理超时会话，避免长期运行内存堆积。
  const sessionTtlMs = Math.max(0, (config.llm.sessionTtlMinutes ?? 0) * 60_000);
  let cleanupTimer: NodeJS.Timeout | undefined;
  if (sessionTtlMs > 0) {
    cleanupTimer = setInterval(() => {
      try {
        const removed = app.sessions.cleanup();
        if (removed) logger.info('session cleanup', { removed, ttlMinutes: config.llm.sessionTtlMinutes });
      } catch (e) { logger.warn('session cleanup failed', { error: String((e as { message?: string })?.message || e) }); }
    }, Math.max(60_000, Math.trunc(sessionTtlMs / 2)));
    cleanupTimer.unref?.();
  }

  logger.info('starting bot v2 runtime', {
    wsUrl: nap.wsUrl,
    hasToken: Boolean(nap.token),
    chatModel: config.llm.chatModel,
    imageModel: config.llm.imageModel,
    chatEnabled: config.llm.chatEnabled,
    nodes: config.llm.apiKeys.length,
  });
  // 等初始插件装配完成后再打开入站连接，避免启动竞态下第一条消息看不到
  // 能力中心插件；插件热重载仍由目录 watcher 负责后续变更。
  void capabilityPluginsReady.then(() => {
    if (!botStopping) adapter.connect();
  });

  // T2.5：stop 改为异步——退出前 flush 审批/待办持久化队列（最多等 3s），
  // 避免进程退出杀死排队中的原子写（重动后丢最后一条审批/任务状态）。
  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    botStopping = true;
    stopPromise = (async (): Promise<void> => {
      // Close the inbound boundary first and drain messages already dispatched.
      // In particular, a /clear must finish before the final session snapshot.
      const messageDrain = runtime.stopAcceptingMessages();
      adapter.disconnect();
      resumedAgentJobs.clearAll();
      for (const timer of interruptedProbeTimers.values()) clearTimeout(timer);
      interruptedProbeTimers.clear();
      await messageDrain;
      // 先禁止新的 Agent turn，并等待当前 turn 把最后一次 session.save 完成，
      // 再写 agent-sessions 快照；否则进程退出会丢掉正在模型调用中的最后一轮。
      await agentHost.close();
      if (cleanupTimer) clearInterval(cleanupTimer);
      clearInterval(retentionTimer);
      clearInterval(fileCleanupTimer);
      clearInterval(sessionPersistTimer);
      scheduler.stop();
      auditService.stop();
      approvalActionConsumer.stop();
      capabilityTestConsumer.stop();
      memoryActionConsumer.stop();
      // P2/P3-MCP：停机清理——关目录级 watch 句柄与 30s 巡检定时器，再断开全部 MCP 客户端
      // （stdio 子进程 kill / HTTP 通知流 abort / 根能力注销），防止句柄与子进程泄漏。
      clearInterval(mcpPollTimer);
      try { capabilityPluginReloader?.close(); } catch { /* best effort */ }
      groupHistoryCache.clear();
      groupHistoryInflight.clear();
      memoryRetrieveCache.clear();
      try { mcpWatchCloser(); } catch { /* best effort */ }
      try { await mcpManager.close(); } catch { /* best effort */ }
      // Harness Memory Layer：先停观察队列并冲刷，再落盘记忆索引。
      try { await memoryObserver.dispose(); } catch { /* best effort */ }
      // T3.4：记忆防抖落盘的优雅退出 flush。
      try { await memoryService.flush(); } catch { /* best effort */ }
      if (agentSessionsPersistTimer) clearTimeout(agentSessionsPersistTimer);
      agentSessionsPersistTimer = undefined;
      persistLatestAgentSessions();
      // T2.3：会话快照退出 flush。
      await writeSessionsSnapshot();
      await Promise.race([
        Promise.all([approvalPersistQueue, pendingJobPersistQueue]),
        new Promise((resolve) => setTimeout(resolve, 3000).unref?.()),
      ]);
    })();
    return stopPromise;
  };
  return { adapter, getConfig, stop };
}

/**
 * owner 指令要改并回存配置。这里必须收 getConfig 而不是一个 config 快照——
 * store.save 是**整文件覆盖**，拿动动快照去写等于把用户此后在面板上做的
 * 所有改动静默回滚掉，而且回滚发生在 bot 进程里，面板上完全看不出来。
 */
interface OwnerHandlerDeps {
  getConfig: () => AppConfig;
  store?: ConfigStore<AppConfig>;
  logger?: StructuredLogger;
  /** P1 第三批：备用模型状态机——手动切换/锁定后清零计数，状态页显示粘滞/锁定。 */
  fallback?: import('./model-fallback.js').ModelFallbackController;
}

async function handleOwnerCommand(
  command: OwnerCommand,
  ctx: { chatType: 'group' | 'private'; groupId?: number | string; userId?: number | string; messageId?: number | string },
  deps: OwnerHandlerDeps,
): Promise<string | null> {
  const { store } = deps;
  // 每条指令都从当前磁盘配置起步，改完再整份写回。
  const config = deps.getConfig();
  // 命令路径的 binding service：与工具/面板同源（手动切换 → 状态机计数清零 + 运行时状态展示）。
  const bindingService = () => createModelBindingService({
    getConfig: deps.getConfig,
    store,
    logger: deps.logger,
    ...(deps.fallback ? {
      onBindingChanged: (purpose) => deps.fallback?.reset(purpose),
      runtimeStateText: (purpose) => deps.fallback?.describe(purpose) || '',
    } : {}),
  });
  // T2.6：落盘前重读磁盘最新配置并重放同一变更——消除与 Web 面板并发保存的
  // 互相覆盖竞态（此前 owner 保存会把面板刚保存的改动静默回滚，反之亦然）。
  // 变更闭包均为可重放（set 字段 / 去重 push）。
  const persistMutation = (mutate: (c: AppConfig) => string | null): string | null => {
    const reply = mutate(config);
    if (reply === null || !store) return reply;
    try {
      const fresh = store.loadIfChanged();
      if (fresh !== config) {
        mutate(fresh);
        store.save(fresh);
        return reply;
      }
    } catch { /* 重读失败时按已变更的本份配置保存 */ }
    try { store.save(config); } catch { /* best-effort */ }
    return reply;
  };
  switch (command.command) {
    case 'modelList':
      // 模型列表尾部追加各用途绑定状态（/模型 与 /切换 状态 同源，ModelBindingService 单一真源）。
      return await buildModelListText(config) + '\n\n' + bindingService().getStatusText();
    case 'switchModelStatus':
      return bindingService().getStatusText();
    case 'switchModelLock': {
      // P1 第三批（方案 §6.3）：手动档位锁——锁定备 / 解锁（锁主）。
      // 与 setBinding 同一写入路径与审计；slot='primary' 表示切回主（清 override + 清零计数）。
      const result = bindingService().setOverride({ slot: command.slot, source: 'command', actorId: String(ctx.userId ?? '') });
      return result.ok ? result.reply : result.error;
    }
    case 'switchModel': {
      // 7a 修复：经 ModelBindingService 同源写入 agent.mainModel（+双写 llm.chatModel 兼容）与节点索引——
      // 旧实现只写 llm.chatModel，agent enforce 下被 agent.mainModel 短路，切了等于没切。
      if (!command.code) {
        return '用法：/切换 {模型名}（主对话）｜/切换 {用途} {模型名}｜/切换 {用途} 备 {模型名}（设备用，全部用途支持）｜/切换 锁定 备|主｜/切换 解锁｜/切换 状态 查看当前绑定。'
          + '用途词：主对话、润色、图片、改图、反推、音乐、视频、代码、参数、语音、触发、记忆。';
      }
      const result = bindingService().setBinding({
        purpose: command.purpose, slot: command.slot, target: command.code, scope: 'persistent',
        source: 'command', actorId: String(ctx.userId ?? ''),
      });
      if (!result.ok) {
        return result.candidates?.length
          ? `${result.error}\n候选：\n- ${result.candidates.join('\n- ')}`
          : result.error;
      }
      return result.reply;
    }
    case 'ttsOn':
      return persistMutation((c) => {
        c.bot.tts.enabled = true;
        return '已开动 TTS 语音回复。';
      });
    case 'ttsOff':
      return persistMutation((c) => {
        c.bot.tts.enabled = false;
        return '已关闭 TTS 语音回复。';
      });
    case 'switchTtsVoice':
      return persistMutation((c) => {
        const voice = (c.bot.tts.voiceIds || [])[command.index - 1];
        if (!voice) return `未找到第 ${command.index} 个 TTS 音色。`;
        c.bot.tts.voiceId = voice;
        return `已切换 TTS 音色为第 ${command.index} 个: ${voice}`;
      });
    case 'blacklist':
      return persistMutation((c) => {
        if (!command.targetUserId) return '请 @ 要拉黑的用户。';
        const entry = `${ctx.groupId ?? '*'}:${command.targetUserId}`;
        if (!c.bot.blacklistGroupUsers.includes(entry)) c.bot.blacklistGroupUsers.push(entry);
        return `已拉黑: ${entry}`;
      });
    case 'whitelist':
      return persistMutation((c) => {
        if (!command.targetUserId) return '请 @ 要拉白的用户。';
        const id = String(command.targetUserId);
        if (!c.bot.whitelistPrivate.includes(id)) c.bot.whitelistPrivate.push(id);
        return `已加入私聊白名单: ${id}`;
      });
    case 'recall':
      // recall needs the runtime's sent-message tracker; runtime intercepts this command.
      return null;
    default:
      return null;
  }
}

async function buildModelListText(config: AppConfig): Promise<string> {
  const lines: string[] = ['【模型列表】', `当前文本模型：${config.llm.chatModel || '(未配置)'}`, ''];
  config.llm.apiKeys.forEach((node, ni) => {
    const models = node.models || [];
    lines.push(`节点 ${ni + 1}：${node.name || '未命名'}${node.enabled === false ? '（停用）' : ''}`);
    if (!models.length) lines.push(node.kind === 'comfyui' ? '  - ComfyUI：暂无已保存 Profile' : '  - 暂无已保存模型，请先在后台获取');
    else for (const model of models.slice(0, 80)) lines.push(`  - ${model}${model === config.llm.chatModel ? '（当前文本）' : ''}`);
    if (models.length > 80) lines.push(`  ... 其余 ${models.length - 80} 个省略`);
  });
  const comfyNodes = config.llm.apiKeys.map((node, index) => ({ node, index })).filter(({ node }) => node.kind === 'comfyui' && node.comfyui);
  if (comfyNodes.length) {
    lines.push('', 'ComfyUI 实时模型：');
    await Promise.all(comfyNodes.map(async ({ node, index }) => {
      lines.push(`节点 ${index + 1}：${node.name || 'ComfyUI'}`);
      const profiles = (node.comfyui?.profiles || []).map((p) => p.id).filter(Boolean);
      if (profiles.length) lines.push(`  - Profiles：${profiles.join(', ')}`);
      try {
        const info = await fetchComfyUiObjectInfo(node.baseUrl, { apiKey: node.key, headers: node.headers, timeoutMs: 5000 });
        const checkpoints = extractComfyUiModelNames(info);
        if (checkpoints.length) lines.push(`  - Checkpoints：${checkpoints.slice(0, 30).join(', ')}${checkpoints.length > 30 ? ` ... +${checkpoints.length - 30}` : ''}`);
        else lines.push('  - Checkpoints：未从 object_info 识别到 ckpt_name');
      } catch (error) {
        lines.push(`  - Checkpoints：读取失败（${String((error as Error)?.message || error).slice(0, 120)}）`);
      }
    }).map((task) => task));
  }
  const hf = config.huggingFace?.cachedModels || [];
  if (hf.length) {
    lines.push('', 'Hugging Face 缓存模型：');
    for (const model of hf.slice(0, 50)) lines.push(`  - ${model.code || model.id}: ${model.id}`);
    if (hf.length > 50) lines.push(`  ... 其余 ${hf.length - 50} 个省略`);
  }
  return lines.join('\n');
}

function extractComfyUiModelNames(info: unknown): string[] {
  const root = info && typeof info === 'object' && !Array.isArray(info) ? info as Record<string, any> : {};
  const names = new Set<string>();
  for (const node of Object.values(root)) {
    const record = node && typeof node === 'object' ? node as Record<string, any> : {};
    const inputs = { ...(record.input?.required || {}), ...(record.input?.optional || {}) };
    for (const field of ['ckpt_name', 'unet_name', 'lora_name']) {
      const value = inputs[field];
      if (Array.isArray(value) && Array.isArray(value[0])) {
        for (const item of value[0]) if (typeof item === 'string' && item) names.add(item);
      }
    }
  }
  return [...names].sort();
}

function findModel(config: AppConfig, code: string): string | undefined {
  const norm = (s: string) => String(s || '').toLowerCase().replace(/_/g, '.');
  const target = norm(code);
  if (!target) return undefined;
  for (const node of config.llm.apiKeys) {
    for (const m of node.models || []) {
      const nm = norm(m);
      if (nm === target || nm.endsWith(target) || nm.includes(target)) return m;
    }
  }
  return undefined;
}


/**
 * 抓一个 fal 模型的参数契约（2026-11-19）。
 *
 * 为什么只支持 fal：目前只有它的模型文档页把完整 OpenAPI 内嵌在 RSC 流里，
 * 能纯靠解析拿到 enum/required/约束，不需要模型参与。
 * 其它网关（OpenAI 官方除外）没有稳定可解析的 schema，只能靠 422 探测或主脑读文档。
 */
async function fetchFalContract(key: string, model: string): Promise<import('../../../packages/model/src/capability/contract.js').ModelParamContract | undefined> {
  const id = String(model || '').trim();
  if (!id) return undefined;
  const docUrl = 'https://fal.ai/models/' + id.split('/').map(encodeURIComponent).join('/') + '/api';
  try {
    const response = await fetch(docUrl, {
      headers: { 'user-agent': 'miobot-contract-refresh/1.0' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) return undefined;
    const html = await response.text();
    const spec = extractFalSpecFromHtml(html);
    if (!spec) return undefined;
    // op 先按 image.generate 记：同一次抓取拿到的参数面与 op 无关，
    // 真正区分 op 的是 dialect 在发请求时用哪些字段。
    return contractFromOpenApi(spec, { key, model: id, op: 'image.generate' });
  } catch {
    return undefined;
  }
}
