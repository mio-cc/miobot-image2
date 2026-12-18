import {
  ModelError,
  type ChatParseContext,
  type ChatRequest,
  type Dialect,
  type ModelNode,
  type ModelOperation,
  type RequestPlan,
  type TextResult,
  type VisionRequest,
} from '../ports.js';
import { asRecord, assertNoTopLevelError, bearerHeaders, joinUrl } from './shared.js';
import { openAiToolAdapter, wireToolName } from '../../../provider-tools/src/index.js';
import { openAiDialect } from './openai.js';
import { jsonFallbackRequestMessages, requestToolNames, resolveToolProtocol } from './tool-support.js';
import { supportsReasoningEffort, supportsTemperature } from '../capability/params.js';
import { openAiReasoningEffort } from './reasoning.js';

const OPS: ModelOperation[] = ['chat', 'vision', 'interrogate'];

/** OpenAI Responses API 方言。图片生成由其它方言负责。 */
export const responsesDialect: Dialect = {
  id: 'responses',
  supports: (op) => OPS.includes(op),

  buildChat(node: ModelNode, req: ChatRequest): RequestPlan {
    const protocol = resolveToolProtocol(req);
    const messages = protocol === 'json-fallback' ? jsonFallbackRequestMessages(req) : req.messages;
    const toolNames = responseToolNames(req);
    const built = toResponsesInput(messages, toolNames);
    const body: Record<string, unknown> = { model: req.model, input: built.input };

    if (built.instructions) body.instructions = built.instructions;
    if (req.maxTokens !== undefined) body.max_output_tokens = req.maxTokens;
    const reasoningEffort = openAiReasoningEffort(req.model, req.reasoningEffort);
    if (reasoningEffort && supportsReasoningEffort(req.model)) {
      body.reasoning = { effort: reasoningEffort };
    }
    if (req.temperature !== undefined && supportsTemperature(req.model)) body.temperature = req.temperature;

    if (protocol === 'native') {
      const tools = buildResponsesTools(req, toolNames);
      if (tools.length) {
        body.tools = tools;
        if (req.toolChoice !== undefined) body.tool_choice = toResponsesToolChoice(req.toolChoice, toolNames);
      }
    } else if (!req.toolSpecs?.length) {
      const tools = Array.isArray(req.tools) ? req.tools.map((tool) => toResponsesTool(tool, toolNames)) : [];
      if (tools.length) body.tools = tools;
      if (tools.length && req.toolChoice !== undefined) body.tool_choice = toResponsesToolChoice(req.toolChoice, toolNames);
    }

    return {
      method: 'POST',
      url: joinUrl(node.baseUrl, '/responses'),
      headers: bearerHeaders(node.apiKey, node.headers),
      body,
    };
  },

  parseChat(data: unknown, context: ChatParseContext = {}): TextResult {
    if (typeof data === 'string') {
      const text = data.trim();
      if (text.startsWith('{') || text.startsWith('[')) {
        try {
          return parseResponsesPayload(JSON.parse(text) as unknown, context, data);
        } catch (error) {
          if (!looksLikeSse(text)) throw error;
        }
      }
      if (looksLikeSse(text)) return parseResponsesSse(text, context);
      throw new ModelError(`无法解析 Responses 响应：${text.slice(0, 300)}`, {
        category: 'upstream', retryable: false, code: 'unparseable_response',
      });
    }
    return parseResponsesPayload(data, context, data);
  },

  buildVision(node: ModelNode, req: VisionRequest): RequestPlan {
    return this.buildChat!(node, {
      model: req.model,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: req.prompt },
          ...req.imageUrls.map((url) => ({ type: 'image_url', image_url: { url } })),
        ],
      }],
      maxTokens: req.maxTokens,
      reasoningEffort: req.reasoningEffort,
    });
  },
};

function buildResponsesTools(req: ChatRequest, toolNames: string[]): unknown[] {
  if (req.toolSpecs?.length) {
    return (openAiToolAdapter.buildTools(req.toolSpecs, { toolNames }) as unknown[])
      .map((tool) => toResponsesTool(tool, toolNames));
  }
  return Array.isArray(req.tools) ? req.tools.map((tool) => toResponsesTool(tool, toolNames)) : [];
}

