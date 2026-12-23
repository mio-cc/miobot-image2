import { createWebApi, type ConfigRepository, type WebApi, type WebApiRequest } from '../../web-api/src/index.js';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { redactValue, type LogQuery } from '../../logger/src/index.js';
import type { PackageDescriptor } from '@miobot-v2/shared';
import { COMMON_FEATURE_LIMIT_FIELDS, FEATURE_DEFINITIONS, featureAliasCollisions, type FeatureSettings } from '../../shared/src/features.js';
import { createInMemoryLogStore, type AdminLogStore } from './logs.js';
import { OPERATION_LABELS, checkCapabilityBindings, resolveModelCapabilities } from './capabilities.js';
import { createAdminModelRoutes } from './model-routes.js';
import { createMetrics, type Metrics } from '../../core/src/metrics.js';
import type { AdminHandler, AdminResponse, AdminServiceDeps } from './types.js';

export const ADMIN_SERVICE_PACKAGE: PackageDescriptor = {
  name: '@miobot-v2/admin-service',
  phase: 'P5-admin-service',
};

export interface AdminServiceOptions {
  initialConfig?: unknown;
  logs?: AdminLogStore;
  deps?: AdminServiceDeps;
  webApi?: WebApi;
  now?: () => Date;
  /** 运行指标收集器；不传则用纯内存实例（重启即清零）。 */
  metrics?: Metrics;
}

/**
 * 管理后台业务：在 web-api(配置仓储/登录/导入导出) 之上补齐 logs/test/models/templates 路由。
 * 传输无关(吃 WebApiRequest 吐 AdminResponse)，外部集成全部依赖注入(未配置则 501)。
 * 取代 local-verify-server.mjs 里 handleCompatApi 那一大坨内联逻辑。
 */
export class AdminService {
  readonly api: WebApi;
  readonly logs: AdminLogStore;
  readonly metrics: Metrics;
  private readonly deps: AdminServiceDeps;

  constructor(options: AdminServiceOptions = {}) {
    this.api = options.webApi || createWebApi({ initialConfig: options.initialConfig, now: options.now, versionFile: process.env.MIOBOT_CONFIG_VERSION_FILE });
    this.logs = options.logs || createInMemoryLogStore();
    this.deps = options.deps || {};
    this.metrics = options.metrics || createMetrics();
  }

  get repository(): ConfigRepository {
    return this.api.repository;
  }

