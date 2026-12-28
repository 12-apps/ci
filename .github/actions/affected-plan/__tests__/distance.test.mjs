/**
 * The distance cut (lib/distance.mjs), driven through the real CLI on a
 * throwaway repo: a wrong cut is green, so each rule is pinned by the list the
 * lane would run and the list it would not.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runBlock } from "../../../workflows/__tests__/run-block.mjs";
import { cutByDistance, importSteps } from "../lib/distance.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "plan.mjs");

/** `src/c0.ts` ← `c1` ← … ← `c<n>`, each a function calling the one before. */
const chain = (n) =>
  Object.fromEntries(
    Array.from({ length: n + 1 }, (_, i) => [
      `src/c${i}.ts`,
      i === 0 ? "export function f0() {\n  return 1;\n}\n" : `import { f${i - 1} } from "./c${i - 1}";\nexport function f${i}() {\n  return f${i - 1}();\n}\n`,
    ]),
  );
const testOf = (i) => `import { f${i} } from "./c${i}";\nf${i}();\n`;
const EDIT = { "src/c0.ts": "export function f0() {\n  return 2;\n}\n" };
/** Tests 1 to 5 steps from `src/c0.ts`, and one nothing here reaches. */
const LADDER = {
  ...chain(4),
  ...Object.fromEntries([0, 1, 2, 3, 4].map((i) => [`src/s${i + 1}.test.ts`, testOf(i)])),
  "src/other.ts": "export const other = 1;\n",
  "src/other.test.ts": 'import { other } from "./other";\nother;\n',
};
const S = (...steps) => steps.map((n) => `src/s${n}.test.ts`);

/** Base commit `files`, head commit `changes` (null deletes), and the plan of the head. */
function run({ files = LADDER, changes = EDIT, distance, lane = {}, top = {}, label = null, event = "", args = [] }) {
  const root = mkdtempSync(join(tmpdir(), "affected-plan-distance-"));
  const git = (...a) => spawnSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=T", ...a], { cwd: root, encoding: "utf8" }).stdout.trim();
  const put = (path, body) => {
    if (body === null) return rmSync(join(root, path));
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  };
  const config = {
    workspaces: [],
    ignore: String.raw`\.(md|sql)$`,
    sourceRoots: ["src"],
    ...top,
    lanes: { unit: { roots: ["src"], test: String.raw`\.test\.ts$`, ...lane, ...(distance === undefined ? {} : { distance }) } },
  };
  try {
    git("init", "-q", "-b", "main");
    put(".affected-plan.json", JSON.stringify(config));
    for (const [path, body] of Object.entries(files)) put(path, body);
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    for (const [path, body] of Object.entries(changes)) put(path, body);
    git("add", "-A");
    git("commit", "-qm", "head");
    const at = (name) => join(root, name);
    writeFileSync(at("out.txt"), "");
    writeFileSync(at("event.json"), JSON.stringify({ pull_request: { labels: label ? [{ name: label }] : [] } }));
    const result = spawnSync("node", [CLI, "--lane", "unit", "--base", base, "--out", "plan.json", ...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: event,
        GITHUB_EVENT_PATH: at("event.json"),
        WHOLE_SUITE_LABEL: "whole",
        GITHUB_OUTPUT: at("out.txt"),
        GITHUB_STEP_SUMMARY: "",
      },
    });
    const text = existsSync(at("plan.json")) ? readFileSync(at("plan.json"), "utf8") : null;
    return { code: result.status, err: result.stderr, base, text, plan: text && JSON.parse(text), out: readFileSync(at("out.txt"), "utf8") };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a test at the limit is kept, and one step past it is dropped and listed", () => {
  const { code, plan, err, out } = run({ distance: { maxSteps: 3 } });
  assert.equal(code, 0, err);
  assert.deepEqual(plan.tests, S(1, 2, 3));
  assert.deepEqual(plan.distance, {
    maxSteps: 3,
    applied: true,
    why: "2 of 5 selected test(s) are more than 3 import step(s) from the change",
    dropped: { "src/s4.test.ts": 4, "src/s5.test.ts": 5 },
  });
  assert.equal(plan.counts.selected, 3);
  assert.equal(plan.counts.dropped, 2);
  assert.deepEqual(Object.keys(plan.reasons), S(1, 2, 3));
  assert.match(out, /^count=3$/m);
  assert.match(err, /^\[affected-plan\] unit: distance cut at 3 step\(s\) — 3 of 5 test\(s\) kept, 2 dropped \(list in the plan artifact\)$/m);
});

