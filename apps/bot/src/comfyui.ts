import { builtinComfyUiProfile, inferComfyUiPromptPolicy, type AppConfig, type ApiNode, type ComfyUiProfile, type ComfyUiPromptPolicy, type ComfyUiTransformConfig } from '../../../packages/config/src/index.js';
import type { ImageArtifact, ImageResult, ModelClient } from '../../../packages/model/src/index.js';
import { ComfyUiError, runComfyUiWorkflow, validateComfyUiProfile } from '../../../packages/comfyui/src/index.js';
import { stitchImages } from '../../../packages/image-compose/src/index.js';
import { runInComfyUiQueue } from './comfyui-queue.js';
import { isContentRejectionError, withPurposeFallback, type ModelFallbackController } from './model-fallback.js';
import { toMainModelSelection } from './config-bridge.js';
import { reportExternalTaskFromHandler } from '../../../packages/orchestration/src/external-task-context.js';
import { runWithAbort, throwIfAborted } from './image-abort.js';

export interface ComfyUiGenerateOptions {
  getConfig: () => AppConfig;
  client: ModelClient;
  /** P2(方案 6-P2)：用途级备用状态机（参数转化接 purpose = 'comfyui'）；不传保持原直调。 */
  fallback?: ModelFallbackController;
  logger?: { info(message: string, data?: Record<string, unknown>): void; warn(message: string, data?: Record<string, unknown>): void };
}

export interface ComfyUiGenerateRequest {
  nodeIndex: number;
  profileId: string;
  prompt: string;
  count?: number;
  /** planner 显式像素（可选，优先于从 prompt 文本推断）。 */
  width?: number;
  height?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface TransformResult {
  params: Record<string, unknown>;
  source: 'model' | 'fallback';
  confidence: number;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(text.slice(start, end + 1));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

const INTEGER_PARAM_KEYS = new Set(['width', 'height', 'steps', 'seed', 'batchSize']);

function isKrea2Profile(profile: ComfyUiProfile): boolean {
  return profile.promptPolicy?.modelFamily === 'krea-2' || /krea[-_ ]?2/i.test(`${profile.id} ${profile.name}`);
}

function promptPolicyFor(profile: ComfyUiProfile): ComfyUiPromptPolicy {
  return profile.promptPolicy || inferComfyUiPromptPolicy(profile.id, profile.name);
}

function collectAllowedEnums(profile: ComfyUiProfile): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [key, constraint] of Object.entries(profile.constraints || {})) {
    if (constraint?.enum?.length) out[key] = constraint.enum.map((item) => String(item));
  }
  if (profile.lora?.catalog?.length) out.loraId = ['none', ...profile.lora.catalog.map((item) => item.id)];
  return out;
}

function sanitizePromptText(value: unknown, policy: ComfyUiPromptPolicy): string {
  let text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  if (!policy.supportsWeights) {
    text = text.replace(/\(([^()\n]*?):\s*[+-]?(?:\d+(?:\.\d+)?|\.\d+)\)/g, '$1');
  } else {
    text = text.replace(/\(([^()\n]*?):\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\)/g, (_match, term: string, rawWeight: string) => {
      const weight = Math.max(policy.weightMin, Math.min(policy.weightMax, Number(rawWeight)));
      return `(${term}:${Number(weight.toFixed(3))})`;
    });
  }
  if (!policy.supportsBreak) text = text.replace(/\bBREAK\b/gi, ' ').replace(/\bAND\b/g, ' ');
  if (!policy.supportsLoraTags) text = text.replace(/<lora:[^>]*>/gi, '');
  if (!policy.supportsDynamicPrompts) {
    text = text.replace(/\{[^{}\n]*\|[^{}\n]*\}/g, (segment) => segment.slice(1, -1).split('|')[0]);
  }
  text = text.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const maxChars = Math.max(0, Math.trunc(Number(policy.maxPromptChars) || 0));
  if (maxChars > 0 && text.length > maxChars) {
    text = text.slice(0, maxChars).replace(/\s+\S*$/, '').trim();
  }
  return text;
}

type ComfyUiConstraintMap = NonNullable<ComfyUiProfile['constraints']>;