  async handle(req: WebApiRequest): Promise<AdminResponse> {
    const method = String(req.method || 'GET').toUpperCase();
    const path = normalizePath(req.path);

    // 登录公共，交给 web-api。
    if (method === 'POST' && path === '/api/login') return this.api.handle(req);

    // P3-MCP：OAuth 回调公共（浏览器 302 带 Authorization 不现实；安全性由 state 与发起会话配对保证）。
    if (method === 'GET' && path === '/api/mcp/callback') return this.api.handle(req);

    // /api/* 统一鉴权（Bearer token = derivePanelToken(passwordSeed)）。
    if (path.startsWith('/api/') && !this.repository.isAuthorized(authHeader(req.headers))) {
      return { status: 401, body: { success: false, error: 'Unauthorized' } };
    }

    // 命令与意图：前端动态表单的唯一数据源，避免新增功能后后台字段漂移。
    if (method === 'GET' && path === '/api/features') {
      const cfg = this.repository.getConfig();
      const settings = (cfg.bot?.features || {}) as FeatureSettings;
      return {
        status: 200,
        body: {
          success: true,
          definitions: FEATURE_DEFINITIONS,
          commonLimitFields: COMMON_FEATURE_LIMIT_FIELDS,
          settings,
          collisions: featureAliasCollisions(settings),
        },
      };
    }

    // 能力体检：逐项检查「这项能力配的模型能不能干这活」，
    // 让用户在发消息之前就看到问题，而不是等群里收到一句看不懂的 400。
    if (method === 'GET' && path === '/api/capabilities') {
      const bindings = checkCapabilityBindings(this.repository.getConfig());
      return {
        status: 200,
        body: {
          success: true,
          bindings,
          labels: OPERATION_LABELS,
          brokenCount: bindings.filter((b) => b.enabled && !b.ok).length,
        },
      };
    }

    // 用途分工下拉框与能力体检共用当前配置派生的路由组。
    if (method === 'GET' && path === '/api/model-routes') {
      const groups = createAdminModelRoutes(this.repository.getConfig()).listGroups();
      return { status: 200, body: { success: true, groups } };
    }

    if (method === 'POST' && path === '/api/capabilities/resolve') {
      const body = (req.body || {}) as { nodeIndex?: unknown; model?: unknown };
      const model = String(body.model ?? '').trim();
      if (!model) return { status: 400, body: { success: false, error: '缺少 model' } };
      return {
        status: 200,
        body: { success: true, resolved: resolveModelCapabilities(this.repository.getConfig(), Number(body.nodeIndex ?? 0) || 0, model) },
      };
    }

    /** 近 24 小时的分小时指标，总览页用它画趋势。 */
    if (method === 'GET' && path === '/api/metrics') {
      // 数据是 bot 进程写的，这里必须重读文件——否则面板永远显示 web 进程
      // 启动那一刻的快照（在没有生产者的年代，那就是一片 0）。
      this.metrics.reload();
      return { status: 200, body: { success: true, ...this.metrics.snapshot() } };
    }

    if (method === 'GET' && path === '/api/logs') return { status: 200, body: this.readLogs('system', req.path) };
    if (method === 'POST' && path === '/api/logs/clear') { this.logs.system.clear(); return { status: 200, body: this.readLogs('system', req.path) }; }
    if (method === 'GET' && path === '/api/canvas/logs') return { status: 200, body: this.readLogs('canvas', req.path) };
    if (method === 'POST' && path === '/api/canvas/logs/clear') { this.logs.canvas.clear(); return { status: 200, body: this.readLogs('canvas', req.path) }; }

    if (method === 'POST' && path === '/api/templates/title') {
      return { status: 200, body: { success: true, title: templateTitle(req.body) } };
    }
    if (method === 'POST' && path === '/api/templates/convert') return this.viaDep(this.deps.templatesConvert, req.body, 'templates/convert');
    if (method === 'POST' && path === '/api/fetch-models') return this.viaDep(this.deps.fetchModels, req.body, 'fetch-models');
    if (method === 'POST' && path === '/api/huggingface/models') return this.viaDep(this.deps.fetchHuggingFaceModels, req.body, 'huggingface/models');
    if (method === 'POST' && path === '/api/test-napcat') return this.viaDep(this.deps.testNapcat, req.body, 'test-napcat');
    if (method === 'POST' && path === '/api/test-image') return this.viaDep(this.deps.testImage, req.body, 'test-image');
    if (method === 'POST' && path === '/api/search/test') return this.viaDep(this.deps.testSearch, req.body, 'search/test');

    // 画布卡片视图：admin 面板展示/删除画布画廊+反推记录，数据归属 canvas 域(经 canvasCards 注入)。
    if (method === 'GET' && path === '/api/canvas/cards') {
      if (!this.deps.canvasCards) return notConfigured('canvas/cards');
      const items = this.deps.canvasCards.list();
      return { status: 200, body: { success: true, items, total: items.length } };
    }
    // 路径段来自 HTTP，非法百分号编码应明确返回 400，而不是让它冒泡成 500。
    let cardDelete: ReturnType<typeof matchCanvasCardDelete>;
    try {
      cardDelete = matchCanvasCardDelete(method, path);
    } catch {
      return { status: 400, body: { success: false, error: 'Card id is invalid' } };
    }
    if (cardDelete) {
      if (!this.deps.canvasCards) return notConfigured('canvas/cards');
      const deleted = this.deps.canvasCards.delete(cardDelete.kind, cardDelete.id);
      if (!deleted) return { status: 404, body: { success: false, error: 'Card not found' } };
      const items = this.deps.canvasCards.list();
      return { status: 200, body: { success: true, deleted: { kind: cardDelete.kind, id: cardDelete.id }, items, total: items.length } };
    }

    if (path.startsWith('/api/codex/')) {
      // 2026-11-06 清理：Codex 桥（Python openai-codex，仅存在于旧验证脚本）生产零消费，整链已删；
      // 端点保留为显式 404（不再吞进 501 兜底），防止旧面板缓存刷出误导性错误。
      return { status: 404, body: { success: false, error: 'codex 已下线' } };
    }

    // 其余 config/import/export/auth 交给 web-api。
    return this.api.handle(req);
  }

