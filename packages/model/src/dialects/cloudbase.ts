import {
  ModelError,
  type ChatParseContext,
  type ChatRequest,
  type CloudBaseImageOptions,
  type Dialect,
  type ImageArtifact,
  type ImageEditRequest,
  type ImageGenerationRequest,
  type ImageResult,
  type ModelNode,
  type ModelOperation,
  type RequestPlan,
  type TextResult,
  type VisionRequest,
} from '../ports.js';
import { asRecord, assertNoTopLevelError, bearerHeaders, joinUrl } from './shared.js';

const CLOUD_BASE_API_PREFIX = '/v1/ai';
const CLOUD_BASE_IMAGE_PATH = '/cloudbase/wand/hunyuan-image/v35-generation';
// Magpie rebuilds Chat Completions bodies from its internal request model and
// drops provider-specific top-level fields such as `size`. The bridge removes
// this marker before invoking CloudBase, so it never becomes part of the
// actual image prompt. Direct CloudBase requests keep using native fields.
const MAGPIE_IMAGE_OPTIONS_PREFIX = '<mio-image-options>';
const MAGPIE_IMAGE_OPTIONS_SUFFIX = '</mio-image-options>';
const OPS: ModelOperation[] = ['image.generate', 'image.edit'];

type CloudBaseContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

interface CloudBaseImageRequestBody {
  model: string;
  messages: unknown[];
  size?: string;
  session?: string;
  seed?: number;
  generate_max_pixels?: number;
  resize_max_pixels?: number;
  footnote?: string;
  use_search_tool?: { value: boolean };
}

/**
 * `cloudbase/` is a routing prefix used by this project. CloudBase itself
 * receives the model id after the prefix; an ordinary model id is preserved.
 */
