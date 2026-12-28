// A crossed group draws the control digits too, and only it does (future-pay FUT-8949).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { assign, slotOf } from "../lib/assign.mjs";

const START = "2026-12-01T00:00:00Z";
const AT = "2026-12-10T12:00:00Z";
const FIRST = 45000000000;
const IDS = 10_000;
const inGroup = (name, slots, extra = {}) => ({ name, group: "g", start: START, end: null, allocation: [{ from: START, slots }], ...extra });
const onDigits = (name, digits, extra = {}) => ({ name, start: START, end: null, allocation: [{ from: START, digits }], ...extra });
const G = { name: "g", slots: 5, control: [0] };
const X = { ...G, crossed: true };
const draw = (runId, registry, extra = {}) => assign({ runId, event: "pull_request", createdAt: AT, registry: { control: [0, 1], ...registry }, ...extra });

function idFor(slot, digit) {
  for (let id = FIRST + digit; ; id += 10) if (slotOf(id, "g", 5) === slot) return String(id);
}

// A digit experiment that moved, one that ended, and arms in the group.
const EXPERIMENTS = [
  onDigits("moved", [2, 3], { allocation: [{ from: START, digits: [2] }, { from: "2026-12-05T00:00:00Z", digits: [2, 3] }] }),
  onDigits("ended", [4], { end: "2026-12-09T00:00:00Z" }),
  onDigits("busy", [5]),
  inGroup("a", [1, 2]),
  inGroup("b", [2, 3]),
];
const BAD_GROUPS = [
  null, 3, "g", [], {}, { ...G, name: "Bad Name" },
  ...[1, 21, "5", null].map((slots) => ({ ...G, name: "bad", slots })),
  ...[[], [5], 0, null].map((control) => ({ ...G, name: "bad", control })),
  ...["busy", [3], null].map((avoids) => ({ ...G, name: "bad", avoids })),
];

// The sha256 of every answer the rule gave before `crossed` existed (12-apps/ci
// 7c05264) for the 10,000 ids from 45000000000. None of these registries has a
// crossed group, so a hash that changes is a consumer whose runs changed: fix
// the rule, never the hash.
const BEFORE = [
  ["digits only", { experiments: EXPERIMENTS.slice(0, 3) }, "12f0bef0f17f74a9"],
  ["an ordinary group", { groups: [G], experiments: EXPERIMENTS }, "b248be739909577a"],
  ["avoids and combinations", { groups: [{ ...G, avoids: ["busy"], combinations: [["a", "b"]] }], experiments: EXPERIMENTS }, "3f4dad97ca67200a"],
  ["crossed is false", { groups: [{ ...G, crossed: false }], experiments: EXPERIMENTS }, "b248be739909577a"],
  ["two groups", { groups: [G, { name: "h", slots: 2, control: [1] }], experiments: [...EXPERIMENTS, inGroup("c", [0], { group: "h" })] }, "fb26b5bb3d1c4c49"],
  ["malformed groups", { groups: [...BAD_GROUPS, G], experiments: [...EXPERIMENTS, inGroup("z", [0, 1], { group: "bad" })] }, "c0704da7668449da"],
  ["a duplicated group", { groups: [G, G], experiments: EXPERIMENTS }, "0bbe1067e010e3bf"],
  ["groups is not a list", { groups: { crossed: true }, experiments: EXPERIMENTS }, "59c33b2dbef2c9c6"],
  ["an unknown group", { experiments: EXPERIMENTS }, "f896929613d3f98c"],
  ["crossed on an experiment", { groups: [G], experiments: EXPERIMENTS.map((e) => ({ ...e, crossed: true })) }, "b248be739909577a"],
  ["other control digits", { control: [7], groups: [G], experiments: EXPERIMENTS }, "6948e81c9aa6d289"],
  ["control is not a list", { control: 7, groups: [G], experiments: EXPERIMENTS }, "b248be739909577a"],
  ["no experiments", { groups: [G], experiments: null }, "2b7905042de2ab22"],
];

const hashOf = (registry) => {
  const hash = createHash("sha256");
  for (let id = FIRST; id < FIRST + IDS; id++) hash.update(`${JSON.stringify(draw(String(id), registry, { off: "b" }))}\n${JSON.stringify(draw(id, registry))}\n`);
  return hash.digest("hex").slice(0, 16);
};

for (const [name, registry, before] of BEFORE) {
  test(`with no crossed group every answer is the one before: ${name}`, () => assert.equal(hashOf(registry), before));
}

