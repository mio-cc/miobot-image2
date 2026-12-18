import test from "node:test";
import assert from "node:assert/strict";

import { parseCodexDeviceStartPayload } from "../dist/codex-auth-utils.js";

test("falls back for malformed Codex integer fields", () => {
  const result = parseCodexDeviceStartPayload(
    { device_auth_id: "device", user_code: "code", interval: "7seconds", expires_in: "901seconds" },
    { verificationUrl: "https://codex.test/device", now: new Date("2026-01-01T00:00:00.000Z") }
  );

  assert.equal(result?.interval, 5);
  assert.equal(result?.expiresIn, 900);
});