/** Chat Completions 的 function 工具需要展平成 Responses 的 function 工具。 */
function toResponsesTool(value: unknown, toolNames: string[] = []): unknown {
  const root = asRecord(value);
  if (root.type !== 'function') return value;
  const nested = asRecord(root.function);
  const name = String(nested.name || root.name || '').trim();
  if (!name) return value;
  return {
    type: 'function',
    name: wireToolName(name, { toolNames }),
    ...(nested.description !== undefined || root.description !== undefined
      ? { description: nested.description ?? root.description }
      : {}),
    ...(nested.parameters !== undefined || root.parameters !== undefined
      ? { parameters: nested.parameters ?? root.parameters }
      : {}),
    ...(nested.strict !== undefined || root.strict !== undefined
      ? { strict: nested.strict ?? root.strict }
      : {}),
  };
}

function toResponsesToolChoice(value: unknown, toolNames: string[]): unknown {
  if (value === 'auto' || value === 'required' || value === 'none') return value;
  const root = asRecord(value);
  if (root.type === 'function') {
    const nested = asRecord(root.function);
    const name = String(root.name || nested.name || '').trim();
    if (name) return { type: 'function', name: wireToolName(name, { toolNames }) };
  }
  return value;
}

interface ResponsesInput {
  input: unknown[];
  instructions?: string;
}

interface ResponsesMessage {
  role: string;
  content: unknown;
  toolCalls?: unknown[];
  toolCallId?: string;
  tool_calls?: unknown[];
  tool_call_id?: string;
}

function toResponsesInput(messages: ResponsesMessage[], toolNames: string[] = []): ResponsesInput {
  const instructions: string[] = [];
  const input: unknown[] = [];
  const pendingCallIds: string[] = [];
  let callIndex = 0;

  for (const message of messages || []) {
    const role = String(message.role || 'user').toLowerCase();
    if (role === 'system' || role === 'developer') {
      const text = contentToText(message.content);
      if (text) instructions.push(text);
      continue;
    }

    if (role === 'tool') {
      const explicitId = String(message.toolCallId ?? message.tool_call_id ?? '').trim();
      const matchedIndex = explicitId ? pendingCallIds.indexOf(explicitId) : -1;
      const fallbackId = explicitId || pendingCallIds.shift() || ('responses_call_' + (input.length + 1));
      if (matchedIndex >= 0) pendingCallIds.splice(matchedIndex, 1);
      input.push({
        type: 'function_call_output',
        call_id: fallbackId,
        output: responseOutputValue(message.content),
      });
      continue;
    }

    const providerRole = role === 'assistant' ? 'assistant' : 'user';
    const calls = extractToolCalls(message);
    const content = toResponsesContent(message.content, providerRole);
    if (hasMeaningfulContent(content)) input.push({ role: providerRole, content });

    for (const call of calls) {
      const normalized = toResponsesFunctionCall(call, callIndex++, toolNames);
      if (normalized) {
        input.push(normalized);
        pendingCallIds.push(String(normalized.call_id));
      }
    }
  }

  return { input, ...(instructions.length ? { instructions: instructions.join('\n\n') } : {}) };
}

