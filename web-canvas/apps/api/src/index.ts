import { relative } from "node:path";
import { pathToFileURL } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import type { Context } from "hono";
import { parsePreviewWidth, readStoredAssetPreview } from "./asset-preview.js";
import {
  getAuthStatus,
  logoutCodex,
  pollCodexDeviceLogin,
  startCodexDeviceLogin
} from "./codex-auth.js";
import {
  AUTO_SIZE_PRESET_ID,
  GENERATION_COUNTS,
  IMAGE_QUALITIES,
  MAX_REFERENCE_IMAGES,
  OUTPUT_FORMATS,
  PROVIDER_SOURCE_IDS,
  SIZE_PRESETS,
  STYLE_PRESETS,
  composePrompt,
  validateSceneImageSize,
  type AppConfig,
  type GenerationCount,
  type ImageQuality,
  type ImageSize,
  type OutputFormat,
  type ProviderSourceId,
  type ReferenceImageInput,
  type SaveLocalOpenAIProviderConfig,
  type SaveProviderConfigRequest,
  type SaveStorageConfigRequest,
  type StylePresetId
} from "./contracts.js";
import { closeDatabase } from "./database.js";
import {
  ProviderError,
  getConfiguredImageModel,
  type EditImageProviderInput,
  type ImageProviderInput
} from "./image-provider.js";
import { createConfiguredImageProvider } from "./image-provider-selection.js";
import {
  getStoredAssetFile,
  readStoredAsset,
  readStoredAssetMetadata,
  runReferenceImageGeneration,
  runTextToImageGeneration
} from "./image-generation.js";
import {
  deleteGalleryOutput,
  getGalleryImages,
  getInterrogations,
  getProjectState,
  saveProjectSnapshot,
  setGalleryOutputFavorite,
  setInterrogationFavorite
} from "./project-store.js";
import { getProviderConfig, isProviderSourceOrder, saveProviderConfig } from "./provider-config.js";
import { runtimePaths, serverConfig } from "./runtime.js";
import { getStorageConfig, saveStorageConfig, testStorageConfig } from "./storage-config.js";
import { CanvasJobRuntime } from "./image-jobs.js";
import { runImageInterrogation, type InterrogationInput } from "./interrogation.js";

const MAX_PROJECT_SNAPSHOT_BYTES = 100 * 1024 * 1024;
// Three 50 MiB reference images are base64 encoded in JSON (about 200 MiB);
// leave room for data URL prefixes and the remaining request fields.
const MAX_JSON_BODY_BYTES = 210 * 1024 * 1024;
const MAX_REFERENCE_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_PROJECT_NAME_LENGTH = 120;
const PUBLIC_CANVAS_API_PATHS = new Set(["/api/health", "/api/config", "/api/auth/status"]);

interface ProjectPayload {
  name?: string;
  snapshotJson: string;
}

export const app = new Hono();
const canvasJobs = new CanvasJobRuntime();

app.onError((error, c) => {
  console.error(error);
  return c.json(
    {
      error: {
        code: "internal_error",
        message: "Internal server error."
      }
    },
    500
  );
});

// Keep the standalone canvas app compatible with the integrated Miobot
// launcher. The integrated service exposes canvas routes under /canvas-api,
// while the Hono API itself owns the /api namespace. Supporting the alias here
// lets the same built frontend work in Vite dev, Docker, and the integrated
// launcher without changing asset URLs at runtime.
app.use("/canvas-api/*", async (c) => {
  const original = c.req.raw;
  const target = new URL(c.req.url);
  target.pathname = target.pathname.replace(/^\/canvas-api(?=\/|$)/u, "/api");
  const init: RequestInit & { duplex?: "half" } = {
    method: original.method,
    headers: original.headers,
    redirect: original.redirect
  };
  if (original.method !== "GET" && original.method !== "HEAD") {
    init.body = original.body;
    init.duplex = "half";
  }
  return app.fetch(new Request(target, init));
});

app.use("/api/*", async (c, next) => {
  if (isPublicCanvasApiProbe(c.req.method, c.req.path) || !hasConfiguredCanvasApiToken()) {
    await next();
    return;
  }

  if (hasValidCanvasApiToken(c.req.raw)) {
    await next();
    return;
  }

  c.header("WWW-Authenticate", "Bearer");
  return c.json(errorResponse("unauthorized", "Unauthorized"), 401);
});

app.get("/api/health", (c) =>
  c.json({
    status: "ok"
  })
);

app.get("/api/config", (c) => {
  const configuredModel = getConfiguredImageModel();
  const config: AppConfig = {
    model: configuredModel,
    models: [configuredModel],
    sizePresets: SIZE_PRESETS,
    stylePresets: STYLE_PRESETS,
    qualities: IMAGE_QUALITIES,
    outputFormats: OUTPUT_FORMATS,
    counts: GENERATION_COUNTS,
    // 给前端一个稳定默认:不传时前端 normalizeRuntimeConfig 也会回退到 "auto",
    // 显式返回可让刷新后默认值与服务端一致,并避免前端因缺失 defaults 触发静默回退。
    defaults: {
      quality: "auto",
      outputFormat: "png",
      count: 1,
      sizePresetId: AUTO_SIZE_PRESET_ID
    }
  };

  return c.json(config);
});

