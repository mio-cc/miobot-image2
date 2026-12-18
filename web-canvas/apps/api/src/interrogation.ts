import { randomUUID } from "node:crypto";
import type { InterrogationItem } from "./contracts.js";
import { db } from "./database.js";
import { saveReferenceImageInput } from "./image-generation.js";
import { type ImageProvider, ProviderError } from "./image-provider.js";
import { interrogations } from "./schema.js";

export interface InterrogationInput { image: string; fileName?: string }
const DEFAULT_INTERROGATE_PROMPT = "请分析这张图片，并反推一段适合图像生成模型复现它的提示词。";

/** Match integrated canvas-service's description + template pass, with fallback to pass one. */
export async function runImageInterrogation(
  input: InterrogationInput, provider: ImageProvider, signal?: AbortSignal
): Promise<InterrogationItem> {
  throwIfAborted(signal);
  if (typeof provider.interrogate !== "function") {
    throw new ProviderError("unsupported_provider_behavior", "当前图像服务不支持图片反推。", 502);
  }
  const first = await provider.interrogate({
    image: input.image,
    prompt: process.env.OPENAI_INTERROGATE_PROMPT?.trim() || DEFAULT_INTERROGATE_PROMPT
  }, signal);
  throwIfAborted(signal);
  const prompt = String(first.text || "").trim();
  if (!prompt) throw new ProviderError("unsupported_provider_behavior", "图像服务没有返回反推文本。", 502);

  let templatePrompt = prompt;
  try {
    const template = await provider.interrogate({
      image: input.image,
      prompt: process.env.OPENAI_INTERROGATE_TEMPLATE_PROMPT?.trim()
        || "请把下面的图像描述改写成可复用的图像生成提示词模板，必须保留 {{prompt}} 占位符：\n" + prompt
    }, signal);
    throwIfAborted(signal);
    if (String(template.text || "").trim()) templatePrompt = String(template.text).trim();
  } catch (error) {
    if (signal?.aborted) throw error;
  }

  const asset = await saveReferenceImageInput({ dataUrl: input.image, fileName: input.fileName });
  const createdAt = new Date().toISOString();
  const id = randomUUID();
  db.insert(interrogations).values({
    id, prompt, templatePrompt, fileName: input.fileName ?? null, assetId: asset.id, createdAt
  }).run();
  return { id, prompt, templatePrompt, fileName: input.fileName, createdAt, favorite: false, asset };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
}