test("the input hashes are the kept tests' only", () => {
  const { plan } = run({ distance: { maxSteps: 2 }, lane: { skipGreen: { globals: [] } } });
  assert.deepEqual(Object.keys(plan.inputs), S(1, 2));
});

test("the shortest of two paths decides", () => {
  const files = {
    ...chain(4),
    "src/wide.ts": 'import { f4 } from "./c4";\nimport { f0 } from "./c0";\nexport const wide = () => [f4(), f0()];\n',
    "src/wide.test.ts": 'import { wide } from "./wide";\nwide;\n',
    "src/other.test.ts": "export {};\n",
  };
  assert.deepEqual(run({ files, distance: { maxSteps: 1 } }).plan.distance.dropped, { "src/wide.test.ts": 2 });
});

/** `two.ts` reaches `hub` late, after `b` already did: that edge brings the walk nothing new. */
const lateEdge = (hub, hubTest) => ({
  ...chain(0),
  "src/g.ts": 'import { f0 } from "./c0";\nexport function g() {\n  return f0();\n}\n',
  "src/h.ts": 'import { g } from "./g";\nexport function h() {\n  return g();\n}\n',
  "src/two.ts": 'import { f0 } from "./c0";\nimport { h } from "./h";\nexport function p() {\n  return f0();\n}\nexport function q() {\n  return h();\n}\n',
  "src/a.ts": 'import { f0 } from "./c0";\nexport function a() {\n  return f0();\n}\n',
  "src/b.ts": 'import { a } from "./a";\nexport function b() {\n  return a();\n}\n',
  "src/hub.ts": `import { b } from "./b";\nimport { q } from "./two";\n${hub}`,
  "src/hub.test.ts": `import { hub } from "./hub";\n${hubTest}`,
  "src/other.test.ts": "export {};\n",
});

test("an edge that brings no new names counts", () => {
  const files = lateEdge("export function hub() {\n  return [b(), q()];\n}\n", "hub();\n");
  const { plan } = run({ files, distance: { maxSteps: 3 } });
  assert.deepEqual(plan.tests, ["src/hub.test.ts"]);
  assert.deepEqual(plan.distance.dropped, {});
  assert.deepEqual(run({ files, distance: { maxSteps: 2 } }).plan.distance.dropped, { "src/hub.test.ts": 3 });
});

test("an edge the walk skips, into a file already wholly affected, counts", () => {
  // `two.ts` is one step away, but its `q` is affected only through g → h, so
  // the walk follows two → hub after b has already made hub `*`. Counting only
  // the edges that added something would put hub at 3 (a → b → hub), not 2.
  const files = lateEdge("export const hub = [b(), q()];\n", "hub;\n");
  assert.deepEqual(run({ files, distance: { maxSteps: 0 } }).plan.distance.dropped, { "src/hub.test.ts": 3 });
});

test("a changed test, a routed test and a test with an unreadable import are at step 0", () => {
  const { plan, err } = run({
    files: {
      ...LADDER,
      "src/routed.test.ts": "export {};\n",
      "src/blind.test.ts": "const name = String(1);\nimport(name);\n",
      "schema.txt": "a\n",
    },
    // The far test's own edit is a comment: it seeds nothing, and is still a changed file.
    changes: { ...EDIT, "schema.txt": "b\n", "src/s5.test.ts": `// note\n${testOf(4)}` },
    top: { routes: [{ match: String.raw`^schema\.txt$`, entry: ["src/routed.test.ts"] }] },
    distance: { maxSteps: 0 },
  });
  assert.deepEqual(plan.tests, ["src/blind.test.ts", "src/routed.test.ts", "src/s5.test.ts"], err);
  assert.deepEqual(plan.distance.dropped, { "src/s1.test.ts": 1, "src/s2.test.ts": 2, "src/s3.test.ts": 3, "src/s4.test.ts": 4 });
});