function alignSize(value: number, multiple: number): number {
  if (!Number.isFinite(value) || multiple <= 1) return Math.max(1, Math.round(value));
  return Math.max(multiple, Math.round(value / multiple) * multiple);
}

function clampSize(value: number, key: 'width' | 'height', constraints: ComfyUiConstraintMap, multiple: number): number {
  let n = Math.max(64, Math.round(value));
  const constraint = constraints[key];
  if (constraint?.min !== undefined) n = Math.max(constraint.min, n);
  if (constraint?.max !== undefined) n = Math.min(constraint.max, n);
  n = alignSize(n, multiple);
  if (constraint?.min !== undefined) n = Math.max(constraint.min, n);
  if (constraint?.max !== undefined) n = Math.min(constraint.max, n);
  return Math.max(16, Math.trunc(n));
}

/**
 * 用户请求中的尺寸/比例必须优先于模型自己猜的 1024x1024。
 * 支持 1280x720、16:9、横图、竖图、方图、宽屏、手机壁纸等。
 */
function requestedSizeFromPrompt(prompt: string, defaults: Record<string, unknown>, constraints: ComfyUiConstraintMap, policy: ComfyUiPromptPolicy): { width: number; height: number } | undefined {
  const text = String(prompt || '').toLowerCase();
  if (!text.trim()) return undefined;
  const multiple = policy.modelFamily === 'moss-image' ? 16 : 8;
  const explicit = text.match(/(\d{3,5})\s*[x×*]\s*(\d{3,5})/i);
  if (explicit) {
    return {
      width: clampSize(Number(explicit[1]), 'width', constraints, multiple),
      height: clampSize(Number(explicit[2]), 'height', constraints, multiple),
    };
  }
  const quality = text.match(/\b(1080|720)p\b/i);
  if (quality) {
    const height = Number(quality[1]);
    const width = Math.round(height * 16 / 9);
    return { width: clampSize(width, 'width', constraints, multiple), height: clampSize(height, 'height', constraints, multiple) };
  }
  let ratio: number | undefined;
  const ratioMatch = text.match(/(\d{1,2})\s*[:：]\s*(\d{1,2})/);
  if (ratioMatch) {
    const w = Number(ratioMatch[1]);
    const h = Number(ratioMatch[2]);
    if (w > 0 && h > 0) ratio = w / h;
  }
  if (ratio === undefined) {
    if (/超宽|全景|ultra[-\s]?wide|21:9/.test(text)) ratio = 21 / 9;
    else if (/宽屏|wide|landscape|风景|横向|横屏|横图|横版|横构图/.test(text)) ratio = 16 / 9;
    else if (/手机壁纸|竖屏|竖向|竖向图|竖版|竖构图|portrait|vertical|竖图/.test(text)) ratio = 9 / 16;
    else if (/方图|正方形|头像|square|1:1/.test(text)) ratio = 1;
  }
  if (ratio === undefined) return undefined;
  const defaultW = Number(defaults.width);
  const defaultH = Number(defaults.height);
  const baseArea = defaultW > 0 && defaultH > 0 ? defaultW * defaultH : 1024 * 1024;
  const height = Math.sqrt(Math.max(baseArea, 512 * 512) / ratio);
  const width = height * ratio;
  return { width: clampSize(width, 'width', constraints, multiple), height: clampSize(height, 'height', constraints, multiple) };
}

