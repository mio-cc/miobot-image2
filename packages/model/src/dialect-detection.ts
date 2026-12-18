import type { ProviderDialect } from '@miobot-v2/shared';

/** 协议检测结果；同时用于共享的云端协议。 */
export type DetectedDialect = ProviderDialect | 'cloudbase';

export type DialectDetectionConfidence = 'explicit' | 'strong' | 'weak' | 'fallback';

export type DialectDetectionSource = 'dialect' | 'provider' | 'url' | 'model' | 'default';

export interface DialectDetectionInput {
  /** 手动选定的协议。有效值优先于其它所有线索。 */
  dialect?: string;
  /** 提供商名称或常见别名，例如 `google`、`hf`、`tencent-cloudbase`。 */
  provider?: string;
  /** 节点基址，或用于判定的请求 URL。不会把凭据、查询参数写入结果。 */
  baseUrl?: string;
  url?: string;
  model?: string;
}

export interface DialectDetectionResult {
  dialect: DetectedDialect;
  confidence: DialectDetectionConfidence;
  source: DialectDetectionSource;
  /** 只包含固定的信号描述，不回显输入值、主机名、路径或查询参数。 */
  evidence: string[];
}

const DIALECTS = new Set<DetectedDialect>([
  'openai', 'responses', 'anthropic', 'gemini', 'huggingface', 'custom', 'fal', 'cloudbase',
]);

const PROVIDER_ALIASES: Record<string, DetectedDialect> = {
  openai: 'openai',
  oai: 'openai',
  'open-ai': 'openai',
  'openai-compatible': 'openai',
  'openai-compatible-api': 'openai',
  responses: 'responses',
  'openai-responses': 'responses',
  'openai-responses-api': 'responses',
  azure: 'openai',
  'azure-openai': 'openai',
  anthropic: 'anthropic',
  claude: 'anthropic',
  'anthropic-compatible': 'anthropic',
  gemini: 'gemini',
  google: 'gemini',
  'google-ai': 'gemini',
  'google-ai-studio': 'gemini',
  vertex: 'gemini',
  'vertex-ai': 'gemini',
  huggingface: 'huggingface',
  'hugging-face': 'huggingface',
  hf: 'huggingface',
  fal: 'fal',
  'fal-ai': 'fal',
  custom: 'custom',
  compatible: 'custom',
  cloudbase: 'cloudbase',
  'tencent-cloudbase': 'cloudbase',
};

/**
 * 离线选择最可能的上游协议。回退结果会明确标记 `fallback`，供调用方按模型覆盖；
 * 本函数不发送探测请求，也不会把未识别的名称当成协议。
 */
export function detectDialect(input: DialectDetectionInput): DialectDetectionResult {
  const explicit = normalizeLabel(input.dialect);
  const explicitDialect = isDialect(explicit) ? explicit : PROVIDER_ALIASES[explicit];
  if (explicitDialect) {
    return result(explicitDialect, 'explicit', 'dialect', ['recognized explicit dialect']);
  }

  const provider = normalizeLabel(input.provider);
  const providerKey = provider.split(/[/:]/, 1)[0] || provider;
  const providerDialect = PROVIDER_ALIASES[providerKey];
  if (providerDialect) {
    return result(providerDialect, 'strong', 'provider', ['recognized provider alias']);
  }

  for (const value of [input.url, input.baseUrl]) {
    const signal = detectUrlSignal(value);
    if (signal) return result(signal.dialect, signal.confidence, 'url', [signal.evidence]);
  }

  const modelSignal = detectModelSignal(input.model);
  if (modelSignal) return result(modelSignal, 'weak', 'model', ['recognized model identifier pattern']);

  return result('openai', 'fallback', 'default', ['no recognizable protocol signal']);
}

function result(
  dialect: DetectedDialect,
  confidence: DialectDetectionConfidence,
  source: DialectDetectionSource,
  evidence: string[],
): DialectDetectionResult {
  return { dialect, confidence, source, evidence };
}

function isDialect(value: string): value is DetectedDialect {
  return DIALECTS.has(value as DetectedDialect);
}