test("a deferred edge is one step, and the importer's own walk goes on from it", () => {
  const files = {
    "src/lazy.ts": "export const lazyRoute = (load) => load;\n",
    "src/hours.ts": 'export const copy = "a";\n',
    "src/routes.ts": 'import { lazyRoute } from "./lazy";\nexport const HoursPage = lazyRoute(() => import("./hours"));\n',
    "src/app.ts": 'import { HoursPage } from "./routes";\nexport const app = () => HoursPage;\n',
    "src/app.test.ts": 'import { app } from "./app";\nconst at = "/x/hours";\napp(at);\n',
    "src/other.test.ts": "export {};\n",
  };
  const at = (maxSteps) => run({ files, changes: { "src/hours.ts": 'export const copy = "b";\n' }, lane: { deferredImports: ["lazyRoute"] }, distance: { maxSteps } }).plan;
  assert.deepEqual(at(2).distance.dropped, { "src/app.test.ts": 3 });
  assert.deepEqual(at(3).tests, ["src/app.test.ts"]);
});

test("a catalog key's edges count, from the catalog at step 0", () => {
  const pack = (a) => `export const COPY = {\n  open: "${a}",\n  busy: "b",\n};\n`;
  const files = {
    "src/pack.ts": pack("a"),
    "src/barrel.ts": 'export { COPY } from "./pack";\n',
    "src/use.ts": 'import { COPY } from "./barrel";\nexport function open() {\n  return COPY.open;\n}\n',
    "src/use.test.ts": 'import { open } from "./use";\nopen();\n',
    "src/other.test.ts": "export {};\n",
  };
  const { plan } = run({ files, changes: { "src/pack.ts": pack("z") }, lane: { keyedCatalogs: [String.raw`^src/pack\.ts$`] }, distance: { maxSteps: 2 } });
  assert.deepEqual(plan.affectedSymbols["src/pack.ts"], [".open"], "the keyed walk, not the ordinary one");
  assert.deepEqual(plan.distance.dropped, { "src/use.test.ts": 3 });
});

test("full reach: a changed, a deleted or a renamed path that matches keeps the whole selection", () => {
  const files = { ...LADDER, "db/old.sql": "select 1;\n", "elsewhere.sql": "select 3;\n" };
  const cases = {
    changed: [{ "db/old.sql": "select 2;\n" }, "db/old.sql"],
    deleted: [{ "db/old.sql": null }, "db/old.sql"],
    "renamed away": [{ "db/old.sql": null, "moved.sql": "select 1;\n" }, "db/old.sql"],
    "renamed into": [{ "elsewhere.sql": null, "db/new.sql": "select 3;\n" }, "db/new.sql"],
  };
  for (const [name, [change, file]] of Object.entries(cases)) {
    // Every `.sql` is ignored: the patterns read the diff before `ignore`.
    const { plan, err } = run({ files, changes: { ...EDIT, ...change }, distance: { maxSteps: 0, fullReach: ["^nothing$", "^db/"] } });
    const why = `${file} matches the full-reach pattern ^db/`;
    assert.deepEqual(plan.tests, S(1, 2, 3, 4, 5), name);
    assert.deepEqual(plan.distance, { maxSteps: 0, applied: false, why, dropped: {} }, name);
    assert.equal(plan.counts.dropped, 0, name);
    assert.ok(err.includes(`[affected-plan] unit: distance cut not applied — ${why}\n`), name);
  }
  const miss = run({ files, distance: { maxSteps: 0, fullReach: ["^db/"] } });
  assert.equal(miss.plan.distance.applied, true, "a pattern no changed path matches cuts as usual");
});

