import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = await mkdtemp(join(tmpdir(), "gpt-image-canvas-auth-boundary-"));
const originalEnv = {
  DATA_DIR: process.env.DATA_DIR,
  CANVAS_API_TOKEN: process.env.CANVAS_API_TOKEN,
  MIOBOT_CANVAS_API_TOKEN: process.env.MIOBOT_CANVAS_API_TOKEN
};
const context = {};

process.env.DATA_DIR = dataDir;
// Empty values prevent dotenv from filling the test process with a local token
// before the module is imported. The API reads these values per request below.
process.env.CANVAS_API_TOKEN = "";
process.env.MIOBOT_CANVAS_API_TOKEN = "";

test.before(async () => {
  [context.api, context.database] = await Promise.all([
    import("../dist/index.js"),
    import("../dist/database.js")
  ]);
});

test.after(async () => {
  context.database?.closeDatabase();
  restoreEnv("DATA_DIR", originalEnv.DATA_DIR);
  restoreEnv("CANVAS_API_TOKEN", originalEnv.CANVAS_API_TOKEN);
  restoreEnv("MIOBOT_CANVAS_API_TOKEN", originalEnv.MIOBOT_CANVAS_API_TOKEN);
  await rm(dataDir, { recursive: true, force: true });
});

test("keeps health, runtime config, and auth status available as local probes", async () => {
  process.env.CANVAS_API_TOKEN = "canvas-boundary-secret";
  process.env.MIOBOT_CANVAS_API_TOKEN = "";

  for (const path of ["/api/health", "/api/config", "/api/auth/status", "/canvas-api/health", "/canvas-api/config", "/canvas-api/auth/status"]) {
    const response = await request(path);
    assert.equal(response.status, 200, path);
  }

  const responseWithWrongToken = await request("/api/health", { authorization: "Bearer wrong-token" });
  assert.equal(responseWithWrongToken.status, 200);
});

test("requires a configured Bearer token for canvas state and cost routes", async () => {
  process.env.CANVAS_API_TOKEN = "canvas-boundary-secret";
  process.env.MIOBOT_CANVAS_API_TOKEN = "";

  const cases = [
    { name: "gallery", method: "GET", path: "/api/gallery", authorizedStatus: 200 },
    { name: "interrogations", method: "GET", path: "/api/interrogations", authorizedStatus: 200 },
    { name: "project read", method: "GET", path: "/api/project", authorizedStatus: 200 },
    { name: "image job status", method: "GET", path: "/api/images/jobs/missing", authorizedStatus: 404 },
    { name: "interrogation job status", method: "GET", path: "/api/interrogate/jobs/missing", authorizedStatus: 404 },
    { name: "asset metadata", method: "GET", path: "/api/assets/missing/metadata", authorizedStatus: 404 },
    { name: "provider config", method: "GET", path: "/api/provider-config", authorizedStatus: 200 },
    { name: "storage config", method: "GET", path: "/api/storage/config", authorizedStatus: 200 },
    { name: "project write", method: "PUT", path: "/api/project", body: { snapshot: {} }, authorizedStatus: 200 },
    { name: "gallery favorite", method: "PATCH", path: "/api/gallery/missing/favorite", body: { favorite: true }, authorizedStatus: 404 },
    { name: "gallery delete", method: "DELETE", path: "/api/gallery/missing", authorizedStatus: 404 },
    { name: "interrogation favorite", method: "PATCH", path: "/api/interrogations/missing/favorite", body: { favorite: true }, authorizedStatus: 404 },
    { name: "image generation", method: "POST", path: "/api/images/generate", body: {}, authorizedStatus: 400 },
    { name: "image edit", method: "POST", path: "/api/images/edit", body: {}, authorizedStatus: 400 },
    { name: "image interrogation", method: "POST", path: "/api/interrogate", body: {}, authorizedStatus: 400 },
    { name: "canvas alias gallery", method: "GET", path: "/canvas-api/gallery", authorizedStatus: 200 }
  ];

  for (const route of cases) {
    const missing = await request(route.path, route);
    assert.equal(missing.status, 401, route.name + " without token");
    assert.equal(missing.headers.get("www-authenticate"), "Bearer");
    const missingBody = await missing.text();
    assert.doesNotMatch(missingBody, /canvas-boundary-secret|wrong-token/iu, route.name + " leaked a token");

    const wrong = await request(route.path, { ...route, authorization: "Bearer wrong-token" });
    assert.equal(wrong.status, 401, route.name + " with wrong token");

    const authorized = await request(route.path, { ...route, authorization: "Bearer canvas-boundary-secret" });
    assert.equal(authorized.status, route.authorizedStatus, route.name + " with valid token");
  }
});

test("supports the MIOBOT_CANVAS_API_TOKEN compatibility name", async () => {
  process.env.CANVAS_API_TOKEN = "";
  process.env.MIOBOT_CANVAS_API_TOKEN = "miobot-boundary-secret";

  assert.equal((await request("/api/project")).status, 401);
  assert.equal((await request("/api/project", { authorization: "Bearer wrong-token" })).status, 401);
  assert.equal((await request("/api/project", { authorization: "Bearer miobot-boundary-secret" })).status, 200);
});

test("preserves local development behavior when no API token is configured", async () => {
  process.env.CANVAS_API_TOKEN = "";
  process.env.MIOBOT_CANVAS_API_TOKEN = "";

  assert.equal((await request("/api/gallery")).status, 200);
  const generation = await request("/api/images/generate", { method: "POST", body: {} });
  assert.equal(generation.status, 400);
  assert.equal((await generation.json()).error.code, "invalid_prompt");
});

async function request(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.authorization !== undefined) headers.authorization = options.authorization;
  if (options.body !== undefined) headers["content-type"] = "application/json";

  return context.api.app.fetch(new Request("http://localhost" + path, {
    method: options.method || "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  }));
}

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