app.get("/api/auth/status", (c) => c.json(getAuthStatus()));

app.get("/api/provider-config", (c) => c.json(getProviderConfig()));

app.put("/api/provider-config", async (c) => {
  const payload = await readJson(c.req.raw);
  if (!payload.ok) {
    return c.json(payload.error, payload.status ?? 400);
  }

  const parsed = parseProviderConfigPayload(payload.value);
  if (!parsed.ok) {
    return c.json(parsed.error, 400);
  }

  try {
    return c.json(saveProviderConfig(parsed.value));
  } catch (error) {
    return c.json(errorResponse("provider_config_error", errorToMessage(error)), 400);
  }
});

app.post("/api/auth/codex/device/start", async (c) => {
  try {
    return c.json(await startCodexDeviceLogin(c.req.raw.signal));
  } catch (error) {
    if (error instanceof ProviderError) {
      return providerErrorJson(c, error);
    }

    throw error;
  }
});

app.post("/api/auth/codex/device/poll", async (c) => {
  const payload = await readJson(c.req.raw);
  if (!payload.ok) {
    return c.json(payload.error, payload.status ?? 400);
  }

  const parsed = parseCodexPollPayload(payload.value);
  if (!parsed.ok) {
    return c.json(parsed.error, 400);
  }

  try {
    return c.json(await pollCodexDeviceLogin(parsed.value, c.req.raw.signal));
  } catch (error) {
    if (error instanceof ProviderError) {
      return providerErrorJson(c, error);
    }

    throw error;
  }
});

app.post("/api/auth/codex/logout", (c) => c.json(logoutCodex()));

app.get("/api/project", (c) => c.json(getProjectState()));

app.get("/api/gallery", (c) => c.json(getGalleryImages(parseCollectionQuery(c))));

app.patch("/api/gallery/:outputId/favorite", async (c) => {
  const payload = await readJson(c.req.raw);
  if (!payload.ok) {
    return c.json(payload.error, payload.status ?? 400);
  }

  const favorite = parseFavoritePayload(payload.value);
  if (favorite === undefined) {
    return c.json(errorResponse("invalid_request", "Favorite payload must include a boolean favorite field."), 400);
  }

  const updated = setGalleryOutputFavorite(c.req.param("outputId"), favorite);
  if (!updated) {
    return c.json(errorResponse("not_found", "Gallery image record not found."), 404);
  }

  return c.json({ ok: true, favorite });
});

app.delete("/api/gallery/:outputId", (c) => {
  const deleted = deleteGalleryOutput(c.req.param("outputId"));
  if (!deleted) {
    return c.json(errorResponse("not_found", "找不到请求的 Gallery 图片记录。"), 404);
  }

  return c.json({
    ok: true
  });
});

app.get("/api/interrogations", (c) => c.json(getInterrogations(parseCollectionQuery(c))));

app.get("/api/images/jobs/:jobId", (c) => {
  const job = canvasJobs.getImageJob(c.req.param("jobId"));
  return job ? c.json({ job }) : c.json(errorResponse("not_found", "Image job not found."), 404);
});

app.get("/api/interrogate/jobs/:jobId", (c) => {
  const job = canvasJobs.getInterrogationJob(c.req.param("jobId"));
  return job ? c.json({ job }) : c.json(errorResponse("not_found", "Interrogation job not found."), 404);
});

app.patch("/api/interrogations/:id/favorite", async (c) => {
  const payload = await readJson(c.req.raw);
  if (!payload.ok) {
    return c.json(payload.error, payload.status ?? 400);
  }

  const favorite = parseFavoritePayload(payload.value);
  if (favorite === undefined) {
    return c.json(errorResponse("invalid_request", "Favorite payload must include a boolean favorite field."), 400);
  }

  const updated = setInterrogationFavorite(c.req.param("id"), favorite);
  if (!updated) {
    return c.json(errorResponse("not_found", "Interrogation record not found."), 404);
  }

  return c.json({ ok: true, favorite });
});

app.get("/api/storage/config", (c) => c.json(getStorageConfig()));

app.put("/api/storage/config", async (c) => {
  const payload = await readJson(c.req.raw);
  if (!payload.ok) {
    return c.json(payload.error, payload.status ?? 400);
  }

  const parsed = parseStorageConfigPayload(payload.value);
  if (!parsed.ok) {
    return c.json(parsed.error, 400);
  }

  try {
    return c.json(await saveStorageConfig(parsed.value));
  } catch (error) {
    return c.json(errorResponse("storage_config_error", errorToMessage(error)), 400);
  }
});

app.post("/api/storage/config/test", async (c) => {
  const payload = await readJson(c.req.raw);
  if (!payload.ok) {
    return c.json(payload.error, payload.status ?? 400);
  }

  const parsed = parseStorageConfigPayload(payload.value);
  if (!parsed.ok) {
    return c.json(parsed.error, 400);
  }

  return c.json(await testStorageConfig(parsed.value));
});