function sanitizeParams(profile: ComfyUiProfile, raw: Record<string, unknown>, prompt: string, count: number | undefined, maxBatchSize: number, options: { trustModelSize?: boolean } = {}): Record<string, unknown> {
  const policy = promptPolicyFor(profile);
  const defaults = profile.defaults || {};
  const constraints = profile.constraints || {};
  const allowed = new Set([...Object.keys(profile.parameterMap || {}), ...Object.keys(defaults), ...Object.keys(constraints)]);
  if (profile.lora) { allowed.add('loraId'); allowed.add('loraStrength'); }
  const out: Record<string, unknown> = { ...defaults };
  for (const key of allowed) {
    if (raw[key] === undefined) continue;
    let value: any = raw[key];
    const constraint = constraints[key];
    if (constraint?.type === 'number' || typeof value === 'number') {
      let n = Number(value);
      if (!Number.isFinite(n)) continue;
      // Krea 2 Turbo 本地 KSampler 的 CFG 0 会退化成几乎无引导的故障图；旧配置仍可能把 0 放进来。
      if (key === 'cfg' && isKrea2Profile(profile) && n <= 0) n = 1;
      if (constraint?.min !== undefined) n = Math.max(constraint.min, n);
      if (constraint?.max !== undefined) n = Math.min(constraint.max, n);
      if (policy.modelFamily === 'moss-image' && (key === 'width' || key === 'height')) n = Math.max(16, Math.round(n / 16) * 16);
      value = INTEGER_PARAM_KEYS.has(key) ? Math.trunc(n) : n;
    }
    if (constraint?.enum?.length && !constraint.enum.includes(String(value))) value = defaults[key];
    if (value !== undefined) out[key] = value;
  }
  if (profile.lora) {
    const catalog = profile.lora.catalog || [];
    const requestedId = String(raw.loraId ?? defaults.loraId ?? 'none');
    const selected = requestedId !== 'none'
      ? catalog.find((item) => item.id === requestedId || item.file === requestedId)
      : undefined;
    const selectedId = selected?.id || 'none';
    out.loraId = selectedId;
    if (selectedId === 'none') {
      out.loraStrength = 0;
    } else {
      const min = selected?.minStrength ?? 0;
      const max = selected?.maxStrength ?? 2;
      const rawStrength = Number(raw.loraStrength ?? defaults.loraStrength ?? selected?.defaultStrength ?? 0.6);
      out.loraStrength = Math.max(min, Math.min(max, Number.isFinite(rawStrength) ? rawStrength : (selected?.defaultStrength ?? 0.6)));
    }
  }
  const rawPrompt = raw.prompt !== undefined ? raw.prompt : defaults.prompt;
  out.prompt = sanitizePromptText(rawPrompt || prompt, policy) || sanitizePromptText(prompt, policy);
  const rawNegative = raw.negativePrompt !== undefined
    ? raw.negativePrompt
    : (defaults.negativePrompt !== undefined ? defaults.negativePrompt : policy.defaultNegativePrompt);
  if (policy.supportsNegativePrompt && rawNegative !== undefined) out.negativePrompt = sanitizePromptText(rawNegative, policy);
  else delete out.negativePrompt;
  for (const key of ['promptG', 'promptL', 'clipLPrompt', 't5Prompt']) {
    if (out[key] !== undefined) out[key] = sanitizePromptText(out[key], policy);
  }
  // planner 显式传 width/height 时优先于从 prompt 文本推断的尺寸
  // （planner 理解了用户"竖图""宽屏"意图后给出精确像素，比正则猜更可靠）。
  const hasExplicitDimensions = Number.isFinite(Number(raw.width)) && Number(raw.width) > 0
    || Number.isFinite(Number(raw.height)) && Number(raw.height) > 0;
  if (!hasExplicitDimensions) {
    const requestedSize = options.trustModelSize ? undefined : requestedSizeFromPrompt(prompt, defaults, constraints, policy);
    if (requestedSize && (profile.parameterMap?.width || profile.parameterMap?.height || defaults.width !== undefined || defaults.height !== undefined)) {
      out.width = requestedSize.width;
      out.height = requestedSize.height;
    }
  }
  const requestedCount = Math.trunc(Number(count || raw.batchSize || defaults.batchSize || 1));
  out.batchSize = profile.parameterMap?.batchSize ? Math.min(maxBatchSize, Math.max(1, requestedCount || 1)) : 1;
  return out;
}

export function sanitizeComfyUiPrompt(value: unknown, policy: ComfyUiPromptPolicy): string {
  return sanitizePromptText(value, policy);
}

export function sanitizeComfyUiParams(profile: ComfyUiProfile, raw: Record<string, unknown>, prompt: string, count: number | undefined, maxBatchSize: number): Record<string, unknown> {
  return sanitizeParams(profile, raw, prompt, count, maxBatchSize);
}

