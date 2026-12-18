import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";

const WEB_URL = process.env.CANVAS_WEB_URL || "http://127.0.0.1:5173/";
const CHROME_PATH = "C:/Program Files/Google/Chrome/Application/chrome.exe";

test("generation recovery treats an HTTP error as a visible terminal state", async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: CHROME_PATH,
    chromiumSandbox: false,
    args: ["--no-sandbox", "--disable-gpu"]
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  let recoveryRequests = 0;

  try {
    await seedPendingState(page, { generation: makePendingGeneration() });
    await page.route("**/canvas-api/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/config")) return route.fulfill(jsonResponse({}));
      if (url.pathname.endsWith("/gallery")) {
        if (url.searchParams.has("recover")) {
          recoveryRequests += 1;
          return route.fulfill(jsonResponse({ error: { code: "forbidden", message: "恢复访问被拒绝" } }, 403));
        }
        return route.fulfill(jsonResponse({ items: [] }));
      }
      if (url.pathname.endsWith("/interrogations")) return route.fulfill(jsonResponse({ items: [] }));
      return route.fulfill(jsonResponse({}));
    });

    await page.goto(WEB_URL + "#gallery", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.body.innerText.includes("恢复访问被拒绝"));
    await page.waitForTimeout(1200);

    assert.equal(recoveryRequests, 1, "StrictMode must not duplicate generation recovery polling");
    assert.match(await page.locator('[role="alert"]').allTextContents().then((items) => items.join(" ")), /恢复图库失败.*恢复访问被拒绝/u);
  } finally {
    await browser.close();
  }
});

test("interrogation recovery keeps a failed card and error visible", async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: CHROME_PATH,
    chromiumSandbox: false,
    args: ["--no-sandbox", "--disable-gpu"]
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  let interrogationPolls = 0;

  try {
    await seedPendingState(page, { interrogation: makePendingInterrogation() });
    await page.route("**/canvas-api/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/config")) return route.fulfill(jsonResponse({}));
      if (url.pathname.endsWith("/gallery")) return route.fulfill(jsonResponse({ items: [] }));
      if (url.pathname.endsWith("/interrogations")) return route.fulfill(jsonResponse({ items: [] }));
      if (url.pathname.endsWith("/interrogate/jobs/recovery-int-job")) {
        interrogationPolls += 1;
        return route.fulfill(jsonResponse({ error: { code: "forbidden", message: "反推任务访问被拒绝" } }, 403));
      }
      return route.fulfill(jsonResponse({}));
    });

    await page.goto(WEB_URL + "#interrogate", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.body.innerText.includes("反推任务访问被拒绝"), null, { timeout: 8000 });
    await page.waitForTimeout(1200);

    assert.equal(interrogationPolls, 1, "StrictMode must not duplicate interrogation polling");
    assert.match(await page.locator('[role="alert"]').allTextContents().then((items) => items.join(" ")), /读取反推任务失败.*反推任务访问被拒绝/u);
    assert.equal(await page.locator('.masonry-card[data-client-status="failed"]').count(), 1, "failed recovery card should remain visible");
  } finally {
    await browser.close();
  }
});

async function seedPendingState(page, { generation, interrogation }) {
  await page.addInitScript(({ generation: nextGeneration, interrogation: nextInterrogation }) => {
    localStorage.removeItem("miobot.canvas.pending.generations.v1");
    localStorage.removeItem("miobot.canvas.pending.interrogations.v1");
    if (nextGeneration) localStorage.setItem("miobot.canvas.pending.generations.v1", JSON.stringify([nextGeneration]));
    if (nextInterrogation) localStorage.setItem("miobot.canvas.pending.interrogations.v1", JSON.stringify([nextInterrogation]));
  }, { generation, interrogation });
}

function makePendingGeneration() {
  const size = { width: 1024, height: 1024 };
  const outputId = "pending-recovery-generation";
  return {
    version: 1,
    createdAt: Date.now(),
    pendingItem: {
      outputId,
      generationId: outputId,
      mode: "generate",
      prompt: "recovery regression generation",
      effectivePrompt: "recovery regression generation",
      presetId: "none",
      size,
      quality: "auto",
      outputFormat: "png",
      createdAt: new Date().toISOString(),
      favorite: false,
      clientStatus: "running",
      progress: 70,
      asset: { id: outputId, url: "", fileName: outputId + ".png", mimeType: "image/png", ...size }
    },
    snapshot: {
      endpoint: "/images/generate",
      mode: "text",
      body: { prompt: "recovery regression generation", presetId: "none", size, quality: "auto", outputFormat: "png", count: 1 }
    }
  };
}

function makePendingInterrogation() {
  const id = "pending-recovery-interrogation";
  const size = { width: 1024, height: 1024 };
  return {
    version: 1,
    createdAt: Date.now(),
    jobId: "recovery-int-job",
    pendingItem: {
      id,
      prompt: "正在分析图片内容…",
      templatePrompt: "正在生成可复用模板…",
      fileName: "recovery.png",
      createdAt: new Date().toISOString(),
      favorite: false,
      clientStatus: "running",
      progress: 70,
      asset: {
        id,
        url: "data:image/png;base64,iVBORw0KGgo=",
        fileName: "recovery.png",
        mimeType: "image/png",
        ...size
      }
    }
  };
}

function jsonResponse(body, status = 200) {
  return {
    status,
    contentType: "application/json",
    body: JSON.stringify(body)
  };
}