app.get("/api/assets/:id/preview", async (c) => {
  const parsedWidth = parsePreviewWidth(c.req.query("width"));
  if (!parsedWidth.ok) {
    return c.json(errorResponse(parsedWidth.code, parsedWidth.message), 400);
  }

  const preview = await readStoredAssetPreview(c.req.param("id"), parsedWidth.width);
  if (!preview) {
    return c.json(errorResponse("not_found", "Asset not found."), 404);
  }

  return new Response(new Uint8Array(preview.bytes), {
    status: 200,
    headers: {
      "Cache-Control": "public, max-age=31536000, immutable",
      "Content-Disposition": `inline; filename="${downloadFileName(c.req.param("id"))}-${preview.width}.webp"`,
      "Content-Type": "image/webp"
    }
  });
});

app.get("/api/assets/:id/metadata", async (c) => {
  const metadata = await readStoredAssetMetadata(c.req.param("id"));
  if (!metadata) {
    return c.json(errorResponse("not_found", "Asset not found."), 404);
  }

  return c.json(metadata);
});

app.get("/api/assets/:id/download", async (c) => {
  const asset = await readStoredAsset(c.req.param("id"));
  if (!asset) {
    return c.json(errorResponse("not_found", "找不到请求的图像资源。"), 404);
  }

  return new Response(new Uint8Array(asset.bytes), {
    status: 200,
    headers: {
      "Cache-Control": "public, max-age=31536000, immutable",
      "Content-Disposition": `attachment; filename="${downloadFileName(asset.file.fileName)}"`,
      "Content-Type": asset.file.mimeType
    }
  });
});

app.get("/api/assets/:id", async (c) => {
  const asset = await readStoredAsset(c.req.param("id"));
  if (!asset) {
    return c.json(errorResponse("not_found", "找不到请求的图像资源。"), 404);
  }

  return new Response(new Uint8Array(asset.bytes), {
    status: 200,
    headers: {
      "Cache-Control": "public, max-age=31536000, immutable",
      "Content-Disposition": `inline; filename="${asset.file.fileName}"`,
      "Content-Type": asset.file.mimeType
    }
  });
});

app.put("/api/project", async (c) => {
  const payload = await readJson(c.req.raw);
  if (!payload.ok) {
    logProjectSaveRejected(payload.error, c.req.raw);
    return c.json(payload.error, payload.status ?? 400);
  }

  const parsed = parseProjectPayload(payload.value);
  if (!parsed.ok) {
    logProjectSaveRejected(parsed.error, c.req.raw);
    return c.json(parsed.error, 400);
  }

  return c.json(saveProjectSnapshot(parsed.value));
});

app.post("/api/images/generate", async (c) => {
  const payload = await readJson(c.req.raw);
  if (!payload.ok) {
    return c.json(payload.error, payload.status ?? 400);
  }

  const parsed = parseGeneratePayload(payload.value);
  if (!parsed.ok) {
    return c.json(parsed.error, 400);
  }

  if (isAsyncRequested(c.req.url)) {
    const job = canvasJobs.createImageJob("generate", async (signal) => {
      const provider = await createConfiguredImageProvider(signal);
      const result = await runTextToImageGeneration(parsed.value, provider, signal);
      return result.record;
    });
    if (!job) return jobQueueFull(c);
    return c.json({ job }, 202);
  }

  try {
    const provider = await createConfiguredImageProvider(c.req.raw.signal);
    return c.json(await runTextToImageGeneration(parsed.value, provider, c.req.raw.signal));
  } catch (error) {
    if (error instanceof ProviderError) {
      return providerErrorJson(c, error);
    }

    throw error;
  }
});

app.post("/api/images/edit", async (c) => {
  const payload = await readJson(c.req.raw);
  if (!payload.ok) {
    return c.json(payload.error, payload.status ?? 400);
  }

  const parsed = parseEditPayload(payload.value);
  if (!parsed.ok) {
    return c.json(parsed.error, parsed.status ?? 400);
  }

  if (isAsyncRequested(c.req.url)) {
    const job = canvasJobs.createImageJob("edit", async (signal) => {
      const provider = await createConfiguredImageProvider(signal);
      const result = await runReferenceImageGeneration(parsed.value, provider, signal);
      return result.record;
    });
    if (!job) return jobQueueFull(c);
    return c.json({ job }, 202);
  }

  try {
    const provider = await createConfiguredImageProvider(c.req.raw.signal);
    return c.json(await runReferenceImageGeneration(parsed.value, provider, c.req.raw.signal));
  } catch (error) {
    if (error instanceof ProviderError) {
      return providerErrorJson(c, error);
    }

    throw error;
  }
});

app.post("/api/interrogate", async (c) => {
  const payload = await readJson(c.req.raw);
  if (!payload.ok) return c.json(payload.error, payload.status ?? 400);
  const parsed = parseInterrogationPayload(payload.value);
  if (!parsed.ok) return c.json(parsed.error, parsed.status ?? 400);

  if (isAsyncRequested(c.req.url)) {
    const job = canvasJobs.createInterrogationJob(async (signal) => {
      const provider = await createConfiguredImageProvider(signal);
      return runImageInterrogation(parsed.value, provider, signal);
    });
    if (!job) return jobQueueFull(c);
    return c.json({ job }, 202);
  }

  try {
    const provider = await createConfiguredImageProvider(c.req.raw.signal);
    const item = await runImageInterrogation(parsed.value, provider, c.req.raw.signal);
    return c.json({ item });
  } catch (error) {
    if (error instanceof ProviderError) return providerErrorJson(c, error);
    return c.json(errorResponse("interrogate_failed", errorToMessage(error)), 502);
  }
});

