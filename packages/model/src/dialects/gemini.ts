import { ModelError, type ChatParseContext, type ChatRequest, type Dialect, type ImageArtifact, type ImageEditRequest, type ImageGenerationRequest, type ImageResult, type ModelNode, type ModelOperation, type RequestPlan, type TextResult, type VisionRequest } from '../ports.js';
import { asRecord, joinUrl } from './shared.js';
import { geminiToolAdapter, hasToolMessages, toGeminiContents, type ProviderToolMessage } from '../../../provider-tools/src/index.js';
import { applyJsonFallbackParse, jsonFallbackRequestMessages, nativeResult, normalizeToolChoice, requestToolNames, resolveToolProtocol } from './tool-support.js';
import { buildGeminiThinkingConfig } from './reasoning.js';

const OPS: ModelOperation[] = ['chat', 'vision', 'interrogate', 'image.generate', 'image.edit'];

function inferenceBase(node: ModelNode): string {
  return String(node.inferenceBaseUrl || node.baseUrl || '').trim();
}

function isVertexEndpoint(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'aiplatform.googleapis.com' || host.endsWith('.aiplatform.googleapis.com');
  } catch {
    return false;
  }
}

function isRegionalVertexEndpoint(baseUrl: string): boolean {
  try {
    return /^[a-z0-9-]+-aiplatform\.googleapis\.com$/i.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

function hasAuthHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((key) => {
    const normalized = key.toLowerCase();
    return normalized === 'authorization' || normalized === 'x-goog-api-key' || normalized === 'api-key';
  });
}

function headers(node: ModelNode, baseUrl = inferenceBase(node), vertexEndpoint = isVertexEndpoint(baseUrl)): Record<string, string> {
  const out: Record<string, string> = { 'Content-Type': 'application/json', ...(node.headers || {}) };
  // Keep user-supplied auth headers, including differently-cased names.
  // Vertex uses OAuth bearer auth; this only formats an already supplied
  // node.apiKey and does not introduce service-account/token discovery.
  if (node.apiKey && !hasAuthHeader(out)) {
    if (vertexEndpoint) out.Authorization = `Bearer ${node.apiKey}`;
    else out['x-goog-api-key'] = node.apiKey;
  }
  return out;
}

function imageToPart(url: string): unknown {
  const raw = String(url || '');
  const m = raw.match(/^data:([^,]*);base64,(.*)$/is);
  if (m) {
    const mimeType = String(m[1].split(';', 1)[0] || 'image/png').trim() || 'image/png';
    return { inlineData: { mimeType, data: m[2] } };
  }
  if (raw.toLowerCase().startsWith('base64://')) {
    return { inlineData: { mimeType: 'image/png', data: raw.slice('base64://'.length) } };
  }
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

function normalizeModelPath(model: string): string {
  let value = String(model || '').trim().replace(/^\/+/, '');
  value = value.replace(/^models\//i, '');
  value = value.replace(/:generatecontent$/i, '');
  return value.split('/').filter(Boolean).map((part) => encodeURIComponent(part)).join('/');
}

function pathOf(baseUrl: string): string {
  try { return new URL(baseUrl).pathname.replace(/\/+$/, ''); } catch { return baseUrl.replace(/[?#].*$/, '').replace(/\/+$/, ''); }
}

function endsWithGenerateContent(baseUrl: string): boolean {
  return /:generatecontent$/i.test(pathOf(baseUrl));
}

function appendPathSuffix(baseUrl: string, suffix: string): string {
  const queryAt = String(baseUrl).search(/[?#]/);
  if (queryAt < 0) return `${baseUrl}${suffix}`;
  return `${baseUrl.slice(0, queryAt)}${suffix}${baseUrl.slice(queryAt)}`;
}

function generateContentUrl(node: ModelNode, model: string): string {
  const baseUrl = inferenceBase(node);
  if (endsWithGenerateContent(baseUrl)) return baseUrl;

  const modelPath = normalizeModelPath(model);
  if (!modelPath) throw new ModelError('Gemini: model id is empty', { category: 'validation', retryable: false, code: 'missing_model' });

  const vertex = isVertexEndpoint(baseUrl);
  const path = pathOf(baseUrl).toLowerCase();
  if (vertex) {
    // Vertex REST requires the full projects/.../locations/.../publishers/...
    // route. A base ending at the project/location scope receives the Google
    // publisher segment; a base already ending at models receives only the id.
    if (/\/publishers\/[^/]+\/models$/i.test(path)) {
      return joinUrl(baseUrl, `/${modelPath}:generateContent`);
    }
    if (/\/publishers\/[^/]+\/models\/[^/]+$/i.test(path)) {
      return appendPathSuffix(baseUrl, ':generateContent');
    }
    const publisherModel = /^publishers\//i.test(modelPath)
      ? modelPath
      : `publishers/google/models/${modelPath}`;
    return joinUrl(baseUrl, `/${publisherModel}:generateContent`);
  }

  if (/\/models$/i.test(path)) return joinUrl(baseUrl, '/' + modelPath + ':generateContent');
  if (/\/v1beta$/i.test(path) || /\/v1$/i.test(path)) return joinUrl(baseUrl, '/models/' + modelPath + ':generateContent');
  return joinUrl(baseUrl, `/v1beta/models/${modelPath}:generateContent`);
}

function isImagenModel(model: string): boolean {
  return /(?:^|\/)imagen(?:[-_.\/]|$)/i.test(String(model || '').trim());
}

const GEMINI_STANDARD_IMAGE_ASPECT_RATIOS = new Set([
  '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9',
]);
const GEMINI_EXTENDED_IMAGE_ASPECT_RATIOS = new Set(['1:4', '4:1', '1:8', '8:1']);

interface GeminiImageConfigSupport {
  aspectRatios: ReadonlySet<string>;
  imageSizes: ReadonlySet<string>;
}

const GEMINI_IMAGE_CONFIG_MODELS: Record<string, GeminiImageConfigSupport> = {
  // Gemini 2.5 Flash Image publishes aspect ratios but a single 1K output tier.
  'gemini-2.5-flash-image': {
    aspectRatios: GEMINI_STANDARD_IMAGE_ASPECT_RATIOS,
    imageSizes: new Set(),
  },
  'gemini-3-pro-image': {
    aspectRatios: GEMINI_STANDARD_IMAGE_ASPECT_RATIOS,
    imageSizes: new Set(['1K', '2K', '4K']),
  },
  'gemini-3.1-flash-image': {
    aspectRatios: new Set([...GEMINI_STANDARD_IMAGE_ASPECT_RATIOS, ...GEMINI_EXTENDED_IMAGE_ASPECT_RATIOS]),
    imageSizes: new Set(['512', '1K', '2K', '4K']),
  },
};

function geminiImageConfig(
  model: string,
  request: Pick<ImageGenerationRequest, 'aspectRatio' | 'resolution'>,
): Record<string, string> | undefined {
  const modelId = String(model || '').trim().toLowerCase().split('/').pop() || '';
  const support = GEMINI_IMAGE_CONFIG_MODELS[modelId];
  if (!support) return undefined;

  const imageConfig: Record<string, string> = {};
  const aspectRatio = String(request.aspectRatio || '').trim();
  if (support.aspectRatios.has(aspectRatio)) imageConfig.aspectRatio = aspectRatio;

  const requestedSize = String(request.resolution || '').trim().toUpperCase();
  if (support.imageSizes.has(requestedSize)) imageConfig.imageSize = requestedSize;
  else if (requestedSize === '0.5K' && support.imageSizes.has('512')) imageConfig.imageSize = '512';

  return Object.keys(imageConfig).length ? imageConfig : undefined;
}

/** Vertex Imagen uses the predict route; keep Gemini models on generateContent. */
function imagenPredictUrl(node: ModelNode, model: string): string {
  const baseUrl = inferenceBase(node);
  const basePath = pathOf(baseUrl);
  if (/:predict$/i.test(basePath)) return baseUrl;
  if (/:generatecontent$/i.test(basePath)) {
    return baseUrl.replace(/:generatecontent(?=[?#]|$)/i, ':predict');
  }

  const modelPath = normalizeModelPath(model);
  if (!modelPath) throw new ModelError('Gemini: model id is empty', { category: 'validation', retryable: false, code: 'missing_model' });
  const publisherModelMatch = modelPath.match(/^publishers\/[^/]+\/models\/(.+)$/i);
  const modelId = publisherModelMatch?.[1] || modelPath.replace(/^google\//i, '');

  const vertex = isVertexEndpoint(baseUrl) || isRegionalVertexEndpoint(baseUrl);
  const path = basePath.toLowerCase();
  if (vertex) {
    if (/\/publishers\/[^/]+\/models$/i.test(path)) {
      return joinUrl(baseUrl, `/${modelId}:predict`);
    }
    if (/\/publishers\/[^/]+\/models\/[^/]+$/i.test(path)) {
      return appendPathSuffix(baseUrl, ':predict');
    }
    const publisherModel = publisherModelMatch ? modelPath : `publishers/google/models/${modelId}`;
    return joinUrl(baseUrl, `/${publisherModel}:predict`);
  }

  if (/\/models\/[^/]+$/i.test(path)) return appendPathSuffix(baseUrl, ':predict');
  if (/\/models$/i.test(path)) return joinUrl(baseUrl, `/${modelId}:predict`);
  if (/\/v1beta$/i.test(path) || /\/v1$/i.test(path)) return joinUrl(baseUrl, `/models/${modelId}:predict`);
  return joinUrl(baseUrl, `/v1beta/models/${modelId}:predict`);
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
    const url = generateContentUrl(node, req.model);
    return { method: 'POST', url, headers: headers(node, url), body };
  },
  parseChat(data: unknown, context: ChatParseContext = {}): TextResult {
    return parseGeminiChat(data, context);
  },
  buildVision(node: ModelNode, req: VisionRequest): RequestPlan {
    return this.buildChat!(node, { model: req.model, messages: [{ role: 'user', content: [{ type: 'text', text: req.prompt }, ...req.imageUrls.map((url) => ({ type: 'image_url', image_url: { url } }))] }], maxTokens: req.maxTokens, reasoningEffort: req.reasoningEffort });
  },
  // Gemini 原生生图：generateContent + responseModalities，输出在 candidates[].content.parts[].inlineData。
  buildImageGeneration(node: ModelNode, req: ImageGenerationRequest): RequestPlan {
    if (isImagenModel(req.model)) {
      const url = imagenPredictUrl(node, req.model);
      return {
        method: 'POST',
        url,
        headers: headers(node, url, isVertexEndpoint(url) || isRegionalVertexEndpoint(url)),
        body: { instances: [{ prompt: req.prompt }] },
      };
    }
    const generationConfig: Record<string, unknown> = { responseModalities: ['TEXT', 'IMAGE'] };
    const imageConfig = geminiImageConfig(req.model, req);
    if (imageConfig) generationConfig.imageConfig = imageConfig;
    const body: Record<string, unknown> = {
      contents: [{ role: 'user', parts: [{ text: req.prompt }] }],
      generationConfig,
    };
    const url = generateContentUrl(node, req.model);
    return { method: 'POST', url, headers: headers(node, url), body };
  },
  // 图生图/改图：把参考图作为 inlineData 一并送入。
  buildImageEdit(node: ModelNode, req: ImageEditRequest): RequestPlan {
    const parts: unknown[] = [{ text: req.prompt }, ...req.images.map((url) => imageToPart(url))];
    const generationConfig: Record<string, unknown> = { responseModalities: ['TEXT', 'IMAGE'] };
    const imageConfig = geminiImageConfig(req.model, req);
    if (imageConfig) generationConfig.imageConfig = imageConfig;
    const body: Record<string, unknown> = {
      contents: [{ role: 'user', parts }],
      generationConfig,
    };
    const url = generateContentUrl(node, req.model);
    return { method: 'POST', url, headers: headers(node, url), body };
  },
  parseImage(data: unknown): ImageResult {
    const root = asRecord(data);
    if (root.error !== undefined) { const e = asRecord(root.error); throw new ModelError(String(e.message || root.error), { category: 'upstream', retryable: false, status: typeof e.code === 'number' ? e.code : undefined }); }
    if (Array.isArray(root.predictions)) {
      const images: ImageArtifact[] = [];
      for (const prediction of root.predictions) {
        const item = asRecord(prediction);
        if (typeof item.bytesBase64Encoded === 'string' && item.bytesBase64Encoded) {
          images.push({
            kind: 'base64',
            data: item.bytesBase64Encoded,
            mimeType: typeof item.mimeType === 'string' ? item.mimeType : 'image/png',
            index: images.length,
          });
        }
      }
      if (!images.length) throw new ModelError('Imagen response missing predictions[].bytesBase64Encoded', { category: 'validation', retryable: false });
      return { images, raw: data };
    }
    const candidates = Array.isArray(root.candidates) ? root.candidates : [];
    throwGeminiContentFiltered(root, candidates);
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
  const candidates = Array.isArray(root.candidates) ? root.candidates : [];
  throwGeminiContentFiltered(root, candidates);
  const candidate = asRecord(candidates[0]);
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

function throwGeminiContentFiltered(root: Record<string, any>, candidates: unknown[]): void {
  const feedback = asRecord(root.promptFeedback ?? root.prompt_feedback);
  const blockReason = String(feedback.blockReason ?? feedback.block_reason ?? '').trim();
  const finishReason = candidates
    .map((candidate) => String(asRecord(candidate).finishReason ?? asRecord(candidate).finish_reason ?? '').trim())
    .find((reason) => /^(safety|recitation|blocklist|prohibited_content|spii|image_safety)$/i.test(reason));
  const blockedReason = blockReason && !/^(block_reason_unspecified|unspecified|none)$/i.test(blockReason)
    ? blockReason
    : finishReason;
  const emptyCandidates = Array.isArray(root.candidates) && candidates.length === 0;
  if (!blockedReason && !emptyCandidates) return;
  const detail = blockedReason ? `（${blockedReason}）` : '';
  throw new ModelError(`Gemini 拒绝生成内容，未返回可用 candidates${detail}`, {
    category: 'upstream',
    retryable: false,
    code: 'content_filtered',
  });
}
