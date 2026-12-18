#!/usr/bin/env node
/**
 * Miobot v2 web/admin/canvas launcher —— 取代 local-verify-server.mjs 的 3231 行单体。
 * 装配 apps/admin(admin-service + web-api + 配置热重载) + apps/canvas(canvas-service + ModelClient)，
 * 跨域注入 canvasCards(admin 卡片页读画布画廊/反推) + isAuthorized(/bot/gallery 鉴权)，
 * 挂载静态前端(/admin/、/canvas/)，路由分发 /api/* → admin-service、/canvas-api/* → canvas-service。
 *
 * 环境变量(与单体兼容)：
 *   MIOBOT_PORT / MIOBOT_HOST          监听地址(默认 localhost:3018)
 *   MIOBOT_CONFIG_PATH                 配置文件(默认 .runtime/config.json)
 *   MIOBOT_CANVAS_STATE_PATH           画布状态(默认 .runtime/canvas-state.json)
 *   MIOBOT_CANVAS_ASSET_DIR            画布资产目录(默认 .runtime/canvas-assets)
 *   MIOBOT_CANVAS_STATIC_DIR           画布前端静态目录(可选覆盖)
 *   MIOBOT_SYSTEM_LOG_PATH             系统日志(默认 .runtime/logs/system.ndjson)
 *   MIOBOT_CANVAS_LOG_PATH             画布日志(默认 .runtime/logs/canvas.ndjson)
 *   MIOBOT_RUNTIME_DIR                 运行时根(覆盖以上默认)
 */
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createAdminApp, applyAdminResponse } from '../dist/apps/admin/src/main.js';
import { createCanvasApp } from '../dist/apps/canvas/src/main.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const adminRoot = path.join(projectRoot, 'apps', 'panel', 'static', 'admin');
const canvasRoot = resolveCanvasRoot(projectRoot, process.env.MIOBOT_CANVAS_STATIC_DIR);
const runtimeDir = process.env.MIOBOT_RUNTIME_DIR ? path.resolve(process.env.MIOBOT_RUNTIME_DIR) : path.join(projectRoot, '.runtime');
const configPath = process.env.MIOBOT_CONFIG_PATH ? path.resolve(process.env.MIOBOT_CONFIG_PATH) : path.join(runtimeDir, 'config.json');
const canvasStatePath = process.env.MIOBOT_CANVAS_STATE_PATH ? path.resolve(process.env.MIOBOT_CANVAS_STATE_PATH) : path.join(runtimeDir, 'canvas-state.json');
const canvasAssetDir = process.env.MIOBOT_CANVAS_ASSET_DIR ? path.resolve(process.env.MIOBOT_CANVAS_ASSET_DIR) : path.join(runtimeDir, 'canvas-assets');
const logDir = process.env.MIOBOT_LOG_DIR ? path.resolve(process.env.MIOBOT_LOG_DIR) : path.join(runtimeDir, 'logs');
const systemLogPath = process.env.MIOBOT_SYSTEM_LOG_PATH ? path.resolve(process.env.MIOBOT_SYSTEM_LOG_PATH) : path.join(logDir, 'system.ndjson');
const canvasLogPath = process.env.MIOBOT_CANVAS_LOG_PATH ? path.resolve(process.env.MIOBOT_CANVAS_LOG_PATH) : path.join(logDir, 'canvas.ndjson');
// 指标文件：bot 进程写、这里读，两边必须指到同一个。
const metricsFilePath = process.env.MIOBOT_METRICS_PATH ? path.resolve(process.env.MIOBOT_METRICS_PATH) : path.join(runtimeDir, 'metrics.json');
const port = Number(process.env.MIOBOT_PORT || process.env.MIOBOT_VERIFY_PORT || process.env.PORT || 3018);
const host = String(process.env.MIOBOT_HOST || process.env.HOST || 'localhost').trim();
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('MIOBOT_PORT must be an integer between 1 and 65535');
if (!host || host.length > 253 || /[\r\n\0]/.test(host)) throw new Error('MIOBOT_HOST is invalid');

