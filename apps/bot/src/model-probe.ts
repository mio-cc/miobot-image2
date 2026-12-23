import type { AppConfig } from '../../../packages/config/src/index.js';
import { createModelClient, dialectFor, type CapabilityRegistry, type ChatRequest, type ImageGenerationRequest, type ModelClient, type ModelNode, type ModelOperation, type TextResult, type VideoGenerationRequest } from '../../../packages/model/src/index.js';
import { toModelNodes } from './config-bridge.js';

/**
 * A deliberately small, model-visible diagnostic surface. The probe never
 * returns a node URL, request headers, an API key, or a provider response.
 * Route metadata is accepted as unknown because the routing implementation is
 * being added independently of this module.
 */
export type ModelProbeAction = 'routes' | 'status' | 'test';
export type ModelProbeOperation = ModelOperation | 'any';

export interface ModelProbeTarget {
  nodeIndex: number;
  model: string;
}

export interface ModelProbeRequest {
  action?: ModelProbeAction | string;
  model?: string;
  operation?: ModelProbeOperation | string;
  op?: ModelProbeOperation | string;
  /** Route-group id or name. */
  group?: string;
  groupId?: string;
  /** Exact node selection. preferredNodeIndex only affects ordering. */
  nodeIndex?: number;
  preferredNodeIndex?: number;
  /** Only test media generation when this is true and prompt is non-empty. */
  allowGeneration?: boolean;
  prompt?: string;
  timeoutMs?: number;
  maxTargets?: number;
}

export interface ModelProbeTargetReport {
  nodeIndex: number;
  model: string;
  operation: ModelProbeOperation;
  /** Selected provider dialect, without exposing the node URL or credentials. */
  dialect: string;
  /** healthy means the selected operation returned/was accepted by this node. */
  status: 'healthy' | 'unhealthy' | 'not_tested' | 'unavailable' | 'cancelled';
  /** Last active probe duration, or the last known node latency when status is read-only. */
  latencyMs?: number;
  /** HTTP status returned by the active probe, when the provider exposed one. */
  httpStatus?: number;
  /** Existing passive health state, when a health reader is wired by the host. */
  healthStatus?: 'healthy' | 'degraded' | 'unhealthy' | 'unknown';
  healthSource?: string;
  healthUpdatedAt?: string;
  avgLatencyMs?: number;
  tested: boolean;
  durationMs?: number;
  /** Present for media tests, but never contains the artifact itself. */
  artifactAccepted?: boolean;
  jobAccepted?: boolean;
  outputCount?: number;
  testedModel?: string;
  capabilitySource?: string;
  knownOperations?: string[];
  reason?: string;
  error?: { code?: string; category?: string; status?: number; retryable?: boolean; message: string };
}

export interface ModelProbeGroupReport {
  id: string;
  name?: string;
  operation?: string;
  model?: string;
  kind?: string;
  targets: ModelProbeTarget[];
}

export interface ModelProbeResponse {
  ok: boolean;
  action: ModelProbeAction;
  operation?: ModelProbeOperation;
  model?: string;
  group?: string;
  dryRun: boolean;
  generationPerformed: boolean;
  artifactsSuppressed: true;
  truncated?: boolean;
  routeGroups?: ModelProbeGroupReport[];
  targets?: ModelProbeTargetReport[];
  summary?: {
    selected: number;
    tested: number;
    healthy: number;
    unhealthy: number;
    notTested: number;
  };
  error?: string;
}

export interface ModelProbeLogger {
  info?: (message: string, meta?: unknown) => void;
  warn?: (message: string, meta?: unknown) => void;
  error?: (message: string, meta?: unknown) => void;
}

export interface ModelProbeRouteClient {
  chat: (nodeIndex: number, request: ChatRequest) => Promise<TextResult>;
  generateImages?: ModelClient['generateImages'];
  generateVideo?: ModelClient['generateVideo'];
  /** Implemented by the routing layer. The return shape is normalized here. */
  routeGroups?: () => unknown;
  routeTargets?: (model: string, operation?: ModelProbeOperation, preferredNodeIndex?: number) => unknown;
  /**
   * Optional factory for a client already pinned to one node. The returned
   * client must expose a one-node index space, so calls below always use 0.
   * The built-in fallback creates this single-node client itself.
   */
  createProbeClient?: (options: {
    failover: false;
    retries: 0;
    timeoutMs: number;
    nodeIndex: number;
    model: string;
    node?: ModelNode;
  }) => ModelProbeRouteClient;
}

