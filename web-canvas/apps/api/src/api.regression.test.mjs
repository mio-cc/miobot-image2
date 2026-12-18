import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = await mkdtemp(join(tmpdir(), "gpt-image-canvas-api-regression-"));
process.env.DATA_DIR = dataDir;
process.env.CODEX_REFRESH_TOKEN_URL = "https://codex.test/oauth/token";

const testContext = {};

test.before(async () => {
  [testContext.api, testContext.auth, testContext.database, testContext.schema] = await Promise.all([
    import("../dist/index.js"),
    import("../dist/codex-auth.js"),
    import("../dist/database.js"),
    import("../dist/schema.js")
  ]);
});

test.after(async () => {
  testContext.database?.closeDatabase();
  await rm(dataDir, { recursive: true, force: true });
});

test("rejects oversized JSON bodies before parsing them", async () => {
  const response = await testContext.api.app.fetch(
    new Request("http://localhost/api/project", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "content-length": String(210 * 1024 * 1024 + 1)
      },
      body: "{}"
    })
  );

  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), {
    error: {
      code: "payload_too_large",
      message: "Request body exceeds the supported size limit."
    }
  });
});

test("serves the integrated /canvas-api alias in standalone mode", async () => {
  const response = await testContext.api.app.fetch(new Request("http://localhost/canvas-api/health"));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("forwards request bodies through the /canvas-api alias", async () => {
  const response = await testContext.api.app.fetch(
    jsonRequest("http://localhost/canvas-api/provider-config", {
      sourceOrder: ["env-openai", "local-openai", "codex"],
      localOpenAI: { timeoutMs: "30000ms" }
    }, "PUT")
  );

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "invalid_provider_config");
});

test("rejects invalid auto dimensions and mismatched named presets", async () => {
  const invalidAuto = await testContext.api.app.fetch(
    jsonRequest("http://localhost/api/images/generate", {
      prompt: "cat",
      size: { width: 0, height: 0 },
      sizePresetId: "auto"
    })
  );
  assert.equal(invalidAuto.status, 400);
  assert.equal((await invalidAuto.json()).error.code, "invalid_size");

  const mismatchedPreset = await testContext.api.app.fetch(
    jsonRequest("http://localhost/api/images/generate", {
      prompt: "cat",
      size: { width: 1024, height: 1536 },
      sizePresetId: "square-1k"
    })
  );
  assert.equal(mismatchedPreset.status, 400);
  assert.equal((await mismatchedPreset.json()).error.code, "invalid_size_preset");
});

test("does not accept trailing characters in positive integer settings", async () => {
  const response = await testContext.api.app.fetch(
    jsonRequest("http://localhost/api/provider-config", {
      sourceOrder: ["env-openai", "local-openai", "codex"],
      localOpenAI: { timeoutMs: "30000ms" }
    }, "PUT")
  );

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "invalid_provider_config");
});

test("shares a single Codex refresh across concurrent callers", async () => {
  testContext.database.db.delete(testContext.schema.codexOAuthTokens).run();
  testContext.database.db.insert(testContext.schema.codexOAuthTokens).values({
    id: "default",
    accessToken: "access-old",
    refreshToken: "refresh-old",
    idToken: "id-old",
    email: null,
    accountId: null,
    expiresAt: new Date(0).toISOString(),
    refreshedAt: new Date(0).toISOString(),
    unavailableAt: null,
    unavailableReason: null,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString()
  }).run();

  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return new Response(JSON.stringify({
      access_token: "access-new",
      refresh_token: "refresh-new",
      id_token: "id-new",
      expires_in: 3600
    }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };

  try {
    const [left, right] = await Promise.all([
      testContext.auth.getValidCodexSession(),
      testContext.auth.getValidCodexSession()
    ]);
    assert.equal(fetchCount, 1);
    assert.equal(left?.accessToken, "access-new");
    assert.equal(right?.accessToken, "access-new");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function jsonRequest(url, body, method = "POST") {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}