/**
 * 保持部署脚本使用的集成目录优先；本地隔离构建则直接从 web workspace 的 dist 服务。
 * 显式配置目录优先级最高，但仅当其中有可用 index.html 时才采用，避免无效配置
 * 把可用的集成产物或 workspace 构建产物遮住。
 */
function resolveCanvasRoot(root, configuredRoot) {
  const integratedRoot = path.join(root, 'apps', 'panel', 'static', 'canvas');
  const workspaceDistRoot = path.join(root, 'web-canvas', 'apps', 'web', 'dist');
  const candidates = [
    configuredRoot ? path.resolve(configuredRoot) : undefined,
    integratedRoot,
    workspaceDistRoot,
  ].filter(Boolean);
  const available = candidates.find((candidate) => {
    try {
      return fssync.statSync(candidate).isDirectory()
        && fssync.statSync(path.join(candidate, 'index.html')).isFile();
    } catch {
      return false;
    }
  });
  return available || (configuredRoot ? path.resolve(configuredRoot) : integratedRoot);
}

// —— 两阶段装配(打破 admin↔canvas 循环依赖) ——
// admin 的 canvasCards 闭包在【请求时】才读 canvas store(此时 canvas 已装配)，
// canvas 的 isAuthorized 闭包在【请求时】才读 admin 仓储(此时 admin 已装配)。
// 两者都靠延迟闭包而非事后改 private readonly 字段(adminService.deps / canvasService.isAuthorized 均为 readonly)。

let canvasStoreRef = null; // canvas 装配后赋值，供 admin canvasCards 闭包延迟解析。

// ① 装配 admin(配置仓储 + admin-service + 真实外部适配器 + 日志 + 热重载回存)。
//    canvasCards 闭包合并画廊+反推为卡片视图，对齐单体 managedCards。
const adminApp = createAdminApp({
  configFilePath: configPath,
  systemLogFile: systemLogPath,
  canvasLogFile: canvasLogPath,
  metricsFilePath,
  canvasCards: {
    list() {
      const store = canvasStoreRef;
      if (!store) return [];
      const gallery = store.gallery();
      const interrogations = store.interrogations();
      return [
        ...gallery.map((item) => ({
          kind: 'gallery',
          id: item.id,
          title: item.prompt,
          subtitle: `${item.size?.width || 0}x${item.size?.height || 0} · ${String(item.outputFormat || '').toUpperCase()}`,
          createdAt: item.createdAt,
          favorite: Boolean(item.favorite),
          status: item.status || 'succeeded',
          asset: publicCanvasAsset(item.asset),
        })),
        ...interrogations.map((item) => ({
          kind: 'interrogation',
          id: item.id,
          title: item.templatePrompt || item.prompt,
          subtitle: item.fileName ? `模板库 · ${item.fileName}` : '模板库',
          createdAt: item.createdAt,
          favorite: Boolean(item.favorite),
          status: 'succeeded',
          asset: publicCanvasAsset(item.asset),
        })),
      ].sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')));
    },
    delete(kind, id) {
      const store = canvasStoreRef;
      if (!store) return false;
      return kind === 'gallery' ? store.deleteGalleryItem(id) : store.deleteInterrogationItem(id);
    },
  },
});
const adminService = adminApp.service;

// ② 装配 canvas(ModelClient → canvas-service + 文件资产 + 状态落盘)。
//    getConfig/isAuthorized 前向引用读 admin 仓储(热重载后生效)，与 admin 共享同一份配置。
const canvasApp = createCanvasApp({
  getConfig: () => adminService.repository.getConfig(),
  stateFilePath: canvasStatePath,
  assetDir: canvasAssetDir,
  // 画布可以来自两种凭据：bot 回写画廊时带 Authorization 头；
  // 浏览器访问画布前台时只有登录后台时种下的 Cookie。
  isAuthorized: (headers) => {
    const bearer = authHeader(headers);
    if (bearer && adminService.repository.isAuthorized(bearer)) return true;
    const fromCookie = cookieToken(headers);
    return Boolean(fromCookie) && adminService.repository.isAuthorized(`Bearer ${fromCookie}`);
  },
});
const canvasService = canvasApp.service;

