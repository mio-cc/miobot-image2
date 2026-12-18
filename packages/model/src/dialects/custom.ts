import { ModelError, type ChatParseContext, type ChatRequest, type Dialect, type ImageEditRequest, type ImageGenerationRequest, type ModelNode, type ModelOperation, type RequestPlan, type TextResult, type VisionRequest } from '../ports.js';
import { asRecord, flattenTextContent, getByPath, joinUrl, parseOpenAiImages } from './shared.js';
import { hasToolMessages, openAiToolAdapter, toOpenAiMessages, type ProviderToolMessage } from '../../../provider-tools/src/index.js';
import { applyJsonFallbackParse, jsonFallbackRequestMessages, nativeResult, normalizeToolChoice, requestToolNames, resolveToolProtocol } from './tool-support.js';
import { openAiReasoningEffort } from './reasoning.js';
import { supportsReasoningEffort, supportsTemperature, tokenParamFor } from '../capability/params.js';

const OPS: ModelOperation[] = ['chat', 'vision', 'image.generate', 'image.edit', 'interrogate'];

/** 自定义方言：默认按 OpenAI 形状，但 endpoint/鉴权头/取值路径均可由 node.custom 覆盖。 */
export const customDialect: Dialect = {
  id: 'custom',
  supports: (op) => OPS.includes(op),
  buildChat(node: ModelNode, req: ChatRequest): RequestPlan {
    const spec = node.custom || {};
    const protocol = resolveToolProtocol(req);
    const toolNames = requestToolNames(req);
    const headers = customHeaders(node);
    const messages = protocol === 'json-fallback'
      ? jsonFallbackRequestMessages(req)
      : hasToolMessages(req.messages as unknown as Array<Record<string, unknown>>)
        ? toOpenAiMessages(req.messages as ProviderToolMessage[], { toolNames })
        : req.messages;
    const body: Record<string, unknown> = { model: req.model, messages };
    if (req.maxTokens !== undefined) body[tokenParamFor(req.model)] = req.maxTokens;
    if (req.temperature !== undefined && supportsTemperature(req.model)) body.temperature = req.temperature;
    const reasoningEffort = openAiReasoningEffort(req.model, req.reasoningEffort);
    const reasoningEffortField = spec.reasoningEffortField || 'reasoning_effort';
    if (reasoningEffort && (spec.reasoningEffortField || supportsReasoningEffort(req.model))) {
      body[reasoningEffortField] = reasoningEffort;
    }
    if (protocol === 'native') {
      body.tools = openAiToolAdapter.buildTools(req.toolSpecs || [], { toolNames });
      const choice = normalizeToolChoice(req.toolChoice);
      if (choice) body.tool_choice = openAiToolAdapter.buildToolChoice(choice);
    } else if (!req.toolSpecs?.length) {
      if (req.tools) body.tools = req.tools;
      if (req.toolChoice !== undefined) body.tool_choice = req.toolChoice;
    }
    return { method: 'POST', url: joinUrl(node.baseUrl, spec.chatPath || '/chat/completions'), headers, body };
  },
  parseChat(data: unknown, context: ChatParseContext = {}, node?: ModelNode): TextResult {
    const root = asRecord(data);
    if (root.error !== undefined) { const e = asRecord(root.error); throw new ModelError(String(e.message || root.error), { category: 'upstream', retryable: false }); }
    const finishReason = String(root.choices?.[0]?.finish_reason ?? '').trim() || undefined;
    const native = openAiToolAdapter.parseToolResponse(data, { ...context, ...(finishReason ? { finishReason } : {}) });
    const customText = node?.custom?.textPath
      ? flattenTextContent(getByPath(data, node.custom.textPath))
      : '';
    const fromChoices = flattenTextContent(asRecord(asRecord((root.choices || [])[0]).message).content);
    const text = customText || fromChoices || (typeof root.output_text === 'string' ? root.output_text : '') || String(getByPath(root, 'data.text') || '');
    const base: TextResult = { text, raw: data, ...(finishReason ? { finishReason } : {}), ...(native.truncated ? { truncated: true } : {}) };
    if (context.toolProtocol === 'json-fallback') return applyJsonFallbackParse(base, context);
    if (!text.trim() && !native.toolCalls.length && !native.issues.length) {
      throw new ModelError('Custom dialect: 无法从响应解析文本（可在节点 custom.textPath 指定路径）', { category: 'validation', retryable: false });
    }
    return nativeResult(base, native);
  },
  buildVision(node: ModelNode, req: VisionRequest): RequestPlan {
    const content = [{ type: 'text', text: req.prompt }, ...req.imageUrls.map((url) => ({ type: 'image_url', image_url: { url } }))];
    return this.buildChat!(node, { model: req.model, messages: [{ role: 'user', content }], maxTokens: req.maxTokens, reasoningEffort: req.reasoningEffort });
  },
  buildImageGeneration(node: ModelNode, req: ImageGenerationRequest): RequestPlan {
    const spec = node.custom || {};
    const headers = customHeaders(node);
    const body: Record<string, unknown> = { model: req.model, prompt: req.prompt, n: Math.max(1, req.count || 1), response_format: 'b64_json' };
    const responseFormat = String(spec.imageResponseFormat || '').trim();
    if (responseFormat) body.response_format = responseFormat;
    else delete body.response_format;
    if (req.size) body.size = req.size;
    return { method: 'POST', url: joinUrl(node.baseUrl, spec.imagePath || '/images/generations'), headers, body };
  },
  buildImageEdit(node: ModelNode, req: ImageEditRequest): RequestPlan {
    const spec = node.custom || {};
    const images = req.images.map((image) => String(image || '').trim()).filter(Boolean);
    const body: Record<string, unknown> = {
      model: req.model,
      prompt: req.prompt,
      images: images.map((image) => ({ image_url: image })),
    };
    const responseFormat = String(spec.imageResponseFormat || '').trim();
    if (responseFormat) body.response_format = responseFormat;
    if (req.size) body.size = req.size;
    if (req.quality) body.quality = req.quality;
    if (req.aspectRatio) body.aspect_ratio = req.aspectRatio;
    if (req.resolution) body.resolution = req.resolution;
    if (req.mask) body.mask = { image_url: req.mask };
    return {
      method: 'POST',
      url: joinUrl(node.baseUrl, spec.editPath || '/images/edits'),
      headers: customHeaders(node),
      body,
    };
  },
  parseImage(data: unknown, node?: ModelNode) {
    const imagesPath = String(node?.custom?.imagesPath || '').trim();
    if (!imagesPath) return parseOpenAiImages(data);

    const selected = getByPath(data, imagesPath);
    const items = selected == null ? [] : Array.isArray(selected) ? selected : [selected];
    const parsed = parseOpenAiImages({ ...asRecord(data), data: items });
    return { ...parsed, raw: data };
  },
};

function customHeaders(node: ModelNode): Record<string, string> {
  const spec = node.custom || {};
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(node.headers || {}) };
  if (node.apiKey) {
    // Header names are case-insensitive. Preserve any caller-supplied auth
    // header instead of adding a second differently-cased value.
    const authHeader = String(spec.authHeader || 'Authorization').trim() || 'Authorization';
    const hasAuth = Object.keys(headers).some((key) => {
      const normalized = key.toLowerCase();
      return normalized === authHeader.toLowerCase()
        || normalized === 'authorization'
        || normalized === 'x-api-key'
        || normalized === 'api-key';
    });
    if (!hasAuth) {
      // Keep intentional empty prefixes and trailing whitespace (for example, Key plus a space).
      headers[authHeader] = String(spec.authPrefix ?? 'Bearer ') + node.apiKey;
    }
  }
  return headers;
}