test("keep: a far test that matches stays at any distance, and the others are dropped", () => {
  const { code, plan, err, out } = run({ distance: { maxSteps: 2, keep: ["^nothing$", String.raw`^src/s5\.test\.ts$`] }, lane: { skipGreen: { globals: [] } } });
  assert.equal(code, 0, err);
  assert.deepEqual(plan.tests, S(1, 2, 5));
  assert.deepEqual(plan.distance, {
    maxSteps: 2,
    applied: true,
    why: "3 of 5 selected test(s) are more than 2 import step(s) from the change; 1 of them match a keep pattern",
    dropped: { "src/s3.test.ts": 3, "src/s4.test.ts": 4 },
  });
  assert.equal(plan.counts.dropped, 2);
  assert.deepEqual(Object.keys(plan.reasons), S(1, 2, 5));
  assert.deepEqual(Object.keys(plan.inputs), S(1, 2, 5), "a kept test has its input hash");
  assert.match(out, /^count=3$/m);
  assert.match(err, /distance cut at 2 step\(s\) — 3 of 5 test\(s\) kept, 2 dropped/);
});

test("keep adds no test to the selection, and changes nothing when no far test matches", () => {
  const plain = run({ distance: { maxSteps: 3 } });
  // One test nothing selected, one that is near anyway.
  const { plan } = run({ distance: { maxSteps: 3, keep: [String.raw`^src/other\.test\.ts$`, String.raw`^src/s1\.test\.ts$`] } });
  assert.deepEqual(plan.tests, S(1, 2, 3));
  assert.deepEqual({ ...plan, base: null }, { ...plain.plan, base: null });
});

test("keepGuards: a far test that walks the tree in code is kept and listed; a comment that names the walk does not count", () => {
  const files = {
    ...LADDER,
    "src/s3.test.ts": `// readdirSync(\n${testOf(2)}`,
    "src/s4.test.ts": `${testOf(3)}declare const readdirSync: (dir: string) => string[];\nreaddirSync("src");\n`,
    "src/s5.test.ts": `${testOf(4)}declare const readdirSync: (dir: string) => string[];\nreaddirSync("src");\n`,
  };
  const source = String.raw`\breaddirSync\(`;
  const { code, plan, err } = run({ files, distance: { maxSteps: 2, keepGuards: { source } }, lane: { skipGreen: { globals: [] } } });
  assert.equal(code, 0, err);
  assert.deepEqual(plan.tests, S(1, 2, 4, 5));
  assert.deepEqual(plan.distance, {
    maxSteps: 2,
    applied: true,
    why: "3 of 5 selected test(s) are more than 2 import step(s) from the change; 2 of them look like a guard over the whole repository",
    dropped: { "src/s3.test.ts": 3 },
    guarded: S(4, 5),
  });
  assert.deepEqual(Object.keys(plan.inputs), S(1, 2, 4, 5), "a kept test has its input hash");
  const looked = run({ files, distance: { maxSteps: 2, keep: [String.raw`^src/s4\.`], keepGuards: { source, except: ["src/s5.test.ts", "src/gone.test.ts"] } } }).plan;
  assert.deepEqual(looked.tests, S(1, 2, 4), "`except` takes a test out, and a path that is gone does nothing");
  assert.equal("guarded" in looked.distance, false, "a test `keep` holds is not listed as found by the rule");
});

test("keepGuards: a far test is kept up to hubSteps from a hub, and never selected by it", () => {
  // s5 → c4 → hub is two steps; s3 and s4 never reach the hub.
  const files = {
    ...LADDER,
    "src/hub.ts": 'import { other } from "./other";\nexport const hub = [other];\n',
    "src/c4.ts": 'import { f3 } from "./c3";\nimport { hub } from "./hub";\nexport function f4() {\n  return [f3(), hub];\n}\n',
    "src/hub.test.ts": 'import { hub } from "./hub";\nhub;\n',
  };
  const at = (hubSteps) => run({ files, distance: { maxSteps: 2, keepGuards: { source: "^nothing$", hubs: ["src/other.ts", "src/hub.ts"], hubSteps } } }).plan;
  assert.deepEqual(at(2).tests, S(1, 2, 5));
  assert.deepEqual(at(2).distance.guarded, S(5));
  assert.deepEqual(at(1).tests, S(1, 2));
});

