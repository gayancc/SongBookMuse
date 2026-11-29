import { test } from "node:test";
import assert from "node:assert/strict";
import { androidVersionCode } from "./android-version.mjs";

test("alpha numbers map to distinct, increasing codes", () => {
  assert.equal(androidVersionCode("0.2.0-alpha.5"), 200_005);
  assert.ok(androidVersionCode("0.2.0-alpha.6") > androidVersionCode("0.2.0-alpha.5"));
  assert.ok(androidVersionCode("0.2.0-alpha.10") > androidVersionCode("0.2.0-alpha.9"));
});

test("stages order alpha < beta < rc < release", () => {
  const order = ["1.0.0-alpha", "1.0.0-alpha.299", "1.0.0-beta.1", "1.0.0-rc.1", "1.0.0", "1.0.1-alpha.1", "1.1.0-alpha.1", "2.0.0-alpha.1"];
  const codes = order.map(androidVersionCode);
  assert.deepEqual([...codes].sort((a, b) => a - b), codes);
  assert.equal(new Set(codes).size, codes.length);
});

test("codes stay above Tauri's default so earlier uploads never outrank them", () => {
  // Tauri's default for 0.2.0 is 2000.
  assert.ok(androidVersionCode("0.2.0-alpha") > 2_000);
});

test("rejects versions it cannot order", () => {
  for (const bad of ["0.2", "v0.2.0", "0.2.0-dev.1", "0.100.0", "0.2.0-alpha.300", "211.0.0"]) {
    assert.throws(() => androidVersionCode(bad), undefined, bad);
  }
});