export function stripCloudBaseModelPrefix(model: string): string {
  const value = String(model || '').trim();
  const stripped = value.replace(/^cloudbase\//i, '').trim();
  return stripped || value;
}

export function isCloudBaseImageModel(model: string): boolean {
  const value = String(model || '').trim().toLowerCase().replace(/^cloudbase\//, '');
  return /^hy-image-v3\.5-preview(?:$|[/:._-])/.test(value);
}

function unsupported(operation: string): never {
  throw new ModelError(`CloudBase dialect does not support ${operation}`, {
    category: 'validation',
    retryable: false,
    code: 'unsupported_operation',
  });
}

function applyImageOptions(
  body: CloudBaseImageRequestBody,
  options: CloudBaseImageOptions & { size?: string },
): void {
  const size = String(options.size ?? '').trim();
  if (size && size.toLowerCase() !== 'auto' && options.generateMaxPixels !== undefined) {
    throw new ModelError('CloudBase documentation is inconsistent about size plus generate_max_pixels; choose one. Omit generate_max_pixels when setting size.', {
      category: 'validation', retryable: false, code: 'conflicting_size_and_pixel_budget',
    });
  }
  if (size && size.toLowerCase() !== 'auto') {
    const match = size.match(/^(\d+)x(\d+)$/i);
    const width = match ? Number(match[1]) : NaN;
    const height = match ? Number(match[2]) : NaN;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
      || width < 256 || width > 8192 || height < 256 || height > 8192
      || width * height > 4096 * 4096) {
      throw new ModelError('CloudBase size must be WIDTHxHEIGHT; each side must be 256–8192 and total area must not exceed 4096x4096', {
        category: 'validation', retryable: false, code: 'invalid_size',
      });
    }
    body.size = String(width) + 'x' + String(height);
  }
  const session = typeof options.session === 'string' ? options.session.trim() : '';
  if (session) body.session = session;
  if (options.seed !== undefined) {
    if (!Number.isSafeInteger(options.seed) || options.seed < 0 || options.seed > Number.MAX_SAFE_INTEGER) {
      throw new ModelError('CloudBase seed must be a non-negative safe integer no greater than 9007199254740991', { category: 'validation', retryable: false, code: 'invalid_seed' });
    }
    body.seed = options.seed;
  }
  if (options.generateMaxPixels !== undefined) {
    if (![1_048_576, 2_359_296, 4_194_304].includes(options.generateMaxPixels)) {
      throw new ModelError('CloudBase generateMaxPixels must be one of 1048576, 2359296, or 4194304', { category: 'validation', retryable: false, code: 'invalid_generate_max_pixels' });
    }
    body.generate_max_pixels = options.generateMaxPixels;
  }
  if (options.resizeMaxPixels !== undefined) {
    if (!Number.isSafeInteger(options.resizeMaxPixels) || options.resizeMaxPixels <= 0) {
      throw new ModelError('CloudBase resizeMaxPixels must be a positive safe integer', { category: 'validation', retryable: false, code: 'invalid_resize_max_pixels' });
    }
    body.resize_max_pixels = options.resizeMaxPixels;
  }
  // CloudBase's visible default footnote is suppressed with a single space.
  // This is fixed here and is not a model-controlled image option.
  body.footnote = ' ';
  if (options.useSearchTool !== undefined) {
    const value = typeof options.useSearchTool === 'boolean'
      ? options.useSearchTool
      : options.useSearchTool && typeof options.useSearchTool.value === 'boolean' ? options.useSearchTool.value : undefined;
    if (value === undefined) {
      throw new ModelError('CloudBase useSearchTool must be a boolean or { value: boolean }', { category: 'validation', retryable: false, code: 'invalid_use_search_tool' });
    }
    body.use_search_tool = { value };
  }
}

function buildBody(
  req: ImageGenerationRequest | ImageEditRequest,
  images: string[] = [],
  preserveModelId = false,
): CloudBaseImageRequestBody {
  const content: CloudBaseContentPart[] = [{ type: 'text', text: req.prompt }];
  for (const image of images) {
    const url = String(image || '').trim();
    if (url) content.push({ type: 'image_url', image_url: { url } });
  }
  // Shared canvas requests can include quality/aspectRatio/resolution for
  // other providers. CloudBase exposes size/generate_max_pixels instead, so
  // only its supported options are sent by applyImageOptions below.
  const conversationHistory = req.conversationHistory ?? [];
  const assembledHistory = req.assembledHistory ?? [];
  if (!Array.isArray(conversationHistory) || !Array.isArray(assembledHistory)) {
    throw new ModelError('CloudBase conversationHistory and assembledHistory must be arrays of messages', { category: 'validation', retryable: false, code: 'invalid_assembled_history' });
  }
  const body: CloudBaseImageRequestBody = {
    model: preserveModelId ? req.model : stripCloudBaseModelPrefix(req.model),
    messages: [...conversationHistory, ...assembledHistory, { role: 'user', content }],
  };
  applyImageOptions(body, req);
  return body;
}

function buildMagpieRelayBody(
  req: ImageGenerationRequest | ImageEditRequest,
  images: string[] = [],
): CloudBaseImageRequestBody {
  const options: Record<string, unknown> = {};
  const size = String(req.size ?? '').trim();
  if (size && size.toLowerCase() !== 'auto') options.size = size;
  if (typeof req.session === 'string' && req.session.trim()) options.session = req.session.trim();
  if (Number.isSafeInteger(req.seed)) options.seed = req.seed;
  if (Number.isSafeInteger(req.generateMaxPixels)) options.generate_max_pixels = req.generateMaxPixels;
  if (Number.isSafeInteger(req.resizeMaxPixels)) options.resize_max_pixels = req.resizeMaxPixels;
  if (req.useSearchTool !== undefined) options.use_search_tool = req.useSearchTool;
  const prompt = Object.keys(options).length
    ? MAGPIE_IMAGE_OPTIONS_PREFIX + JSON.stringify(options) + MAGPIE_IMAGE_OPTIONS_SUFFIX + '\n' + req.prompt
    : req.prompt;
  const body = buildBody({ ...req, prompt }, images, true);
  // The relay receives options through the private marker in message text;
  // its Cloud Function pins footnote to a space. Keep the custom field out of
  // the Chat Completions envelope.
  delete body.footnote;
  return body;
}

function buildImagePlan(node: ModelNode, body: CloudBaseImageRequestBody): RequestPlan {
  const baseUrl = String(node.inferenceBaseUrl || node.baseUrl || '').trim();
  let url: string;
  try {
    const parsed = new URL(baseUrl);
    const route = CLOUD_BASE_IMAGE_PATH.toLowerCase();
    const pathname = parsed.pathname.toLowerCase().replace(/\/+$/, '');
    if (pathname.endsWith(`${CLOUD_BASE_API_PREFIX}${CLOUD_BASE_IMAGE_PATH}`.toLowerCase())
      || pathname.endsWith(route)) {
      url = baseUrl;
    } else if (pathname.endsWith(CLOUD_BASE_API_PREFIX)) {
      url = joinUrl(baseUrl, CLOUD_BASE_IMAGE_PATH);
    } else if (pathname.endsWith('/v1')) {
      url = joinUrl(baseUrl, `/ai${CLOUD_BASE_IMAGE_PATH}`);
    } else {
      url = joinUrl(baseUrl, `${CLOUD_BASE_API_PREFIX}${CLOUD_BASE_IMAGE_PATH}`);
    }
  } catch {
    url = joinUrl(baseUrl, CLOUD_BASE_IMAGE_PATH);
  }
  return {
    method: 'POST',
    url,
    headers: bearerHeaders(node.apiKey, node.headers),
    body,
  };
}

function buildOpenAiRelayImagePlan(node: ModelNode, body: CloudBaseImageRequestBody): RequestPlan {
  const baseUrl = String(node.inferenceBaseUrl || node.baseUrl || '').trim();
  return {
    method: 'POST',
    url: joinUrl(baseUrl, '/chat/completions'),
    headers: bearerHeaders(node.apiKey, node.headers),
    body,
  };
}

function stringOrUndefined(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text || undefined;
}

function artifactFromValue(value: string, index: number, mimeType?: string, revisedPrompt?: string): ImageArtifact | undefined {
  const text = value.trim();
  if (!text) return undefined;
  const metadata = revisedPrompt ? { revisedPrompt } : {};

  const dataUrl = text.match(/^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/is);
  if (dataUrl) {
    return { kind: 'base64', data: dataUrl[2], mimeType: mimeType || dataUrl[1], index, ...metadata };
  }
  if (/^base64:\/\//i.test(text)) {
    return { kind: 'base64', data: text.slice('base64://'.length), mimeType, index, ...metadata };
  }
  if (/^(?:https?|blob):\/\//i.test(text)) return { kind: 'url', data: text, mimeType, index, ...metadata };
  return { kind: 'base64', data: text, mimeType, index, ...metadata };
}

function parseImageValue(value: unknown, index: number): ImageArtifact | undefined {
  if (typeof value === 'string') return artifactFromValue(value, index);
  const image = asRecord(value);
  const nestedUrl = asRecord(image.image_url);
  const nestedData = asRecord(image.data);
  const nestedImage = asRecord(image.image);
  const mimeType = stringOrUndefined(image.mime_type ?? image.mimeType)
    || stringOrUndefined(nestedUrl.mime_type ?? nestedUrl.mimeType)
    || stringOrUndefined(nestedData.mime_type ?? nestedData.mimeType)
    || stringOrUndefined(nestedImage.mime_type ?? nestedImage.mimeType);
  const revisedPrompt = stringOrUndefined(image.revised_prompt ?? image.revisedPrompt)
    || stringOrUndefined(nestedImage.revised_prompt ?? nestedImage.revisedPrompt);
  const url = stringOrUndefined(image.url)
    || stringOrUndefined(image.image_url)
    || stringOrUndefined(nestedUrl.url)
    || stringOrUndefined(nestedData.url)
    || stringOrUndefined(nestedImage.url);
  if (url) return artifactFromValue(url, index, mimeType, revisedPrompt);
  const directImage = stringOrUndefined(image.image);
  if (directImage) return artifactFromValue(directImage, index, mimeType, revisedPrompt);
  const base64 = stringOrUndefined(image.b64_json)
    || stringOrUndefined(image.base64)
    || stringOrUndefined(image.image_base64)
    || stringOrUndefined(nestedData.b64_json ?? nestedData.base64)
    || stringOrUndefined(nestedImage.b64_json ?? nestedImage.base64);
  if (base64) return artifactFromValue(base64, index, mimeType, revisedPrompt);
  const data = stringOrUndefined(image.data)
    || stringOrUndefined(image.image_data)
    || stringOrUndefined(nestedData.data)
    || stringOrUndefined(nestedImage.data);
  return data ? artifactFromValue(data, index, mimeType, revisedPrompt) : undefined;
}

function imageValuesFromChoice(value: unknown): unknown[] {
  const choice = asRecord(value);
  const delta = asRecord(choice.delta);
  const message = asRecord(choice.message);
  const rawImage = delta.image ?? message.image ?? choice.image;
  if (rawImage !== undefined && rawImage !== null) return Array.isArray(rawImage) ? rawImage : [rawImage];

  // Some compatible gateways put OpenAI-style image content parts under
  // choices[].message.content instead of CloudBase's delta.image field.
  if (Array.isArray(message.content)) return message.content.filter((part) => {
    const item = asRecord(part);
    return /image/i.test(String(item.type || ''))
      || item.image_url !== undefined || item.url !== undefined
      || item.b64_json !== undefined || item.base64 !== undefined
      || item.image_base64 !== undefined || item.image_data !== undefined;
  });

  if (typeof message.content !== 'string') return [];
  const content = message.content.trim();
  if (!content) return [];
  if (/^(?:\{|\[)/.test(content)) {
    try {
      const parsed = JSON.parse(content) as unknown;
      const record = asRecord(parsed);
      if (Array.isArray(record.images)) return record.images;
      if (Array.isArray(record.data)) return record.data;
      if (record.image !== undefined) return [record.image];
      if (record.url || record.b64_json || record.base64 || record.image_base64 || record.image_data) return [record];
    } catch { /* continue with Markdown and direct URL forms */ }
  }
  const markdownImages = [...content.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+|data:image\/[^)\s]+)\)/gi)]
    .map((match) => match[1]);
  if (markdownImages.length) return markdownImages;
  if (/^(?:https?:\/\/|data:image\/)/i.test(content)) return [content];
  return [];
}