test("keepGuards: a malformed setting fails the plan", () => {
  const cases = [
    [null, "distance.keepGuards must be an object"],
    [[], "distance.keepGuards must be an object"],
    [{}, "distance.keepGuards.source must be a regex string"],
    [{ source: "(" }, "distance.keepGuards.source does not compile"],
    [{ source: "a", hub: [] }, "distance.keepGuards has unknown key(s): hub"],
    [{ source: "a", hubs: "a.ts", hubSteps: 1 }, "distance.keepGuards.hubs must be an array of file paths"],
    [{ source: "a", except: [1] }, "distance.keepGuards.except must be an array of file paths"],
    [{ source: "a", hubs: ["a.ts"] }, "distance.keepGuards.hubSteps must be a whole number >= 0"],
    [{ source: "a", hubs: ["a.ts"], hubSteps: -1 }, "distance.keepGuards.hubSteps must be a whole number >= 0"],
  ];
  for (const [keepGuards, message] of cases) {
    const { code, err } = run({ distance: { maxSteps: 1, keepGuards } });
    assert.equal(code, 1, JSON.stringify(keepGuards));
    assert.ok(err.includes(message), err);
  }
});

test("a pull request carrying the whole-suite label is not cut, on a plan of any size", () => {
  const labelled = run({ distance: { maxSteps: 1 }, event: "pull_request", label: "whole" });
  assert.deepEqual(labelled.plan.tests, S(1, 2, 3, 4, 5));
  assert.equal(labelled.plan.distance.applied, false);
  assert.equal(labelled.plan.distance.why, "the pull request carries `whole`");
  const other = run({ distance: { maxSteps: 1 }, event: "pull_request", label: "deps" });
  assert.deepEqual(other.plan.tests, S(1));
});

