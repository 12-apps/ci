import assert from "node:assert/strict";
import { test } from "node:test";

import { wholeSuiteApproval } from "../lib/whole-suite-label.mjs";

const event = (labels) => () => JSON.stringify({ pull_request: { labels } });
const env = (extra) => ({ GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: "/event.json", WHOLE_SUITE_LABEL: "security-bump", ...extra });

test("approves a pull request that carries the named label", () => {
  assert.equal(wholeSuiteApproval({ env: env(), read: event([{ name: "security-bump" }]) }), "security-bump");
});

test("approves nothing without a named label, another event, another label or an unreadable payload", () => {
  const read = event([{ name: "security-bump" }]);
  assert.equal(wholeSuiteApproval({ env: env({ WHOLE_SUITE_LABEL: "" }), read }), null);
  assert.equal(wholeSuiteApproval({ env: env({ GITHUB_EVENT_NAME: "push" }), read }), null);
  assert.equal(wholeSuiteApproval({ env: env(), read: event([{ name: "deps" }]) }), null);
  assert.equal(wholeSuiteApproval({ env: env(), read: () => "{not json" }), null);
  assert.equal(wholeSuiteApproval({ env: env(), read: () => "{}" }), null);
});