/** Parse CloudBase choices[].delta.image and compatible image response envelopes. */
function assertCloudBaseFunctionError(data: unknown): void {
  const root = asRecord(data);
  if (root.ok !== false) return;
  const code = String(root.code ?? 'FUNCTION_ERROR').trim() || 'FUNCTION_ERROR';
  const stage = String(root.stage ?? '').trim();
  const message = String(root.message ?? 'CloudBase image function failed').trim();
  const detail = typeof root.detail === 'string' ? root.detail.replace(/\s+/g, ' ').trim().slice(0, 600) : '';
  const requestId = String(root.requestId ?? root.request_id ?? '').trim();
  const numericCode = Number(code);
  const status = Number.isInteger(numericCode) && numericCode >= 400 && numericCode <= 599 ? numericCode : undefined;
  const suffix = [stage ? 'stage=' + stage : '', detail ? 'detail=' + detail : '', requestId ? 'requestId=' + requestId : '']
    .filter(Boolean).join('; ');
  throw new ModelError('CloudBase image function failed (' + code + '): ' + message + (suffix ? ' [' + suffix + ']' : ''), {
    category: status === 422 ? 'validation' : 'upstream',
    retryable: false,
    ...(status !== undefined ? { status } : {}),
    code: 'cloudbase_function_' + code.toLowerCase(),
  });
}

