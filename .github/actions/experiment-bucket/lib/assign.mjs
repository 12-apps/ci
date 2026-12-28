// Which CI experiment, if any, a workflow run belongs to.
//
// A run's bucket is the last digit of its run id: ids are large, increasing
// integers, so the digit is close to uniform, and a re-run keeps its id, so it
// keeps its bucket. The consumer's registry names, per experiment, the digits
// it holds from a given moment on. A run that holds no live experiment's digit
// is control. Everything here fails OPEN: a registry this code cannot read puts
// the run in control, with a reason, and never fails the pipeline.
//
// A registry may also declare GROUPS (future-pay FUT-6297): each group draws
// every eligible run again, on its own, into one of its slots, so experiments
// that do not touch each other share the same runs. A group has its own control
// slots. Whatever a group holds, the digit answer above does not change.
//
// The registry's control digits are drawn by no group, unless the group says
// `"crossed": true` (future-pay FUT-8949): an arm missing from the digit
// experiments' control would bias their read on every job both of them touch.
import { createHash } from "node:crypto";

const NAME = /^[a-z0-9][a-z0-9-]*$/;

/** The run's bucket: the last decimal digit of its id. */
export function digitOf(runId) {
  const s = String(runId ?? "").trim();
  if (!/^\d+$/.test(s)) return null;
  return Number(s[s.length - 1]);
}

const time = (v) => {
  if (v === null || v === undefined || v === "") return null;
  try {
    const t = Date.parse(v);
    return Number.isNaN(t) ? undefined : t;
  } catch {
    return undefined; // a parsed object whose `toString` is not a function
  }
};

function liveAt(experiment, at) {
  const start = time(experiment?.start);
  const end = time(experiment?.end);
  if (start === null || start === undefined || end === undefined || at < start) return false;
  return end === null || at < end;
}

/** The list under `key` in the allocation step in force at `at`, or []. */
function heldAt(experiment, at, key) {
  if (!liveAt(experiment, at)) return [];
  let current = [];
  const steps = Array.isArray(experiment.allocation) ? experiment.allocation : [];
  for (const step of steps) {
    const from = time(step?.from);
    if (from === null || from === undefined || from > at) continue;
    current = Array.isArray(step[key]) ? step[key] : [];
  }
  return current;
}

/** The digits an experiment holds at `at` (ms), or [] when it is not live. */
export function digitsAt(experiment, at) {
  return heldAt(experiment, at, "digits").filter((d) => Number.isInteger(d) && d >= 0 && d <= 9);
}

/** The run's slot in a group: the first 4 bytes of sha256("<run id>:<group>"), big endian, modulo `slots`. */
export function slotOf(runId, group, slots) {
  return createHash("sha256").update(`${String(runId).trim()}:${group}`).digest().readUInt32BE(0) % slots;
}

const listOf = (v) => (Array.isArray(v) ? v : []);
const controlDigitsOf = (registry) => (Array.isArray(registry.control) ? registry.control : [0, 1]);
const offNames = (off) => new Set(String(off).split(/[\s,]+/).filter(Boolean));
const validName = (e) => typeof e?.name === "string" && NAME.test(e.name);
// Even with an unusable group name: a group's experiment never holds a digit.
const inGroup = (e) => e.group !== undefined;

/** Whether a group also draws the registry's control digits. */
const isCrossed = (group) => group?.crossed === true;

/** What is wrong with a group's declaration, or '' when it can be drawn. */
function groupFault(group, all) {
  if (!validName(group)) return "bad name";
  if (all.filter((g) => g?.name === group.name).length > 1) return "duplicate name";
  const { slots, control, avoids = [], crossed = false } = group;
  if (!Number.isInteger(slots) || slots < 2 || slots > 20) return "bad slots";
  if (!Array.isArray(control) || !control.length || !control.every((s) => Number.isInteger(s) && s >= 0 && s < slots)) return "bad control";
  // Drawing past an unreadable `avoids` could treat a run it must leave alone.
  if (!Array.isArray(avoids) || !avoids.every((n) => typeof n === "string")) return "bad avoids";
  if (typeof crossed !== "boolean") return "bad crossed";
  return "";
}

/** One group's answer for a run: {answer, arms}, or null when it does not draw the run. */
function drawGroup({ group, runId, digit, at, experiments, offSet }) {
  const avoided = experiments.some((e) => !inGroup(e) && listOf(group.avoids).includes(e.name) && digitsAt(e, at).includes(digit));
  if (avoided) return null;
  const live = experiments.filter((e) => e.group === group.name && liveAt(e, at));
  if (!live.length) return null;
  const untreated = (answer) => ({ answer, arms: [] });
  const slot = slotOf(runId, group.name, group.slots);
  if (group.control.includes(slot)) return untreated("control");
  const names = live.filter((e) => heldAt(e, at, "slots").includes(slot)).map((e) => e.name);
  if (!names.length) return untreated("idle");
  if (names.length > 1) {
    const key = JSON.stringify([...names].sort());
    const declared = new Set(names).size === names.length && listOf(group.combinations).some((c) => Array.isArray(c) && c.every((n) => typeof n === "string") && JSON.stringify([...c].sort()) === key);
    if (!declared) return untreated("invalid");
  }
  if (names.some((n) => offSet.has(n))) return untreated("off");
  return { answer: names.join("+"), arms: names };
}