function fixedParams(profile: ComfyUiProfile, prompt: string): Record<string, unknown> {
  const policy = promptPolicyFor(profile);
  const out: Record<string, unknown> = { ...(profile.defaults || {}) };
  out.prompt = sanitizePromptText(prompt, policy) || sanitizePromptText(out.prompt, policy);
  const rawNegative = profile.defaults?.negativePrompt !== undefined ? profile.defaults.negativePrompt : policy.defaultNegativePrompt;
  if (policy.supportsNegativePrompt && rawNegative !== undefined) out.negativePrompt = sanitizePromptText(rawNegative, policy);
  else delete out.negativePrompt;
  for (const key of ['promptG', 'promptL', 'clipLPrompt', 't5Prompt']) {
    if (out[key] !== undefined) out[key] = sanitizePromptText(out[key], policy);
  }
  return out;
}

interface PromptEnhancementResult {
  prompt: string;
  source: 'model' | 'fallback';
}
function normalizePromptOutput(value: unknown): string {
  let text = String(value ?? '').trim();
  if (!text) return '';
  // 有些模型会返回 {"prompt":"..."} 外壳。
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && typeof parsed.prompt === 'string') text = parsed.prompt.trim();
  } catch { /* plain text */ }
  const fence = String.fromCharCode(96).repeat(3);
  if (text.startsWith(fence)) {
    text = text.slice(fence.length).trim();
    const end = text.lastIndexOf(fence);
    if (end >= 0) text = text.slice(0, end).trim();
  }
  for (const prefix of ['final prompt:', 'positive prompt:', 'prompt:']) {
    if (text.toLowerCase().startsWith(prefix)) text = text.slice(prefix.length).trim();
  }
  if (text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1).trim();
  return text;
}
function renderPromptTemplate(template: string, profile: ComfyUiProfile, prompt: string): string {
  const policy = promptPolicyFor(profile);
  return String(template || '')
    .replaceAll('{{userRequest}}', prompt.slice(0, 4000))
    .replaceAll('{{profileName}}', profile.name || profile.id)
    .replaceAll('{{modelFamily}}', policy.modelFamily)
    .replaceAll('{{variant}}', policy.variant)
    .replaceAll('{{promptSyntax}}', policy.promptSyntax)
    .replaceAll('{{promptLanguage}}', policy.language)
    .replaceAll('{{preferredFormat}}', policy.preferredFormat)
    .replaceAll('{{promptPolicy}}', JSON.stringify(policy))
    .replaceAll('{{maxPromptChars}}', String(policy.maxPromptChars))
    .replaceAll('{{defaultNegativePrompt}}', policy.defaultNegativePrompt || '')
    .replaceAll('{{promptNodeIds}}', JSON.stringify(profile.promptNodeIds || []));
}
function mergeTransformConfig(global: ComfyUiTransformConfig, profile: ComfyUiProfile): ComfyUiTransformConfig {
  const local = profile.transform || {};
  return {
    ...global,
    ...(local.enabled === undefined ? {} : { enabled: local.enabled }),
    ...(local.nodeIndex === undefined || local.nodeIndex === 0 ? {} : { nodeIndex: local.nodeIndex }),
    ...(local.model ? { model: local.model } : {}),
    ...(local.timeoutMs ? { timeoutMs: local.timeoutMs } : {}),
    ...(local.maxTokens ? { maxTokens: local.maxTokens } : {}),
    ...(local.promptTemplate ? { promptTemplate: local.promptTemplate } : {}),
  };
}

