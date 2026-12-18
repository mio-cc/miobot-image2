import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const context = {};

test.before(async () => {
  context.dataDir = await mkdtemp(join(tmpdir(), "gpt-image-canvas-request-boundary-"));
  context.originalEnv = {
    DATA_DIR: process.env.DATA_DIR,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL
  };
  context.originalFetch = globalThis.fetch;
  process.env.DATA_DIR = context.dataDir;
  process.env.OPENAI_API_KEY = "request-boundary-test-key";
  process.env.OPENAI_BASE_URL = "https://request-boundary-provider.test/v1";
  context.providerCalls = 0;
  globalThis.fetch = async () => {
    context.providerCalls += 1;
    throw new Error("provider must not be called for rejected input");
  };

  [context.api, context.database] = await Promise.all([
    import("../dist/index.js"),
    import("../dist/database.js")
  ]);
});

test.after(async () => {
  context.database?.closeDatabase();
  globalThis.fetch = context.originalFetch;
  restoreEnv("DATA_DIR", context.originalEnv?.DATA_DIR);
  restoreEnv("OPENAI_API_KEY", context.originalEnv?.OPENAI_API_KEY);
  restoreEnv("OPENAI_BASE_URL", context.originalEnv?.OPENAI_BASE_URL);
  if (context.dataDir) await rm(context.dataDir, { recursive: true, force: true });
});

test("rejects external and malformed edit references before async admission", async () => {
  const payload = {
    prompt: "A small test image",
    sizePresetId: "square-1k",
    size: { width: 1024, height: 1024 },
    quality: "auto",
    outputFormat: "png",
    count: 1
  };

  for (const dataUrl of [
    "https://127.0.0.1/latest/meta-data/",
    "data:image/png;base64,not-base64"
  ]) {
    const response = await context.api.app.fetch(jsonRequest("/api/images/edit?async=1", {
      ...payload,
      referenceImages: [{ dataUrl }]
    }));

    assert.equal(response.status, 400, dataUrl);
    assert.equal((await response.json()).error.code, "unsupported_provider_behavior", dataUrl);
  }

  assert.equal(context.providerCalls, 0);
});

test("rejects interrogation URLs before passing user input to a provider", async () => {
  const response = await context.api.app.fetch(jsonRequest("/api/interrogate", {
    image: { url: "http://169.254.169.254/latest/meta-data/" }
  }));

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "invalid_request");
  assert.equal(context.providerCalls, 0);
});

function jsonRequest(path, body) {
  return new Request("http://localhost" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
