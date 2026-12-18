import type { ReasoningEffort } from '../ports.js';

const MIN_ANTHROPIC_BUDGET = 1_024;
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
  if (/^claude-sonnet-3-7(?:-|$)/.test(id)) return true;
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
  if (!effort || forcedToolChoice) return undefined;

  if (isAnthropicAdaptiveModel(model)) {
    return {
      thinking: { type: 'adaptive' },
      output_config: { effort: anthropicEffort(model, effort) },
    };
  }

  if (!isAnthropicManualModel(model)) return undefined;

  const limit = Number.isFinite(maxTokens) ? Math.trunc(maxTokens) : 0;
  const budget = Math.min(ANTHROPIC_BUDGETS[effort], limit - 1);
  if (budget < MIN_ANTHROPIC_BUDGET) return undefined;

  const result: AnthropicReasoning = {
    thinking: { type: 'enabled', budget_tokens: budget },
  };
  // Opus 4.5 is the only manual-thinking model documented to also accept effort.
  if (/^claude-opus-4-5(?:-|$)/.test(modelId(model))) {
    result.output_config = { effort: anthropicEffort(model, effort) };
  }
  return result;
}

function isGemini25Model(model: string): boolean {
  const id = modelId(model);
  return /^gemini-2-5-(?:pro|flash|flash-lite)(?:-(?:latest|preview|\d{8}))?$/.test(id);
}

function isGemini3Model(model: string): boolean {
  const id = modelId(model);
  return /^gemini-3(?:-\d+)?-(?:pro|flash)(?:-|$)/.test(id);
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
  if (!effort) return undefined;
  if (isGemini25Model(model)) {
    const maxBudget = /gemini-2-5-pro(?:-|$)/.test(modelId(model)) ? 32_768 : 24_576;
    return { thinkingBudget: Math.min(GEMINI_BUDGETS[effort], maxBudget) };
  }
  if (isGemini3Model(model)) {
    const level = effort === 'xhigh' ? 'HIGH' : effort.toUpperCase() as 'LOW' | 'MEDIUM' | 'HIGH';
    return { thinkingLevel: level };
  }
  return undefined;
}