// ③ 把 canvas store 绑定到 admin 的 canvasCards 闭包(此后 /api/canvas/cards 可读)。
canvasStoreRef = canvasService.getStore();

// —— HTTP 层(对齐单体 send/sendJson/serveFile/mime，但路由走 service.handle) ——

const server = http.createServer(async (req, res) => {
  for (const [name, value] of Object.entries({ ...securityHeaders(), ...corsHeadersFor(req) })) res.setHeader(name, value);
  if (req.method === 'OPTIONS') {
    // 预检只对白名单来源放行；不在白名单时不回 CORS 头，浏览器自己会拦下后续请求。
    res.writeHead(204, { ...securityHeaders(), ...corsHeadersFor(req) });
    return res.end();
  }
  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch {
    return sendJson(res, 400, { error: 'Bad Request' });
  }
  const pathname = url.pathname;
  try {
    if (pathname === '/favicon.ico') return await serveFile(res, canvasRoot, '/canvas/favicon.ico', '/canvas/', false);
    if (pathname === '/') return send(res, 302, '', { location: '/canvas/' });
    if (pathname === '/admin') return send(res, 302, '', { location: '/admin/' });
    if (pathname.startsWith('/admin/')) return await serveFile(res, adminRoot, pathname, '/admin/', false);
    if (pathname === '/canvas') return send(res, 302, '', { location: '/canvas/' });
    if (pathname.startsWith('/canvas/')) return await serveFile(res, canvasRoot, pathname, '/canvas/', true);
    if (pathname.startsWith('/api/')) return await handleAdmin(req, res, url);
    if (pathname.startsWith('/canvas-api/')) return await handleCanvas(req, res, url);
    return sendJson(res, 404, { error: 'Not Found' });
  } catch {
    console.error('[web-v2] request failed');
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) return res.destroy();
    return sendJson(res, 500, { error: 'Internal Server Error' });
  }
});

async function handleAdmin(req, res, url) {
  const parsed = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method || '') ? await readBody(req) : { value: undefined };
  if (bodyErrorResponse(res, parsed)) return;
  if (req.method === 'POST' && url.pathname === '/api/logout') {
    res.setHeader(
      'Set-Cookie',
      PANEL_SESSION_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    );
    return sendJson(res, 200, { success: true });
  }
  const body = parsed.value;
  const result = await adminService.handle({
    method: req.method || 'GET',
    path: url.pathname + url.search,
    headers: req.headers,
    body,
  });

  // 登录成功时顺带把会话令牌写进 Cookie。
  // 画布前台是个纯静态页，没有登录入口、也从不发 Authorization 头，
  // 所以「仅管理员」这个访问模式原本等于把画布彻底废掉——页面照常打开、
  // 参数照常能调，一点生成就永远失败，用户还看不出为什么。
  // 有了这个 Cookie，先在 /admin/ 登录过的人回到 /canvas/ 就能正常用。
  // HttpOnly：JS 读不到，降低 XSS 顺手偷走令牌的风险。
  // SameSite=Lax：跨站请求不会带上它，画布是同源访问，不受影响。
  if (url.pathname === '/api/login' && result.status === 200 && result.body?.auth?.token) {
    const parts = [
      `${PANEL_SESSION_COOKIE}=${encodeURIComponent(result.body.auth.token)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${30 * 24 * 3600}`,
    ];
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  applyAdminResponse(res, result);
}

const PANEL_SESSION_COOKIE = 'miobot_panel';

