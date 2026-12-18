import { createHash } from 'node:crypto';
import type { AppConfig, ConfigCapabilityOverride } from '../../../packages/config/src/index.js';
import { detectDialect, type CapabilityOverride, type ModelNode, type ModelOperation, type ProviderDialect } from '../../../packages/model/src/index.js';

/** bot 各能力使用哪个节点（对应 16 路由表里 bot 那几条）。 */
export interface BotRouting {
  chatNodeIndex: number;
  imageNodeIndex: number;
  editNodeIndex: number;
  interrogateNodeIndex: number;
  videoNodeIndex: number;
  freeModeNodeIndex: number;
  /** 视频 HTTP 超时与轮询参数（透传 generateVideo）。 */
  videoTimeoutMs?: number;
  videoPollTimeoutMs?: number;
  videoPollIntervalMs?: number;
  /**
   * 生图/改图/反推的超时。以前这三个字段在 config 里归一化得好好的、面板上也能改，
   * 但从来没有任何调用方把它们传给 ModelClient，于是全部落到客户端默认的 60s——
   * 而 gpt-image 系单次出图 60-180s 很常见，等于所有生图必然超时。
   */
  imageTimeoutMs?: number;
  interrogateTimeoutMs?: number;
  /** 生图失败重试（面板上原本是个死输入框）。 */
  imageRetryCount?: number;
  imageRetryDelayMs?: number;
  /** 改图请求形态的手动挡。面板上这个下拉框以前对 ModelClient 完全无效。 */
  imageEditRequestMode?: 'auto' | 'json-images' | 'json-image' | 'multipart';
}

type MappedModelNode = ModelNode & {
  provider?: string;
  __dialectExplicit?: boolean;
  __declaredDialect?: string;
};

// ── R15/M-1+M-4：多源配置收口（bridge 是唯一读取点）────────────────────────
// 业务层禁止再写 `a ?? b ?? c` 多源链；凡是有历史双源/多源的字段，统一在
// bridge 里读一次、给定唯一优先级，业务侧只取 bridge 输出。

/**
 * 群历史上下文的单一读取点（M-1）。历史上 bot.groupContext.* 与 contextPolicy.* 双真源并存
 * （skipForward/includeImages 只有旧字段承载，其余字段被 contextPolicy 恒定短路），
 * 曾导致 AccessPage 开关失效——Harness Memory Layer 收口：唯一真源 contextPolicy.groupContext*，
 * 旧字段由 packages/config normalize 一次性迁移后删除。
 */
export function toGroupContextConfig(cfg: AppConfig): { enabled: boolean; messageCount: number; skipForward: boolean; includeImages: boolean; maxChars: number } {
  const cp = cfg.contextPolicy;
  return {
    enabled: cp?.groupContextEnabled ?? true,
    messageCount: cp?.groupContextMessages ?? 30,
    skipForward: cp?.groupContextSkipForward ?? true,
    includeImages: cp?.groupContextIncludeImages ?? true,
    maxChars: cp?.groupContextMaxChars ?? 4000,
  };
}

/**
 * 主聊天模型（节点+模型名）的单一读取点（M-4 前半）。历史四级 fallback：
 * 专用位 ?? planner ?? llm.chat* —— 收进 bridge 一处，语义与旧链路一致：
 * 显式专用位优先，没有专用配置时退到 chat 主模型。
 */
export function toMainModelSelection(cfg: AppConfig): { nodeIndex: number; model: string } {
  return {
    nodeIndex: Number(cfg.agent?.mainNodeIndex ?? cfg.llm?.chatNodeIndex ?? 0),
    model: String(cfg.agent?.mainModel || cfg.llm?.chatModel || '').trim(),
  };
}

/**
 * 推断节点方言：优先节点显式 dialect 字段（向后兼容，老配置没有则继续），
 * 其次看 provider 是否恰好是已知方言名，最后兜底 openai（= 现状行为）。
 * 注：给 ApiNode 正式加 dialect 字段属于 config schema 变更，待 P-config 落；此处用宽松读取桥接。
 */
function inferDialect(node: Record<string, unknown>): { dialect: ProviderDialect; explicit: boolean; declaredDialect?: string } {
  const detected = detectDialect({
    dialect: typeof node.dialect === 'string' ? node.dialect : undefined,
    provider: typeof node.provider === 'string' ? node.provider : undefined,
    url: typeof node.inferenceBaseUrl === 'string' ? node.inferenceBaseUrl : undefined,
    baseUrl: typeof node.baseUrl === 'string' ? node.baseUrl : undefined,
  });
  const explicit = detected.source === 'dialect';
  return {
    dialect: detected.dialect as ProviderDialect,
    explicit,
    ...(explicit ? { declaredDialect: detected.dialect } : {}),
  };
}

