import test from "node:test";
import assert from "node:assert/strict";

import { validateSceneImageSize } from "../dist/index.js";

test("auto size still validates the dimensions carried by the request", () => {
  const result = validateSceneImageSize({
    size: { width: 0, height: 0 },
    sizePresetId: "auto"
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, "too_small");
});

test("a named size preset cannot be paired with a different size", () => {
  const result = validateSceneImageSize({
    size: { width: 1024, height: 1536 },
    sizePresetId: "square-1k"
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "invalid_size_preset");
  assert.equal(result.reason, "preset_size_mismatch");
});