const webDistRoot = relative(process.cwd(), runtimePaths.webDistDir) || ".";

app.get("/api/*", (c) => c.json(errorResponse("not_found", "Not found."), 404));

app.get("*", serveStatic({ root: webDistRoot }));
app.get(
  "*",
  serveStatic({
    root: webDistRoot,
    path: "index.html",
    onNotFound: () => {
      console.error(`Built web bundle not found at ${runtimePaths.webDistDir}. Run pnpm build before pnpm start.`);
    }
  })
);

function errorResponse(code: string, message: string): ErrorResponseBody {
  return {
    error: {
      code,
      message
    }
  };
}

function isPublicCanvasApiProbe(method: string, path: string): boolean {
  return (method === "GET" || method === "HEAD") && PUBLIC_CANVAS_API_PATHS.has(path);
}

function hasConfiguredCanvasApiToken(): boolean {
  return configuredCanvasApiTokens().length > 0;
}

function hasValidCanvasApiToken(request: Request): boolean {
  const provided = parseBearerToken(request.headers.get("authorization"));
  if (!provided) {
    return false;
  }

  const providedBytes = Buffer.from(provided, "utf8");
  return configuredCanvasApiTokens().some((expected) => {
    const expectedBytes = Buffer.from(expected, "utf8");
    return providedBytes.length === expectedBytes.length && timingSafeEqual(providedBytes, expectedBytes);
  });
}

function configuredCanvasApiTokens(): string[] {
  return [process.env.CANVAS_API_TOKEN, process.env.MIOBOT_CANVAS_API_TOKEN]
    .map((value) => value?.trim() ?? "")
    .filter((value, index, values) => value.length > 0 && values.indexOf(value) === index);
}

function parseBearerToken(value: string | null): string | undefined {
  const match = /^Bearer[ \t]+(.+)$/iu.exec(value?.trim() ?? "");
  const token = match?.[1]?.trim();
  return token || undefined;
}

function downloadFileName(fileName: string): string {
  return fileName.replace(/[^a-zA-Z0-9._-]/gu, "_");
}

interface ErrorResponseBody {
  error: {
    code: string;
    message: string;
  };
}

type ParseResult<T> =
  | {
      ok: true;
      value: T;
    }
  | {
      ok: false;
      error: ErrorResponseBody;
      status?: 400 | 413;
    };

function logProjectSaveRejected(error: ErrorResponseBody, request: Request): void {
  console.warn(
    `Project save rejected: ${error.error.code}. ${error.error.message}${formatRequestBodySummary(request)}`
  );
}

function formatRequestBodySummary(request: Request): string {
  const contentType = sanitizeHeaderValue(request.headers.get("content-type"));
  const contentLength = sanitizeHeaderValue(request.headers.get("content-length"));
  const transferEncoding = sanitizeHeaderValue(request.headers.get("transfer-encoding"));
  const bodySize = contentLength
    ? `content-length=${contentLength}`
    : transferEncoding
      ? `transfer-encoding=${transferEncoding}`
      : "content-length=unknown";

  return ` (${bodySize}, content-type=${contentType || "missing"})`;
}

function sanitizeHeaderValue(value: string | null): string {
  return (value ?? "").replace(/[\r\n]/gu, " ").trim().slice(0, 120);
}

function providerErrorJson(_c: Context, error: ProviderError) {
  const body = errorResponse(error.code, error.message);

  return new Response(JSON.stringify(body), {
    status: providerHttpStatus(error.status),
    headers: {
      "Content-Type": "application/json"
    }
  });
}

function providerHttpStatus(status: number): number {
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502;
}

function isAsyncRequested(rawUrl: string): boolean {
  const value = new URL(rawUrl).searchParams.get("async");
  return value === "1" || value === "true";
}

function jobQueueFull(c: Context) {
  c.header("Retry-After", "10");
  return c.json(errorResponse("queue_full", "任务队列已满，请稍后重试。"), 503);
}

function parseInterrogationPayload(input: unknown): ParseResult<InterrogationInput> {
  if (!isRecord(input)) {
    return { ok: false, error: errorResponse("invalid_request", "请求内容必须是 JSON 对象。") };
  }
  const rawImage = input.image;
  const rawDataUrl = typeof rawImage === "string"
    ? rawImage
    : isRecord(rawImage)
      ? rawImage.dataUrl
      : undefined;
  if (rawDataUrl === undefined) {
    return { ok: false, error: errorResponse("invalid_request", "缺少上传图片数据。") };
  }

  const image = parseImageDataUrl(rawDataUrl, "invalid_request");
  if (!image.ok) {
    return image;
  }

  const fileName = isRecord(rawImage) ? parseOptionalString(rawImage.fileName) : undefined;
  return { ok: true, value: { image: image.value, fileName } };
}

