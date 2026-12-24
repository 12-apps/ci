// The groups draw (future-pay FUT-6297).
import { test } from "node:test";
import assert from "node:assert/strict";
import { assign, slotOf } from "../lib/assign.mjs";

const START = "2026-12-01T00:00:00Z";
const AT = "2026-12-10T12:00:00Z";
const inGroup = (name, slots, extra = {}) => ({ name, group: "g", start: START, allocation: [{ from: START, slots }], ...extra });
const onDigits = (name, digits, extra = {}) => ({ name, start: START, allocation: [{ from: START, digits }], ...extra });
const G = { name: "g", slots: 5, control: [0] };
const draw = (runId, registry, extra = {}) => assign({ runId, event: "pull_request", createdAt: AT, registry: { control: [0, 1], ...registry }, ...extra });

/** A run id ending in `digit` that draws `slot` in group `g` of 5. */
function idFor(slot, digit = 5) {
  for (let id = 45000000000 + digit; ; id += 10) if (slotOf(id, "g", 5) === slot) return String(id);
}

// Shared with the consumer, which replays the same draw: never edit one side.
// The last two also tell the byte order: a little-endian read gives 8 and 3.
const VECTORS = [
  { runId: "45689433892", group: "type-check", slots: 5, slot: 4 },
  { runId: "45689433893", group: "type-check", slots: 5, slot: 1 },
  { runId: "47012345678", group: "db-shape", slots: 2, slot: 0 },
  { runId: "47012345681", group: "db-shape", slots: 20, slot: 3 },
  { runId: "9007199254740993", group: "e2e-knobs", slots: 13, slot: 12 },
];

test("the slot is the one the fixed vectors name", () => {
  for (const { runId, group, slots, slot } of VECTORS) assert.equal(slotOf(runId, group, slots), slot, `${runId}:${group}`);
});

test("over 20,000 consecutive ids each of 5 slots gets a fifth, whatever the digit", () => {
  const counts = Array(5).fill(0);
  const byDigit = Array.from({ length: 10 }, () => Array(5).fill(0));
  for (let id = 45000000000; id < 45000020000; id++) {
    const slot = slotOf(id, "g", 5);
    counts[slot]++;
    byDigit[id % 10][slot]++;
  }
  for (const n of counts) assert.ok(Math.abs(n - 4000) < 200, `${counts}`);
  for (const row of byDigit) for (const n of row) assert.ok(Math.abs(n - 400) < 90, `${row}`);
});

test("two groups draw independently", () => {
  const cells = Array(25).fill(0);
  for (let id = 45000000000; id < 45000020000; id++) cells[slotOf(id, "a", 5) * 5 + slotOf(id, "b", 5)]++;
  const chi2 = cells.reduce((sum, n) => sum + (n - 800) ** 2 / 800, 0);
  assert.ok(chi2 < 51.2, `chi2 ${chi2} is past the 0.001 tail of 24 degrees of freedom`);
});

test("a slot is control, an experiment's, or idle", () => {
  const reg = { groups: [G], experiments: [inGroup("a", [1, 2])] };
  const answers = [0, 1, 2, 3].map((slot) => draw(idFor(slot), reg));
  assert.deepEqual(answers.map((r) => r.groups.g), ["control", "a", "a", "idle"]);
  assert.deepEqual(answers.map((r) => r.experiments), ["", ",a,", ",a,", ""]);
  for (const r of answers) assert.deepEqual([r.digit, r.experiment, r.reason], [5, "", "no live experiment holds this digit"]);
});

test("the digit experiment comes first, then the groups in registry order", () => {
  const h = { name: "h", slots: 2, control: [0] };
  let id = 45000000005;
  while (slotOf(id, "g", 5) !== 1 || slotOf(id, "h", 2) !== 1) id += 10;
  const experiments = [inGroup("in-g", [1]), inGroup("in-h", [1], { group: "h" }), onDigits("on-five", [5])];
  const r = draw(String(id), { groups: [h, G], experiments });
  assert.equal(r.experiment, "on-five");
  assert.equal(r.experiments, ",on-five,in-h,in-g,");
  assert.deepEqual(Object.entries(r.groups), [["h", "in-h"], ["g", "in-g"]]);
});

test("only a pull request with a creation time, off the control digits, is drawn", () => {
  const reg = { groups: [G], experiments: [inGroup("a", [1, 2, 3, 4])] };
  const none = (r) => assert.deepEqual([r.groups, r.experiments], [{}, ""]);
  for (const digit of [0, 1]) for (const slot of [0, 1]) none(draw(idFor(slot, digit), reg));
  none(draw(idFor(1, 7), { ...reg, control: [7] }));
  for (const event of ["push", "schedule", "merge_group"]) none(draw(idFor(1), reg, { event }));
  for (const createdAt of ["", "nope", undefined]) none(draw(idFor(1), reg, { createdAt }));
  none(draw("12a", reg));
});

