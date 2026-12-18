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
  if (size && size.toLowerCase() !== 'auto') body.size = size;
  if (options.session !== undefined) body.session = options.session;
  if (options.seed !== undefined) {
    if (!Number.isSafeInteger(options.seed) || options.seed < 0) {
      throw new ModelError('CloudBase seed must be a non-negative safe integer', { category: 'validation', retryable: false, code: 'invalid_seed' });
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
  if (options.footnote !== undefined) {
    if ([...options.footnote].length > 16) {
      throw new ModelError('CloudBase footnote is limited to 16 characters', { category: 'validation', retryable: false, code: 'footnote_too_long' });
    }
    body.footnote = options.footnote;
  }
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
): CloudBaseImageRequestBody {
  const content: CloudBaseContentPart[] = [{ type: 'text', text: req.prompt }];
  for (const image of images) {
    const url = String(image || '').trim();
    if (url) content.push({ type: 'image_url', image_url: { url } });
  }
  const unsupported: string[] = [];
  const quality = String(req.quality ?? '').trim().toLowerCase();
  if (quality && quality !== 'auto') unsupported.push('quality');
  if (req.aspectRatio) unsupported.push('aspectRatio');
  if (req.resolution) unsupported.push('resolution');
  if (unsupported.length) {
    throw new ModelError(`CloudBase does not support ${unsupported.join(', ')}; use size or generateMaxPixels for output dimensions`, {
      category: 'validation', retryable: false, code: 'unsupported_image_parameter',
    });
  }
  const conversationHistory = req.conversationHistory ?? [];
  const assembledHistory = req.assembledHistory ?? [];
  if (!Array.isArray(conversationHistory) || !Array.isArray(assembledHistory)) {
    throw new ModelError('CloudBase conversationHistory and assembledHistory must be arrays of messages', { category: 'validation', retryable: false, code: 'invalid_assembled_history' });
  }
  const body: CloudBaseImageRequestBody = {
    model: stripCloudBaseModelPrefix(req.model),
    messages: [...conversationHistory, ...assembledHistory, { role: 'user', content }],
  };
  applyImageOptions(body, req);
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

function stringOrUndefined(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text || undefined;
}

function artifactFromValue(value: string, index: number, mimeType?: string): ImageArtifact | undefined {
  const text = value.trim();
  if (!text) return undefined;

  const dataUrl = text.match(/^data:([^;,]+);base64,(.*)$/is);
  if (dataUrl) {
    return { kind: 'base64', data: dataUrl[2], mimeType: mimeType || dataUrl[1], index };
  }
  if (text.startsWith('base64://')) {
    return { kind: 'base64', data: text.slice('base64://'.length), mimeType, index };
  }
  if (/^(?:https?|blob):\/\//i.test(text)) return { kind: 'url', data: text, mimeType, index };
  return { kind: 'base64', data: text, mimeType, index };
}

function parseImageValue(value: unknown, index: number): ImageArtifact | undefined {
  if (typeof value === 'string') return artifactFromValue(value, index);
  const image = asRecord(value);
  const nestedUrl = asRecord(image.image_url);
  const mimeType = stringOrUndefined(image.mime_type ?? image.mimeType)
    || stringOrUndefined(nestedUrl.mime_type ?? nestedUrl.mimeType);
  const url = stringOrUndefined(image.url) || stringOrUndefined(nestedUrl.url);
  if (url) return artifactFromValue(url, index, mimeType);
  const base64 = stringOrUndefined(image.base64);
  if (base64) return artifactFromValue(base64, index, mimeType);
  const data = stringOrUndefined(image.data);
  return data ? artifactFromValue(data, index, mimeType) : undefined;
}

/** Parse CloudBase choices[0].delta.image.{url,base64,data}. */
export function parseCloudBaseImages(data: unknown): ImageResult {
  assertNoTopLevelError(data);
  const root = asRecord(data);
  const choices = Array.isArray(root.choices) ? root.choices : [];
  const images: ImageArtifact[] = [];

  for (const choice of choices) {
    const record = asRecord(choice);
    const delta = asRecord(record.delta);
    const rawImage = delta.image ?? record.image;
    const values = Array.isArray(rawImage) ? rawImage : [rawImage];
    for (const value of values) {
      const artifact = parseImageValue(value, images.length);
      if (artifact) images.push(artifact);
    }
  }

  if (!images.length) {
    throw new ModelError('CloudBase image response missing choices[].delta.image.url/base64/data', {
      category: 'validation',
      retryable: false,
      code: 'empty_image_response',
    });
  }
  const assembledHistory = Array.isArray(root.assembled_history) ? root.assembled_history : undefined;
  const session = stringOrUndefined(root.session);
  return { images, raw: data, ...(assembledHistory ? { assembledHistory } : {}), ...(session ? { session } : {}) };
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