function parseGeneratePayload(input: unknown): ParseResult<ImageProviderInput> {
  const base = parseBaseImagePayload(input);
  if (!base.ok) {
    return base;
  }

  return {
    ok: true,
    value: base.value
  };
}

function parseCodexPollPayload(input: unknown): ParseResult<{ deviceAuthId: string; userCode: string }> {
  if (!isRecord(input)) {
    return {
      ok: false,
      error: errorResponse("invalid_request", "Codex 登录轮询请求必须是 JSON 对象。")
    };
  }

  const deviceAuthId = parseOptionalString(input.deviceAuthId);
  const userCode = parseOptionalString(input.userCode);

  if (!deviceAuthId || !userCode) {
    return {
      ok: false,
      error: errorResponse("invalid_request", "Codex 登录轮询缺少设备码。")
    };
  }

  return {
    ok: true,
    value: {
      deviceAuthId,
      userCode
    }
  };
}

function parseEditPayload(input: unknown): ParseResult<EditImageProviderInput> {
  const base = parseBaseImagePayload(input);
  if (!base.ok) {
    return base;
  }

  if (!isRecord(input)) {
    return {
      ok: false,
      error: errorResponse("unsupported_provider_behavior", "编辑图像需要提供 1-3 张参考图像。")
    };
  }

  const referenceImages = parseReferenceImages(input);
  if (!referenceImages.ok) {
    return referenceImages;
  }

  const referenceAssetIds = parseReferenceAssetIds(input, referenceImages.value.length);
  if (!referenceAssetIds.ok) {
    return referenceAssetIds;
  }

  for (const referenceAssetId of referenceAssetIds.value) {
    if (!getStoredAssetFile(referenceAssetId)) {
      return {
        ok: false,
        error: errorResponse("invalid_request", "找不到可记录的本地参考图像资源。")
      };
    }
  }

  return {
    ok: true,
    value: {
      ...base.value,
      referenceImages: referenceImages.value,
      referenceImage: referenceImages.value[0],
      referenceAssetIds: referenceAssetIds.value.length > 0 ? referenceAssetIds.value : undefined,
      referenceAssetId: referenceAssetIds.value[0]
    }
  };
}

function parseReferenceImages(input: Record<string, unknown>): ParseResult<ReferenceImageInput[]> {
  const rawReferenceImages = Array.isArray(input.referenceImages)
    ? input.referenceImages
    : isRecord(input.referenceImage)
      ? [input.referenceImage]
      : undefined;

  if (!rawReferenceImages) {
    return {
      ok: false,
      error: errorResponse("unsupported_provider_behavior", "编辑图像需要提供 1-3 张参考图像。")
    };
  }

  if (rawReferenceImages.length < 1 || rawReferenceImages.length > MAX_REFERENCE_IMAGES) {
    return {
      ok: false,
      error: errorResponse("unsupported_provider_behavior", `参考图像数量必须是 1-${MAX_REFERENCE_IMAGES} 张。`)
    };
  }

  const referenceImages: ReferenceImageInput[] = [];
  for (const rawReferenceImage of rawReferenceImages) {
    if (!isRecord(rawReferenceImage)) {
      return {
        ok: false,
        error: errorResponse("unsupported_provider_behavior", "参考图像格式不受支持。")
      };
    }

    const dataUrl = parseImageDataUrl(rawReferenceImage.dataUrl, "unsupported_provider_behavior");
    if (!dataUrl.ok) {
      return dataUrl;
    }

    const fileName = rawReferenceImage.fileName;
    referenceImages.push({
      dataUrl: dataUrl.value,
      fileName: typeof fileName === "string" && fileName.trim() ? fileName.trim() : undefined
    });
  }

  return {
    ok: true,
    value: referenceImages
  };
}

function parseReferenceAssetIds(input: Record<string, unknown>, referenceImageCount: number): ParseResult<string[]> {
  const legacyReferenceAssetId = parseOptionalString(input.referenceAssetId);
  const rawReferenceAssetIds = Array.isArray(input.referenceAssetIds)
    ? input.referenceAssetIds
    : legacyReferenceAssetId
      ? [legacyReferenceAssetId]
      : [];

  if (
    rawReferenceAssetIds.length > MAX_REFERENCE_IMAGES ||
    (rawReferenceAssetIds.length > 0 && rawReferenceAssetIds.length !== referenceImageCount)
  ) {
    return {
      ok: false,
      error: errorResponse("invalid_request", "参考图像资源 ID 数量必须与参考图像数量一致。")
    };
  }

  const referenceAssetIds: string[] = [];
  for (const rawReferenceAssetId of rawReferenceAssetIds) {
    const referenceAssetId = parseOptionalString(rawReferenceAssetId);
    if (!referenceAssetId) {
      return {
        ok: false,
        error: errorResponse("invalid_request", "参考图像资源 ID 格式不受支持。")
      };
    }

    referenceAssetIds.push(referenceAssetId);
  }

  return {
    ok: true,
    value: referenceAssetIds
  };
}