function responseToolNames(req: ChatRequest): string[] {
  const names = requestToolNames(req);
  for (const value of req.tools || []) {
    const root = asRecord(value);
    const nested = asRecord(root.function);
    const name = String(nested.name ?? root.name ?? '').trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

function extractToolCalls(message: ResponsesMessage): unknown[] {
  if (Array.isArray(message.toolCalls)) return message.toolCalls;
  if (Array.isArray(message.tool_calls)) return message.tool_calls;
  return [];
}

function toResponsesFunctionCall(value: unknown, index: number, toolNames: string[]): Record<string, unknown> | undefined {
  const call = asRecord(value);
  const nested = asRecord(call.function);
  const name = String(call.name ?? nested.name ?? '').trim();
  if (!name) return undefined;
  const id = String(call.call_id ?? call.id ?? `responses_call_${index + 1}`);
  const rawArguments = call.rawArguments ?? call.arguments ?? nested.arguments ?? call.input ?? '{}';
  const args = typeof rawArguments === 'string' ? rawArguments : safeJson(rawArguments);
  return {
    type: 'function_call',
    call_id: id,
    name: wireToolName(name, { toolNames }),
    arguments: args,
    ...(call.id ? { id: String(call.id) } : {}),
  };
}

function toResponsesContent(content: unknown, role: 'user' | 'assistant'): unknown {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  const parts = content.flatMap((part) => toResponsesPart(part, role));
  return parts;
}

function toResponsesPart(value: unknown, role: 'user' | 'assistant'): unknown[] {
  if (typeof value === 'string') return [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: value }];
  const part = asRecord(value);
  const type = String(part.type || '');

  if (type === 'text' || type === 'input_text' || type === 'output_text') {
    return [{ type: type === 'text' ? (role === 'assistant' ? 'output_text' : 'input_text') : type, text: String(part.text ?? '') }];
  }
  if (type === 'image_url') {
    const image = asRecord(part.image_url);
    const url = typeof part.image_url === 'string' ? part.image_url : String(image.url || '');
    return [{ type: 'input_image', image_url: url, ...(image.detail ? { detail: image.detail } : {}) }];
  }
  if (type === 'input_image') {
    const imageUrl = typeof part.image_url === 'string' ? part.image_url : String(asRecord(part.image_url).url || '');
    return [{ ...part, ...(imageUrl ? { image_url: imageUrl } : {}) }];
  }
  if (type === 'image') {
    const source = asRecord(part.source);
    if (source.type === 'base64' && source.data) {
      return [{ type: 'input_image', image_url: `data:${String(source.media_type || 'image/png')};base64,${String(source.data)}` }];
    }
    if (source.url) return [{ type: 'input_image', image_url: String(source.url) }];
  }
  if (type === 'input_file' || type === 'file') return [{ type: 'input_file', ...part, ...(type === 'file' ? { type: 'input_file' } : {}) }];
  if (typeof part.text === 'string') return [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: part.text }];
  return [value];
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      const item = asRecord(part);
      return typeof part === 'string' ? part : String(item.text ?? item.content ?? '');
    }).filter(Boolean).join('\n');
  }
  return content == null ? '' : String(content);
}

function responseOutputValue(content: unknown): string {
  if (typeof content === 'string') return content;
  const text = contentToText(content);
  if (text) return text;
  return safeJson(content);
}

function hasMeaningfulContent(value: unknown): boolean {
  if (typeof value === 'string') return value.length > 0;
  return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;
}

function parseResponsesPayload(data: unknown, context: ChatParseContext, raw: unknown): TextResult {
  const root = asRecord(data);
  if (root.type === 'response.failed' || root.type === 'error') throwResponsesFailure(root);
  if (root.type === 'response.completed' || root.type === 'response.incomplete') {
    if (root.response !== undefined) return parseResponsesPayload(root.response, context, raw);
    const { type: _type, ...response } = root;
    return parseResponsesPayload(response, context, raw);
  }
  if (Array.isArray(root.choices)) {
    return withOriginalRaw(openAiDialectParse(data, context), raw);
  }
  if (root.error !== undefined) assertNoTopLevelError(root);
  if (String(root.status || '').toLowerCase() === 'failed') throwResponsesFailure(root);

  const normalized = normalizeResponsesResponse(root);
  const result = openAiDialectParse(normalized, context);
  return withOriginalRaw(result, raw);
}

function openAiDialectParse(data: unknown, context: ChatParseContext): TextResult {
  // Responses output items and Chat Completions tool calls converge here so the
  // shared adapter keeps ids, malformed arguments, issues and fallback parsing consistent.
  return openAiDialect.parseChat(data, context);
}

function withOriginalRaw(result: TextResult, raw: unknown): TextResult {
  return { ...result, raw };
}

