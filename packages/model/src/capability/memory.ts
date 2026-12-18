/**
 * 能力记忆：把「这个模型能干什么」变成运行时学习到的状态，而不是代码里的名字表。
 *
 * 背景（2026-11-16）：能力档案原来只有「内置正则 + 用户覆盖」两级，认不出的模型一律
 * 兜底成「只会 chat」，于是 ModelClient 在本地直接拒掉——用户把网关自带的新模型填进
 * 生图位，请求根本没发出去，日志里也看不到任何上游错误。加一个模型就得改一次代码，
 * 这与「模型是主脑、harness 只提供事实」的设计相悖。
 *
 * 这里的做法与 params.ts 的参数自愈同源：不猜，先问环境，然后把结论记下来。
 *   - 成功调用 → 记「支持该操作」
 *   - 上游明确说这个模型不支持 → 记「不支持」，以后不再对着它重试
 *   - 大脑判定（model.capability.classify）→ 记「判定结论」
 *
 * key 用 dialect|baseUrl::model 而不是节点下标：换服务商自然失效，不会张冠李戴。
 */

import type { ModelOperation } from '../ports.js';
import { extractParamRejection } from './contract-extract-error.js';

export const ALL_OPERATIONS: ModelOperation[] = ['chat', 'vision', 'interrogate', 'image.generate', 'image.edit', 'video.generate'];

/** 结论从哪来——决定面板上怎么展示、以及谁可以覆盖谁。 */
export type CapabilitySource = 'user-override' | 'learned-call' | 'learned-rejected' | 'learned-llm' | 'builtin-hint' | 'unknown';

export interface LearnedCapability {
  /** 该模型被证实/判定支持的操作集合（空数组 = 已知全都不是）。 */
  operations: ModelOperation[];
  source: Exclude<CapabilitySource, 'user-override' | 'builtin-hint' | 'unknown'>;
  /** 判定依据，用于排障与面板展示（上游错误摘要 / 判定理由）。 */
  evidence?: string;
  updatedAt: string;
  /**
   * 负向判定发生的时间（2026-11-20）。
   *
   * 为什么需要：负向学习一旦永久生效，「这个模型不能看图」这类判定会跟着模型一辈子。
   * 线上真实事故：某次 vision 400 被记成「不支持 vision」→ 之后主模型永远收不到图片
   * → 引用了图让改图，改图走附件通道能成，但模型只能回「我看不到图」。
   * 有 revokedAt 之后，负向判定超过 TTL 会重新允许尝试一次，让上游有机会自我纠正。
   */
  revokedAt?: string;
}

export interface CapabilityMemory {
  get(key: string): LearnedCapability | undefined;
  /** 整条写入（覆盖语义）。 */
  set(key: string, value: LearnedCapability): void;
  delete(key: string): void;
  list(): Array<{ key: string } & LearnedCapability>;
}

export function createInMemoryCapabilityMemory(initial?: Record<string, LearnedCapability>): CapabilityMemory {
  const store = new Map<string, LearnedCapability>();
  for (const [key, value] of Object.entries(initial || {})) store.set(key, { ...value, operations: [...value.operations] });
  return {
    get: (key) => store.get(key),
    set: (key, value) => { store.set(key, { ...value, operations: [...value.operations] }); },
    delete: (key) => { store.delete(key); },
    list: () => [...store.entries()].map(([key, value]) => ({ key, ...value, operations: [...value.operations] })),
  };
}

/** 能唯一标识一个上游的最小信息（与 healing.ts 的 healingKey 同构）。 */
export interface CapabilityNodeRef {
  baseUrl?: string;
  dialect?: string;
  /**
   * 凭据指纹（2026-11-16）：同一网关、同一模型，不同 key 可能落在不同分组/渠道，
   * 能力事实必须按 key 隔离——换 key 后旧结论自动失效重新验证，而不是继承。
   * 由装配层对 baseUrl+apiKey 做不可逆摘要（不含密钥原文）。
   */
  credentialFingerprint?: string;
}