function parseImageDataUrl(value: unknown, invalidCode: "invalid_request" | "unsupported_provider_behavior"): ParseResult<string> {
  if (typeof value !== "string" || value.trim().length === 0) {
    return {
      ok: false,
      error: errorResponse(invalidCode, "图片必须是 PNG、JPEG 或 WebP 的 base64 data URL。")
    };
  }

  const dataUrl = value.trim();
  const match = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/]+={0,2})$/iu.exec(dataUrl);
  if (!match) {
    return {
      ok: false,
      error: errorResponse(invalidCode, "图片必须是 PNG、JPEG 或 WebP 的 base64 data URL。")
    };
  }

  const encoded = match[2];
  const unpaddedLength = encoded.replace(/=+$/u, "").length;
  const padding = encoded.length - unpaddedLength;
  if ((padding > 0 && encoded.length % 4 !== 0) || unpaddedLength % 4 === 1) {
    return {
      ok: false,
      error: errorResponse(invalidCode, "图片的 base64 数据格式不受支持。")
    };
  }

  const decodedBytes = Math.floor(unpaddedLength * 3 / 4);
  if (decodedBytes <= 0) {
    return {
      ok: false,
      error: errorResponse(invalidCode, "图片的 base64 数据不能为空。")
    };
  }

  if (decodedBytes > MAX_REFERENCE_IMAGE_BYTES) {
    return {
      ok: false,
      error: errorResponse("payload_too_large", "单张参考图不能超过 50MB。"),
      status: 413
    };
  }

  return { ok: true, value: dataUrl };
}

function parseStorageConfigPayload(input: unknown): ParseResult<SaveStorageConfigRequest> {
  if (!isRecord(input)) {
    return {
      ok: false,
      error: errorResponse("invalid_storage_config", "Storage config payload must be a JSON object.")
    };
  }

  const enabled = input.enabled === true;
  if (!enabled) {
    return {
      ok: true,
      value: {
        enabled: false,
        provider: "cos"
      }
    };
  }

  const provider = parseOptionalString(input.provider) ?? "cos";
  if (provider !== "cos") {
    return {
      ok: false,
      error: errorResponse("invalid_storage_provider", "Only Tencent COS storage is supported.")
    };
  }

  if (!isRecord(input.cos)) {
    return {
      ok: false,
      error: errorResponse("invalid_storage_config", "COS config must be a JSON object.")
    };
  }

  return {
    ok: true,
    value: {
      enabled: true,
      provider: "cos",
      cos: {
        secretId: stringValue(input.cos.secretId) ?? "",
        secretKey: stringValue(input.cos.secretKey),
        preserveSecret: input.cos.preserveSecret === true,
        bucket: stringValue(input.cos.bucket) ?? "",
        region: stringValue(input.cos.region) ?? "",
        keyPrefix: stringValue(input.cos.keyPrefix) ?? ""
      }
    }
  };
}

function parseProviderConfigPayload(input: unknown): ParseResult<SaveProviderConfigRequest> {
  if (!isRecord(input)) {
    return {
      ok: false,
      error: errorResponse("invalid_provider_config", "Provider config payload must be a JSON object.")
    };
  }

  const sourceOrder = parseProviderSourceOrderPayload(input.sourceOrder);
  if (!sourceOrder.ok) {
    return sourceOrder;
  }

  if (input.localOpenAI === undefined) {
    return {
      ok: true,
      value: {
        sourceOrder: sourceOrder.value
      }
    };
  }

  const localOpenAI = parseLocalOpenAIProviderConfig(input.localOpenAI);
  if (!localOpenAI.ok) {
    return localOpenAI;
  }

  return {
    ok: true,
    value: {
      sourceOrder: sourceOrder.value,
      localOpenAI: localOpenAI.value
    }
  };
}

function parseProviderSourceOrderPayload(input: unknown): ParseResult<ProviderSourceId[]> {
  if (!Array.isArray(input)) {
    return {
      ok: false,
      error: errorResponse("invalid_provider_source_order", "Provider source order must be an array.")
    };
  }

  if (!isProviderSourceOrder(input)) {
    return {
      ok: false,
      error: errorResponse(
        "invalid_provider_source_order",
        `Provider source order must contain each supported source exactly once: ${PROVIDER_SOURCE_IDS.join(", ")}.`
      )
    };
  }

  return {
    ok: true,
    value: [...input]
  };
}

function parseLocalOpenAIProviderConfig(input: unknown): ParseResult<SaveLocalOpenAIProviderConfig> {
  if (!isRecord(input)) {
    return {
      ok: false,
      error: errorResponse("invalid_provider_config", "Local OpenAI config must be a JSON object.")
    };
  }

  const config: SaveLocalOpenAIProviderConfig = {
    preserveApiKey: input.preserveApiKey === true
  };

  if (Object.hasOwn(input, "apiKey")) {
    if (typeof input.apiKey !== "string") {
      return {
        ok: false,
        error: errorResponse("invalid_provider_config", "Local OpenAI API key must be a string.")
      };
    }
    config.apiKey = input.apiKey;
  }

  if (Object.hasOwn(input, "baseUrl")) {
    if (typeof input.baseUrl !== "string") {
      return {
        ok: false,
        error: errorResponse("invalid_provider_config", "Local OpenAI base URL must be a string.")
      };
    }
    config.baseUrl = input.baseUrl;
  }

  if (Object.hasOwn(input, "model")) {
    if (typeof input.model !== "string") {
      return {
        ok: false,
        error: errorResponse("invalid_provider_config", "Local OpenAI model must be a string.")
      };
    }
    config.model = input.model;
  }

  if (Object.hasOwn(input, "timeoutMs")) {
    const timeoutMs = parsePositiveIntegerValue(input.timeoutMs);
    if (!timeoutMs) {
      return {
        ok: false,
        error: errorResponse("invalid_provider_config", "Local OpenAI timeout must be a positive integer.")
      };
    }
    config.timeoutMs = timeoutMs;
  }

  return {
    ok: true,
    value: config
  };
}

