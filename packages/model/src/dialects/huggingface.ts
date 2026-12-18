import { ModelError, type ChatParseContext, type ChatRequest, type Dialect, type ModelNode, type ModelOperation, type RequestPlan, type TextResult, type VisionRequest } from '../ports.js';
import { asRecord, bearerHeaders, joinUrl } from './shared.js';
import { openAiDialect } from './openai.js';
import { applyJsonFallbackParse, jsonFallbackRequestMessages, resolveToolProtocol } from './tool-support.js';

const OPS: ModelOperation[] = ['chat', 'vision', 'interrogate'];

/** HuggingFace：OpenAI 兼容模式（含旧 router-chat/provider-task）或 /models/{id} Legacy 文本生成。 */
export const huggingFaceDialect: Dialect = {
  id: 'huggingface',
  supports: (op) => OPS.includes(op),
  buildChat(node: ModelNode, req: ChatRequest): RequestPlan {
    // `router-chat` and `provider-task` are retained as read-compatible aliases.
    // Both used the same OpenAI-compatible wire format and are normalized by behavior.
    if (node.requestMode === 'legacy-inference') {
      const protocol = resolveToolProtocol(req);
      const messages = protocol === 'json-fallback' || protocol === 'native'
        ? jsonFallbackRequestMessages(req)
        : req.messages;
      if (messagesContainImage(messages)) {
        throw new ModelError('HuggingFace legacy-inference does not support image inputs', {
          category: 'validation', retryable: false, code: 'unsupported_vision',
        });
      }
      const prompt = messages.map((message) => `${message.role}: ${legacyContentText(message.content)}`).join('\n');
      const parameters: Record<string, unknown> = { return_full_text: false };
      if (req.maxTokens !== undefined) parameters.max_new_tokens = req.maxTokens;
      if (req.temperature !== undefined) {
        if (req.temperature <= 0) parameters.do_sample = false;
        else {
          parameters.temperature = req.temperature;
          parameters.do_sample = true;
        }
      }
      const body: Record<string, unknown> = { inputs: prompt, parameters };
      const modelPath = req.model.trim().split('/').map((part) => encodeURIComponent(part)).join('/');
      return { method: 'POST', url: joinUrl(node.baseUrl, `/models/${modelPath}`), headers: bearerHeaders(node.apiKey, node.headers), body };
    }
    return openAiDialect.buildChat(node, req);
  },
  parseChat(data: unknown, context: ChatParseContext = {}): TextResult {
    throwHuggingFaceWrapperError(data);
    data = unwrapHuggingFacePayload(data);
    // legacy-inference: [{generated_text}] 或 {generated_text}
    if (Array.isArray(data)) {
      const first = asRecord(data[0]);
      if (typeof first.generated_text === 'string') return parseLegacyText(first.generated_text, data, context);
    }
    const root = asRecord(data);
    if (typeof root.generated_text === 'string') return parseLegacyText(root.generated_text, data, context);
    if (root.choices || root.output_text) {
      // ModelClient currently derives this context from the primary node. If that node is
      // legacy-inference, a failover to an OpenAI-compatible HF mode inherits a forced
      // json-fallback protocol even though this response may contain native tool_calls.
      // Parse native calls first so the stale fallback hint cannot consume them. If there
      // are no native calls, still honor the fallback envelope for actual fallback requests.
      if (context.toolProtocol === 'json-fallback') {
        const native = openAiDialect.parseChat(data, { ...context, toolProtocol: 'native' });
        if (native.toolCalls?.length || native.toolCallIssues?.length || isToolCallFinishReason(native.finishReason)) return native;
        return applyJsonFallbackParse(native, context);
      }
      return openAiDialect.parseChat(data, context);
    }
    throw new ModelError('HuggingFace response missing generated_text/choices', { category: 'validation', retryable: false });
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

function messagesContainImage(messages: Array<{ content: unknown }>): boolean {
  return messages.some((message) => {
    if (!Array.isArray(message.content)) return false;
    return message.content.some((part) => {
      const record = asRecord(part);
      return /^(image|image_url|input_image)$/i.test(String(record.type || ''))
        || record.image_url !== undefined
        || record.inlineData !== undefined
        || record.inline_data !== undefined;
    });
  });
}

function throwHuggingFaceWrapperError(data: unknown): void {
  let current: unknown = data;
  for (let depth = 0; depth < 5; depth += 1) {
    if (Array.isArray(current)) {
      for (const item of current) throwHuggingFaceWrapperError(item);
      return;
    }
    const root = asRecord(current);
    if (root.error !== undefined) {
      const error = asRecord(root.error);
      const status = typeof error.status === 'number' ? error.status
        : typeof error.code === 'number' ? error.code
          : typeof root.status === 'number' ? root.status : undefined;
      const message = String(error.message || root.error || root.message || 'HuggingFace upstream error');
      const retryable = Boolean(root.estimated_time) || [408, 425, 429, 500, 502, 503, 504].includes(Number(status || 0));
      throw new ModelError(message, {
        category: 'upstream', retryable,
        ...(status !== undefined ? { status } : {}),
        code: typeof error.code === 'string' ? error.code : 'huggingface_error',
      });
    }
    const next = root.data ?? root.result ?? root.response ?? root.output ?? root.outputs;
    if (next === undefined || next === current) return;
    current = next;
  }
}

function legacyContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      const record = asRecord(part);
      if (typeof record.text === 'string') return record.text;
      if (record.type === 'image' || record.type === 'image_url' || record.image_url) return '[image omitted: legacy text endpoint]';
      return part && typeof part === 'object' ? JSON.stringify(part) ?? '' : String(part ?? '');
    }).filter(Boolean).join('\n');
  }
  if (content === undefined || content === null) return '';
  return typeof content === 'object' ? JSON.stringify(content) ?? '' : String(content);
}

/** Accept common Hub and gateway envelopes without changing the OpenAI response parser. */
function unwrapHuggingFacePayload(data: unknown): unknown {
  let current = data;
  for (let depth = 0; depth < 4; depth += 1) {
    if (Array.isArray(current)) return current;
    const record = asRecord(current);
    if (typeof record.generated_text === 'string' || Array.isArray(record.choices) || typeof record.output_text === 'string') return current;
    const next = record.data ?? record.result ?? record.response ?? record.output ?? record.outputs;
    if (next === undefined || next === current) return current;
    current = next;
  }
  return current;
}

function parseLegacyText(text: string, raw: unknown, context: ChatParseContext): TextResult {
  const base = { text, raw };
  // legacy-inference always serializes requested tools into the JSON envelope prompt.
  // The primary node may have been another HF mode, so infer this from the actual
  // legacy response shape plus the requested tool names rather than the primary mode.
  if (context.toolProtocol === 'json-fallback' || context.toolNames?.length) {
    return applyJsonFallbackParse(base, { ...context, toolProtocol: 'json-fallback' });
  }
  return base;
}

function isToolCallFinishReason(value?: string): boolean {
  const reason = String(value || '').toLowerCase();
  return reason === 'tool_calls' || reason === 'function_call';
}