/** Every group's answer for a run, in registry order, and notes on what could not be drawn. */
function drawGroups({ runId, event, createdAt, registry, off = "" }) {
  const drawn = { entries: [], notes: [] };
  const digit = digitOf(runId);
  if (digit === null || event !== "pull_request" || !registry || typeof registry !== "object") return drawn;
  const at = time(createdAt);
  if (at === null || at === undefined) return drawn;
  const groups = listOf(registry.groups);
  // A control digit is for the crossed groups alone: the others neither answer nor leave a note there.
  const onControl = controlDigitsOf(registry).includes(digit);
  if (onControl && !groups.some(isCrossed)) return drawn;
  if (registry.groups !== undefined && !Array.isArray(registry.groups)) drawn.notes.push("groups is not a list");
  const experiments = listOf(registry.experiments).filter(validName);
  const offSet = offNames(off);
  // Positions, not names, in the notes: a bad name is arbitrary text in a log line.
  groups.forEach((group, i) => {
    if (onControl && !isCrossed(group)) return;
    try {
      const fault = groupFault(group, groups);
      if (fault) return void drawn.notes.push(`group #${i + 1} not drawn: ${fault}`);
      const result = drawGroup({ group, runId, digit, at, experiments, offSet });
      if (result) drawn.entries.push({ group: group.name, ...result });
    } catch {
      drawn.notes.push(`group #${i + 1} not drawn: it failed`);
    }
  });
  if (onControl) return drawn;
  for (const e of experiments) {
    if (inGroup(e) && liveAt(e, at) && !groups.some((g) => g?.name === e.group)) drawn.notes.push(`${e.name} names an unknown group`);
  }
  return drawn;
}

const ACTIONS = ["kept", "reverted"];

/**
 * The outcomes a registry records, for the log line alone: {list, notes}, the
 * list as "<name>:<action>" in registry order. An experiment gets its
 * `outcome` in the commit that applies the decision, so the registry of a
 * run's own tree tells what that run carries. Total over any parsed JSON.
 */
export function outcomesOf(registry) {
  const list = [];
  const notes = [];
  const experiments = listOf(registry?.experiments);
  const seen = new Set();
  const twice = new Set();
  for (const e of experiments) (seen.has(e?.name) ? twice : seen).add(e?.name);
  experiments.forEach((e, i) => {
    if (e?.outcome === undefined || e.outcome === null) return;
    // Positions and not text, as in the groups' notes.
    const leftOut = (why) => void notes.push(`experiment #${i + 1} left out: ${why}`);
    if (!validName(e)) return leftOut("bad name");
    if (twice.has(e.name)) return leftOut("duplicate name");
    if (!ACTIONS.includes(e.outcome.action)) return leftOut("bad outcome");
    list.push(`${e.name}:${e.outcome.action}`);
  });
  return { list, notes };
}

/**
 * The digit draw, then every group's own draw.
 *
 * @param {object} p
 * @param {string|number} p.runId
 * @param {string} p.event          github.event_name
 * @param {string} p.createdAt      the run's created_at (ISO)
 * @param {object|null} p.registry  the parsed registry, or null when unreadable
 * @param {string} [p.off]          names switched off, separated by spaces or commas
 * @returns {{digit: number|null, experiment: string, reason: string, groups: Object<string, string>, experiments: string}}
 *   `experiment` is the digit experiment alone. `groups` is each drawing
 *   group's answer: control | idle | off | invalid | <name>[+<name>...].
 *   `experiments` is every arm the run is in, as ",a,b,", or ''.
 */
export function assign(run) {
  const answer = assignDigit(run);
  let drawn;
  try {
    drawn = drawGroups(run);
  } catch {
    drawn = { entries: [], notes: ["groups not drawn: they failed"] };
  }
  const arms = [...new Set([answer.experiment, ...drawn.entries.flatMap((e) => e.arms)])].filter(Boolean);
  return {
    ...answer,
    reason: [answer.reason, ...drawn.notes].join("; "),
    groups: Object.fromEntries(drawn.entries.map((e) => [e.group, e.answer])),
    experiments: arms.length ? `,${arms.join(",")},` : "",
  };
}

function assignDigit({ runId, event, createdAt, registry, off = "" }) {
  const digit = digitOf(runId);
  const control = (reason) => ({ digit, experiment: "", reason });
  if (digit === null) return control("no run id");
  if (event !== "pull_request") return control(`event ${event} is always control`);
  if (!registry || typeof registry !== "object") return control("no registry");
  const at = time(createdAt);
  if (at === null || at === undefined) return control("no run creation time");
  if (controlDigitsOf(registry).includes(digit)) return control("control digit");
  const offSet = offNames(off);
  const holders = [];
  for (const e of listOf(registry.experiments)) {
    if (!validName(e) || inGroup(e)) continue;
    if (!digitsAt(e, at).includes(digit)) continue;
    if (offSet.has(e.name)) return control(`${e.name} is switched off`);
    holders.push(e.name);
  }
  if (holders.length > 1) return control(`digit ${digit} is held by ${holders.join(" and ")}; registry invalid`);
  if (holders.length === 0) return control("no live experiment holds this digit");
  return { digit, experiment: holders[0], reason: "assigned" };
}