export function capabilityKey(node: CapabilityNodeRef | undefined, model: string): string {
  const base = String(node?.baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  const scope = String(node?.credentialFingerprint || 'anon').trim();
  return `${node?.dialect || 'openai'}|${base}::${scope}::${String(model || '').trim()}`;
}

/** 合并操作集合并去重（成功调用只带来「追加」，不会抹掉已知能力）。 */
export function mergeOperations(base: readonly ModelOperation[], add: readonly ModelOperation[]): ModelOperation[] {
  const out = new Set<ModelOperation>();
  for (const op of base) if (ALL_OPERATIONS.includes(op)) out.add(op);
  for (const op of add) if (ALL_OPERATIONS.includes(op)) out.add(op);
  return ALL_OPERATIONS.filter((op) => out.has(op));
}

export function revokeOperation(base: readonly ModelOperation[], remove: ModelOperation): ModelOperation[] {
  return base.filter((op) => op !== remove);
}

/**
 * 上游是否在说「这个模型不支持这个操作」。
 *
 * 只认明确的能力类拒绝，绝不把 429/5xx/网络故障当能力结论——否则一次上游抖动就会
 * 把可用模型永久判死（这正是参数自愈里刻意避开的坑）。
 */
export function diagnoseCapabilityRejection(status: number, payload: unknown): { rejected: true; evidence: string } | undefined {
  const code = Number(status);
  if (![400, 404, 405, 415, 422, 501].includes(code)) return undefined;
  const text = extractText(payload);
  if (!text) return undefined;
  // 参数拒绝属于请求体契约，不代表模型不具备当前操作。client 会先尝试参数自愈；
  // 自愈仍失败时也不能把原始 400/422 写成 image.generate 等操作的负向能力记忆。
  const paramRejection = extractParamRejection(code, payload);
  const modelLookupFailure = paramRejection?.param.toLowerCase() === 'model' && looksLikeModelLookupFailure(text);
  if ((paramRejection && !modelLookupFailure) || (!paramRejection && looksLikeParameterRejection(text))) return undefined;
  // 有明确的能力/端点措辞才算。
  // 「Invalid URL」是中转网关对「这条路由不存在」的标准回话（2026-11-16 实测
  // api.howtofix.id：/videos/generations → 404 Invalid URL (POST /v1/videos/generations)）。
  // 路由缺失是稳定事实，学下来可以省掉每次重试。
  // 注意 403 Access denied（permission_error）刻意**不学**：那是套餐/权限问题，
  // 换 key 或升级后同样请求就能通，把它记成「模型不支持」会长期误伤。
  if (!/(does not support|not support|unsupported|not capable|invalid model|model not found|unknown model|no such model|not available|invalid url|不支持|不可用|无此模型|模型不存在)/i.test(text)) {
    return undefined;
  }
  return { rejected: true, evidence: text.slice(0, 300) };
}

function looksLikeParameterRejection(text: string): boolean {
  const patterns = [
    /\b(?:unsupported|unknown|unrecognized|invalid|not supported|not permitted|not allowed)\s+(?:value|setting|option)\s+(?:for|of)\s+(?:the\s+)?(?:request\s+)?(?:parameter|argument|field|property)\b/i,
    /\b(?:unsupported|unknown|unrecognized|invalid|not supported|not permitted|not allowed|unexpected|extra)\s+(?:request\s+)?(?:parameter|argument|field|property)\b/i,
    /\b(?:request\s+)?(?:parameter|argument|field|property)\s*(?:[:=]\s*)?(?:['"`][^'"`]{1,60}['"`])?\s*(?:is\s+)?(?:unsupported|unknown|unrecognized|invalid|not supported|not permitted|not allowed|unexpected|extra)\b/i,
    /\b(?:does not support|doesn't support|cannot accept|can't accept)\b[^.!?\r\n]{0,80}\b(?:['"`][^'"`]{1,60}['"`]\s*)?(?:request\s+)?(?:parameter|argument|field|property)\b/i,
    /\b(?:invalid|unsupported|unknown|unrecognized)\s+(?:value|argument)\b[^.!?\r\n]{0,80}\b(?:for\s+)?(?:the\s+)?(?:request\s+)?(?:parameter|argument|field|property)\b/i,
    /\b(?:request\s+)?(?:parameter|argument|field|property)\b[^.!?\r\n]{0,80}\b(?:invalid|unsupported|unknown|unrecognized)\s+(?:value|argument)\b/i,
    /\b(?:unsupported|unknown|unrecognized|invalid)[_-](?:request[_-])?(?:parameter|argument|field|property)\b/i,
    /(?:不支持|未知|无法识别|不合法|无效|非法|不合格|错误|超出范围|不允许|多余|缺失)的?(?:请求)?参数\s*[：:]?\s*['"「]?[A-Za-z0-9_.]+/i,
    /参数\s*['"「]?[A-Za-z0-9_.]+['"」]?\s*(?:不支持|未知|无法识别|不合法|无效|非法|不合格|错误|超出范围|不允许|多余|缺失)/i,
    /[A-Za-z0-9_.]+\s*参数\s*(?:不支持|未知|无法识别|不合法|无效|非法|不合格|错误|超出范围|不允许|多余|缺失)/i,
    /(?:尺寸|画幅|分辨率|宽高|质量|画质|张数|数量|提示词|描述词|格式|编码|背景|参考图|图片|图像)\s*参数?\s*(?:不合格|不合法|无效|非法|错误|不支持|超出范围)/i,
  ];
  return patterns.some((pattern) => pattern.test(text));
}

function looksLikeModelLookupFailure(text: string): boolean {
  const patterns = [
    /\b(?:model_not_found|invalid_model|unknown_model)\b/i,
    /\b(?:invalid|unknown|no such)\s+model(?:\s+['"`][^'"`]+['"`])?(?=$|[\s.,:;])/i,
    /\bmodel(?:\s+['"`][^'"`]+['"`])?\s+(?:(?:was|is)\s+)?(?:not found|does not exist|unavailable|not available)\b/i,
  ];
  return patterns.some((pattern) => pattern.test(text));
}

function extractText(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (!payload) return '';
  try {
    return JSON.stringify(payload);
  } catch {
    return '';
  }
}
