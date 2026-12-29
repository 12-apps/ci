import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

// The `apk-policy` input is only a promise until a step reads it: with the step
// gone, or placed after the upload, every caller's policy is ignored and every
// build stays green.

const workflow = readFileSync(new URL("../expo-apk.yml", import.meta.url), "utf8");
const steps = workflow.split(/^      - /m);
const at = steps.findIndex((step) => step.includes("uses: 12-apps/ci/.github/actions/apk-policy@"));

test("the APK is read against the caller's policy, only when there is one", () => {
  assert.notEqual(at, -1, "no step of expo-apk.yml uses the apk-policy action");
  assert.match(steps[at], /^ +if: inputs\.apk-policy != ''$/m);
  assert.match(steps[at], /^ +apk: \$\{\{ inputs\.app-path \}\}\/android\/\$\{\{ steps\.assemble\.outputs\.apk \}\}$/m);
  assert.match(steps[at], /^ +policy: \$\{\{ inputs\.apk-policy \}\}$/m);
  assert.ok(existsSync(new URL("../../actions/apk-policy/action.yml", import.meta.url)));
});

test("it runs on the assembled APK and before that APK is uploaded", () => {
  const assembled = steps.findIndex((step) => /^ *id: assemble$/m.test(step));
  const uploaded = steps.findIndex((step) => step.startsWith("uses: actions/upload-artifact@"));
  assert.notEqual(assembled, -1);
  assert.ok(assembled < at && at < uploaded, `assemble ${assembled}, policy ${at}, upload ${uploaded}`);
});
