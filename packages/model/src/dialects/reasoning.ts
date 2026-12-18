import type { ReasoningEffort } from '../ports.js';

const MIN_ANTHROPIC_BUDGET = 1_024;
const MIN_ANTHROPIC_VISIBLE_OUTPUT = 1_024;
const ANTHROPIC_BUDGETS: Record<ReasoningEffort, number> = {
  low: 1_024,
  medium: 4_096,
  high: 8_192,
  xhigh: 16_384,
};

const GEMINI_BUDGETS: Record<ReasoningEffort, number> = {
  low: 1_024,
  medium: 4_096,
  high: 8_192,
  xhigh: 16_384,
};

export function normalizeReasoningEffort(value: unknown): ReasoningEffort | undefined {
  const effort = String(value ?? '').trim().toLowerCase();
  return effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh'
    ? effort
    : undefined;
}

/** OpenAI 对话 API 的四档推理强度；o 系列和 GPT-5 初代不支持 xhigh。 */
export function openAiReasoningEffort(model: string, value: unknown): ReasoningEffort | undefined {
  const effort = normalizeReasoningEffort(value);
  if (!effort || effort !== 'xhigh') return effort;

  const id = modelId(model);
  if (/^o\d+(?:-|$)/.test(id)) return 'high';

  // modelId 将 gpt-5.1 归一为 gpt-5-1。无小版本号的 GPT-5 与
  // 日期快照属于初代；GPT-5.1 及更新的小版本保留 xhigh。
  if (/^gpt-5(?:-|$)/.test(id)) {
    const minor = id.match(/^gpt-5-(\d{1,2})(?:-|$)/);
    if (!minor || Number(minor[1]) < 1) return 'high';
  }
  return effort;
}

export type AnthropicReasoning = {
  thinking: { type: 'enabled'; budget_tokens: number } | { type: 'adaptive' };
  output_config?: { effort: 'low' | 'medium' | 'high' | 'xhigh' };
};

export type GeminiThinkingConfig = {
  thinkingBudget?: number;
  thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH';
};

/** Normalize provider prefixes and dotted model versions used by gateways. */
function modelId(model: string): string {
  const raw = String(model || '').trim().toLowerCase().split('/').pop() || '';
  return raw.replace(/\./g, '-');
}

/**
 * required, Anthropic any/tool, and Gemini ANY/FUNCTION all force a tool call.
 * Manual Anthropic thinking rejects those choices, so the caller must leave
 * the reasoning fields out for that request.
 */
export function hasForcedToolChoice(value: unknown): boolean {
  if (value === 'required' || value === 'any' || value === 'tool') return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const type = String(record.type ?? record.mode ?? '').toLowerCase();
  const functionCallingConfig = record.functionCallingConfig;
  const nestedMode = functionCallingConfig && typeof functionCallingConfig === 'object'
    ? String((functionCallingConfig as Record<string, unknown>).mode ?? '').toLowerCase()
    : '';
  return type === 'any' || type === 'tool' || type === 'function' || type === 'required'
    || nestedMode === 'any' || nestedMode === 'function';
}

function isAnthropicAdaptiveModel(model: string): boolean {
  const id = modelId(model);
  if (id === 'claude-mythos-preview') return true;
  if (/^claude-(?:fable|mythos)-5(?:-\d+)?(?:-|$)/.test(id)) return true;
  if (/^claude-(?:opus|sonnet|haiku)-5(?:-\d+)?(?:-|$)/.test(id)) return true;
  return /^claude-(?:opus|sonnet)-4-(?:6|7|8)(?:-|$)/.test(id);
}

function isAnthropicManualModel(model: string): boolean {
  const id = modelId(model);
  if (/^claude-(?:sonnet-3-7|3-7-sonnet)(?:-|$)/.test(id)) return true;
  return /^claude-(?:opus|sonnet)-4(?:-|$)/.test(id)
    || /^claude-haiku-4-5(?:-|$)/.test(id);
}

function supportsAnthropicXHigh(model: string): boolean {
  const id = modelId(model);
  if (/^claude-sonnet-4-6(?:-|$)/.test(id)) return false;
  if (/^claude-opus-4-(?:6|7|8)(?:-|$)/.test(id)) return true;
  return /^claude-(?:fable|mythos|opus|sonnet|haiku)-5(?:-\d+)?(?:-|$)/.test(id);
}

