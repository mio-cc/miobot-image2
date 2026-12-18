import { createCanvasService, CanvasStore, InMemoryAssetStore, type AssetStore, type StoredAsset, type CanvasGenerator, type CanvasService, type GenerationArtifact } from '../../../packages/canvas-service/src/index.js';
import { createModelClient, createReloadableRegistry, detectDialect, type CapabilityOverride, type CapabilityRegistry, type ImageArtifact, type ImageResult, type ModelClient, type ModelNode, type ModelOperation, type ProviderDialect } from '../../../packages/model/src/index.js';
import type { AppConfig } from '../../../packages/config/src/index.js';
import type { PackageDescriptor } from '@miobot-v2/shared';
import fs from 'node:fs';
import path from 'node:path';

export const CANVAS_APP: PackageDescriptor = { name: '@miobot-v2/app-canvas', phase: 'P6-canvas-service' };

/** 文件后端资产仓储。
 *  v2 格式：{id}.json（{contentType,base64,createdAt}）。
 *  兼容 monolith 格式：{id}.{png,jpg,jpeg,webp,gif} 二进制文件（自动转 base64 返回）。 */
export class FileAssetStore implements AssetStore {
  private readonly dir: string;
  constructor(dir: string) { this.dir = path.resolve(dir); }
  private file(id: string): string { return path.join(this.dir, `${encodeURIComponent(id)}.json`); }
  put(id: string, asset: StoredAsset): void {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file(id), JSON.stringify(asset), 'utf8');
  }
  get(id: string): StoredAsset | undefined {
    // 1. v2 格式：{id}.json
    try { return JSON.parse(fs.readFileSync(this.file(id), 'utf8')) as StoredAsset; } catch { /* fallthrough */ }
    // 2. monolith 兼容：{id}.{png,jpg,jpeg,webp,gif}
    const safeId = encodeURIComponent(id);
    for (const ext of ['png', 'jpg', 'jpeg', 'webp', 'gif']) {
      const binPath = path.join(this.dir, `${safeId}.${ext}`);
      try {
        const buf = fs.readFileSync(binPath);
        const contentType = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
          : ext === 'webp' ? 'image/webp'
          : ext === 'gif' ? 'image/gif'
          : 'image/png';
        return { contentType, base64: buf.toString('base64'), createdAt: new Date().toISOString() };
      } catch { /* try next ext */ }
    }
    return undefined;
  }
  delete(id: string): boolean {
    let removed = false;
    try { fs.rmSync(this.file(id), { force: true }); removed = true; } catch { /* ignore */ }
    const safeId = encodeURIComponent(id);
    for (const ext of ['png', 'jpg', 'jpeg', 'webp', 'gif']) {
      try { fs.rmSync(path.join(this.dir, `${safeId}.${ext}`), { force: true }); removed = true; } catch { /* ignore */ }
    }
    return removed;
  }
}

function artifactToGenerationArtifact(artifact: ImageArtifact): GenerationArtifact {
  if (artifact.kind === 'url') return { kind: 'url', data: artifact.data, mimeType: artifact.mimeType };
  return { kind: 'base64', data: artifact.data, mimeType: artifact.mimeType || 'image/png' };
}
function artifactsToGeneration(result: ImageResult): GenerationArtifact[] {
  return (result.images || []).map(artifactToGenerationArtifact);
}

/**
 * 用统一 ModelClient 实现画布生成能力——与 bot 共用方言/能力/参数规整(同一兼容性逻辑)。
 *
 * getConfig 用来现读超时：canvas.imageTimeoutMs / interrogateTimeoutMs 在配置里
 * 归一化得好好的、面板上也能改，但以前从没传下来，全部落到客户端默认的 60s，
 * 而 gpt-image 系单次出图 60-180s 很常见。
 */
export function createModelCanvasGenerator(client: ModelClient, getConfig?: () => AppConfig): CanvasGenerator {
  const canvas = () => getConfig?.().canvas;
  return {
    async generate(input) {
      const res = await client.generateImages(input.nodeIndex, { model: input.model, prompt: input.prompt, size: input.size, count: input.count, quality: input.quality, ...(canvas()?.imageTimeoutMs ? { timeoutMs: canvas()!.imageTimeoutMs } : {}) });
      return { images: artifactsToGeneration(res) };
    },
    async edit(input) {
      const res = await client.editImage(input.nodeIndex, { model: input.model, prompt: input.prompt, images: input.images, size: input.size, quality: input.quality, ...(canvas()?.imageTimeoutMs ? { timeoutMs: canvas()!.imageTimeoutMs } : {}), ...(canvas()?.imageEditRequestMode ? { requestMode: canvas()!.imageEditRequestMode } : {}) });
      return { images: artifactsToGeneration(res) };
    },
    async interrogate(input) {
      const res = await client.interrogate(input.nodeIndex, { model: input.model, imageUrls: [input.image], prompt: input.prompt, ...(canvas()?.interrogateTimeoutMs ? { timeoutMs: canvas()!.interrogateTimeoutMs } : {}) });
      return { text: res.text };
    },
    async interrogateTemplate(input) {
      // 第二步：复用视觉通道(interrogate 走 buildVision)把描述套成含 {{prompt}} 占位符的可复用模板(对齐 monolith createVision)。
      const res = await client.interrogate(input.nodeIndex, { model: input.model, imageUrls: [input.image], prompt: input.prompt, ...(canvas()?.interrogateTemplateTimeoutMs ? { timeoutMs: canvas()!.interrogateTemplateTimeoutMs } : {}) });
      return { text: res.text };
    },
  };
}

