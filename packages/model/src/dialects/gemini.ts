import { ModelError, type ChatParseContext, type ChatRequest, type Dialect, type ImageArtifact, type ImageEditRequest, type ImageGenerationRequest, type ImageResult, type ModelNode, type ModelOperation, type RequestPlan, type TextResult, type VisionRequest } from '../ports.js';
import { asRecord, joinUrl } from './shared.js';
import { geminiToolAdapter, hasToolMessages, toGeminiContents, type ProviderToolMessage } from '../../../provider-tools/src/index.js';
import { applyJsonFallbackParse, jsonFallbackRequestMessages, nativeResult, normalizeToolChoice, requestToolNames, resolveToolProtocol } from './tool-support.js';
import { buildGeminiThinkingConfig } from './reasoning.js';

const OPS: ModelOperation[] = ['chat', 'vision', 'interrogate', 'image.generate', 'image.edit'];

function headers(node: ModelNode): Record<string, string> {
  const out: Record<string, string> = { 'Content-Type': 'application/json', ...(node.headers || {}) };
  if (node.apiKey && !Object.keys(out).some((key) => key.toLowerCase() === 'x-goog-api-key')) out['x-goog-api-key'] = node.apiKey;
  return out;
}

function imageToPart(url: string): unknown {
  const raw = String(url || '');
  const m = raw.match(/^data:([^;]+);base64,(.*)$/i);
  if (m) return { inlineData: { mimeType: m[1], data: m[2] } };
  return { fileData: { fileUri: raw } };
}

function toParts(content: unknown): unknown[] {
  if (typeof content === 'string') return [{ text: content }];
  if (Array.isArray(content)) {
    return content.map((part) => {
      const p = asRecord(part);
      if (p.type === 'image_url') return imageToPart(String(asRecord(p.image_url).url || ''));
      return { text: String(p.text || '') };
    });
  }
  return [{ text: String(content ?? '') }];
}

function buildContents(messages: Array<{ role: string; content: unknown }>): { systemInstruction?: unknown; contents: unknown[] } {
  const systemParts: string[] = [];
  const contents: unknown[] = [];
  for (const m of messages) {
    if (m.role === 'system') { systemParts.push(typeof m.content === 'string' ? m.content : JSON.stringify(m.content)); continue; }
    contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: toParts(m.content) });
  }
  return { systemInstruction: systemParts.length ? { parts: [{ text: systemParts.join('\n\n') }] } : undefined, contents };
}

function generateContentUrl(node: ModelNode, model: string): string {
  return joinUrl(node.baseUrl, `/v1beta/models/${encodeURIComponent(model)}:generateContent`);
}

/**
 * Gateways may expose Gemini 2.5 chat models with a provider prefix and
 * dated/preview suffixes. Reduce those aliases to the canonical family the
 * reasoning mapper recognizes, while leaving modality-specific models alone.
 */
function geminiReasoningModel(model: string): string {
  const id = String(model || '').trim().toLowerCase().split('/').pop()?.replace(/\./g, '-') || '';
  if (/(?:^|-)(?:image|tts|native-audio|audio|live|embedding|aqa)(?:-|$)/.test(id)) return id;

  const match = id.match(/^gemini-2-5-(pro|flash-lite|flash)(?:-|$)/);
  if (match) return `gemini-2.5-${match[1]}`;
  return id;
}