test("a digit an avoided experiment holds is not drawn, even switched off, until it ends", () => {
  const reg = (end) => ({ groups: [{ ...G, avoids: ["busy"] }], experiments: [onDigits("busy", [5], { end }), inGroup("a", [1])] });
  assert.deepEqual(draw(idFor(1), reg(null)).groups, {});
  assert.equal(draw(idFor(1), reg(null)).experiments, ",busy,");
  const off = draw(idFor(1), reg(null), { off: "busy" });
  assert.deepEqual([off.groups, off.experiments], [{}, ""]);
  assert.equal(draw(idFor(1, 6), reg(null)).groups.g, "a", "a digit it does not hold is drawn");
  assert.equal(draw(idFor(1), reg("2026-12-09T00:00:00Z")).groups.g, "a");
  const grouped = { groups: [{ ...G, avoids: ["busy"] }], experiments: [{ ...onDigits("busy", [5]), group: "h" }, inGroup("a", [1])] };
  assert.equal(draw(idFor(1), grouped).groups.g, "a", "a group's experiment holds no digit to avoid");
});

test("the allocation in force at the run's creation decides the slot's holder", () => {
  const allocation = [{ from: START, slots: [1] }, { from: AT, slots: [2] }];
  const reg = { groups: [G], experiments: [inGroup("a", [], { allocation })] };
  assert.equal(draw(idFor(1), reg, { createdAt: "2026-12-10T11:59:59Z" }).groups.g, "a");
  assert.equal(draw(idFor(1), reg).groups.g, "idle");
  assert.equal(draw(idFor(2), reg).groups.g, "a");
});

test("a group with no live experiment gives no answer, not even control", () => {
  for (const extra of [{ start: "2026-12-11T00:00:00Z" }, { end: "2026-12-10T00:00:00Z" }]) {
    assert.deepEqual(draw(idFor(0), { groups: [G], experiments: [inGroup("a", [1], extra)] }).groups, {});
  }
  assert.deepEqual(draw(idFor(0), { groups: [G], experiments: [] }).groups, {});
});

test("a switched-off experiment answers off, and the group's control stays", () => {
  const reg = { groups: [G], experiments: [inGroup("a", [1]), inGroup("b", [2])] };
  const r = draw(idFor(1), reg, { off: "a" });
  assert.deepEqual([r.groups.g, r.experiments], ["off", ""]);
  assert.equal(draw(idFor(2), reg, { off: "a" }).groups.g, "b");
  assert.equal(draw(idFor(0), reg, { off: "a" }).groups.g, "control");
});

test("two holders need their exact set declared, else nobody gets an arm", () => {
  const experiments = [inGroup("a", [1, 2]), inGroup("b", [2, 3]), inGroup("c", [3])];
  const at = (slot, combinations, extra) => draw(idFor(slot), { groups: [{ ...G, combinations }], experiments }, extra);
  const both = at(2, [["b", "a"]]);
  assert.deepEqual([both.groups.g, both.experiments], ["a+b", ",a,b,"]);
  assert.equal(at(3, [["b", "a"]]).groups.g, "invalid");
  for (const combinations of [undefined, [], [["a", "b", "c"]], [["a"], ["b"]], "ab", [null, 3], [[{ toString: 5 }, { toString: 5 }]]]) {
    const r = at(2, combinations);
    assert.deepEqual([r.groups.g, r.experiments], ["invalid", ""]);
  }
  assert.equal(at(1, []).groups.g, "a", "a slot with one holder does not need a combination");
  assert.equal(at(2, [["a", "b"]], { off: "b" }).groups.g, "off");
});

test("a control slot stays control even when an experiment claims it", () => {
  const r = draw(idFor(0), { groups: [G], experiments: [inGroup("a", [0, 1])] });
  assert.deepEqual([r.groups.g, r.experiments], ["control", ""]);
});

test("an experiment with a group never holds a digit, whatever its group is", () => {
  for (const group of ["g", "missing", "", null, 4]) {
    const r = draw(idFor(3), { groups: [G], experiments: [{ ...onDigits("a", [5]), group }] });
    assert.deepEqual([r.experiment, r.experiments], ["", ""]);
  }
});