export function parseCloudBaseImages(data: unknown): ImageResult {
  const root = asRecord(data);
  const dataEnvelope = asRecord(root.data);
  const resultEnvelope = asRecord(root.result);
  const envelopes = [root, dataEnvelope, resultEnvelope, asRecord(dataEnvelope.result)];
  for (const envelope of envelopes) {
    assertCloudBaseFunctionError(envelope);
    if (envelope !== root) assertNoTopLevelError(envelope);
  }
  const choices = envelopes.flatMap((envelope) => Array.isArray(envelope.choices) ? envelope.choices : []);
  const images: ImageArtifact[] = [];

  for (const choice of choices) {
    for (const value of imageValuesFromChoice(choice)) {
      const artifact = parseImageValue(value, images.length);
      if (artifact) images.push(artifact);
    }
  }

  // Accept common non-choices wrappers (OpenAI `data[]`, `images[]`, or a
  // single root image) as a fallback, without duplicating choice results.
  if (!images.length) {
    for (const envelope of envelopes) {
      const rawImages = Array.isArray(envelope.images) ? envelope.images
        : Array.isArray(envelope.data) ? envelope.data
          : envelope.image !== undefined ? [envelope.image]
            : [];
      for (const value of rawImages) {
        const artifact = parseImageValue(value, images.length);
        if (artifact) images.push(artifact);
      }
      if (images.length) break;
    }
  }

  if (!images.length) {
    throw new ModelError('CloudBase image response missing choices[].delta.image.url/base64/data', {
      category: 'validation',
      retryable: false,
      code: 'empty_image_response',
    });
  }
  const choiceMetadata = choices.flatMap((value) => {
    const choice = asRecord(value);
    return [choice, asRecord(choice.delta), asRecord(choice.message)];
  });
  const metadataSources = [...envelopes, ...choiceMetadata];
  const assembledHistory = metadataSources
    .map((envelope) => envelope.assembled_history ?? envelope.assembledHistory)
    .find((value): value is unknown[] => Array.isArray(value));
  const session = metadataSources
    .map((envelope) => stringOrUndefined(envelope.session ?? envelope.session_id))
    .find((value): value is string => Boolean(value));
  const partial = metadataSources.some((envelope) => envelope.partial === true || envelope.is_partial === true
    || ['partial', 'incomplete'].includes(String(envelope.status || '').toLowerCase()));
  return {
    images, raw: data,
    ...(assembledHistory ? { assembledHistory } : {}),
    ...(session ? { session } : {}),
    ...(partial ? { partial: true } : {}),
  };
}