test("the whole-suite refusal judges the selection before the cut", () => {
  const { "src/other.ts": _, "src/other.test.ts": __, ...files } = LADDER;
  for (const maxSteps of [1, 0]) {
    const { code, err, out } = run({ files, distance: { maxSteps }, event: "pull_request" });
    assert.equal(code, 1, `maxSteps ${maxSteps}`);
    // The selection's own reason, also when the cut dropped every test.
    assert.match(err, /refused a whole-suite plan::unit: every one of the 5 test file\(s\) selected \(5 test file\(s\) reach a changed symbol/);
    assert.equal(out, "");
  }
});

test("every test dropped is mode `none` with no shard, and the list is still written", () => {
  const { code, plan, out } = run({ distance: { maxSteps: 0 }, lane: { skipGreen: { globals: [] } }, event: "pull_request" });
  assert.equal(code, 0);
  assert.equal(plan.mode, "none");
  assert.deepEqual(plan.tests, []);
  assert.deepEqual(plan.reasons, {});
  assert.equal(plan.counts.shardTotal, 0);
  assert.deepEqual(Object.values(plan.distance.dropped), [1, 2, 3, 4, 5]);
  assert.match(out, /^mode=none\ncount=0\nshard-total=0\nshards=\[\]$/m);
});

test("no setting: the document is byte-identical to the one written before the cut existed", () => {
  const files = { "src/c0.ts": chain(0)["src/c0.ts"], "src/s1.test.ts": testOf(0) };
  const { text, base, err } = run({ files });
  assert.equal(text, `${JSON.stringify({
    lane: "unit",
    base,
    mode: "narrowed",
    why: "1 test file(s) reach a changed symbol across 1 changed file(s)",
    generatedFrom: "12-apps/ci .github/actions/affected-plan",
    counts: { changed: 1, routed: 0, affectedFiles: 2, graphFiles: 2, unresolved: 0, blindFiles: 0, tests: 1, selected: 1, shardTotal: 1 },
    changed: ["src/c0.ts"],
    affectedSymbols: { "src/c0.ts": ["f0"] },
    tests: ["src/s1.test.ts"],
    reasons: { "src/s1.test.ts": [{ importer: "src/s1.test.ts", imports: "src/c0.ts", line: 1, statement: 'import { f0 } from "./c0";' }] },
  }, null, 2)}\n`);
  assert.doesNotMatch(err, /distance cut/);
});

test("a plan that is not narrowed says it was not cut", () => {
  const none = run({ files: { ...LADDER, "a.md": "a\n" }, changes: { "a.md": "b\n" }, distance: { maxSteps: 3 } });
  assert.equal(none.plan.mode, "none");
  assert.deepEqual(none.plan.distance, { maxSteps: 3, applied: false, why: "the plan is `none`; only a narrowed plan is cut", dropped: {} });
});

test("an invalid setting fails the plan with its reason, before any plan is written", () => {
  const cases = [
    [null, /distance must be an object/],
    [[3], /distance must be an object/],
    [{}, /maxSteps must be a whole number/],
    [{ maxSteps: -1 }, /maxSteps must be a whole number/],
    [{ maxSteps: 1.5 }, /maxSteps must be a whole number/],
    [{ maxSteps: "3" }, /maxSteps must be a whole number/],
    [{ maxSteps: 3, fullReach: "^db/" }, /fullReach must be an array/],
    [{ maxSteps: 3, fullReach: null }, /fullReach must be an array/],
    [{ maxSteps: 3, fullReach: [1] }, /fullReach must be an array/],
    [{ maxSteps: 3, fullReach: ["("] }, /fullReach pattern does not compile/],
    [{ maxSteps: 3, keep: "^src/" }, /distance\.keep must be an array/],
    [{ maxSteps: 3, keep: null }, /distance\.keep must be an array/],
    [{ maxSteps: 3, keep: [1] }, /distance\.keep must be an array/],
    [{ maxSteps: 3, keep: ["("] }, /distance\.keep pattern does not compile/],
    [{ maxSteps: 3, fullreach: [] }, /unknown key\(s\): fullreach/],
  ];
  for (const [distance, reason] of cases) {
    const { code, err, plan } = run({ distance });
    assert.equal(code, 1, JSON.stringify(distance));
    assert.match(err, /::error title=affected-plan refused an invalid setting::unit: /);
    assert.match(err, reason);
    assert.equal(plan, null);
  }
  const gherkin = run({ distance: { maxSteps: 3 }, lane: { gherkin: { projects: [{ steps: ["src"], features: ["f"] }] } } });
  assert.equal(gherkin.code, 1);
  assert.match(gherkin.err, /cannot be combined with a gherkin block/);
});

test("a test whose distance is not known is kept, and never listed", () => {
  const { tests, distance } = cutByDistance({
    setting: { maxSteps: 1, fullReach: [], keep: [] },
    tests: ["near", "far", "unknown"],
    steps: new Map([["near", 1], ["far", 2]]),
    paths: [],
    label: null,
  });
  assert.deepEqual(tests, ["near", "unknown"]);
  assert.deepEqual(distance.dropped, { far: 2 });
});

test("importSteps takes the nearest seed and survives a cycle", () => {
  const hops = new Map([["a", new Set(["b"])], ["b", new Set(["c", "a"])], ["c", new Set(["d"])], ["z", new Set(["c"])]]);
  assert.deepEqual([...importSteps(["a", "z"], hops)].sort(), [["a", 0], ["b", 1], ["c", 1], ["d", 2], ["z", 0]]);
});

test("the job summary shows the log's own line", () => {
  const script = runBlock(readFileSync(join(HERE, "..", "action.yml"), "utf8"), "Summarise the plan");
  const summary = (text) => {
    const dir = mkdtempSync(join(tmpdir(), "affected-plan-summary-"));
    writeFileSync(join(dir, "plan.json"), text);
    const result = spawnSync("bash", ["-c", script], { cwd: dir, encoding: "utf8", env: { ...process.env, PLAN: "plan.json", LANE: "unit", GITHUB_STEP_SUMMARY: join(dir, "s.md") } });
    assert.equal(result.status, 0, result.stderr);
    const written = readFileSync(join(dir, "s.md"), "utf8");
    rmSync(dir, { recursive: true, force: true });
    return written;
  };
  for (const distance of [{ maxSteps: 3 }, { maxSteps: 3, fullReach: ["^src/"] }]) {
    const { err, text } = run({ distance });
    const line = /^\[affected-plan\] (unit: distance cut .*)$/m.exec(err)[1];
    assert.ok(summary(text).split("\n").includes(line), line);
  }
  assert.doesNotMatch(summary(run({}).text), /distance/);
});