/** 从 Cookie 头里取面板令牌。画布没有地方放 Authorization 头，只能走 Cookie。 */
function cookieToken(headers) {
  const raw = headers?.cookie;
  if (!raw) return undefined;
  for (const piece of String(raw).split(';')) {
    const at = piece.indexOf('=');
    if (at < 0) continue;
    if (piece.slice(0, at).trim() !== PANEL_SESSION_COOKIE) continue;
    try { return decodeURIComponent(piece.slice(at + 1).trim()); } catch { return piece.slice(at + 1).trim(); }
  }
  return undefined;
}

async function handleCanvas(req, res, url) {
  const parsed = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method || '') ? await readBody(req) : { value: undefined };
  if (bodyErrorResponse(res, parsed)) return;
  const body = parsed.value;
  const result = await canvasService.handle({
    method: req.method || 'GET',
    path: url.pathname + url.search,
    // x-client-ip 由这里覆写成 socket 的真实来源地址。
    // 不能用客户端送来的 x-forwarded-for——那个头谁都能写，
    // 拿它做「仅本机可用」的判定等于没做。
    headers: { ...req.headers, 'x-client-ip': req.socket?.remoteAddress || '' },
    body,
  });
  if (result.binary) {
    send(res, result.status, Buffer.from(result.binary.base64, 'base64'), {
      'content-type': result.binary.contentType,
      'cache-control': 'public, max-age=31536000, immutable',
    });
    return;
  }
  sendJson(res, result.status, result.body);
}

/**
 * 允许跨源访问的来源白名单。默认空 = 只允许同源。
 *
 * 原来是对所有响应无条件回 access-control-allow-origin: *，等于把
 * 「画布仅本机/内网可用」这个访问模式变成一句空话——攻击者只要诱导内网里的人
 * 打开一个网页，那个页面就能用受害者的身份读走整个画廊、甚至删记录，
 * 因为请求是从受害者的浏览器（内网地址）发出去的。
 * 前台走的是相对路径 /canvas-api，同源，本来就不需要 CORS。
 */
const corsOrigins = String(process.env.MIOBOT_CORS_ORIGINS || '')
  .split(',').map((x) => x.trim()).filter(Boolean);

function corsHeadersFor(req) {
  const origin = req?.headers?.origin;
  if (!origin || !corsOrigins.includes(origin)) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-headers': 'authorization,content-type',
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'access-control-allow-credentials': 'true',
    vary: 'Origin',
  };
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...securityHeaders(), ...headers });
  res.end(body);
}
function sendJson(res, status, body) { send(res, status, JSON.stringify(body, null, 2), { 'content-type': 'application/json; charset=utf-8' }); }
function securityHeaders() {
  return {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'SAMEORIGIN',
  };
}

function mime(file) {
  const ext = path.extname(file).toLowerCase();
  return ext === '.html' ? 'text/html; charset=utf-8' : ext === '.js' ? 'text/javascript; charset=utf-8' : ext === '.css' ? 'text/css; charset=utf-8' : ext === '.svg' ? 'image/svg+xml' : ext === '.ico' ? 'image/x-icon' : ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ext === '.json' ? 'application/json; charset=utf-8' : 'application/octet-stream';
}