function normalizeResponsesResponse(root: Record<string, any>): Record<string, unknown> {
  const output = Array.isArray(root.output) ? root.output : [];
  const rootText = typeof root.output_text === 'string' ? root.output_text : '';
  const text = rootText || outputText(output) || String(root.refusal || '');
  const calls = output.flatMap((item: unknown) => extractResponseFunctionCalls(item));
  const message: Record<string, unknown> = { role: 'assistant', content: text || null };
  if (calls.length) message.tool_calls = calls;

  const status = String(root.status || '').toLowerCase();
  const incompleteReason = asRecord(root.incomplete_details).reason;
  const finishReason = status === 'incomplete'
    ? String(incompleteReason || 'incomplete')
    : calls.length ? 'tool_calls' : undefined;
  const usage = normalizeUsage(root.usage);

  return {
    object: 'chat.completion',
    choices: [{ index: 0, message, ...(finishReason ? { finish_reason: finishReason } : {}) }],
    ...(usage ? { usage } : {}),
  };
}

function outputText(output: unknown[]): string {
  return output.map((item) => {
    const record = asRecord(item);
    if (record.type === 'output_text') return typeof record.text === 'string' ? record.text : '';
    if (record.type === 'refusal') return String(record.refusal ?? record.text ?? '');
    if (record.type !== 'message' && record.type !== 'output_message') return '';
    const content = Array.isArray(record.content) ? record.content : [record.content];
    return content.map((part) => {
      const value = asRecord(part);
      if (typeof part === 'string') return part;
      if (value.type === 'refusal') return String(value.refusal ?? value.text ?? '');
      return typeof value.text === 'string' && (value.type === undefined || value.type === 'output_text' || value.type === 'text') ? value.text : '';
    }).filter(Boolean).join('');
  }).filter(Boolean).join('\n');
}

function extractResponseFunctionCalls(item: unknown): Record<string, unknown>[] {
  const record = asRecord(item);
  if (record.type !== 'function_call') return [];
  const name = String(record.name || '').trim();
  if (!name) return [];
  const id = String(record.call_id ?? record.id ?? 'responses_call_1');
  const args = typeof record.arguments === 'string' ? record.arguments : safeJson(record.arguments ?? record.input ?? {});
  return [{ id, type: 'function', function: { name, arguments: args } }];
}

