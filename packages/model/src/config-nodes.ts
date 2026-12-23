import { createHash } from 'node:crypto';
import type { AppConfig, ConfigCapabilityOverride } from '../../config/src/index.js';
import { detectDialect } from './dialect-detection.js';
import type { CapabilityOverride } from './capability/registry.js';
import { ALL_OPERATIONS } from './capability/memory.js';
import type { ModelNode, ModelOperation, ProviderDialect } from './ports.js';

type MappedModelNode = ModelNode & {
  kind?: string;
  provider?: string;
  __dialectExplicit?: boolean;
  __declaredDialect?: string;
};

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

/** baseUrl+key 的不可逆摘要。能力记忆按它隔离：换 key 自动重新验证，旧结论不继承。 */
export function modelCredentialFingerprint(baseUrl: string, apiKey: string | undefined): string {
  const key = String(apiKey || '').trim();
  if (!key) return '';
  return createHash('sha256').update(String(baseUrl || '').trim() + '|' + key).digest('hex').slice(0, 16);
}

/** 管理面板和 bot 必须用相同的节点类型、协议来源及模型声明构建路由。 */
export function toModelNodes(cfg: AppConfig, mapHeaders?: (headers: ModelNode['headers'], key: string) => ModelNode['headers']): MappedModelNode[] {
  const nodes = cfg.llm?.apiKeys || [];
  return nodes.map((node) => {
    const raw = node as unknown as Record<string, unknown>;
    const inferred = inferDialect(raw);
    const mapped: MappedModelNode = {
      name: node.name,
      kind: node.kind,
      dialect: inferred.dialect,
      baseUrl: node.baseUrl,
      apiKey: node.key,
      headers: mapHeaders ? mapHeaders(node.headers, node.key) : node.headers,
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

/** AppConfig.llm.capabilityOverrides(配置层) → model 层 CapabilityOverride[]。把 string[] operations 转成强类型 ModelOperation[]。 */
export function toCapabilityOverrides(overrides: ConfigCapabilityOverride[] | undefined): CapabilityOverride[] {
  if (!Array.isArray(overrides) || !overrides.length) return [];
  return overrides
    .filter((o) => o && String(o.model || '').trim())
    .map((o) => {
      const ops = (o.operations || []).map((op) => String(op || '').trim() as ModelOperation).filter((op) => ALL_OPERATIONS.includes(op));
      return ops.length ? { model: String(o.model).trim(), operations: ops } : { model: String(o.model).trim() };
    });
}