async function enhancePrompt(options: ComfyUiGenerateOptions, profile: ComfyUiProfile, prompt: string, signal?: AbortSignal): Promise<PromptEnhancementResult> {
  throwIfAborted(signal);
  const cfg = options.getConfig();
  const transform = mergeTransformConfig(cfg.comfyuiTransform, profile);
  const raw = sanitizePromptText(prompt, promptPolicyFor(profile));
  if (!raw) return { prompt: '', source: 'fallback' };
  // 「跟随」语义（与 start.ts TTS 前置 / trigger-intent.ts 同族，2026-11-06 拍板）：model 为空 =
  // 用途表「恢复跟随」，节点与模型回落主对话；此前空模型直接跳过转化，与面板继承语义割裂。
  // 主对话也没配时维持旧降级（跳过转化、回 raw）。
  const hasOwnModel = Boolean(String(transform.model || '').trim());
  const mainSel = toMainModelSelection(cfg);
  const bindingModel = hasOwnModel ? String(transform.model) : mainSel.model;
  const bindingNodeIndex = hasOwnModel ? Number(transform.nodeIndex) || 0 : mainSel.nodeIndex;
  if (!transform.enabled || !bindingModel) return { prompt: raw, source: 'fallback' };
  const renderedPrompt = renderPromptTemplate(transform.promptTemplate, profile, raw);
  // P2 接入点：purpose = 'comfyui'（常量显式）。invoke = 既有「两轮重试」循环整体——
  // 主档位两轮都失败由状态机计数并切备重试本轮；循环结束后仍失败 → 按原语义回退 raw prompt（不抛出）。
  const attemptLoop = async (target: { nodeIndex: number; model: string }): Promise<PromptEnhancementResult> => {
    let lastError = '';
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      throwIfAborted(signal);
      try {
        const result = await runWithAbort(() => options.client.chat(target.nodeIndex, {
          model: target.model,
          messages: [{ role: 'user', content: renderedPrompt }],
          timeoutMs: transform.timeoutMs,
          maxTokens: transform.maxTokens,
          ...(signal ? { signal } : {}),
        }), signal);
        throwIfAborted(signal);
        const enhanced = sanitizePromptText(normalizePromptOutput(result.text), promptPolicyFor(profile));
        if (!enhanced) throw new Error('ComfyUI prompt enhancement returned empty text');
        return { prompt: enhanced, source: 'model' };
      } catch (error) {
        if (signal?.aborted) throw error;
        lastError = String((error as Error)?.message || error);
        options.logger?.warn('ComfyUI prompt enhancement attempt failed', {
          attempt,
          error: lastError,
          rawPromptPreview: raw.slice(0, 180),
          nodeIndex: target.nodeIndex,
          model: target.model,
        });
      }
    }
    throw new Error(lastError || 'comfyui_transform_failed');
  };
  const binding = { nodeIndex: bindingNodeIndex, model: bindingModel };
  try {
    return options.fallback
      ? await withPurposeFallback(options.fallback, 'comfyui', binding, attemptLoop, {
          shouldFailover: (error) => {
            if (signal?.aborted || !error || typeof error !== 'object') return false;
            const value = error as { category?: unknown; status?: unknown; code?: unknown; name?: unknown; message?: unknown };
            const category = String(value.category || '').toLowerCase();
            const status = Number(value.status || 0);
            const detail = `${String(value.code || '')} ${String(value.message || '')}`;
            if (String(value.name || '').toLowerCase() === 'aborterror' || category === 'cancelled'
              || category === 'timeout' || category === 'network'
              || status === 408 || status >= 500
              || /timeout|timed out|etimedout|incomplete[_ -].*(response|stream)|truncated.*(response|stream)/i.test(detail)) return false;
            return isContentRejectionError(error) || status === 404 || status === 429;
          },
        })
      : await attemptLoop(binding);
  } catch (error) {
    if (signal?.aborted) throw error;
    options.logger?.warn('ComfyUI prompt enhancement failed; using raw prompt', {
      error: String((error as Error)?.message || error),
      attempts: 2,
      rawPromptPreview: raw.slice(0, 240),
    });
    return { prompt: raw, source: 'fallback' };
  }
}

function comfyQueueKey(baseUrl: string): string {
  try {
    const parsed = new URL(String(baseUrl || '').trim());
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return String(baseUrl || '').trim();
  }
}

function findProfile(node: ApiNode, profileId: string): ComfyUiProfile | undefined {
  const profiles = node.comfyui?.profiles || [];
  return profiles.find((item) => item.id === profileId || item.name === profileId) || profiles[0];
}

export async function enhanceComfyUiPrompt(options: ComfyUiGenerateOptions, profile: ComfyUiProfile, prompt: string, signal?: AbortSignal): Promise<{ prompt: string; source: 'model' | 'fallback' }> {
  return enhancePrompt(options, profile, prompt, signal);
}

function comfyProfileFingerprint(profile: ComfyUiProfile): string {
  return JSON.stringify({
    workflow: profile.workflow || {},
    promptNodeIds: profile.promptNodeIds || [],
    negativePromptNodeIds: profile.negativePromptNodeIds || [],
    outputNodeId: profile.outputNodeId || '',
    parameterMap: profile.parameterMap || {},
    defaults: profile.defaults || {},
  });
}