function normalizeUsage(value: unknown): Record<string, number> | undefined {
  const usage = asRecord(value);
  const input = numberOrUndefined(usage.input_tokens ?? usage.prompt_tokens);
  const output = numberOrUndefined(usage.output_tokens ?? usage.completion_tokens);
  const total = numberOrUndefined(usage.total_tokens);
  if (input === undefined && output === undefined && total === undefined) return undefined;
  return {
    ...(input !== undefined ? { prompt_tokens: input } : {}),
    ...(output !== undefined ? { completion_tokens: output } : {}),
    ...(total !== undefined ? { total_tokens: total } : {}),
  };
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseResponsesSse(text: string, context: ChatParseContext): TextResult {
  const events = parseSseEvents(text);
  let completed: Record<string, any> | undefined;
  let sawTextDelta = false;
  let textDelta = '';
  let refusalDelta = '';
  const calls = new Map<string, Record<string, any>>();
  const aliases = new Map<string, string>();

  if (eventsHaveChatChoices(events)) return openAiDialect.parseChat(text, context);

  for (const event of events) {
    const root = asRecord(event);
    const type = String(root.type || '');
    if (type === 'response.failed' || type === 'error') throwResponsesFailure(root);
    if (type === 'response.completed' || type === 'response.incomplete') {
      completed = asRecord(root.response ?? root);
      continue;
    }
    if (type === 'response.output_text.delta' || type === 'output_text.delta') {
      if (typeof root.delta === 'string') { textDelta += root.delta; sawTextDelta = true; }
      continue;
    }
    if (type === 'response.output_text.done' || type === 'output_text.done') {
      if (!sawTextDelta && typeof root.text === 'string') textDelta += root.text;
      continue;
    }
    if (type.includes('refusal.delta') && typeof root.delta === 'string') {
      refusalDelta += root.delta;
      continue;
    }
    if (type.includes('refusal.done') && !refusalDelta) refusalDelta = String(root.refusal ?? root.text ?? '');
    collectSseFunctionCall(root, type, calls, aliases);
  }

  if (completed) {
    const merged = mergeSseParts(completed, textDelta || refusalDelta, calls);
    return parseResponsesPayload(merged, context, text);
  }

  const hasDoneMarker = /(?:^|\r?\n)data:\s*\[DONE\]\s*(?:\r?\n|$)/u.test(text);
  if (!hasDoneMarker) {
    throw new ModelError('Responses SSE ended without a completion event', {
      category: 'upstream', retryable: true, code: 'incomplete_sse_response',
    });
  }

  const output = [...calls.values()].map((call) => ({
    type: 'function_call',
    id: call.id,
    call_id: call.call_id || call.id,
    name: call.name,
    arguments: call.arguments || '{}',
  }));
  return parseResponsesPayload({ status: 'completed', output_text: textDelta || refusalDelta, output }, context, text);
}

function eventsHaveChatChoices(events: unknown[]): boolean {
  return events.some((event) => Array.isArray(asRecord(event).choices));
}

function parseSseEvents(text: string): unknown[] {
  const events: unknown[] = [];
  let dataLines: string[] = [];
  const flush = (): void => {
    if (!dataLines.length) return;
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (!payload || payload === '[DONE]') return;
    try { events.push(JSON.parse(payload) as unknown); } catch { /* ignore malformed keep-alive frames */ }
  };
  for (const line of text.split(/\r?\n/u)) {
    if (!line) { flush(); continue; }
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  flush();
  return events;
}

function collectSseFunctionCall(
  root: Record<string, any>,
  type: string,
  calls: Map<string, Record<string, any>>,
  aliases: Map<string, string>,
): void {
  const item = asRecord(root.item ?? root.output_item ?? root.function_call ?? root.call);
  const isFunctionCall = item.type === 'function_call' || type === 'function_call' || type.includes('function_call');
  if (!isFunctionCall) return;
  const identifiers = [item.id, item.call_id, root.item_id, root.call_id, root.output_index]
    .filter((value) => value !== undefined && value !== null)
    .map(String);
  const key = identifiers.map((id) => aliases.get(id) || id).find((id) => calls.has(id))
    || identifiers[0]
    || ('call_' + (calls.size + 1));
  for (const id of identifiers) aliases.set(id, key);
  const current = calls.get(key) || { id: key, arguments: '' };
  const name = item.name ?? root.name;
  const callId = item.call_id ?? root.call_id;
  if (name) current.name = String(name);
  if (callId) current.call_id = String(callId);
  if (item.id) current.id = String(item.id);
  if (typeof item.arguments === 'string') current.arguments = item.arguments;
  if (typeof root.arguments === 'string' && !type.includes('arguments.delta')) current.arguments = root.arguments;
  if (type.includes('arguments.delta') && typeof root.delta === 'string') current.arguments += root.delta;
  if (type.includes('arguments.done') && typeof root.arguments === 'string') current.arguments = root.arguments;
  calls.set(key, current);
}

function mergeSseParts(response: Record<string, any>, text: string, calls: Map<string, Record<string, any>>): Record<string, unknown> {
  const output = Array.isArray(response.output) ? [...response.output] : [];
  if (!output.length && calls.size) {
    output.push(...[...calls.values()].map((call) => ({
      type: 'function_call', id: call.id, call_id: call.call_id || call.id, name: call.name, arguments: call.arguments || '{}',
    })));
  }
  if (!response.output_text && text) return { ...response, output_text: text, output };
  return { ...response, output };
}

function throwResponsesFailure(root: Record<string, any>): never {
  const response = asRecord(root.response);
  const error = asRecord(root.error ?? response.error);
  const message = String(error.message || root.message || 'Responses 上游请求失败');
  const status = numberOrUndefined(error.status ?? error.code);
  throw new ModelError(message, {
    category: 'upstream',
    retryable: false,
    ...(status !== undefined ? { status } : {}),
    ...(error.code !== undefined ? { code: String(error.code) } : {}),
  });
}

function looksLikeSse(value: string): boolean {
  return /^data:/m.test(value);
}

function safeJson(value: unknown): string {
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}