export interface CanvasAppOptions {
  getConfig: () => AppConfig;
  client?: ModelClient;
  registry?: CapabilityRegistry;
  /** 画布状态文件(JSON)；不给则内存。 */
  stateFilePath?: string;
  /** 资产目录;给定则二进制产物落盘可下载,否则内存。 */
  assetDir?: string;
  maxHistory?: number;
  /** 鉴权回调(/bot/gallery 需要)；默认不鉴权。可延迟注入(闭包在请求时解析 admin 仓储)。 */
  isAuthorized?: (headers?: Record<string, string | undefined>) => boolean;
}

export interface CanvasApp {
  service: CanvasService;
  client: ModelClient;
}

/**
 * 装配画布应用：ModelClient(节点表来自配置) → CanvasGenerator → canvas-service(状态+路由+资产)。
 * 取代 web-canvas/apps/api 独立的一套 provider 选择。
 */
export function createCanvasApp(options: CanvasAppOptions): CanvasApp {
  // 全部现读。此前这里是装配时刻的快照，导致「填完节点保存 → 面板说热重载成功 →
  // 画布依然用空 baseUrl/空 key 发请求」这个全新部署必踩的坑。
  const injected = options.registry;
  const getRegistry = injected
    ? () => injected
    : createReloadableRegistry(() => toCapabilityOverrides(options.getConfig()));

  const client = options.client || createModelClient({
    nodes: () => toModelNodes(options.getConfig()),
    registry: getRegistry,
    // 画布和 bot 各自持有 ModelClient，因此闸门也是各自一套：
    // 两边同时打满时上游看到的是 2×limit。这是刻意的——把它们合成一个全局闸门
    // 会让画布的一次批量生成把群里的对话堵死。
    getNodeConcurrency: (i) => options.getConfig().llm.apiKeys?.[i]?.concurrency,
  });
  const generator = createModelCanvasGenerator(client, options.getConfig);
  const store = new CanvasStore({
    filePath: options.stateFilePath,
    // 现读：同一个文件里 createModelCanvasGenerator 的其余画布配置都是每次现取的，唯独这个漏了。
    maxHistory: () => options.maxHistory ?? options.getConfig().canvas?.maxHistory,
  });
  const assets: AssetStore = options.assetDir ? new FileAssetStore(options.assetDir) : new InMemoryAssetStore();
  const service = createCanvasService({ getConfig: options.getConfig, generator, store, assets, isAuthorized: options.isAuthorized });
  return { service, client };
}

/** 画布节点表：与 bot 一致从 llm.apiKeys 取(方言默认 openai，可被 provider/dialect 覆盖)。 */
function toModelNodes(cfg: AppConfig): ModelNode[] {
  type MappedModelNode = ModelNode & { provider?: string; __dialectExplicit?: boolean; __declaredDialect?: string };
  return (cfg.llm?.apiKeys || []).map((node) => {
    const raw = node as unknown as Record<string, unknown>;
    const detected = detectDialect({
      dialect: typeof raw.dialect === 'string' ? raw.dialect : undefined,
      provider: typeof raw.provider === 'string' ? raw.provider : undefined,
      url: typeof raw.inferenceBaseUrl === 'string' ? raw.inferenceBaseUrl : undefined,
      baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : undefined,
    });
    const explicit = detected.source === 'dialect';
    const dialect = detected.dialect as ProviderDialect;
    const mapped: MappedModelNode = {
      name: node.name,
      dialect,
      baseUrl: node.baseUrl,
      apiKey: node.key,
      headers: node.headers,
      models: node.models,
      enabled: node.enabled,
      concurrency: node.concurrency,
      provider: typeof raw.provider === 'string' ? raw.provider : undefined,
      inferenceBaseUrl: typeof raw.inferenceBaseUrl === 'string' ? raw.inferenceBaseUrl : undefined,
      modelInvocationUrls: raw.modelsInvocationUrls && typeof raw.modelsInvocationUrls === 'object'
        ? raw.modelsInvocationUrls as Record<string, string>
        : undefined,
      custom: raw.custom && typeof raw.custom === 'object' ? raw.custom as ModelNode['custom'] : undefined,
      __dialectExplicit: explicit,
      __declaredDialect: explicit ? detected.dialect : undefined,
    };
    if (raw.requestMode !== undefined) mapped.requestMode = raw.requestMode as ModelNode['requestMode'];
    return mapped;
  });
}

/** AppConfig.llm.capabilityOverrides → model 层 CapabilityOverride[]。 */
function toCapabilityOverrides(cfg: AppConfig): CapabilityOverride[] {
  const overrides = cfg.llm?.capabilityOverrides || [];
  if (!Array.isArray(overrides) || !overrides.length) return [];
  const ALLOWED: ModelOperation[] = ['chat', 'vision', 'interrogate', 'image.generate', 'image.edit'];
  return overrides
    .filter((o) => o && String(o.model || '').trim())
    .map((o) => {
      const ops = (o.operations || []).map((op) => String(op || '').trim() as ModelOperation).filter((op) => (ALLOWED as string[]).includes(op));
      return ops.length ? { model: String(o.model).trim(), operations: ops } : { model: String(o.model).trim() };
    });
}

export function describeCanvasApp() {
  return { app: '@miobot-v2/app-canvas', phase: 'P6-canvas-service' as const, packages: ['@miobot-v2/canvas-service', '@miobot-v2/model', '@miobot-v2/storage'] };
}