  private async viaDep(handler: AdminHandler | undefined, body: unknown, name: string): Promise<AdminResponse> {
    if (typeof handler !== 'function') return notConfigured(name);
    try {
      return await handler(body);
    } catch (error) {
      // 上游异常可能包含 URL、Authorization 或本地路径；面板只需要稳定的错误码。
      return { status: 502, body: { success: false, error: name + '_failed' } };
    }
  }

  private readLogs(channel: 'system' | 'canvas', rawPath: string): { success: true; items: unknown[]; total: number; grandTotal: number; offset: number; limit: number } {
    const query = parseLogQuery(rawPath);
    // R18：system 频道合并 bot 进程的 bot-logs.jsonl（跨进程文件交换）——
    // 面板此前只看到 admin 自己的 MemoryLogSink，bot 的运行日志完全不可见。
    if (channel === 'system') {
      // R21-f 去重：bot 启动器把同一条日志同时写进 logs/system.ndjson（admin 侧
      // FileLogStore 读它）和 bot-logs.jsonl（readBotLogFile 读它），合并时会得到
      // 两份完全相同的记录（timestamp+level+scope+message 全等）。按该四元组去重，
      // 只保留一份；不同毫秒的同文本日志（如秒级重连循环）不受影响。
      const seen = new Set<string>();
      const dedupe = (item: unknown): boolean => {
        const it = item as Record<string, unknown>;
        const key = `${it.timestamp}|${it.level}|${it.scope}|${typeof it.message === 'string' ? it.message : JSON.stringify(it.message)}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      };
      // 先按「无筛选」合并去重（grandTotal 基准），再在合并结果上套筛选，
      // 保证 total/grandTotal 与 items 来自同一个视图。
      const grandAll = [...this.logs.system.query({}), ...readBotLogFile({})]
        .filter(dedupe)
        .sort((a, b) => String((a as any).timestamp || '').localeCompare(String((b as any).timestamp || '')));
      const filtered = filterByLogQuery(grandAll, query);
      return paginateLogs(filtered, query, grandAll.length);
    }
    // canvas 通道：先按筛选条件取全量（不带 limit），total 才是"命中数"而不是"当前页大小"。
    const all = this.logs[channel].query({ level: query.level, scope: query.scope, contains: query.contains });
    const grand = this.logs[channel].query({}).length;
    return paginateLogs(all, query, grand);
  }
}

/**
 * R18：读 bot 进程写的 bot-logs.jsonl（JsonFileLogSink 追加、5MB 轮转）。
 * bot 与面板是两个进程——日志只能靠文件交换，这是面板看到 bot 日志的唯一通道。
 */
function readBotLogFile(query: LogQuery): unknown[] {
  const logPath = resolveBotLogPath();
  if (!logPath) return [];
  try {
    const raw = readFileSync(logPath, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    const records: unknown[] = [];
    const maxLines = Math.min(2000, (query.limit || 300) * 3);
    for (const line of lines.slice(-maxLines)) {
      try { records.push(redactValue(JSON.parse(line))); } catch { /* skip malformed */ }
    }
    let items = records;
    if (query.level) items = items.filter((item) => (item as any).level === query.level);
    if (query.scope) items = items.filter((item) => String((item as any).scope || '').startsWith(query.scope!));
    if (query.contains) {
      const needle = query.contains.toLowerCase();
      items = items.filter((item) => JSON.stringify(item).toLowerCase().includes(needle));
    }
    return query.limit !== undefined ? items.slice(-query.limit) : items;
  } catch { return []; }
}

/** 日志分页默认页大小（面板观测页沿用原 300 条默认）。 */
const LOG_DEFAULT_PAGE = 300;

/** 在已合并的记录上套筛选条件（level/scope/contains），与 filterLogRecords 语义一致。 */
function filterByLogQuery(items: unknown[], query: LogQuery): unknown[] {
  let out = items;
  if (query.level) out = out.filter((item) => (item as any).level === query.level);
  if (query.scope) out = out.filter((item) => String((item as any).scope || '').startsWith(query.scope!));
  if (query.contains) {
    const needle = query.contains.toLowerCase();
    out = out.filter((item) => JSON.stringify(item).toLowerCase().includes(needle));
  }
  return out;
}

/** 末尾分页：offset=0 取最新 limit 条（未传 limit 时用默认页），响应带真实命中数与全量数。 */
function paginateLogs(filtered: unknown[], query: LogQuery, grandTotal: number) {
  const limit = query.limit !== undefined ? Math.max(0, Math.trunc(query.limit)) : LOG_DEFAULT_PAGE;
  const offset = Math.max(0, Math.trunc(query.offset || 0));
  const end = Math.max(0, filtered.length - offset);
  const start = Math.max(0, end - limit);
  return { success: true as const, items: filtered.slice(start, end).map((item) => redactValue(item)), total: filtered.length, grandTotal, offset, limit };
}

export function createAdminService(options: AdminServiceOptions = {}): AdminService {
  return new AdminService(options);
}

function normalizePath(path: string): string {
  const raw = String(path || '/').split('?')[0] || '/';
  return raw.endsWith('/') && raw.length > 1 ? raw.slice(0, -1) : raw;
}

function authHeader(headers?: Record<string, string | undefined>): string | undefined {
  if (!headers) return undefined;
  return headers.authorization || headers.Authorization || (headers as Record<string, string | undefined>).AUTHORIZATION;
}

function templateTitle(body: unknown): string {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const prompt = String(b.templatePrompt || b.prompt || '').trim();
  return prompt.replace(/\{\{prompt\}\}/g, '').trim().slice(0, 16) || '模板';
}

function parseLogQuery(rawPath: string): LogQuery {
  const query = String(rawPath || '').split('?')[1] || '';
  const params = new URLSearchParams(query);
  const out: LogQuery = {};
  const level = params.get('level');
  if (level === 'debug' || level === 'info' || level === 'warn' || level === 'error') out.level = level;
  const scope = params.get('scope');
  if (scope) out.scope = scope.slice(0, 120);
  const contains = params.get('contains') || params.get('q');
  if (contains) out.contains = contains.slice(0, 500);
  const limit = params.get('limit');
  if (limit && Number.isFinite(Number(limit))) out.limit = Math.min(10000, Math.max(0, Math.trunc(Number(limit))));
  const offset = params.get('offset');
  if (offset && Number.isFinite(Number(offset))) out.offset = Math.min(1_000_000, Math.max(0, Math.trunc(Number(offset))));
  return out;
}

function notConfigured(name: string): AdminResponse {
  return { status: 501, body: { success: false, error: `${name} 未配置（apps/admin 未注入该集成）` } };
}

/** 匹配 DELETE /api/canvas/cards/:kind/:id（kind=gallery|interrogation）；不匹配返回 undefined。 */
function matchCanvasCardDelete(method: string, path: string): { kind: 'gallery' | 'interrogation'; id: string } | undefined {
  if (method !== 'DELETE') return undefined;
  const m = path.match(/^\/api\/canvas\/cards\/(gallery|interrogation)\/(.+)$/);
  if (!m) return undefined;
  return { kind: m[1] as 'gallery' | 'interrogation', id: decodeURIComponent(m[2]) };
}

/** bot 日志只能从运行数据目录读取，且只接受一个 basename；禁止 env 配置把面板变成任意文件读取器。 */
function resolveBotLogPath(): string | undefined {
  const dataDir = path.resolve(process.env.MIOBOT_DATA_DIR || process.env.MIOBOT_RUNTIME_DIR || path.resolve('.runtime'));
  const configured = String(process.env.MIOBOT_LOG_FILE || '').trim();
  const candidate = configured ? path.resolve(configured) : path.join(dataDir, 'bot-logs.jsonl');
  const relative = path.relative(dataDir, candidate);
  const isBasename = !relative || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) && path.basename(candidate) === relative);
  if (!isBasename) return undefined;
  try {
    const realDir = realpathSync(dataDir);
    const realFile = realpathSync(candidate);
    const realRelative = path.relative(realDir, realFile);
    if (realRelative.startsWith('..' + path.sep) || path.isAbsolute(realRelative)) return undefined;
  } catch {
    // 尚不存在的日志允许返回空；已存在的软链在 realpath 分支被拒绝。
  }
  return candidate;
}
