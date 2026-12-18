import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/pXcAAAAASUVORK5CYII=";
const dataUrl = "data:image/png;base64," + png;
const context = {};

test.before(async () => {
  context.originalFetch = globalThis.fetch;
  context.originalEnv = {
    DATA_DIR: process.env.DATA_DIR,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
    OPENAI_IMAGE_MODEL: process.env.OPENAI_IMAGE_MODEL
  };
  context.dataDir = await mkdtemp(join(tmpdir(), "canvas-image-jobs-"));
  process.env.DATA_DIR = context.dataDir;
  process.env.OPENAI_API_KEY = "test-image-key";
  process.env.OPENAI_BASE_URL = "https://image-provider.test/v1";
  process.env.OPENAI_IMAGE_MODEL = "gpt-image-2";

  let interrogationCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/images/generations") || url.endsWith("/images/edits")) {
      if (context.imageFetchGate) await context.imageFetchGate;
      return new Response(JSON.stringify({ data: [{ b64_json: png }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (url.endsWith("/chat/completions")) {
      interrogationCalls += 1;
      const prompt = url;
      const requestBody = JSON.parse(String(init?.body || "{}"));
      const instruction = requestBody.messages?.[0]?.content?.[0]?.text || "";
      const text = interrogationCalls % 2 === 1
        ? "一只坐在窗边的橘猫，柔和自然光。"
        : "{{prompt}}，橘猫坐在窗边，柔和自然光，胶片摄影。";
      return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    throw new Error("Unexpected provider request: " + url);
  };

  context.api = await import("../dist/index.js");
  context.database = await import("../dist/database.js");
  context.interrogationCalls = () => interrogationCalls;
});

test.after(async () => {
  context.database?.closeDatabase();
  globalThis.fetch = context.originalFetch;
  for (const [key, value] of Object.entries(context.originalEnv || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (context.dataDir) await rm(context.dataDir, { recursive: true, force: true });
});

test("standalone async generate/edit return pollable jobs with integrated response shape", async () => {
  const generate = await context.api.app.fetch(jsonRequest("/api/images/generate?async=1", imagePayload()));
  assert.equal(generate.status, 202);
  const generateJob = (await generate.json()).job;
  assert.equal(generateJob.kind, "image");
  assert.equal(generateJob.mode, "generate");
  assert.ok(["queued", "running"].includes(generateJob.status));
  const generated = await pollJob("/api/images/jobs/" + encodeURIComponent(generateJob.id));
  assert.equal(generated.status, "succeeded");
  assert.equal(generated.record.mode, "generate");
  assert.equal(generated.record.outputs.length, 1);
  assert.match(generated.record.outputs[0].asset.url, /^\/api\/assets\//u);

  const edit = await context.api.app.fetch(jsonRequest("/api/images/edit?async=true", {
    ...imagePayload(),
    referenceImages: [{ dataUrl, fileName: "reference.png" }]
  }));
  assert.equal(edit.status, 202);
  const editJob = (await edit.json()).job;
  assert.equal(editJob.mode, "edit");
  const edited = await pollJob("/api/images/jobs/" + encodeURIComponent(editJob.id));
  assert.equal(edited.status, "succeeded");
  assert.equal(edited.record.mode, "edit");
  assert.equal(edited.record.referenceAssetIds.length, 1);

  const missing = await context.api.app.fetch(new Request("http://localhost/api/images/jobs/missing"));
  assert.equal(missing.status, 404);
});

test("standalone async interrogation returns and polls the two-pass item", async () => {
  const response = await context.api.app.fetch(jsonRequest("/api/interrogate?async=1", {
    image: { dataUrl, fileName: "source.png" }
  }));
  assert.equal(response.status, 202);
  const job = (await response.json()).job;
  assert.equal(job.kind, "interrogation");
  assert.ok(["queued", "running"].includes(job.status));

  const completed = await pollJob("/api/interrogate/jobs/" + encodeURIComponent(job.id));
  assert.equal(completed.status, "succeeded");
  assert.equal(completed.item.prompt, "一只坐在窗边的橘猫，柔和自然光。");
  assert.match(completed.item.templatePrompt, /\{\{prompt\}\}/u);
  assert.equal(completed.item.fileName, "source.png");
  assert.match(completed.item.asset.url, /^\/api\/assets\//u);
  assert.equal(context.interrogationCalls(), 2);

  const missing = await context.api.app.fetch(new Request("http://localhost/api/interrogate/jobs/missing"));
  assert.equal(missing.status, 404);
});

test("interrogation rejects missing image data before accepting a job", async () => {
  const response = await context.api.app.fetch(jsonRequest("/api/interrogate?async=1", { image: {} }));
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "invalid_request");
});

test("async jobs run FIFO with truthful queue positions and bounded admission", async () => {
  const { CanvasJobRuntime } = await import("../dist/image-jobs.js");
  const runtime = new CanvasJobRuntime();
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const started = [];
  let active = 0;
  let maxActive = 0;
  const runnerFor = (name) => async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    started.push(name);
    if (name === "first") await firstGate;
    active -= 1;
    return { name };
  };

  const accepted = [
    runtime.createImageJob("generate", runnerFor("first")),
    runtime.createImageJob("generate", runnerFor("second")),
    runtime.createImageJob("generate", runnerFor("third")),
    runtime.createImageJob("generate", runnerFor("fourth")),
    runtime.createImageJob("generate", runnerFor("fifth"))
  ];
  assert.ok(accepted.every(Boolean));
  assert.equal(accepted[0].status, "running");
  assert.equal(accepted[1].status, "queued");
  assert.deepEqual(runtime.getImageJob(accepted[1].id).queue, { running: 1, queued: 4, limit: 1, position: 1 });
  assert.deepEqual(runtime.getImageJob(accepted[4].id).queue, { running: 1, queued: 4, limit: 1, position: 4 });
  assert.equal(runtime.createImageJob("generate", runnerFor("rejected")), undefined);

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(started, ["first"]);
  releaseFirst();

  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline && accepted.some((job) => {
    const status = runtime.getImageJob(job.id)?.status;
    return status !== "succeeded" && status !== "failed";
  })) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.deepEqual(started, ["first", "second", "third", "fourth", "fifth"]);
  assert.equal(maxActive, 1);
  assert.ok(accepted.every((job) => runtime.getImageJob(job.id).status === "succeeded"));
  assert.equal(runtime.getImageJob(accepted[0].id).queue, undefined);
});

test("standalone async endpoint reports bounded queue saturation with retry guidance", async () => {
  let release;
  context.imageFetchGate = new Promise((resolve) => { release = resolve; });
  const accepted = [];
  try {
    for (let index = 0; index < 5; index += 1) {
      const response = await context.api.app.fetch(jsonRequest("/api/images/generate?async=1", imagePayload()));
      assert.equal(response.status, 202);
      accepted.push((await response.json()).job);
    }
    const full = await context.api.app.fetch(jsonRequest("/api/images/generate?async=1", imagePayload()));
    assert.equal(full.status, 503);
    assert.equal(full.headers.get("retry-after"), "10");
    assert.equal((await full.json()).error.code, "queue_full");
  } finally {
    release();
    delete context.imageFetchGate;
  }
  for (const job of accepted) {
    const completed = await pollJob("/api/images/jobs/" + encodeURIComponent(job.id));
    assert.equal(completed.status, "succeeded");
  }
});

async function pollJob(path) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await context.api.app.fetch(new Request("http://localhost" + path));
    assert.equal(response.status, 200);
    const job = (await response.json()).job;
    if (job.status === "succeeded" || job.status === "failed") return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("job did not reach a terminal state");
}

function imagePayload() {
  return {
    prompt: "A small test image",
    presetId: "none",
    sizePresetId: "square-1k",
    size: { width: 1024, height: 1024 },
    quality: "auto",
    outputFormat: "png",
    count: 1
  };
}

function jsonRequest(path, body) {
  return new Request("http://localhost" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}