function parseBaseImagePayload(input: unknown): ParseResult<ImageProviderInput> {
  if (!isRecord(input)) {
    return {
      ok: false,
      error: errorResponse("invalid_request", "请求内容必须是 JSON 对象。")
    };
  }

  const prompt = input.prompt;
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    return {
      ok: false,
      error: errorResponse("invalid_prompt", "请输入有效的提示词。")
    };
  }

  const stylePreset = parseStylePreset(input);
  if (!stylePreset.ok) {
    return stylePreset;
  }

  const size = parseSize(input.size);
  if (!size.ok) {
    return size;
  }

  const sizePresetId = parseOptionalString(input.sizePresetId) ?? parseOptionalString(input.scenePresetId) ?? parseSizePresetFromPresetId(input.presetId);
  const resolvedSize = validateSceneImageSize({
    size: size.value,
    sizePresetId
  });

  if (!resolvedSize.ok) {
    return {
      ok: false,
      error: errorResponse(resolvedSize.code, resolvedSize.message)
    };
  }

  const quality = parseQuality(input.quality);
  if (!quality.ok) {
    return quality;
  }

  const outputFormat = parseOutputFormat(input.outputFormat);
  if (!outputFormat.ok) {
    return outputFormat;
  }

  const count = parseCount(input.count);
  if (!count.ok) {
    return count;
  }

  return {
    ok: true,
    value: {
      originalPrompt: prompt.trim(),
      presetId: stylePreset.value,
      prompt: composePrompt(prompt, stylePreset.value),
      size: resolvedSize.size,
      sizeApiValue: resolvedSize.apiValue,
      quality: quality.value,
      outputFormat: outputFormat.value,
      count: count.value
    }
  };
}

function parseStylePreset(input: Record<string, unknown>): ParseResult<StylePresetId> {
  const presetId = parseOptionalString(input.stylePresetId) ?? parseStylePresetFromPresetId(input.presetId) ?? "none";

  if (!STYLE_PRESETS.some((preset) => preset.id === presetId)) {
    return {
      ok: false,
      error: errorResponse("invalid_prompt", "不支持的风格预设。")
    };
  }

  return {
    ok: true,
    value: presetId as StylePresetId
  };
}

function parseSize(value: unknown): ParseResult<ImageSize> {
  if (!isRecord(value)) {
    return {
      ok: false,
      error: errorResponse("invalid_size", "请提供有效的图像尺寸。")
    };
  }

  return {
    ok: true,
    value: {
      width: parseDimension(value.width),
      height: parseDimension(value.height)
    }
  };
}

function parseQuality(value: unknown): ParseResult<ImageQuality> {
  if (value === undefined) {
    return {
      ok: true,
      value: "auto"
    };
  }

  if (typeof value === "string" && IMAGE_QUALITIES.includes(value as ImageQuality)) {
    return {
      ok: true,
      value: value as ImageQuality
    };
  }

  return {
    ok: false,
    error: errorResponse("invalid_request", "不支持的图像质量设置。")
  };
}

function parseOutputFormat(value: unknown): ParseResult<OutputFormat> {
  if (value === undefined) {
    return {
      ok: true,
      value: "png"
    };
  }

  if (typeof value === "string" && OUTPUT_FORMATS.includes(value as OutputFormat)) {
    return {
      ok: true,
      value: value as OutputFormat
    };
  }

  return {
    ok: false,
    error: errorResponse("invalid_request", "不支持的输出格式。")
  };
}

function parseCount(value: unknown): ParseResult<GenerationCount> {
  if (value === undefined) {
    return {
      ok: true,
      value: 1
    };
  }

  if (typeof value === "number" && GENERATION_COUNTS.includes(value as GenerationCount)) {
    return {
      ok: true,
      value: value as GenerationCount
    };
  }

  return {
    ok: false,
    error: errorResponse("invalid_request", "生成数量只能是 1、2、4、8 或 16。")
  };
}

function parseDimension(value: unknown): number {
  return typeof value === "number" ? value : Number.NaN;
}