test("a crossed group draws every digit into the slot slotOf gives, and leaves the digit answer alone", () => {
  const experiments = [onDigits("d", [2, 3]), inGroup("a", [1, 2]), inGroup("b", [3])];
  const answerOf = ["control", "a", "a", "b", "idle"];
  const armOnControl = { a: 0, b: 0 };
  for (let id = FIRST; id < FIRST + IDS; id++) {
    const crossed = draw(id, { groups: [X], experiments });
    const answer = answerOf[slotOf(id, "g", 5)];
    const arm = ["a", "b"].includes(answer) ? answer : "";
    const digit = id % 10;
    const inDigit = digit === 2 || digit === 3 ? "d" : "";
    const names = [inDigit, arm].filter(Boolean);
    assert.deepEqual(crossed, {
      digit,
      experiment: inDigit,
      reason: digit < 2 ? "control digit" : inDigit ? "assigned" : "no live experiment holds this digit",
      groups: { g: answer },
      experiments: names.length ? `,${names.join(",")},` : "",
    });
    if (digit < 2 && arm) armOnControl[arm]++;
    if (digit > 1) assert.deepEqual(crossed, draw(id, { groups: [G], experiments }));
  }
  // 2,000 runs on the control digits: two fifths in `a`, one fifth in `b`.
  assert.ok(Math.abs(armOnControl.a - 800) < 90 && Math.abs(armOnControl.b - 400) < 75, JSON.stringify(armOnControl));
});

test("avoids, off, combinations, events and dates work on a control digit as on any other", () => {
  const experiments = [onDigits("busy", [1, 5]), inGroup("a", [1, 2]), inGroup("b", [2, 3]), inGroup("c", [3])];
  const at = (slot, digit, group = {}, extra) => draw(idFor(slot, digit), { groups: [{ ...X, ...group }], experiments }, extra);
  for (const digit of [0, 1, 6]) {
    const pair = at(2, digit, { combinations: [["a", "b"]] });
    assert.deepEqual([pair.groups, pair.experiments], [{ g: "a+b" }, ",a,b,"]);
    assert.deepEqual(at(3, digit).groups, { g: "invalid" });
    const off = at(1, digit, {}, { off: "a" });
    assert.deepEqual([off.groups, off.experiments], [{ g: "off" }, ""]);
    assert.deepEqual(at(1, digit, { avoids: ["busy"] }).groups, digit === 1 ? {} : { g: "a" });
    for (const event of ["push", "schedule", "merge_group"]) assert.deepEqual(at(1, digit, {}, { event }).groups, {});
    for (const createdAt of ["", "nope", "2026-11-30T00:00:00Z"]) assert.deepEqual(at(1, digit, {}, { createdAt }).groups, {});
  }
});

test("a crossed that is not a boolean is a fault: no answer on any digit, and a note as for any malformed group", () => {
  for (const crossed of ["true", "", 1, 0, null, [], [true], {}]) {
    const registry = { groups: [{ ...G, crossed }], experiments: [inGroup("a", [0, 1, 2, 3, 4])] };
    for (let digit = 0; digit < 10; digit++) {
      const r = draw(idFor(1, digit), registry);
      assert.deepEqual([r.experiment, r.experiments, r.groups], ["", "", {}], JSON.stringify(crossed));
      assert.equal(r.reason, digit < 2 ? "control digit" : "no live experiment holds this digit; group #1 not drawn: bad crossed");
    }
  }
});

test("on a control digit only the crossed groups answer or leave a note", () => {
  const groups = [{ ...X, name: "broken", slots: 1 }, X, { name: "h", slots: 2, control: [0] }, { name: "bad" }];
  const experiments = [inGroup("a", [1]), inGroup("in-h", [0, 1], { group: "h" }), inGroup("lost", [1], { group: "missing" })];
  const control = draw(idFor(1, 0), { groups, experiments });
  assert.deepEqual([control.experiments, control.groups], [",a,", { g: "a" }]);
  assert.equal(control.reason, "control digit; group #1 not drawn: bad slots");
  const other = draw(idFor(1, 5), { groups, experiments });
  assert.deepEqual(Object.keys(other.groups), ["g", "h"]);
  assert.match(other.reason, /; group #1 not drawn: bad slots; group #4 not drawn: bad slots; lost names an unknown group$/);
  const twice = draw(idFor(1, 0), { groups: [G, X], experiments });
  assert.deepEqual([twice.groups, twice.reason], [{}, "control digit; group #2 not drawn: duplicate name"]);
});