function resolveFallbackProfile(node: ApiNode, primary: ComfyUiProfile): ComfyUiProfile | undefined {
  if (primary.fallbackEnabled === false) return undefined;
  const fallbackId = String(primary.fallbackProfileId || primary.id || '').trim();
  if (!fallbackId) return undefined;
  const configured = fallbackId !== primary.id
    ? (node.comfyui?.profiles || []).find((item) => item.id === fallbackId)
    : undefined;
  const fallback = builtinComfyUiProfile(fallbackId) || configured;
  if (!fallback) return undefined;
  if (comfyProfileFingerprint(fallback) === comfyProfileFingerprint(primary)) return undefined;
  return fallback;
}

function isFallbackEligibleError(error: unknown): boolean {
  if (error instanceof ComfyUiError) {
    const status = Number(error.status || 0);
    const detail = String(error.code || '') + ' ' + error.message;
    if (status === 408 || status === 429 || status >= 500 || /timeout|timed out|cancel|abort/i.test(detail)) return false;
    if (['node_errors', 'execution_error', 'no_images', 'invalid_profile', 'output_node_missing'].includes(String(error.code || ''))) return true;
    if (error.code === 'http_error' && status >= 400 && status < 500) return true;
    return false;
  }
  const message = String((error as Error)?.message || error);
  return /提示词节点不存在|负向提示词节点|输出节点|node_errors|execution_error|没有生成图片|没有返回图片|workflow|workflow invalid/i.test(message);
}