function parsePositiveIntegerValue(value: unknown): number | undefined {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/u.test(value.trim())
        ? Number(value.trim())
        : Number.NaN;

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseCollectionQuery(c: Context): {
  query?: string;
  favorite?: boolean;
  status?: "all" | "done" | "failed";
  limit?: number;
} {
  const statusValue = c.req.query("status");
  return {
    query: c.req.query("query"),
    favorite: c.req.query("favorite") === "1" || c.req.query("favorite") === "true",
    status: statusValue === "done" || statusValue === "failed" ? statusValue : "all",
    limit: parsePositiveIntegerValue(c.req.query("limit"))
  };
}

function parseFavoritePayload(value: unknown): boolean | undefined {
  if (!isRecord(value) || typeof value.favorite !== "boolean") {
    return undefined;
  }

  return value.favorite;
}

function parseOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function errorToMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  return "Request failed.";
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "0 B";
  }

  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  return `${value.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

function parseStylePresetFromPresetId(value: unknown): string | undefined {
  const presetId = parseOptionalString(value);
  return presetId && STYLE_PRESETS.some((preset) => preset.id === presetId) ? presetId : undefined;
}

function parseSizePresetFromPresetId(value: unknown): string | undefined {
  const presetId = parseOptionalString(value);
  return presetId && SIZE_PRESETS.some((preset) => preset.id === presetId) ? presetId : undefined;
}

async function readJson(request: Request): Promise<ParseResult<unknown>> {
  const contentType = request.headers.get("content-type");
  if (contentType && !isJsonContentType(contentType)) {
    return {
      ok: false,
      error: errorResponse("unsupported_media_type", "请求 Content-Type 必须是 application/json。")
    };
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength && /^\d+$/u.test(contentLength) && Number(contentLength) > MAX_JSON_BODY_BYTES) {
    return {
      ok: false,
      error: errorResponse("payload_too_large", "Request body exceeds the supported size limit."),
      status: 413
    };
  }

  let bodyText: string;
  try {
    const reader = request.body?.getReader();
    const textChunks: string[] = [];
    const decoder = new TextDecoder();
    let bodyBytes = 0;

    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          textChunks.push(decoder.decode());
          break;
        }

        bodyBytes += value.byteLength;
        if (bodyBytes > MAX_JSON_BODY_BYTES) {
          await reader.cancel().catch(() => undefined);
          return {
            ok: false,
            error: errorResponse("payload_too_large", "Request body exceeds the supported size limit."),
            status: 413
          };
        }

        textChunks.push(decoder.decode(value, { stream: true }));
      }
    }

    bodyText = textChunks.join("");
  } catch {
    return {
      ok: false,
      error: errorResponse("invalid_request_body", "请求体读取失败，请重试。")
    };
  }

  if (bodyText.trim().length === 0) {
    return {
      ok: false,
      error: errorResponse("empty_json", "请求体不能为空，必须是有效的 JSON。")
    };
  }

  try {
    return {
      ok: true,
      value: JSON.parse(bodyText) as unknown
    };
  } catch {
    return {
      ok: false,
      error: errorResponse("invalid_json", "请求体必须是有效的 JSON。")
    };
  }
}

function isJsonContentType(contentType: string): boolean {
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json" || Boolean(mediaType?.endsWith("+json"));
}

function parseProjectPayload(input: unknown):
  | {
      ok: true;
      value: ProjectPayload;
    }
  | {
      ok: false;
      error: { error: { code: string; message: string } };
    } {
  if (!isRecord(input)) {
    return {
      ok: false,
      error: errorResponse("invalid_project", "Project payload must be a JSON object.")
    };
  }

  if (!Object.hasOwn(input, "snapshot")) {
    return {
      ok: false,
      error: errorResponse("missing_snapshot", "Project payload must include a snapshot.")
    };
  }

  const snapshot = input.snapshot;
  if (snapshot !== null && (!isRecord(snapshot) || Array.isArray(snapshot))) {
    return {
      ok: false,
      error: errorResponse("invalid_snapshot", "Project snapshot must be an object or null.")
    };
  }

  const snapshotJson = JSON.stringify(snapshot);
  const snapshotBytes = snapshotJson ? Buffer.byteLength(snapshotJson, "utf8") : 0;
  if (!snapshotJson || snapshotBytes > MAX_PROJECT_SNAPSHOT_BYTES) {
    return {
      ok: false,
      error: errorResponse(
        "invalid_snapshot",
        `Project snapshot is too large (${formatBytes(snapshotBytes)}). Maximum is ${formatBytes(MAX_PROJECT_SNAPSHOT_BYTES)}.`
      )
    };
  }

  const name = input.name;
  if (name !== undefined) {
    if (typeof name !== "string" || name.trim().length === 0 || name.length > MAX_PROJECT_NAME_LENGTH) {
      return {
        ok: false,
        error: errorResponse("invalid_name", "Project name must be a non-empty string up to 120 characters.")
      };
    }

    return {
      ok: true,
      value: {
        name: name.trim(),
        snapshotJson
      }
    };
  }

  return {
    ok: true,
    value: {
      snapshotJson
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMainModule(): boolean {
  const entryUrl = process.argv[1] ? pathToFileURL(process.argv[1]).href : undefined;
  return entryUrl === import.meta.url;
}

if (isMainModule()) {
  const server = serve(
    {
      fetch: app.fetch,
      hostname: serverConfig.host,
      port: serverConfig.port
    },
    (info) => {
      console.log(`API listening at http://${info.address}:${info.port}`);
    }
  );

  const shutdown = (): void => {
    closeDatabase();
    server.close();
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