export interface ModelProbeOptions {
  client: ModelProbeRouteClient;
  getConfig: () => AppConfig;
  getRegistry: () => CapabilityRegistry;
  logger?: ModelProbeLogger;
  /** Optional existing node-health/latency reader. Its value is normalized defensively. */
  getNodeHealth?: () => unknown | Promise<unknown>;
}

const OPERATIONS: readonly ModelOperation[] = [
  'chat', 'vision', 'interrogate', 'image.generate', 'image.edit', 'video.generate',
];
const MEDIA_OPERATIONS = new Set<ModelOperation>(['image.generate', 'video.generate']);
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 15_000;
const MAX_TARGETS = 6;
const MAX_ROUTE_GROUPS = 48;
const MAX_CONCURRENCY = 3;

type RawRecord = Record<string, unknown>;

function record(value: unknown): RawRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RawRecord : {};
}

function text(value: unknown, max = 160): string {
  return String(value ?? '').trim().slice(0, max);
}

function finiteNumber(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function finiteIndex(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

function clamp(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
}

function normalizeOperation(value: unknown): ModelProbeOperation | undefined {
  const raw = text(value, 40).toLowerCase();
  if (!raw || raw === 'any' || raw === 'all') return raw ? 'any' : undefined;
  const aliases: Record<string, ModelOperation> = {
    text: 'chat', chat: 'chat', vision: 'vision', interrogate: 'interrogate',
    image: 'image.generate', imagegen: 'image.generate', 'image.generate': 'image.generate',
    edit: 'image.edit', 'image.edit': 'image.edit', video: 'video.generate',
    'video.generate': 'video.generate',
  };
  return aliases[raw];
}

function normalizeAction(value: unknown): ModelProbeAction | undefined {
  const raw = text(value, 20).toLowerCase();
  return raw === 'routes' || raw === 'status' || raw === 'test' ? raw : undefined;
}

function normalizeTarget(value: unknown): ModelProbeTarget | undefined {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 ? { nodeIndex: value, model: '' } : undefined;
  const item = record(value);
  const nodeIndex = finiteIndex(item.nodeIndex ?? item.node ?? item.index);
  const model = text(item.model ?? item.modelId ?? item.name, 240);
  if (nodeIndex === undefined || !model) return undefined;
  return { nodeIndex, model };
}

function normalizeTargets(value: unknown): ModelProbeTarget[] {
  const list = Array.isArray(value) ? value : [];
  const seen = new Set<string>();
  const out: ModelProbeTarget[] = [];
  for (const item of list) {
    const target = normalizeTarget(item);
    if (!target) continue;
    const key = String(target.nodeIndex) + ':' + target.model.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(target);
  }
  return out;
}

function groupId(item: RawRecord, index: number): string {
  return text(item.id ?? item.groupId ?? item.name ?? item.key, 120) || 'group-' + String(index + 1);
}

function normalizeGroups(value: unknown): ModelProbeGroupReport[] {
  const source = Array.isArray(value)
    ? value
    : value && typeof value === 'object' ? Object.entries(value as RawRecord).map(([id, entry]) => ({ id, ...(record(entry)) })) : [];
  const out: ModelProbeGroupReport[] = [];
  for (let index = 0; index < source.length; index += 1) {
    const item = record(source[index]);
    const targets = normalizeTargets(item.targets ?? item.members ?? item.routes ?? item.nodes);
    const ownTarget = normalizeTarget(item);
    if (ownTarget) targets.unshift(ownTarget);
    const deduped = normalizeTargets(targets);
    const name = text(item.name, 120);
    out.push({
      id: groupId(item, index),
      ...(name ? { name } : {}),
      ...(text(item.operation ?? item.op, 40) ? { operation: text(item.operation ?? item.op, 40) } : {}),
      ...(text(item.model ?? item.modelId, 240) ? { model: text(item.model ?? item.modelId, 240) } : {}),
      ...(text(item.kind, 40) ? { kind: text(item.kind, 40) } : {}),
      targets: deduped,
    });
  }
  return out;
}

function nodeAt(config: AppConfig, index: number): RawRecord | undefined {
  const nodes = (config.llm?.apiKeys || []) as unknown[];
  return record(nodes[index]);
}

function nodeConfigured(node: RawRecord | undefined): boolean {
  return Boolean(node && node.enabled !== false && text(node.baseUrl, 2048));
}

function nodeModels(node: RawRecord | undefined): string[] {
  return Array.isArray(node?.models)
    ? Array.from(new Set(node.models.map((item) => text(item, 240)).filter(Boolean)))
    : [];
}

function capabilityFor(registry: CapabilityRegistry, model: string, node: ModelNode | undefined): { operations: ModelOperation[]; source: string } {
  if (!model) return { operations: [], source: 'unknown' };
  const resolved = registry.resolve(model, node);
  return { operations: resolved.operations, source: resolved.source };
}

function safeMessage(value: unknown): string {
  let message = value instanceof Error ? value.message : String(value ?? 'probe_failed');
  message = message
    .replace(/https?:\/\/[^\s'"<>]+/gi, '[redacted-url]')
    .replace(/(?:bearer|authorization|api[-_ ]?key|token|secret|password)\s*[:=]\s*[^,;\s]+/gi, '$1=[redacted]')
    .replace(/(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}/g, '[redacted-secret]')
    .replace(/[?&][A-Za-z0-9_.-]+=[^\s&]+/g, '[redacted-query]')
    .replace(/\b[A-Za-z0-9+/=_-]{32,}\b/g, '[redacted-token]');
  return message.slice(0, 300) || 'probe_failed';
}

function safeError(error: unknown): ModelProbeTargetReport['error'] {
  const item = record(error);
  const status = Number(item.status);
  return {
    ...(text(item.code, 80) ? { code: text(item.code, 80) } : {}),
    ...(text(item.category, 80) ? { category: text(item.category, 80) } : {}),
    ...(Number.isInteger(status) && status > 0 && status < 600 ? { status } : {}),
    ...(typeof item.retryable === 'boolean' ? { retryable: item.retryable } : {}),
    message: safeMessage(error),
  };
}

function linkedSignal(parent: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const abort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) abort();
    else parent.addEventListener('abort', abort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error('model_probe_timeout')), timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener('abort', abort);
    },
  };
}

function uniqueTargets(targets: ModelProbeTarget[], maxTargets: number, preferredNodeIndex?: number): { targets: ModelProbeTarget[]; truncated: boolean } {
  const seen = new Set<string>();
  const deduped = targets.filter((target) => {
    const key = String(target.nodeIndex) + ':' + target.model.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (preferredNodeIndex !== undefined) {
    deduped.sort((left, right) => Number(right.nodeIndex === preferredNodeIndex) - Number(left.nodeIndex === preferredNodeIndex));
  }
  return { targets: deduped.slice(0, maxTargets), truncated: deduped.length > maxTargets };
}

async function mapBounded<T, R>(items: T[], concurrency: number, signal: AbortSignal | undefined, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      out[index] = await fn(items[index]);
      if (signal?.aborted && next >= items.length) return;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () => worker()));
  return out;
}

function modelTargetMatches(target: ModelProbeTarget, model: string): boolean {
  return !model || target.model.toLowerCase() === model.toLowerCase();
}

function targetSupportsOperation(
  target: ModelProbeTarget,
  operation: ModelProbeOperation | undefined,
  registry: CapabilityRegistry,
  nodes: ModelNode[],
): boolean {
  if (!operation || operation === 'any') return true;
  const node = nodes[target.nodeIndex];
  if (!node) return false;
  try {
    return registry.shouldAttempt(target.model, operation, node)
      && dialectFor(node, target.model).supports(operation);
  } catch {
    return false;
  }
}

function groupSupportsOperation(
  group: ModelProbeGroupReport,
  operation: ModelProbeOperation | undefined,
  registry: CapabilityRegistry,
  nodes: ModelNode[],
): boolean {
  if (!operation || operation === 'any') return true;
  if (group.operation && normalizeOperation(group.operation) !== operation) return false;
  if (!group.operation && group.kind !== 'same-model' && !group.id.toLowerCase().startsWith('auto/')) return false;
  return group.targets.some((target) => targetSupportsOperation(target, operation, registry, nodes));
}

function routeGroupsFromClient(client: ModelProbeRouteClient): ModelProbeGroupReport[] {
  if (typeof client.routeGroups !== 'function') return [];
  try { return normalizeGroups(client.routeGroups()); } catch { return []; }
}

function routeTargetsFromClient(client: ModelProbeRouteClient, model: string, operation: ModelProbeOperation | undefined, preferredNodeIndex?: number): ModelProbeTarget[] {
  if (!model || typeof client.routeTargets !== 'function') return [];
  try { return normalizeTargets(client.routeTargets(model, operation, preferredNodeIndex)); } catch { return []; }
}

function configTargets(config: AppConfig, model: string, preferredNodeIndex?: number): ModelProbeTarget[] {
  const out: ModelProbeTarget[] = [];
  for (let nodeIndex = 0; nodeIndex < (config.llm?.apiKeys || []).length; nodeIndex += 1) {
    const models = nodeModels(nodeAt(config, nodeIndex));
    for (const candidate of models) {
      if (!model || candidate.toLowerCase() === model.toLowerCase()) out.push({ nodeIndex, model: candidate });
    }
  }
  if (preferredNodeIndex !== undefined) out.sort((a, b) => Number(b.nodeIndex === preferredNodeIndex) - Number(a.nodeIndex === preferredNodeIndex));
  return out;
}

function reportSummary(reports: ModelProbeTargetReport[]): ModelProbeResponse['summary'] {
  return {
    selected: reports.length,
    tested: reports.filter((item) => item.tested).length,
    healthy: reports.filter((item) => item.status === 'healthy').length,
    unhealthy: reports.filter((item) => item.status === 'unhealthy').length,
    notTested: reports.filter((item) => item.status === 'not_tested' || item.status === 'unavailable' || item.status === 'cancelled').length,
  };
}

interface NormalizedNodeHealth {
  status: 'healthy' | 'degraded' | 'unhealthy' | 'unknown';
  source: string;
  updatedAt?: string;
  lastLatencyMs?: number;
  avgLatencyMs?: number;
}

type NodeHealthMap = Map<number, NormalizedNodeHealth>;

function normalizeHealthStatus(value: unknown, count: number | undefined, failCount: number | undefined): NormalizedNodeHealth['status'] {
  const raw = text(value, 40).toLowerCase();
  if (['healthy', 'ok', 'online', 'up', 'success'].includes(raw)) return 'healthy';
  if (['degraded', 'warning', 'partial', 'unstable'].includes(raw)) return 'degraded';
  if (['unhealthy', 'down', 'offline', 'error', 'failed', 'failure'].includes(raw)) return 'unhealthy';
  if (count !== undefined && count > 0 && failCount !== undefined && failCount >= 0) {
    if (failCount === 0) return 'healthy';
    if (failCount >= count) return 'unhealthy';
    return 'degraded';
  }
  return 'unknown';
}

function nonNegative(value: unknown): number | undefined {
  const n = finiteNumber(value);
  return n !== undefined && n >= 0 ? n : undefined;
}

function normalizeNodeHealth(value: unknown): NodeHealthMap {
  const root = record(value);
  const rawNodes = root.nodes;
  const entries: Array<[string | number, unknown]> = Array.isArray(rawNodes)
    ? rawNodes.map((item, index) => [index, item])
    : rawNodes && typeof rawNodes === 'object'
      ? Object.entries(rawNodes as RawRecord)
      : [];
  const updatedAt = text(root.updatedAt, 80);
  const out: NodeHealthMap = new Map();
  for (const [key, valueOfNode] of entries) {
    const item = record(valueOfNode);
    const nodeIndex = finiteIndex(item.nodeIndex ?? item.index ?? key);
    if (nodeIndex === undefined) continue;
    const count = nonNegative(item.count);
    const failCount = nonNegative(item.failCount);
    const lastLatencyMs = nonNegative(item.lastMs ?? item.latencyMs ?? item.lastLatencyMs);
    const avgLatencyMs = nonNegative(item.avgMs ?? item.avgLatencyMs);
    const itemUpdatedAt = text(item.updatedAt, 80) || updatedAt;
    out.set(nodeIndex, {
      status: normalizeHealthStatus(item.healthStatus ?? item.status ?? item.state, count, failCount),
      source: 'node-latency',
      ...(itemUpdatedAt ? { updatedAt: itemUpdatedAt } : {}),
      ...(lastLatencyMs !== undefined ? { lastLatencyMs } : {}),
      ...(avgLatencyMs !== undefined ? { avgLatencyMs } : {}),
    });
  }
  return out;
}

function httpStatusOf(value: unknown): number | undefined {
  const n = finiteNumber(value);
  return n !== undefined && Number.isInteger(n) && n >= 100 && n <= 599 ? n : undefined;
}

function dialectIdFor(node: ModelNode | undefined, model: string): string {
  if (!node) return 'unknown';
  try { return text(dialectFor(node, model)?.id, 40) || 'unknown'; } catch { return 'unknown'; }
}

function targetReportBase(
  target: ModelProbeTarget,
  operation: ModelProbeOperation,
  config: AppConfig,
  registry: CapabilityRegistry,
  health: NodeHealthMap = new Map(),
): ModelProbeTargetReport {
  const node = toModelNodes(config)[target.nodeIndex];
  const capability = capabilityFor(registry, target.model, node);
  const configured = nodeConfigured(nodeAt(config, target.nodeIndex));
  const nodeHealth = health.get(target.nodeIndex);
  return {
    nodeIndex: target.nodeIndex,
    model: target.model,
    operation,
    dialect: dialectIdFor(node, target.model),
    status: configured ? 'not_tested' : 'unavailable',
    tested: false,
    capabilitySource: capability.source,
    knownOperations: capability.operations,
    ...(nodeHealth ? {
      healthStatus: nodeHealth.status,
      healthSource: nodeHealth.source,
      ...(nodeHealth.updatedAt ? { healthUpdatedAt: nodeHealth.updatedAt } : {}),
      ...(nodeHealth.lastLatencyMs !== undefined ? { latencyMs: nodeHealth.lastLatencyMs } : {}),
      ...(nodeHealth.avgLatencyMs !== undefined ? { avgLatencyMs: nodeHealth.avgLatencyMs } : {}),
    } : {}),
    ...(configured ? {} : { reason: 'node_not_configured_or_disabled' }),
  };
}

interface DedicatedProbeClient {
  client: ModelProbeRouteClient;
  /** The client is single-node by construction, so its only valid index is 0. */
  nodeIndex: 0;
}

function makeDedicatedClient(options: ModelProbeOptions, target: ModelProbeTarget, timeoutMs: number): DedicatedProbeClient {
  const configuredNode = toModelNodes(options.getConfig())[target.nodeIndex];
  if (typeof options.client.createProbeClient === 'function') {
    return {
      client: options.client.createProbeClient({
        failover: false,
        retries: 0,
        timeoutMs,
        nodeIndex: target.nodeIndex,
        model: target.model,
        ...(configuredNode ? { node: configuredNode } : {}),
      }),
      nodeIndex: 0,
    };
  }
  // A new one-node client is intentional. Reusing the production client with
  // all nodes lets resolveRoute prefer a different member of the same model
  // group, which would make an exact-node probe report a false success.
  return {
    client: createModelClient({
    nodes: () => {
      const node = toModelNodes(options.getConfig())[target.nodeIndex];
      return node ? [node] : [];
    },
    registry: options.getRegistry,
    failover: false,
    retries: 0,
    timeoutMs,
    logger: {
      warn: (message, meta) => options.logger?.warn?.(message, safeMessage(meta)),
      info: (message, meta) => options.logger?.info?.(message, safeMessage(meta)),
      error: (message, meta) => options.logger?.error?.(message, safeMessage(meta)),
    },
    }),
    nodeIndex: 0,
  };
}

async function probeOne(
  target: ModelProbeTarget,
  operation: ModelProbeOperation,
  request: ModelProbeRequest,
  options: ModelProbeOptions,
  config: AppConfig,
  registry: CapabilityRegistry,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  health: NodeHealthMap,
): Promise<ModelProbeTargetReport> {
  const base = targetReportBase(target, operation, config, registry, health);
  if (base.status === 'unavailable') return base;
  if (signal?.aborted) return { ...base, status: 'cancelled', reason: 'caller_cancelled' };

  const startedAt = Date.now();
  const bounded = linkedSignal(signal, timeoutMs);
  try {
    if (operation === 'image.edit' || operation === 'vision' || operation === 'interrogate' || operation === 'any') {
      return { ...base, durationMs: Date.now() - startedAt, reason: 'operation_requires_explicit_probe_shape' };
    }
    if (operation === 'chat') {
      const node = toModelNodes(config)[target.nodeIndex];
      const capability = capabilityFor(registry, target.model, node);
      if (capability.operations.length > 0 && !capability.operations.includes('chat')) {
        return {
          ...base,
          status: 'unavailable',
          durationMs: Date.now() - startedAt,
          capabilitySource: capability.source,
          knownOperations: capability.operations,
          reason: 'model_does_not_support_chat',
        };
      }
      let dialectSupportsChat = false;
      try { dialectSupportsChat = Boolean(node && dialectFor(node, target.model).supports('chat')); } catch { /* report below */ }
      if (!dialectSupportsChat) {
        return {
          ...base,
          status: 'unavailable',
          durationMs: Date.now() - startedAt,
          capabilitySource: capability.source,
          knownOperations: capability.operations,
          reason: 'node_dialect_does_not_support_chat',
        };
      }
      const dedicated = makeDedicatedClient(options, target, timeoutMs);
      const chatRequest: ChatRequest = {
        model: target.model,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        maxTokens: 8,
        temperature: 0,
        timeoutMs,
        signal: bounded.signal,
        toolChoice: 'none',
      };
      const result = await dedicated.client.chat(dedicated.nodeIndex, chatRequest);
      const latencyMs = Date.now() - startedAt;
      return {
        ...base, status: 'healthy', tested: true, latencyMs, durationMs: latencyMs,
        ...(httpStatusOf(result.status) !== undefined ? { httpStatus: httpStatusOf(result.status) } : {}),
        testedModel: target.model, capabilitySource: capability.source, knownOperations: capability.operations,
      };
    }
    const dedicated = makeDedicatedClient(options, target, timeoutMs);
    if (operation === 'image.generate') {
      if (request.allowGeneration !== true || !text(request.prompt, 2_000)) {
        return { ...base, durationMs: Date.now() - startedAt, reason: 'media_generation_requires_allowGeneration_and_prompt' };
      }
      if (typeof dedicated.client.generateImages !== 'function') return { ...base, durationMs: Date.now() - startedAt, status: 'unavailable', reason: 'image_generation_client_unavailable' };
      const imageRequest: ImageGenerationRequest = {
        model: target.model, prompt: text(request.prompt, 2_000), count: 1, timeoutMs, signal: bounded.signal,
      };
      const result = await dedicated.client.generateImages(dedicated.nodeIndex, imageRequest);
      const accepted = Array.isArray(result.images) && result.images.length > 0 && Boolean(result.images[0]?.data);
      const latencyMs = Date.now() - startedAt;
      return { ...base, status: accepted ? 'healthy' : 'unhealthy', tested: true, latencyMs, durationMs: latencyMs, ...(httpStatusOf(result.status) !== undefined ? { httpStatus: httpStatusOf(result.status) } : {}), artifactAccepted: accepted, outputCount: result.images.length, reason: accepted ? 'artifact_accepted_artifact_suppressed' : 'empty_image_response' };
    }
    if (operation === 'video.generate') {
      if (request.allowGeneration !== true || !text(request.prompt, 2_000)) {
        return { ...base, durationMs: Date.now() - startedAt, reason: 'media_generation_requires_allowGeneration_and_prompt' };
      }
      if (typeof dedicated.client.generateVideo !== 'function') return { ...base, durationMs: Date.now() - startedAt, status: 'unavailable', reason: 'video_generation_client_unavailable' };
      const videoRequest: VideoGenerationRequest = {
        model: target.model, prompt: text(request.prompt, 2_000), timeoutMs, signal: bounded.signal, waitForCompletion: false,
      };
      const result = await dedicated.client.generateVideo(dedicated.nodeIndex, videoRequest);
      const accepted = Array.isArray(result.videos) && result.videos.length > 0
        && result.videos.some((item) => Boolean(item?.data || item?.requestId));
      const jobAccepted = accepted && result.videos.some((item) => Boolean(item?.requestId));
      const latencyMs = Date.now() - startedAt;
      return { ...base, status: accepted ? 'healthy' : 'unhealthy', tested: true, latencyMs, durationMs: latencyMs, ...(httpStatusOf(result.status) !== undefined ? { httpStatus: httpStatusOf(result.status) } : {}), artifactAccepted: accepted, jobAccepted, outputCount: result.videos.length, reason: accepted ? 'job_or_artifact_accepted_artifact_suppressed' : 'empty_video_response' };
    }
    return { ...base, durationMs: Date.now() - startedAt, reason: 'unsupported_probe_operation' };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const safe = safeError(error) || { message: 'probe_failed' };
    return { ...base, status: bounded.signal.aborted && signal?.aborted ? 'cancelled' : 'unhealthy', tested: true, latencyMs, durationMs: latencyMs, ...(httpStatusOf(safe.status) !== undefined ? { httpStatus: httpStatusOf(safe.status) } : {}), error: safe };
  } finally {
    bounded.cleanup();
  }
}

function groupMatchesSelector(group: ModelProbeGroupReport, selector: string): boolean {
  const wanted = selector.toLowerCase();
  return group.id.toLowerCase() === wanted || Boolean(group.name && group.name.toLowerCase() === wanted);
}

function declaredModel(config: AppConfig, groups: ModelProbeGroupReport[], model: string): boolean {
  const wanted = model.toLowerCase();
  const configured = (config.llm?.apiKeys || []).some((node) => nodeModels(record(node)).some((item) => item.toLowerCase() === wanted));
  return configured || groups.some((group) => group.targets.some((target) => target.model.toLowerCase() === wanted));
}

function isRouteSelector(model: string, groups: ModelProbeGroupReport[], config: AppConfig): boolean {
  return Boolean(model) && !declaredModel(config, groups, model)
    && (model.toLowerCase().startsWith('auto/') || model.toLowerCase().startsWith('group/') || groups.some((group) => groupMatchesSelector(group, model)));
}

function selectTargets(
  request: ModelProbeRequest,
  action: ModelProbeAction,
  operation: ModelProbeOperation | undefined,
  config: AppConfig,
  registry: CapabilityRegistry,
  client: ModelProbeRouteClient,
): { targets: ModelProbeTarget[]; groups: ModelProbeGroupReport[]; truncated: boolean } {
  const model = text(request.model, 240);
  const requestedGroup = text(request.group ?? request.groupId, 120);
  const exactNode = finiteIndex(request.nodeIndex);
  const preferred = finiteIndex(request.preferredNodeIndex);
  const allGroups = routeGroupsFromClient(client);
  const modelSelector = isRouteSelector(model, allGroups, config);
  const modelDeclared = model ? declaredModel(config, allGroups, model) : false;
  const hasRouteCatalog = typeof client.routeGroups === 'function';
  const nodes = toModelNodes(config);
  const routeSelector = requestedGroup || (modelSelector ? model : '');
  const matchingGroups = allGroups.filter((group) => {
    if (routeSelector && !groupMatchesSelector(group, routeSelector)) return false;
    if (model && !modelSelector
      && group.model?.toLowerCase() !== model.toLowerCase()
      && !group.targets.some((target) => modelTargetMatches(target, model))) return false;
    return groupSupportsOperation(group, operation, registry, nodes);
  });
  let groups = matchingGroups;
  let targets: ModelProbeTarget[] = [];
  if (routeSelector) {
    // When a route catalog is available, an absent or operation-incompatible
    // selector is authoritative. Do not let a permissive resolver turn it into
    // a raw/default model request.
    if (!hasRouteCatalog || matchingGroups.length > 0) {
      targets = routeTargetsFromClient(client, routeSelector, operation, preferred);
      if (targets.length && hasRouteCatalog) {
        const keyOf = (target: ModelProbeTarget) => String(target.nodeIndex) + ':' + target.model.toLowerCase();
        const allowed = new Set(matchingGroups.flatMap((group) => group.targets.filter((target) => targetSupportsOperation(target, operation, registry, nodes))).map(keyOf));
        targets = targets.filter((target) => allowed.has(keyOf(target)));
      }
      if (!targets.length) targets = matchingGroups.flatMap((group) => group.targets.filter((target) => targetSupportsOperation(target, operation, registry, nodes)));
    }
  } else if (model) {
    targets = routeTargetsFromClient(client, model, operation, preferred);
    if (!targets.length) targets = configTargets(config, model, preferred);
    // An explicitly supplied, unknown chat model is still a useful exact
    // probe. Pin it to the requested/preferred node or the configured main
    // node; never replace it with that node's different declared model.
    if (!targets.length && !modelDeclared && action === 'test' && operation === 'chat') {
      const cfg = config as unknown as { agent?: { mainNodeIndex?: number } };
      const nodeIndex = exactNode ?? preferred ?? finiteIndex(cfg.agent?.mainNodeIndex ?? config.llm?.chatNodeIndex) ?? 0;
      if (nodeIndex < nodes.length) targets = [{ nodeIndex, model }];
    }
  } else if (action === 'test') {
    const cfg = config as unknown as { agent?: { mainModel?: string; mainNodeIndex?: number } };
    const defaultModel = text(cfg.agent?.mainModel || config.llm?.chatModel, 240);
    const defaultNode = finiteIndex(cfg.agent?.mainNodeIndex ?? config.llm?.chatNodeIndex) ?? 0;
    const defaultSelector = isRouteSelector(defaultModel, allGroups, config);
    groups = allGroups.filter((group) => {
      if (defaultSelector && !groupMatchesSelector(group, defaultModel)) return false;
      if (!defaultSelector && defaultModel
        && group.model?.toLowerCase() !== defaultModel.toLowerCase()
        && !group.targets.some((target) => modelTargetMatches(target, defaultModel))) return false;
      return groupSupportsOperation(group, operation || 'chat', registry, nodes);
    });
    const defaultPreferred = preferred ?? exactNode ?? defaultNode;
    if (defaultModel) targets = routeTargetsFromClient(client, defaultModel, operation || 'chat', defaultPreferred);
    if (targets.length && defaultSelector && hasRouteCatalog) {
      const keyOf = (target: ModelProbeTarget) => String(target.nodeIndex) + ':' + target.model.toLowerCase();
      const allowed = new Set(groups.flatMap((group) => group.targets.filter((target) => targetSupportsOperation(target, operation || 'chat', registry, nodes))).map(keyOf));
      targets = targets.filter((target) => allowed.has(keyOf(target)));
    } else if (targets.length && !defaultSelector) {
      targets = targets.filter((target) => modelTargetMatches(target, defaultModel));
    }
    if (!targets.length && defaultModel && !defaultSelector) targets = [{ nodeIndex: defaultPreferred, model: defaultModel }];
  } else {
    targets = matchingGroups.flatMap((group) => group.targets.filter((target) => targetSupportsOperation(target, operation, registry, nodes)));
  }
  if (exactNode !== undefined) targets = targets.filter((target) => target.nodeIndex === exactNode);
  if (model && !modelSelector) targets = targets.filter((target) => modelTargetMatches(target, model));
  if (requestedGroup && model) targets = targets.filter((target) => modelTargetMatches(target, model));
  const bounded = uniqueTargets(targets, clamp(request.maxTargets, MAX_TARGETS, 1, MAX_TARGETS), preferred ?? exactNode ?? (action === 'test' && !model && !requestedGroup ? finiteIndex((config as unknown as { agent?: { mainNodeIndex?: number } }).agent?.mainNodeIndex ?? config.llm?.chatNodeIndex) : undefined));
  const visibleGroups = groups.slice(0, MAX_ROUTE_GROUPS);
  return { targets: bounded.targets, groups: visibleGroups, truncated: bounded.truncated || groups.length > MAX_ROUTE_GROUPS };
}

function statusReports(targets: ModelProbeTarget[], operation: ModelProbeOperation, config: AppConfig, registry: CapabilityRegistry, health: NodeHealthMap): ModelProbeTargetReport[] {
  return targets.map((target) => targetReportBase(target, operation, config, registry, health));
}

export function createModelProbeHandler(options: ModelProbeOptions): { probe: (request: ModelProbeRequest, signal?: AbortSignal) => Promise<ModelProbeResponse> } {
  return {
    async probe(input: ModelProbeRequest = {}, signal?: AbortSignal): Promise<ModelProbeResponse> {
      const action = normalizeAction(input.action) || 'status';
      const operation = normalizeOperation(input.operation ?? input.op) || (action === 'test' ? 'chat' : undefined);
      const config = options.getConfig();
      const registry = options.getRegistry();
      const selected = selectTargets(input, action, operation, config, registry, options.client);
      let health: NodeHealthMap = new Map();
      if (typeof options.getNodeHealth === 'function') {
        try { health = normalizeNodeHealth(await options.getNodeHealth()); } catch { health = new Map(); }
      }
      if (signal?.aborted) throw signal.reason || new Error('model_probe_cancelled');
      if (action === 'routes') {
        const reports = statusReports(selected.targets, operation || 'any', config, registry, health);
        return { ok: true, action, ...(operation ? { operation } : {}), ...(text(input.model, 240) ? { model: text(input.model, 240) } : {}), ...(text(input.group ?? input.groupId, 120) ? { group: text(input.group ?? input.groupId, 120) } : {}), dryRun: true, generationPerformed: false, artifactsSuppressed: true, routeGroups: selected.groups, truncated: selected.truncated, targets: reports, summary: reportSummary(reports) };
      }
      if (action === 'status') {
        const reports = statusReports(selected.targets, operation || 'any', config, registry, health);
        return { ok: true, action, ...(operation ? { operation } : {}), ...(text(input.model, 240) ? { model: text(input.model, 240) } : {}), ...(text(input.group ?? input.groupId, 120) ? { group: text(input.group ?? input.groupId, 120) } : {}), dryRun: true, generationPerformed: false, artifactsSuppressed: true, routeGroups: selected.groups, truncated: selected.truncated, targets: reports, summary: reportSummary(reports) };
      }
      if (!operation || operation === 'any') return { ok: false, action, dryRun: true, generationPerformed: false, artifactsSuppressed: true, error: 'test_requires_a_specific_operation' };
      if (!selected.targets.length) return { ok: false, action, operation, dryRun: !MEDIA_OPERATIONS.has(operation), generationPerformed: false, artifactsSuppressed: true, routeGroups: selected.groups, truncated: selected.truncated, targets: [], summary: reportSummary([]), error: 'no_matching_route_target' };
      const timeoutMs = clamp(input.timeoutMs, DEFAULT_TIMEOUT_MS, 1_000, MAX_TIMEOUT_MS);
      const reports = await mapBounded(selected.targets, MAX_CONCURRENCY, signal, (target) => probeOne(target, operation, input, options, config, registry, signal, timeoutMs, health));
      const generated = MEDIA_OPERATIONS.has(operation) && input.allowGeneration === true && Boolean(text(input.prompt, 2_000));
      const healthy = reports.some((report) => report.status === 'healthy');
      return { ok: healthy, action, operation, ...(text(input.model, 240) ? { model: text(input.model, 240) } : {}), ...(text(input.group ?? input.groupId, 120) ? { group: text(input.group ?? input.groupId, 120) } : {}), dryRun: !generated, generationPerformed: generated, artifactsSuppressed: true, routeGroups: selected.groups, targets: reports, truncated: selected.truncated, summary: reportSummary(reports) };
    },
  };
}

export function modelProbeResultText(result: ModelProbeResponse): string {
  return JSON.stringify(result);
}