async function serveFile(res, root, requestPath, prefix, rewriteHtml = false) {
  let rel;
  try {
    rel = decodeURIComponent(requestPath.slice(prefix.length)).replace(/^\/+/, '');
  } catch {
    return sendJson(res, 400, { error: 'Bad Request' });
  }
  if (!rel || rel.endsWith('/')) rel = path.join(rel, 'index.html');
  const resolvedRoot = path.resolve(root);
  const file = path.resolve(resolvedRoot, rel);
  const relative = path.relative(resolvedRoot, file);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    return sendJson(res, 403, { error: 'Forbidden' });
  }
  if (rel.includes(String.fromCharCode(0))) return sendJson(res, 400, { error: 'Bad Request' });
  // 静态缓存策略：带内容指纹的产物 immutable；入口/无指纹文件 no-cache（发布不锁死）。
  const base = path.basename(file);
  const cacheControl = base !== 'index.html' && /[-_][A-Za-z0-9_-]{8,}\.[a-z0-9]+$/i.test(base)
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';
  try {
    const realRoot = await fs.realpath(resolvedRoot);
    const realFile = await fs.realpath(file);
    const realRelative = path.relative(realRoot, realFile);
    if (realRelative === '..' || realRelative.startsWith('..' + path.sep) || path.isAbsolute(realRelative)) {
      return sendJson(res, 403, { error: 'Forbidden' });
    }
    const data = await fs.readFile(file);
    if (rewriteHtml && path.basename(file) === 'index.html') {
      const html = data.toString('utf8')
        .replaceAll('href="/favicon.svg"', 'href="/canvas/favicon.svg"')
        .replaceAll('href="/favicon.ico"', 'href="/canvas/favicon.ico"')
        .replaceAll('src="/assets/', 'src="/canvas/assets/')
        .replaceAll('href="/assets/', 'href="/canvas/assets/');
      return send(res, 200, html, { 'content-type': 'text/html; charset=utf-8', 'cache-control': cacheControl });
    }
    return send(res, 200, data, { 'content-type': mime(file), 'cache-control': cacheControl });
  } catch {
    // 带扩展名的请求（.js/.css/.png…）缺失时必须如实 404。
    // 回退 index.html 会让浏览器拿到 text/html 冒充 JS 模块，报
    // 「Expected a JavaScript module script but the server responded with
    // a MIME type of text/html」然后整页白屏——而且是在用户构建更新、
    // 老页面还在请求旧 hash 文件时发生，最难诊断。
    // 只有看起来像页面路由的无扩展名路径才走 SPA 回退。
    const looksLikeFile = path.extname(requestPath) !== '';
    if (!looksLikeFile && requestPath.startsWith(prefix)) {
      const index = path.join(root, 'index.html');
      if (fssync.existsSync(index)) return serveFile(res, root, `${prefix}/index.html`, prefix, rewriteHtml);
    }
    return sendJson(res, 404, { error: 'Not Found' });
  }
}

// 画布改图会把参考图以 base64 塞进请求体，正常也有十几 MB，所以上限不能定太小；
// 但必须有上限，否则一个不断发数据的连接就能把内存吃光。
const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;
const MAX_BUFFERED_BODY_BYTES = 64 * 1024 * 1024;
const MAX_BODY_READERS = 8;
const BODY_READ_TIMEOUT_MS = 20_000;
let activeBodyReaders = 0;
let bufferedBodyBytes = 0;

/**
 * 读请求体。返回 { value } 或 { error }。
 *
 * 两个坑：
 * 1. JSON.parse 原来直接写在 'end' 监听器里，请求体不是合法 JSON 时抛出的异常
 *    没有任何人接——在事件回调里抛就是未捕获异常，整个进程当场退出。
 *    随便发一段 `{` 就能把服务打挂。
 * 2. 没有体积上限，一直发数据就能把内存撑爆。
 */
function readBody(req) {
  return new Promise((resolve) => {
    const contentLength = req.headers['content-length'];
    const declaredLength = contentLength === undefined ? 0 : Number(contentLength);
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const isJson = /^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)$/.test(contentType);
    const hasBody = declaredLength > 0 || Boolean(req.headers['transfer-encoding']);
    const rejectEarly = (error) => {
      req.once('error', () => {});
      req.resume();
      resolve({ error });
    };
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 0) return rejectEarly('invalid_length');
    if (declaredLength > MAX_REQUEST_BODY_BYTES) return rejectEarly('too_large');
    if (hasBody && (!isJson || !['', 'identity'].includes(String(req.headers['content-encoding'] || '').toLowerCase()))) return rejectEarly('unsupported_content_type');
    if (activeBodyReaders >= MAX_BODY_READERS) return rejectEarly('busy');
    activeBodyReaders += 1;
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      activeBodyReaders -= 1;
      bufferedBodyBytes -= size;
      chunks.length = 0;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
      if (result.error) { req.once('error', () => {}); req.resume(); }
      resolve(result);
    };
    const onData = (c) => {
      if (done) return;
      if (!isJson) return finish({ error: 'unsupported_content_type' });
      if (size + c.length > MAX_REQUEST_BODY_BYTES) return finish({ error: 'too_large' });
      if (bufferedBodyBytes + c.length > MAX_BUFFERED_BODY_BYTES) return finish({ error: 'busy' });
      size += c.length;
      bufferedBodyBytes += c.length;
      chunks.push(c);
    };
    const onEnd = () => {
      if (!chunks.length) return finish({ value: undefined });
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) return finish({ error: 'invalid_object' });
        finish({ value });
      } catch {
        finish({ error: 'invalid_json' });
      }
    };
    const onError = () => finish({ error: 'stream_error' });
    const onAborted = () => finish({ error: 'stream_error' });
    const onClose = () => { if (!req.complete) finish({ error: 'stream_error' }); };
    const timer = setTimeout(() => finish({ error: 'timeout' }), BODY_READ_TIMEOUT_MS);
    timer.unref();
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onAborted);
    req.once('close', onClose);
    if (req.destroyed || req.aborted) finish({ error: 'stream_error' });
  });
}