function anthropicEffort(model: string, effort: ReasoningEffort): 'low' | 'medium' | 'high' | 'xhigh' {
  if (effort === 'xhigh' && !supportsAnthropicXHigh(model)) return 'high';
  return effort;
}

/** Map the neutral effort setting to documented Anthropic thinking modes. */
export function buildAnthropicReasoning(
  model: string,
  effort: ReasoningEffort | undefined,
  maxTokens: number,
  forcedToolChoice = false,
): AnthropicReasoning | undefined {
  const normalizedEffort = normalizeReasoningEffort(effort);
  if (!normalizedEffort || forcedToolChoice) return undefined;

  if (isAnthropicAdaptiveModel(model)) {
    return {
      thinking: { type: 'adaptive' },
      output_config: { effort: anthropicEffort(model, normalizedEffort) },
    };
  }

  if (!isAnthropicManualModel(model)) return undefined;

  const limit = Number.isFinite(maxTokens) ? Math.trunc(maxTokens) : 0;
  // Thinking shares max_tokens with the visible answer. Keep at least 1,024
  // tokens available for the answer instead of letting high consume the limit.
  const budget = Math.min(ANTHROPIC_BUDGETS[normalizedEffort], limit - MIN_ANTHROPIC_VISIBLE_OUTPUT);
  if (budget < MIN_ANTHROPIC_BUDGET) return undefined;

  const result: AnthropicReasoning = {
    thinking: { type: 'enabled', budget_tokens: budget },
  };
  // Opus 4.5 is the only manual-thinking model documented to also accept effort.
  if (/^claude-opus-4-5(?:-|$)/.test(modelId(model))) {
    result.output_config = { effort: anthropicEffort(model, normalizedEffort) };
  }
  return result;
}

/**
 * Default Anthropic output budget when the caller selected reasoning but did
 * not provide maxTokens. Thinking and the visible answer share max_tokens,
 * so the default must include both the requested thinking budget and a
 * visible-answer reserve. Explicitly supplied small budgets remain caller
 * controlled and are handled by buildAnthropicReasoning above.
 */
export function defaultAnthropicMaxTokens(model: string, effort: ReasoningEffort | undefined): number {
  const normalizedEffort = normalizeReasoningEffort(effort);
  if (!normalizedEffort) return MIN_ANTHROPIC_VISIBLE_OUTPUT;
  return ANTHROPIC_BUDGETS[normalizedEffort] + MIN_ANTHROPIC_VISIBLE_OUTPUT;
}

function isGemini25Model(model: string): boolean {
  const id = modelId(model);
  // Keep the text model families explicit: image variants must not inherit chat reasoning.
  // Dated preview ids use suffixes such as preview-04-17.
  return /^gemini-2-5-(?:pro|flash|flash-lite)(?:-(?:latest|preview(?:-\d{2}-\d{2})?|\d{8}))?$/.test(id);
}

function isGemini3Model(model: string): boolean {
  const id = modelId(model);
  return /^gemini-3(?:-\d+)?-(?:pro|flash)(?:-|$)/.test(id);
}

function isGemini3ProModel(model: string): boolean {
  return /^gemini-3(?:-\d+)?-pro(?:-|$)/.test(modelId(model));
}

/**
 * Gemini 2.5 uses a token budget. Gemini 3 uses GenerateContent
 * thinkingConfig.thinkingLevel; xhigh is clamped to HIGH because Gemini 3
 * does not expose xhigh in that API.
 */
export function buildGeminiThinkingConfig(
  model: string,
  effort: ReasoningEffort | undefined,
): GeminiThinkingConfig | undefined {
  const normalizedEffort = normalizeReasoningEffort(effort);
  if (!normalizedEffort) return undefined;
  if (isGemini25Model(model)) {
    const maxBudget = /gemini-2-5-pro(?:-|$)/.test(modelId(model)) ? 32_768 : 24_576;
    return { thinkingBudget: Math.min(GEMINI_BUDGETS[normalizedEffort], maxBudget) };
  }
  if (isGemini3Model(model)) {
    const level = normalizedEffort === 'xhigh'
      || (normalizedEffort === 'medium' && isGemini3ProModel(model))
      ? 'HIGH'
      : normalizedEffort.toUpperCase() as 'LOW' | 'MEDIUM' | 'HIGH';
    return { thinkingLevel: level };
  }
  return undefined;
}