export const geminiDialect: Dialect = {
  id: 'gemini',
  supports: (op) => OPS.includes(op),
  buildChat(node: ModelNode, req: ChatRequest): RequestPlan {
    const protocol = resolveToolProtocol(req);
    const toolNames = requestToolNames(req);
    const built = protocol === 'json-fallback'
      ? buildContents(jsonFallbackRequestMessages(req))
      : hasToolMessages(req.messages as unknown as Array<Record<string, unknown>>)
        ? toGeminiContents(req.messages as ProviderToolMessage[], { toolNames })
        : buildContents(req.messages);
    const body: Record<string, unknown> = { contents: built.contents };
    if (built.systemInstruction) body.systemInstruction = built.systemInstruction;
    const generationConfig: Record<string, unknown> = {};
    if (req.maxTokens !== undefined) generationConfig.maxOutputTokens = req.maxTokens;
    if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
    const thinkingConfig = buildGeminiThinkingConfig(geminiReasoningModel(req.model), req.reasoningEffort);
    if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
    if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
    if (protocol === 'native') {
      body.tools = geminiToolAdapter.buildTools(req.toolSpecs || [], { toolNames });
      const choice = normalizeToolChoice(req.toolChoice);
      if (choice) body.toolConfig = geminiToolAdapter.buildToolChoice(choice);
    } else if (!req.toolSpecs?.length && req.tools) {
      body.tools = req.tools;
    }
    return { method: 'POST', url: generateContentUrl(node, req.model), headers: headers(node), body };
  },
  parseChat(data: unknown, context: ChatParseContext = {}): TextResult {
    return parseGeminiChat(data, context);
  },
  buildVision(node: ModelNode, req: VisionRequest): RequestPlan {
    return this.buildChat!(node, { model: req.model, messages: [{ role: 'user', content: [{ type: 'text', text: req.prompt }, ...req.imageUrls.map((url) => ({ type: 'image_url', image_url: { url } }))] }], maxTokens: req.maxTokens, reasoningEffort: req.reasoningEffort });
  },
  // Gemini 原生生图：generateContent + responseModalities，输出在 candidates[].content.parts[].inlineData。
  buildImageGeneration(node: ModelNode, req: ImageGenerationRequest): RequestPlan {
    const body: Record<string, unknown> = {
      contents: [{ role: 'user', parts: [{ text: req.prompt }] }],
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
    };
    return { method: 'POST', url: generateContentUrl(node, req.model), headers: headers(node), body };
  },
  // 图生图/改图：把参考图作为 inlineData 一并送入。
  buildImageEdit(node: ModelNode, req: ImageEditRequest): RequestPlan {
    const parts: unknown[] = [{ text: req.prompt }, ...req.images.map((url) => imageToPart(url))];
    const body: Record<string, unknown> = {
      contents: [{ role: 'user', parts }],
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
    };
    return { method: 'POST', url: generateContentUrl(node, req.model), headers: headers(node), body };
  },
  parseImage(data: unknown): ImageResult {
    const root = asRecord(data);
    if (root.error !== undefined) { const e = asRecord(root.error); throw new ModelError(String(e.message || root.error), { category: 'upstream', retryable: false, status: typeof e.code === 'number' ? e.code : undefined }); }
    const candidates = Array.isArray(root.candidates) ? root.candidates : [];
    const images: ImageArtifact[] = [];
    let index = 0;
    for (const c of candidates) {
      const parts = Array.isArray(asRecord(asRecord(c).content).parts) ? asRecord(asRecord(c).content).parts : [];
      for (const p of parts) {
        const pr = asRecord(p);
        const inline = asRecord(pr.inlineData ?? pr.inline_data);
        const payload = typeof inline.data === 'string' ? inline.data : '';
        if (payload) images.push({ kind: 'base64', data: payload, mimeType: String(inline.mimeType ?? inline.mime_type ?? 'image/png'), index: index++ });
      }
    }
    if (!images.length) throw new ModelError('Gemini image response missing candidates[].content.parts[].inlineData', { category: 'validation', retryable: false });
    return { images, raw: data };
  },
};

function parseGeminiChat(data: unknown, context: ChatParseContext = {}): TextResult {
  const root = asRecord(data);
  if (root.error !== undefined) {
    const error = asRecord(root.error);
    throw new ModelError(String(error.message || root.error), { category: 'upstream', retryable: false, status: typeof error.code === 'number' ? error.code : undefined });
  }
  const candidate = Array.isArray(root.candidates) ? asRecord(root.candidates[0]) : {};
  const finishReason = String(candidate.finishReason ?? candidate.finish_reason ?? '').trim() || undefined;
  const native = geminiToolAdapter.parseToolResponse(data, {
    ...context,
    ...(finishReason ? { finishReason } : {}),
  });
  const parts = Array.isArray(asRecord(candidate.content).parts) ? asRecord(candidate.content).parts : [];
  const text = parts.map((part: unknown) => String(asRecord(part).text || '')).filter(Boolean).join('\n');
  const base: TextResult = {
    text,
    raw: data,
    ...(native.finishReason ? { finishReason: native.finishReason } : {}),
    ...(native.truncated ? { truncated: true } : {}),
  };
  if (context.toolProtocol === 'json-fallback') return applyJsonFallbackParse(base, context);
  if (!text.trim() && !native.toolCalls.length && !native.issues.length) {
    throw new ModelError('Gemini response missing candidates[].content.parts[].text', { category: 'validation', retryable: false });
  }
  return nativeResult(base, native);
}