test("a malformed group gives no entry and a note; the digit and the other groups stand", () => {
  const bad = [
    null, 3, "g", [], {}, { ...G, name: "Bad Name" }, { ...G, name: 'x"\n' }, { ...G, name: 4 },
    ...[1, 21, 2.5, "5", null, undefined].map((slots) => ({ ...G, name: "bad", slots })),
    ...[[], [5], [-1], ["0"], 0, null, undefined].map((control) => ({ ...G, name: "bad", control })),
    ...["busy", [3], null].map((avoids) => ({ ...G, name: "bad", avoids })),
  ];
  for (const group of bad) {
    const experiments = [onDigits("d", [5]), inGroup("a", [1]), inGroup("z", [0, 1, 2, 3, 4], { group: "bad" })];
    const r = draw(idFor(1), { groups: [group, G], experiments });
    assert.deepEqual([r.experiment, r.experiments, r.groups], ["d", ",d,a,", { g: "a" }], JSON.stringify(group));
    assert.match(r.reason, /^assigned; group #1 not drawn: bad [a-z]+/);
    assert.doesNotMatch(r.reason, /["\n]/);
  }
});

test("a duplicated group name and an unknown group draw nothing, and say so", () => {
  const twice = draw(idFor(1), { groups: [G, { ...G, slots: 4 }], experiments: [onDigits("d", [5]), inGroup("a", [1])] });
  assert.deepEqual([twice.experiment, twice.groups], ["d", {}]);
  assert.equal(twice.reason, "assigned; group #1 not drawn: duplicate name; group #2 not drawn: duplicate name");
  const unknown = draw(idFor(1), { groups: [], experiments: [onDigits("d", [5]), inGroup("a", [1])] });
  assert.deepEqual([unknown.experiment, unknown.groups, unknown.reason], ["d", {}, "assigned; a names an unknown group"]);
});

test("an experiment with an invalid name never reaches a group's answer", () => {
  for (const name of ["x,\nexperiment=evil", "a b", "A", "", null]) {
    const r = draw(idFor(1), { groups: [G], experiments: [inGroup("a", [2]), inGroup(name, [1])] });
    assert.deepEqual([r.groups.g, r.experiments], ["idle", ""], JSON.stringify(name));
    assert.doesNotMatch(r.reason, /evil/);
  }
});

test("a repeated name never gives a run the same arm twice", () => {
  const twins = draw(idFor(1), { groups: [{ ...G, combinations: [["a", "a"]] }], experiments: [inGroup("a", [1]), inGroup("a", [1])] });
  assert.deepEqual([twins.groups.g, twins.experiments], ["invalid", ""]);
  const both = draw(idFor(1), { groups: [G], experiments: [onDigits("a", [5]), inGroup("a", [1])] });
  assert.equal(both.experiments, ",a,");
});

test("a group part that throws leaves the digit answer standing", () => {
  const experiments = [onDigits("d", [5]), inGroup("a", [1])];
  const boom = () => { throw new Error("boom"); };
  const group = { name: "g", control: [0], get slots() { return boom(); } };
  const one = draw(idFor(1), { groups: [group], experiments });
  assert.deepEqual([one.experiment, one.experiments, one.groups], ["d", ",d,", {}]);
  assert.match(one.reason, /^assigned; group #1 not drawn: it failed/);
  const all = assign({ runId: idFor(1), event: "pull_request", createdAt: AT, registry: { experiments, get groups() { return boom(); } } });
  assert.deepEqual([all.experiment, all.experiments, all.groups], ["d", ",d,", {}]);
});

test("no JSON registry makes it throw", () => {
  const junk = [null, 0, 7, "", "x", [], {}, [null], [[]], { toString: 5 }, [{ toString: 5 }], { name: "a", start: { toString: 5 } }];
  const run = (registry) => draw(idFor(1), { groups: [G], experiments: [inGroup("a", [1]), inGroup("b", [1])], ...registry });
  for (const j of junk) {
    assign({ runId: idFor(1), event: "pull_request", createdAt: AT, registry: j });
    for (const registry of [{ control: j }, { groups: j }, { groups: [j] }, { experiments: j }, { experiments: [j] }]) run(registry);
    for (const registry of [{ groups: [{ ...G, avoids: j }] }, { groups: [{ ...G, combinations: [j, [j], [j, j]] }] }]) run(registry);
    for (const key of ["group", "start", "end", "allocation"]) run({ experiments: [{ ...inGroup("a", [1]), [key]: j }, { ...onDigits("d", [5]), [key]: j }] });
    for (const key of ["from", "slots", "digits"]) run({ experiments: [inGroup("a", [1], { allocation: [{ from: START, slots: [1], [key]: j }] })] });
  }
});