export async function generateComfyUiImages(options: ComfyUiGenerateOptions, req: ComfyUiGenerateRequest): Promise<ImageResult> {
  throwIfAborted(req.signal);
  const startedAt = Date.now();
  const cfg = options.getConfig();
  const node = cfg.llm.apiKeys[req.nodeIndex];
  if (!node || node.kind !== 'comfyui' || !node.comfyui) throw new Error('当前生图节点不是 ComfyUI');
  const comfyConfig = node.comfyui;
  const primaryProfile = findProfile(node, req.profileId);
  if (!primaryProfile) throw new Error('ComfyUI 节点没有可用 profile');
  const fallbackProfile = resolveFallbackProfile(node, primaryProfile);
  const enhanced = await enhancePrompt(options, primaryProfile, req.prompt, req.signal);
  throwIfAborted(req.signal);

  const executeProfile = async (profile: ComfyUiProfile, isFallback: boolean): Promise<ImageResult> => {
    const validation = validateComfyUiProfile(profile);
    if (!validation.ok) {
      throw new ComfyUiError('ComfyUI workflow 校验失败: ' + validation.errors.join(','), { code: 'invalid_profile' });
    }
    const fixed = fixedParams(profile, enhanced.prompt);
    // planner 显式 width/height 注入（优先于从 prompt 文本正则推断——模型理解了用户意图，
    // 给出的精确像素比关键词匹配更可靠）。
    if (req.width !== undefined && Number.isFinite(req.width) && req.width > 0) fixed.width = req.width;
    if (req.height !== undefined && Number.isFinite(req.height) && req.height > 0) fixed.height = req.height;
    const policy = promptPolicyFor(profile);
    options.logger?.info('ComfyUI 提示词准备完成', {
      profile: profile.id,
      usedFallback: isFallback,
      modelFamily: policy.modelFamily,
      variant: policy.variant,
      promptSyntax: policy.promptSyntax,
      source: enhanced.source,
      promptCount: String(fixed.prompt || '').length,
      promptPreview: String(fixed.prompt || '').slice(0, 800),
      negativePreview: String(fixed.negativePrompt || '').slice(0, 300),
      width: fixed.width,
      height: fixed.height,
      steps: fixed.steps,
      cfg: fixed.cfg,
      sampler: fixed.sampler,
      scheduler: fixed.scheduler,
      shift: fixed.shift,
      seed: fixed.seed,
      batchSize: fixed.batchSize,
    });
    const queueStartedAt = Date.now();
    return runInComfyUiQueue<ImageResult>(comfyQueueKey(node.baseUrl), {
      maxConcurrent: comfyConfig.maxConcurrent ?? 1,
      maxQueue: comfyConfig.maxQueue ?? 10,
      queueTimeoutMs: comfyConfig.queueTimeoutMs ?? 900000,
      signal: req.signal,
      label: node.name,
      logger: options.logger,
    }, async () => {
      const generationStartedAt = Date.now();
      options.logger?.info('ComfyUI 任务开始', {
        profile: profile.id,
        usedFallback: isFallback,
        node: node.name || req.nodeIndex,
        queueWaitMs: generationStartedAt - queueStartedAt,
      });
      const result = await runComfyUiWorkflow({
        baseUrl: node.baseUrl,
        apiKey: node.key,
        headers: node.headers,
        profile,
        params: fixed,
        node: comfyConfig,
        outputNodeId: profile.outputNodeId,
        maxImageBytes: 20 * 1024 * 1024,
        // T2.8：prompt_id 一到手立即上报（经 ALS 绑定到当前编排步骤），崩溃恢复可对账。
        onSubmitted: (promptId) => reportExternalTaskFromHandler(promptId),
        signal: req.signal,
      });
      const images = result.images;
      if (!images.length) throw new ComfyUiError('ComfyUI 没有生成图片', { code: 'no_images' });
      const generationMs = Date.now() - generationStartedAt;
      options.logger?.info('ComfyUI 生成完成', {
        profile: profile.id,
        usedFallback: isFallback,
        node: node.name || req.nodeIndex,
        queueWaitMs: generationStartedAt - queueStartedAt,
        generationMs,
        totalMs: Date.now() - startedAt,
        imageCount: images.length,
        seed: result.seed,
        seeds: result.seeds,
        width: fixed.width,
        height: fixed.height,
        batchSize: fixed.batchSize,
      });
      let output = images;
      let outputMime = images[0].mime;
      if (profile.stitch?.enabled !== false && images.length > 1) {
        try {
          const stitched = await stitchImages(images.map((item) => item.buffer), profile.stitch || { quality: 70 });
          output = [{ filename: 'comfyui-stitched.jpg', subfolder: '', type: 'output', mime: stitched.mime, buffer: stitched.buffer }];
          outputMime = stitched.mime;
          options.logger?.info('ComfyUI 多图已拼接', { count: images.length, width: stitched.width, height: stitched.height, mime: stitched.mime });
        } catch (error) {
          options.logger?.warn('ComfyUI 多图拼接失败，发送第一张图', { error: String((error as Error)?.message || error) });
          output = [images[0]];
        }
      }
      const artifacts: ImageArtifact[] = output.map((item, index) => ({
        kind: 'base64',
        data: item.buffer.toString('base64'),
        mimeType: item.mime || outputMime,
        index,
      }));
      return { images: artifacts, raw: { promptId: result.promptId, seed: result.seed, seeds: result.seeds, source: images, profileId: profile.id, usedFallback: isFallback } };
    });
  };

  let result: ImageResult;
  try {
    result = await executeProfile(primaryProfile, false);
  } catch (primaryError) {
    if (req.signal?.aborted) throw primaryError;
    const primaryMessage = String((primaryError as Error)?.message || primaryError);
    options.logger?.warn('ComfyUI 主 workflow 失败', { profile: primaryProfile.id, error: primaryMessage, fallbackProfile: fallbackProfile?.id });
    if (!fallbackProfile || !isFallbackEligibleError(primaryError)) throw primaryError;
    try {
      result = await executeProfile(fallbackProfile, true);
      result.raw = {
        ...(result.raw && typeof result.raw === 'object' ? result.raw as Record<string, unknown> : {}),
        usedFallback: true,
        primaryProfileId: primaryProfile.id,
        fallbackProfileId: fallbackProfile.id,
        primaryError: primaryMessage,
      };
    } catch (fallbackError) {
      const fallbackMessage = String((fallbackError as Error)?.message || fallbackError);
      throw new ComfyUiError('ComfyUI 主 workflow 和 fallback 均失败: primary=' + primaryMessage + '; fallback=' + fallbackMessage, { code: 'fallback_exhausted' });
    }
  }
  result.raw = {
    ...(result.raw && typeof result.raw === 'object' ? result.raw as Record<string, unknown> : {}),
    primaryProfileId: primaryProfile.id,
    fallbackProfileId: fallbackProfile?.id,
    usedFallback: Boolean((result.raw as any)?.usedFallback),
  };
  return result;
}
