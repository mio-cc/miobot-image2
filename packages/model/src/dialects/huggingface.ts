import { ModelError, type ChatParseContext, type ChatRequest, type Dialect, type ModelNode, type ModelOperation, type RequestPlan, type TextResult, type VisionRequest } from '../ports.js';
import { asRecord, bearerHeaders, joinUrl } from './shared.js';
import { openAiDialect } from './openai.js';
import { applyJsonFallbackParse, jsonFallbackRequestMessages, resolveToolProtocol } from './tool-support.js';

const OPS: ModelOperation[] = ['chat', 'vision', 'interrogate'];

/** HuggingFace：openai-chat / router-chat / provider-task 走 OpenAI 兼容；legacy-inference 走 /models/{id} inputs API。 */
export const huggingFaceDialect: Dialect = {
  id: 'huggingface',
  supports: (op) => OPS.includes(op),
  buildChat(node: ModelNode, req: ChatRequest): RequestPlan {
    const mode = node.requestMode || 'openai-chat';
    if (mode === 'legacy-inference') {
      const protocol = resolveToolProtocol(req);
      const messages = protocol === 'json-fallback' || protocol === 'native'
        ? jsonFallbackRequestMessages(req)
        : req.messages;
      const prompt = messages.map((m) => `${m.role}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`).join('\n');
      const body: Record<string, unknown> = { inputs: prompt, parameters: {} };
      if (req.maxTokens !== undefined) (body.parameters as Record<string, unknown>).max_new_tokens = req.maxTokens;
      return { method: 'POST', url: joinUrl(node.baseUrl, `/models/${req.model}`), headers: bearerHeaders(node.apiKey, node.headers), body };
    }
    return openAiDialect.buildChat(node, req);
  },
  parseChat(data: unknown, context: ChatParseContext = {}): TextResult {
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
    return openAiDialect.buildVision!(node, req);
  },
};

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