function normalizeLabel(value: string | undefined): string {
  return String(value || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
}

function detectUrlSignal(value: string | undefined): {
  dialect: DetectedDialect;
  confidence: 'strong' | 'weak';
  evidence: string;
} | undefined {
  const parsed = parseUrl(value);
  if (!parsed) return undefined;

  const { host, path } = parsed;
  const isTencentHost = host === 'tencentcloudapi.com' || host.endsWith('.tencentcloudapi.com');
  const isCloudBaseHost = host.includes('cloudbase')
    || host.endsWith('.tcloudbaseapp.com')
    || host.endsWith('.tcloudbasegateway.com');
  const cloudBaseRoute = /(?:^|[\/_-])(?:cloudbase|hunyuan-image|hy-image)(?:[\/_-]|$)/i.test(path);
  const tencentHunyuanHost = (isTencentHost && /^(?:hunyuan|hunyuan-image|aiart)(?:\.|$)/i.test(host))
    || /(?:^|\.)(?:hunyuan|hunyuan-image|aiart)\.cloud\.tencent\.com$/i.test(host);
  if (isCloudBaseHost || tencentHunyuanHost || (isTencentHost && cloudBaseRoute)) {
    return { dialect: 'cloudbase', confidence: 'strong', evidence: 'CloudBase or Tencent endpoint signal' };
  }

  if (host === 'fal.ai' || host.endsWith('.fal.ai') || host === 'fal.run' || host.endsWith('.fal.run')) {
    return { dialect: 'fal', confidence: 'strong', evidence: 'fal endpoint host signal' };
  }
  if (host === 'api.anthropic.com' || host.endsWith('.anthropic.com')) {
    return { dialect: 'anthropic', confidence: 'strong', evidence: 'Anthropic endpoint host signal' };
  }
  if (host === 'generativelanguage.googleapis.com'
    || host.endsWith('.generativelanguage.googleapis.com')
    || host === 'aiplatform.googleapis.com'
    || host.endsWith('.aiplatform.googleapis.com')) {
    return { dialect: 'gemini', confidence: 'strong', evidence: 'Google model endpoint host signal' };
  }
  if (host === 'huggingface.co' || host.endsWith('.huggingface.co') || host === 'hf.co' || host.endsWith('.hf.co')) {
    return { dialect: 'huggingface', confidence: 'strong', evidence: 'Hugging Face endpoint host signal' };
  }
  if (/\/(?:v1\/)?responses(?:\/|$)/i.test(path)) {
    return { dialect: 'responses', confidence: 'strong', evidence: 'Responses API route signal' };
  }
  if (host === 'api.openai.com' || host.endsWith('.openai.com') || host.endsWith('.openai.azure.com')) {
    return { dialect: 'openai', confidence: 'strong', evidence: 'OpenAI-compatible endpoint host signal' };
  }

  if (/\/cloudbase\/wand\/hunyuan-image\/v35-generation(?:\/|$)/i.test(path)) {
    return { dialect: 'cloudbase', confidence: 'strong', evidence: 'CloudBase image route signal' };
  }
  if (/\/(?:v1beta\/)?models\/[^/]+:generatecontent(?:$|\/)/i.test(path)) {
    return { dialect: 'gemini', confidence: 'strong', evidence: 'Gemini generateContent route signal' };
  }
  // Magpie and most OpenAI-compatible relays expose their whole surface under
  // a plain `/v1` base. Treat that base as the transport protocol before using
  // a provider prefix in the model name; a relay may publish CloudBase models
  // while still requiring `/chat/completions` and `/images/generations`.
  if (/\/(?:api\/)?v1\/?$/i.test(path)) {
    return { dialect: 'openai', confidence: 'weak', evidence: 'OpenAI-compatible v1 base route signal' };
  }
  if (/\/(?:v1\/)?messages(?:$|\/)/i.test(path)) {
    return { dialect: 'anthropic', confidence: 'weak', evidence: 'Messages API route signal' };
  }
  if (/\/(?:v1\/)?(?:chat\/completions|images\/generations)(?:$|\/)/i.test(path)) {
    return { dialect: 'openai', confidence: 'weak', evidence: 'OpenAI-compatible API route signal' };
  }
  if (/\/models\/(?:[^/]+\/)?[^/]+(?:$|\/)/i.test(path)
    && /huggingface|hf\.co/i.test(host)) {
    return { dialect: 'huggingface', confidence: 'weak', evidence: 'Hugging Face model route signal' };
  }
  return undefined;
}

function parseUrl(value: string | undefined): { host: string; path: string } | undefined {
  const raw = String(value || '').trim();
  if (!raw) return undefined;
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
    const parsed = new URL(hasScheme ? raw : `https://${raw}`);
    return { host: parsed.hostname.toLowerCase().replace(/\.$/, ''), path: parsed.pathname.toLowerCase() };
  } catch {
    return undefined;
  }
}

function detectModelSignal(value: string | undefined): DetectedDialect | undefined {
  const model = normalizeLabel(value).replace(/\s/g, '');
  if (!model) return undefined;
  if (model.toLowerCase().startsWith('cloudbase/')) return 'cloudbase';
  if (/(?:^|[^a-z0-9])hy-image-v3\.5-preview(?:$|[^a-z0-9])/i.test(model)) return 'cloudbase';
  if (/(?:^|[/,:])fal-ai\//i.test(model) || /^(?:fal|fal-ai):/i.test(model)) return 'fal';
  if (/(?:^|[/,:])(?:huggingface|hf)\//i.test(model) || /^(?:hf|huggingface):/i.test(model)) return 'huggingface';
  if (/(?:^|[/,:])responses(?:[-/:]|$)/i.test(model)) return 'responses';
  if (/(?:^|[^a-z0-9])claude(?:[-/:]|$)/i.test(model)) return 'anthropic';
  if (/(?:^|[/,:])gemini(?:[-/:]|$)/i.test(model) || /(?:^|[^a-z0-9])gemini[- ]?[0-9]/i.test(model)) return 'gemini';
  if (/(?:^|[/,:])imagen(?:[-/:]|$)/i.test(model) || /(?:^|[^a-z0-9])imagen[- ]?[0-9]/i.test(model)) return 'gemini';
  if (/(?:^|[^a-z0-9])(?:gpt|chatgpt|dall-e|o[134])[-/:0-9]/i.test(model)) return 'openai';
  return undefined;
}
