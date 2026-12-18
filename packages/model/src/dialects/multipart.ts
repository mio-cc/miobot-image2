import { ModelError, type ImageEditRequest, type ModelNode, type RequestPlan } from '../ports.js';
import { trimTrailingSlash } from './shared.js';

/**
 * 改图的 multipart 形态。
 *
 * OpenAI 官方的 /images/edits 只接受 multipart/form-data——JSON 会被直接拒。
 * 而 xAI 正好相反，官方文档明确说不支持 multipart。所以形态必须按模型选。
 *
 * 这里之所以单独成文件而不是塞进 openai 方言：构造 multipart 需要图片的**字节**，
 * 拿字节是异步的（要下载 http URL），而方言是同步纯函数。
 * 因此由 client 先把图片解析成 ResolvedImage 再交给这里拼装。
 */

export interface ResolvedImage {
  bytes: Uint8Array;
  mimeType: string;
  fileName: string;
}

export interface ImageDownloadOptions {
  /** 参考图下载的独立超时；省略时保持调用方原有的无超时行为。 */
  timeoutMs?: number;
  /** 调用方的取消信号。 */
  signal?: AbortSignal;
}

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export function extensionForMime(mimeType: string): string {
  return EXT_BY_MIME[String(mimeType || '').toLowerCase().split(';')[0]] || 'png';
}

/**
 * 把一个图片引用解析成字节。
 * 支持 data URL、base64://、http(s) URL；本地路径不在这里处理（Node 侧由调用方决定是否放行）。
 */
export async function resolveImageBytes(
  reference: string,
  fetchImpl: typeof fetch = fetch,
  options: ImageDownloadOptions = {},
): Promise<ResolvedImage> {
  const value = String(reference || '').trim();
  if (!value) throw new ModelError('改图缺少图片', { category: 'validation', retryable: false });

  // RFC 2397 允许媒体类型后带参数，例如
  // data:image/jpeg;charset=utf-8;base64,...；参数不能被当成 MIME 类型的一部分。
  const dataUrl = value.match(/^data:([^,]*);base64,(.+)$/is);
  if (dataUrl) {
    const mimeType = String(dataUrl[1].split(';', 1)[0] || 'image/png').trim().toLowerCase();
    return { bytes: base64ToBytes(dataUrl[2]), mimeType, fileName: `image.${extensionForMime(mimeType)}` };
  }

  if (/^base64:\/\//i.test(value)) {
    // 没有 MIME 信息，按 png 处理——官方接口只看实际字节，扩展名仅作提示。
    return { bytes: base64ToBytes(value.slice('base64://'.length)), mimeType: 'image/png', fileName: 'image.png' };
  }

  if (/^https?:\/\//i.test(value)) {
    const controller = new AbortController();
    const externalSignal = options.signal;
    if (externalSignal?.aborted) {
      throw new ModelError('下载参考图已取消', { category: 'timeout', retryable: false, code: 'image_download_aborted' });
    }
    let rejectExternal: ((reason?: unknown) => void) | undefined;
    const abortFromExternal = () => {
      controller.abort();
      rejectExternal?.(new ModelError('下载参考图已取消', { category: 'timeout', retryable: false, code: 'image_download_aborted' }));
    };
    const externalCancellation = externalSignal
      ? new Promise<ResolvedImage>((_, reject) => {
        rejectExternal = reject;
        if (externalSignal.aborted) abortFromExternal();
        else externalSignal.addEventListener('abort', abortFromExternal, { once: true });
      })
      : undefined;

    const requestedTimeout = options.timeoutMs === undefined ? undefined : Number(options.timeoutMs);
    const timeoutMs = requestedTimeout === undefined
      ? undefined
      : Math.max(1, Number.isFinite(requestedTimeout) ? Math.trunc(requestedTimeout) : 1);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const download = (async () => {
      const response = await fetchImpl(value, { signal: controller.signal });
      if (controller.signal.aborted || !response.ok) {
        // 失败响应和取消后迟到的响应都不再读 body；主动释放，避免占用下载连接。
        // 清理异常不能覆盖原始错误，也不能拖住已经到期的下载。
        void response.body?.cancel().catch(() => undefined);
        controller.signal.throwIfAborted();
        throw new ModelError(`下载参考图失败：HTTP ${response.status}`, { category: 'upstream', retryable: true });
      }
      const mimeType = String(response.headers.get('content-type') || 'image/png').split(';')[0].trim().toLowerCase() || 'image/png';
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { bytes, mimeType, fileName: `image.${extensionForMime(mimeType)}` };
    })();
    try {
      const racers: Promise<ResolvedImage>[] = [download];
      if (externalCancellation) racers.push(externalCancellation);
      if (timeoutMs !== undefined) {
        racers.push(new Promise<ResolvedImage>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new ModelError(`下载参考图超时（${timeoutMs}ms）`, { category: 'timeout', retryable: true, code: 'image_download_timeout' }));
          }, timeoutMs);
        }));
      }
      const timed = racers.length === 1 ? racers[0] : Promise.race(racers);
      return await timed;
    } catch (error) {
      controller.abort();
      if (timedOut) {
        throw new ModelError(`下载参考图超时（${timeoutMs}ms）`, { category: 'timeout', retryable: true, code: 'image_download_timeout' });
      }
      if (externalSignal?.aborted) {
        throw new ModelError('下载参考图已取消', { category: 'timeout', retryable: false, code: 'image_download_aborted' });
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      externalSignal?.removeEventListener('abort', abortFromExternal);
    }
  }

  throw new ModelError(`无法解析参考图（既不是 data URL、base64:// 也不是 http 链接）：${value.slice(0, 80)}`, {
    category: 'validation',
    retryable: false,
  });
}

function base64ToBytes(base64: string): Uint8Array {
  const clean = String(base64 || '').replace(/\s+/g, '');
  return Uint8Array.from(Buffer.from(clean, 'base64'));
}

/**
 * 拼装 multipart 改图请求。
 * 注意 headers 不能带 Content-Type——boundary 由 FormData 自己生成，
 * 手工设置会让服务端解析不出分隔符。
 */
export function buildMultipartImageEdit(
  node: ModelNode,
  req: ImageEditRequest,
  images: ResolvedImage[],
  mask?: ResolvedImage,
): RequestPlan {
  if (!images.length) throw new ModelError('改图缺少图片', { category: 'validation', retryable: false });

  const form = new FormData();
  form.append('model', req.model);
  form.append('prompt', req.prompt);
  if (req.size) form.append('size', req.size);
  if (req.quality) form.append('quality', req.quality);

  // 官方支持多图参考时字段名是 image[]，单图用 image。
  const field = images.length > 1 ? 'image[]' : 'image';
  for (const image of images) {
    form.append(field, new Blob([image.bytes as unknown as BlobPart], { type: image.mimeType }), image.fileName);
  }
  if (mask) {
    form.append('mask', new Blob([mask.bytes as unknown as BlobPart], { type: mask.mimeType }), mask.fileName);
  }

  const headers: Record<string, string> = {};
  if (node.apiKey) headers.Authorization = `Bearer ${node.apiKey}`;
  for (const [key, value] of Object.entries(node.headers || {})) {
    // 显式跳过 Content-Type：boundary 必须由 FormData 决定。
    if (key.toLowerCase() === 'content-type') continue;
    headers[key] = value;
  }

  return {
    method: 'POST',
    url: `${trimTrailingSlash(node.baseUrl)}/images/edits`,
    headers,
    body: form,
    multipart: true,
  };
}
