// The outcomes a registry records, as the log line prints them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { outcomesOf } from "../lib/assign.mjs";

const at = "2026-11-28T10:00:00Z";
const of = (...experiments) => outcomesOf({ experiments });

test("both actions are listed in registry order; no outcome is no entry and no note", () => {
  assert.deepEqual(of({ name: "b", outcome: { action: "reverted", at } }, { name: "c" }, { name: "d", outcome: null }, { name: "a", group: "lint", outcome: { action: "kept", at } }), {
    list: ["b:reverted", "a:kept"],
    notes: [],
  });
});

test("a bad name or action is left out, with its position", () => {
  for (const name of [undefined, 7, "", "A", "a b", 'a"', "a:kept", ["a"]]) assert.deepEqual(of({ name, outcome: { action: "kept", at } }), { list: [], notes: ["experiment #1 left out: bad name"] });
  for (const outcome of ["kept", 7, false, [], {}, { action: "KEPT" }, { action: ["kept"] }, { action: "kept " }, { action: "constructor" }]) {
    assert.deepEqual(of({ name: "ok", outcome: { action: "kept", at } }, { name: "a", outcome }), { list: ["ok:kept"], notes: ["experiment #2 left out: bad outcome"] });
  }
});

test("a name two entries hold is left out: the line cannot tell which one it means", () => {
  assert.deepEqual(of({ name: "a", outcome: { action: "kept", at } }, { name: "b", outcome: { action: "kept", at } }, { name: "a" }), { list: ["b:kept"], notes: ["experiment #1 left out: duplicate name"] });
});

test("any parsed JSON is an empty list, never a throw", () => {
  for (const registry of [null, 7, "x", true, [], {}, { experiments: null }, { experiments: "x" }, { experiments: {} }, { experiments: [null, 7, "x", []] }]) {
    assert.deepEqual(outcomesOf(registry), { list: [], notes: [] });
  }
});