export const cloudbaseDialect: Dialect = {
  id: 'cloudbase',
  supports: (operation) => OPS.includes(operation),
  buildChat(_node: ModelNode, _req: ChatRequest): RequestPlan {
    return unsupported('chat');
  },
  parseChat(_data: unknown, _context?: ChatParseContext): TextResult {
    return unsupported('chat');
  },
  buildVision(_node: ModelNode, _req: VisionRequest): RequestPlan {
    return unsupported('vision');
  },
  buildImageGeneration(node: ModelNode, req: ImageGenerationRequest): RequestPlan {
    if (req.count !== undefined && req.count !== 1) {
      throw new ModelError('CloudBase generates one image per request; call ModelClient.generateImages for bounded multi-image generation', {
        category: 'validation', retryable: false, code: 'unsupported_native_image_count',
      });
    }
    return buildImagePlan(node, buildBody(req));
  },
  buildImageEdit(node: ModelNode, req: ImageEditRequest): RequestPlan {
    return buildImagePlan(node, buildBody(req, req.images));
  },
  parseImage: parseCloudBaseImages,
};

/**
 * CloudBase image models exposed through an OpenAI-compatible relay still use
 * the Chat Completions request envelope. The relay routes by the configured
 * model id, so keep its cloudbase/ prefix and call /chat/completions instead
 * of sending an OpenAI Images API body to /images/generations.
 */
export const cloudbaseRelayImageDialect: Dialect = {
  id: 'cloudbase',
  supports: (operation) => OPS.includes(operation),
  buildChat(node, req) {
    return cloudbaseDialect.buildChat(node, req);
  },
  parseChat(data, context) {
    return cloudbaseDialect.parseChat(data, context);
  },
  buildImageGeneration(node: ModelNode, req: ImageGenerationRequest): RequestPlan {
    if (req.count !== undefined && req.count !== 1) {
      throw new ModelError('CloudBase generates one image per request; call ModelClient.generateImages for bounded multi-image generation', {
        category: 'validation', retryable: false, code: 'unsupported_native_image_count',
      });
    }
    return buildOpenAiRelayImagePlan(node, buildMagpieRelayBody(req));
  },
  buildImageEdit(node: ModelNode, req: ImageEditRequest): RequestPlan {
    return buildOpenAiRelayImagePlan(node, buildMagpieRelayBody(req, req.images));
  },
  parseImage: parseCloudBaseImages,
};