/** AppConfig.llm.apiKeys(ApiNode[]) → model 层 ModelNode[]。 */

/** baseUrl+key 的不可逆摘要。能力记忆按它隔离：换 key 自动重新验证，旧结论不继承。 */
export function modelCredentialFingerprint(baseUrl: string, apiKey: string | undefined): string {
  const key = String(apiKey || '').trim();
  if (!key) return '';
  return createHash('sha256').update(String(baseUrl || '').trim() + '|' + key).digest('hex').slice(0, 16);
}

export function toModelNodes(cfg: AppConfig): ModelNode[] {
  const nodes = cfg.llm?.apiKeys || [];
  return nodes.map((node) => {
    const raw = node as unknown as Record<string, unknown>;
    const inferred = inferDialect(raw);
    const mapped: MappedModelNode = {
      name: node.name,
      dialect: inferred.dialect,
      baseUrl: node.baseUrl,
      apiKey: node.key,
      headers: expandApiNodeHeaders(node.headers, node.key),
      models: node.models,
      enabled: node.enabled,
      concurrency: node.concurrency,
      credentialFingerprint: modelCredentialFingerprint(node.baseUrl, node.key),
      provider: typeof raw.provider === 'string' ? raw.provider : undefined,
      inferenceBaseUrl: typeof raw.inferenceBaseUrl === 'string' ? raw.inferenceBaseUrl : undefined,
      modelInvocationUrls: raw.modelsInvocationUrls && typeof raw.modelsInvocationUrls === 'object'
        ? raw.modelsInvocationUrls as Record<string, string>
        : undefined,
      __dialectExplicit: inferred.explicit,
      __declaredDialect: inferred.declaredDialect,
    };
    if (raw.requestMode !== undefined) mapped.requestMode = raw.requestMode as ModelNode['requestMode'];
    if (raw.custom !== undefined) mapped.custom = raw.custom as ModelNode['custom'];
    return mapped;
  });
}

/** AppConfig → bot-engine 路由切片（模型 + 开关）。每次 handle 读取，支持热重载。 */
function expandHeaderValue(value: string, apiKey: string): string {
  return String(value || '')
    .replace(/\{\{\s*apiKey\s*\}\}/gi, apiKey)
    .replace(/\{\{\s*env:([A-Z0-9_]+)\s*\}\}/gi, (_, name) => String(process.env[name] || ''))
    .replace(/^\$ENV:([A-Z0-9_]+)$/i, (_, name) => String(process.env[name] || ''));
}

function expandApiNodeHeaders(headers: Record<string, string> | undefined, apiKey: string): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object') return headers;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const expanded = expandHeaderValue(value, apiKey);
    if (expanded) out[key] = expanded;
  }
  return out;
}

export function toBotRouting(cfg: AppConfig): BotRouting {
  return {
    chatNodeIndex: cfg.llm.chatNodeIndex,
    imageNodeIndex: cfg.llm.imageNodeIndex,
    editNodeIndex: cfg.llm.editNodeIndex,
    interrogateNodeIndex: cfg.llm.interrogateNodeIndex,
    videoNodeIndex: cfg.llm.videoNodeIndex,
    freeModeNodeIndex: cfg.freeMode.nodeIndex,
    videoTimeoutMs: cfg.llm.videoTimeoutMs,
    videoPollTimeoutMs: cfg.llm.videoPollTimeoutMs,
    videoPollIntervalMs: cfg.llm.videoPollIntervalMs,
    imageTimeoutMs: cfg.llm.imageTimeoutMs,
    interrogateTimeoutMs: cfg.llm.interrogateTimeoutMs,
    imageRetryCount: cfg.llm.imageRetryCount,
    imageRetryDelayMs: cfg.llm.imageRetryDelayMs,
    imageEditRequestMode: cfg.llm.imageEditRequestMode,
  };
}

/** AppConfig.llm.capabilityOverrides(配置层) → model 层 CapabilityOverride[]。把 string[] operations 转成强类型 ModelOperation[]。 */
export function toCapabilityOverrides(overrides: ConfigCapabilityOverride[] | undefined): CapabilityOverride[] {
  if (!Array.isArray(overrides) || !overrides.length) return [];
  const ALLOWED: ModelOperation[] = ['chat', 'vision', 'interrogate', 'image.generate', 'image.edit', 'video.generate'];
  return overrides
    .filter((o) => o && String(o.model || '').trim())
    .map((o) => {
      const ops = (o.operations || []).map((op) => String(op || '').trim() as ModelOperation).filter((op) => (ALLOWED as string[]).includes(op));
      return ops.length ? { model: String(o.model).trim(), operations: ops } : { model: String(o.model).trim() };
    });
}