/** 把 readBody 的结果转成响应；没问题时返回 undefined。 */
function bodyErrorResponse(res, parsed) {
  if (!parsed || !parsed.error) return false;
  if (res.destroyed || res.writableEnded) return true;
  res.setHeader('Connection', 'close');
  res.shouldKeepAlive = false;
  if (parsed.error === 'unsupported_content_type') {
    sendJson(res, 415, { success: false, error: '请求体必须是未压缩的 JSON。' });
    return true;
  }
  if (parsed.error === 'timeout') {
    sendJson(res, 408, { success: false, error: '读取请求体超时。' });
    return true;
  }
  if (parsed.error === 'busy') {
    res.setHeader('Retry-After', '1');
    sendJson(res, 503, { success: false, error: '请求过多，请稍后重试。' });
    return true;
  }
  if (parsed.error === 'too_large') {
    res.setHeader('Connection', 'close');
    res.shouldKeepAlive = false;
    sendJson(res, 413, { success: false, error: `请求体超过上限 ${MAX_REQUEST_BODY_BYTES / 1024 / 1024}MB。` });
    return true;
  }
  if (parsed.error === 'invalid_json') {
    sendJson(res, 400, { success: false, error: '请求体不是合法 JSON。' });
    return true;
  }
  if (parsed.error === 'invalid_object') {
    sendJson(res, 400, { success: false, error: 'JSON 请求体必须是对象。' });
    return true;
  }
  sendJson(res, 400, { success: false, error: '读取请求体失败。' });
  return true;
}

function authHeader(headers) {
  if (!headers) return undefined;
  return headers.authorization || headers.Authorization;
}

/** canvas 卡片视图用的 asset 投影(对齐单体 publicAsset：data URL/存储资产改写为下载链接)。 */
function publicCanvasAsset(asset) {
  if (!asset || typeof asset !== 'object') return asset;
  const out = { ...asset };
  if (out.id && String(out.url || '').startsWith('data:image/')) {
    out.url = `/canvas-api/assets/${encodeURIComponent(out.id)}/download`;
  } else if (/^https?:\/\/[^/]+\/canvas-api\//i.test(String(out.url || ''))) {
    // 管理端也走 HTTPS：旧记录里的 host.docker.internal 绝对地址改为同源相对路径。
    try {
      const parsed = new URL(String(out.url));
      out.url = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch { /* keep original */ }
  }
  return out;
}

server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;
server.maxRequestsPerSocket = 1000;
server.listen(port, host, () => {
  console.log(`Miobot v2 launcher listening on http://${host}:${port}/ (admin+canvas via service packages)`);
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceClose = setTimeout(() => {
    server.closeAllConnections?.();
    process.exit(1);
  }, 5_000);
  forceClose.unref();
  server.close(() => { clearTimeout(forceClose); process.exit(0); });
  server.closeIdleConnections?.();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
