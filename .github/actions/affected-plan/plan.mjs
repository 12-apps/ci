#!/usr/bin/env node
/* global process */
/**
 * `affected-plan` — produce THE list of test files a lane will run.
 *
 * The list is the point. A plan job that answers only "how many shards?" and a
 * test lane that re-derives its own selection are two implementations of the
 * same decision, and they drift: the plan can say one thing while the lane runs
 * another, and nothing compares them. Here the plan job writes an explicit list
 * of files, publishes it as an artifact, and the lane runs exactly that list.
 * There is one selection per run, and it is reviewable before it executes.
 *
 * Usage:
 *   node plan.mjs --lane unit --base <ref> --config .affected-plan.json --out plan.json
 *
 * Outputs (GITHUB_OUTPUT): mode, count, shard-total, shards, plan-file
 * Exit code is 0 for every outcome including the full-suite fallback — a plan
 * is a decision, not a verdict, and a non-zero exit here would fail the lane
 * for the crime of being asked.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { databaseFacts, databaseInputRoutes, databaseRoutes } from "./lib/database.mjs";
import { cutByDistance, distanceLine, distanceSetting, guardTest, uncut } from "./lib/distance.mjs";
import { explainByChange, explainByTest } from "./lib/explain.mjs";
import { gherkinFeatures } from "./lib/gherkin.mjs";
import { globalInputs, INPUTS_VERSION, testInputs, treeIndex } from "./lib/inputs.mjs";
import { fileKeys, keyedChange, keyPatterns, wiringOf } from "./lib/keys.mjs";
import { buildGraph, checkDeclaredImports, listSourceFiles, loadPackages, stripComments } from "./lib/modules.mjs";
import { entriesForMatches } from "./lib/occurrences.mjs";
import { selectAffected } from "./lib/select.mjs";
import { wholeSuiteApproval } from "./lib/whole-suite-label.mjs";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};

const repoRoot = resolve(arg("repo-root", process.cwd()));
const lane = arg("lane", "unit");
const base = arg("base", "origin/main");
const configPath = resolve(repoRoot, arg("config", ".affected-plan.json"));
const outPath = resolve(repoRoot, arg("out", `affected-plan.${lane}.json`));
const positiveInteger = (value, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) && number >= 1 ? Math.floor(number) : fallback;
};
const maxShards = positiveInteger(arg("max-shards", "4"), 4);
const perShard = positiveInteger(arg("min-tests-per-shard", "40"), 40);
// Per-file attribution in the LOG. The plan artifact always carries `reasons`;
// this decides whether a reader has to download it to see them. Default ON:
// the failure this whole action exists to prevent is a selection nobody can
// argue with, and the cost of the cure is some lines in a log nobody reads
// unless a lane looks wrong.
const explain = arg("explain", "true") !== "false";
// FUT-4549: where the per-test input hashes read their blobs — the pull
// request's head, so a merge to main that the PR did not make retires nothing.
// Empty (off a pull request, or an old caller) reads the checkout's HEAD.
const inputsRef = arg("inputs-ref", "") || "";

// A tree listing outgrows execFileSync's 1 MiB default: future-pay's `git
// ls-files` crossed it on 2026-11-07 and every plan that reached the database
// routes died with ENOBUFS. Same ceiling as lib/inputs.mjs's tree index.
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const git = (args) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER }).trim();

// Declared before the first emit(), which reads it.
let distance = null;

let config;
try {
  config = JSON.parse(readFileSync(configPath, "utf8"));
} catch (error) {
  console.error(`[affected-plan] cannot read ${configPath}: ${error.message}`);
  console.error("[affected-plan] falling back to the FULL suite (refused on a pull request) — a missing config must never narrow a lane.");
  emit({ mode: "full", tests: [], why: "no readable affected-plan config", stats: {}, symbols: {}, reasons: {} });
  process.exit(0);
}

const laneConfig = config.lanes?.[lane];
if (!laneConfig) {
  console.error(`[affected-plan] no lane "${lane}" in ${configPath} — running the FULL suite (refused on a pull request).`);
  emit({ mode: "full", tests: [], why: `lane "${lane}" is not configured`, stats: {}, symbols: {}, reasons: {} });
  process.exit(0);
}

try {
  distance = distanceSetting(laneConfig);
} catch (error) {
  console.error(`::error title=affected-plan refused an invalid setting::${lane}: ${error.message}`);
  process.exit(1);
}

/** Expand `apps/*` style workspace globs to the directories that exist. */
const expandWorkspaces = () => {
  const out = [];
  for (const pattern of config.workspaces ?? []) {
    if (!pattern.includes("*")) {
      if (existsSync(resolve(repoRoot, pattern))) out.push(pattern);
      continue;
    }
    const prefix = pattern.slice(0, pattern.indexOf("*")).replace(/\/$/, "");
    let entries = [];
    try {
      entries = readdirSync(resolve(repoRoot, prefix), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) if (entry.isDirectory()) out.push(`${prefix}/${entry.name}`);
  }
  return out;
};

const dirs = expandWorkspaces();
const rx = (source) => (source ? new RegExp(source) : null);
const ignoreRe = rx(config.ignore);
// A lane may ignore MORE than the repo-wide set. Prisma migrations are the
// motivating case: they decide what the integration lane runs against a real
// database, and they cannot reach a unit test, which mocks the client. One
// global list cannot say both, so a lane may add to it — never subtract, since
// a lane that ignores something the repo counts is a lane that can go green on
// a change nothing looked at.
const laneIgnoreRe = rx(laneConfig.ignore);

/**
 * What the graph can trace directly.
 *
 * `source` replaces the old `untraceable` rule, and inverts it. `untraceable`
 * was a negative lookahead — "anything that is not a workspace .ts file" — so
 * it swept up every JSON, every migration, every root script, and answered each
 * with the whole suite. This states the positive instead: these extensions,
 * under these roots. A path that is neither source, nor ignored, nor routed is
 * UNCLASSIFIED, and the action exits non-zero naming it.
 */
const sourceRe = rx(config.source ?? String.raw`\.(ts|tsx|js|jsx|mjs|cjs)$`);
const sourceRoots = config.sourceRoots ?? ["apps", "packages"];
const isSource = (f) =>
  Boolean(sourceRe?.test(f)) && sourceRoots.some((r) => f === r || f.startsWith(`${r}/`));

/**
 * Codegen inputs, routed to the source file that carries their whole effect.
 * Lane entries are appended to the repo-wide ones, so a lane can add a route
 * without restating the shared set.
 */
const routes = [...(config.routes ?? []), ...(laneConfig.routes ?? [])].map((r) => ({
  match: rx(r.match),
  entry: r.entry ? (Array.isArray(r.entry) ? r.entry : [r.entry]) : null,
  command: r.command ?? null,
  keys: r.keys ?? null,
}));

/**
 * Some inputs cannot name their entry in a regex.
 *
 * A catalog bump is the case: the changed path is `pnpm-workspace.yaml`, and
 * the files that carry its effect are whichever source files import the
 * packages whose PINS moved — knowable only by reading the diff. So a route may
 * name a `command` instead of an `entry`, run once with every matching path,
 * printing one entry file per line.
 *
 * A command that fails, or prints nothing for paths it claimed, leaves those
 * paths unrouted — and therefore UNCLASSIFIED, which stops the run. That is
 * deliberate: the failure mode a silent empty produces here is a lane that
 * skips the very tests the bump was supposed to reach.
 */
let commandRoutes = null;
// Resolved on FIRST USE, not at module scope: `changed`, `deleted` and
// `mergeBase` are computed further down, and `routeOf` is only ever reached
// from inside selectAffected, which runs after all three exist.
const resolveCommandRoutes = () => {
  if (commandRoutes) return commandRoutes;
  commandRoutes = new Map();
  const all = [...changed, ...deleted];
  for (const r of routes) {
    if (!r.command || !r.match) continue;
    const hit = all.filter((f) => r.match.test(f));
    if (hit.length === 0) continue;
    let out = "";
    try {
      out = execFileSync("bash", ["-e", "-o", "pipefail", "-c", `${r.command} ${hit.map((f) => JSON.stringify(f)).join(" ")}`], {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...process.env, AFFECTED_PLAN_BASE: mergeBase, AFFECTED_PLAN_LANE: lane },
      });
    } catch (error) {
      console.error(`::warning::route command failed for ${hit.length} path(s); they stay unclassified — ${error.message}`);
      continue;
    }
    const entries = out.split("\n").map((x) => x.trim()).filter(Boolean);
    if (entries.length === 0) continue;
    for (const f of hit) commandRoutes.set(f, entries);
  }
  return commandRoutes;
};

const testRe = rx(laneConfig.test);
const excludeRe = rx(laneConfig.exclude);
const isTest = (f) => Boolean(testRe?.test(f)) && !(excludeRe?.test(f) ?? false);
/** The lane's whole inventory: every test file under its roots. One definition, two readers. */
const laneInventory = () => [...new Set(listSourceFiles(repoRoot, laneConfig.roots ?? dirs).filter(isTest))].sort();

// `--inventory true` (FUT-6961): no diff and no selection. The plan names the
// lane's WHOLE inventory, so a full run can deal it onto legs by measured time
// (lane-timings `size`) instead of a runner's count-based `--shard`. It is the
// full run's list and nothing else's: on a pull request it is refused here, as
// emit() refuses any whole plan there.
if (arg("inventory", "false") === "true") {
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    console.error(`::error title=affected-plan refused an inventory plan::${lane}: an inventory plan is the full run's, never a pull request's.`);
    process.exit(1);
  }
  const all = laneInventory();
  emit({
    mode: "full",
    enumerated: true,
    tests: all,
    why: `the lane's whole inventory (${all.length} test file(s)), enumerated for a full run`,
    stats: { inventory: all.length },
    symbols: {},
    reasons: {},
  });
  process.exit(0);
}

/**
 * `gherkin: { calls, projects: [{ steps, features }] }` — step files are
 * lists of `Given(…)` calls, bracketed one definition at a time, and the plan
 * names the features that speak a reached one (lib/gherkin.mjs).
 */
const gherkin = laneConfig.gherkin
  ? { calls: laneConfig.gherkin.calls ?? ["Given", "When", "Then", "Step"], projects: laneConfig.gherkin.projects ?? [] }
  : null;
if (gherkin && gherkin.projects.length === 0) {
  // A block with no projects would select no feature for any step file —
  // silently. Refuse to narrow instead.
  console.error(`::error::affected-plan (${lane}): the gherkin block names no projects — planning the full suite.`);
  emit({ mode: "full", tests: [], why: "the gherkin block names no projects", stats: {}, symbols: {}, reasons: {} });
  process.exit(0);
}

/**
 * Migrations and schema files, when the config has a `database` block, are
 * routed by what they change in the DATABASE (lib/database.mjs) rather than
 * by a regex route to the client entry — which every database test loads, so
 * that route selected all of them for any migration at all. The database
 * router owns those paths outright: a regex route that also matches one is
 * not consulted, or it would widen the answer straight back.
 */
let database = null;
// Both router runs — this one and the input hashes' below — read the same
// source files; one store between them, so each file is read and indexed once.
const databaseMemo = databaseFacts();
const resolveDatabase = () => {
  if (database || !config.database) return database;
  const tracked = git(["ls-files"]).split("\n").filter(Boolean);
  database = databaseRoutes({
    repoRoot,
    config: config.database,
    lane,
    changed,
    deleted,
    readBase,
    trackedFiles: tracked,
    sourceFiles: listSourceFiles(repoRoot, laneConfig.roots ?? dirs),
    isTest,
    facts: databaseMemo,
  });
  for (const [file, why] of database.problems) console.error(`::error::affected-plan (${lane}): ${file} ${why}`);
  for (const [file, route] of database.routes)
    console.error(`[database] ${file} → ${route.entries.length} entr${route.entries.length === 1 ? "y" : "ies"} — ${route.why}`);
  return database;
};

/**
 * Seeded DATA, routed by the keys of the records a change touches
 * (lib/keys.mjs). A `keys` route owns its paths outright, like the database
 * router: an `entry` route matching the same file is not consulted.
 *
 *   { "match": "^tests/e2e/helpers/.+\\.mjs$",
 *     "keys": { "search": "^(apps|tests/e2e)/", "logic": "records" } }
 *
 * `search` bounds where a key is looked for (source files for the walk, any
 * other tracked file — a `.feature` — for the plan's `keys` report). `logic`
 * says what a change OUTSIDE any record means: `"records"` (every key the file
 * holds — a seeder only reaches its own rows), a list of entries (a script the
 * runner launches by path, which the graph cannot see: route it to the runner),
 * or, by default, the file itself as ordinary source. `unnamed` says what a
 * record NO test names means: by default the file is traced as source (a test
 * may read the whole table); `"none"` is for a caller that has checked no test
 * imports the file, so a row nobody names is a row nobody observes.
 */
let keyed = null;
const keyRouteOf = (file) => routes.find((r) => r.keys && r.match?.test(file)) ?? null;
let tracked = null;
const trackedFiles = () => (tracked ??= new Set(git(["ls-files"]).split("\n").filter(Boolean)));

/** Every file in `route` that imports `file`, transitively (relative specifiers). */
const importersWithin = (file, route) => {
  const family = [...trackedFiles()].filter((f) => route.match.test(f));
  const importsOf = new Map();
  for (const f of family) {
    let text = "";
    try {
      text = readFileSync(join(repoRoot, f), "utf8");
    } catch {
      continue;
    }
    const targets = new Set();
    for (const m of text.matchAll(/(?:from\s*|import\(\s*|require\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
      const b = join(dirname(f), m[1]);
      for (const cand of [b, `${b}.mjs`, `${b}.js`, `${b}.ts`, `${b}.json`]) if (family.includes(cand)) targets.add(cand);
    }
    importsOf.set(f, targets);
  }
  const out = new Set();
  const queue = [file];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const [f, targets] of importsOf) if (targets.has(cur) && !out.has(f) && f !== file) {
      out.add(f);
      queue.push(f);
    }
  }
  return [...out].sort();
};

const resolveKeys = () => {
  if (keyed) return keyed;
  keyed = new Map();
  const hit = [...changed, ...deleted].filter((f) => keyRouteOf(f));
  if (hit.length === 0) return keyed;
  const tracked = git(["ls-files"]).split("\n").filter(Boolean);
  const sources = listSourceFiles(repoRoot, laneConfig.roots ?? dirs);
  const texts = new Map();
  const textOf = (f) => {
    if (!texts.has(f)) {
      try {
        texts.set(f, readFileSync(join(repoRoot, f), "utf8"));
      } catch {
        texts.set(f, null);
      }
    }
    return texts.get(f);
  };
  const codeOf = (f) => {
    const t = textOf(f);
    return t === null ? null : stripComments(t);
  };
  for (const file of hit) {
    const route = keyRouteOf(file);
    const opts = route.keys;
    const head = deleted.includes(file) ? null : textOf(file);
    const base = readBase(file);
    const diff = git(["diff", "-U0", mergeBase, "HEAD", "--", file]);
    let change = keyedChange({ base, head, diff });
    let logicLines = null;
    const via = [];
    if (change.kind === "logic") {
      // A line that imports a sibling seeder, or calls what it imported from
      // one, is about that sibling's records (lib/keys.mjs wiringOf).
      const sibling = (spec) => {
        if (!spec.startsWith(".")) return null;
        const b = join(dirname(file), spec);
        for (const c of [b, `${b}.mjs`, `${b}.js`, `${b}.ts`, `${b}.json`]) if (keyRouteOf(c) && trackedFiles().has(c)) return c;
        return null;
      };
      const h = wiringOf(head, change.lines.filter((l) => l > 0), sibling);
      const b = wiringOf(base, change.lines.filter((l) => l < 0).map((l) => -l), sibling);
      const siblings = [...new Set([...h.wired.values(), ...b.wired.values()].flat())];
      const found = fileKeys(...siblings.map((f) => textOf(f)));
      const rest = [...h.rest, ...b.rest.map((l) => -l)];
      if (siblings.length > 0 && found.keys.length + found.props.length === 0) {
        // Wired to a helper with no records of its own (an encryption helper):
        // that is logic, and stays so.
      } else if (siblings.length > 0) {
        via.push(...siblings);
        change = rest.length > 0
          ? { ...change, lines: rest, keys: [...new Set([...change.keys, ...found.keys])], props: [...new Set([...change.props, ...found.props])] }
          : { kind: "keys", keys: [...new Set([...change.keys, ...found.keys])].sort(), props: [...new Set([...change.props, ...found.props])].sort() };
      }
    }
    if (change.kind === "logic" && opts.logic === "records") {
      // Logic in a seeder reaches the rows it seeds: its own, and those of
      // every file in the same route that imports it — `seedHistory(db, id)`
      // is keyed by the caller that passes `id`. With no keys anywhere in the
      // chain (an encryption helper), it is plain logic, traced as source.
      const chain = [file, ...importersWithin(file, route)];
      const found = fileKeys(base, ...chain.map((f) => textOf(f)));
      if (found.keys.length + found.props.length > 0) {
        logicLines = change.lines;
        change = {
          kind: "keys",
          keys: [...new Set([...change.keys, ...found.keys])].sort(),
          props: [...new Set([...change.props, ...found.props])].sort(),
          chain,
        };
      }
    }
    const asLogic = (why, extra = {}) => {
      const entries = Array.isArray(opts.logic) ? opts.logic : [file];
      keyed.set(file, { entries, report: { kind: "logic", why, entries, ...extra } });
    };
    if (change.kind === "none") {
      keyed.set(file, { entries: [], report: { kind: "none", why: "only comments or whitespace moved" } });
      continue;
    }
    if (change.kind === "logic") {
      asLogic(`setup logic changed outside any record (line ${change.lines.map(Math.abs).slice(0, 4).join(", ")})`, { lines: change.lines });
      continue;
    }
    const searchRe = rx(opts.search);
    const inScope = (f) => f !== file && !keyRouteOf(f) && (!searchRe || searchRe.test(f));
    const specs = keyPatterns(change);
    const entries = entriesForMatches({ files: sources.filter(inScope), textOf: codeOf, isTest, specs });
    const textSpecs = specs.filter((sp) => !sp.codeOnly);
    const hits = tracked.filter((f) => inScope(f) && !isSource(f) && textSpecs.some((sp) => sp.re.test(textOf(f) ?? "")));
    if (entries.length === 0 && hits.length === 0 && opts.unnamed === "none") {
      // The caller has made "no test reads this table except by key" a checked
      // fact (seeders only the provisioner imports): a row no test names is a
      // row no test observes.
      keyed.set(file, {
        entries: [],
        report: { kind: "unnamed", why: `no test names any of its keys (${change.keys.slice(0, 3).join(", ")})`, keys: change.keys, props: change.props, entries: [], hits: [] },
      });
      continue;
    }
    if (entries.length === 0 && hits.length === 0) {
      asLogic(
        change.keys.length + change.props.length === 0
          ? "setup logic in a file that holds no records — traced as source"
          : `no test names any of its keys (${change.keys.slice(0, 3).join(", ")}) — traced as source, since a test may read the whole table`,
        { keys: change.keys, props: change.props },
      );
      continue;
    }
    keyed.set(file, {
      entries,
      report: {
        kind: "keys",
        why: `${logicLines ? `setup logic in a seeder: every record its chain seeds (${change.chain.join(", ")})` : via.length > 0 ? `records, and the seeders it wires in (${via.join(", ")})` : "records changed"} — ${change.keys.length} key(s), ${change.props.length} name(s)`,
        keys: change.keys,
        props: change.props,
        entries,
        hits,
      },
    });
  }
  for (const [file, { report }] of keyed)
    console.error(`[keys] ${file} → ${report.kind}: ${report.why}${report.entries ? ` → ${report.entries.length} entr${report.entries.length === 1 ? "y" : "ies"}` : ""}${report.hits?.length ? `, ${report.hits.length} other file(s)` : ""}`);
  return keyed;
};

const routeOf = (file) => {
  const keyRoute = resolveKeys().get(file);
  if (keyRoute) return { entries: keyRoute.entries };
  const db = resolveDatabase();
  if (db?.handles(file)) {
    // A problem (an undeclared migration) leaves the path UNROUTED, so it is
    // unclassified and the plan stops in red — never routed to "everything".
    const route = db.routes.get(file);
    return route ? { entries: route.entries } : [];
  }
  // A setup/config is loaded by the runner, not by every test. Its complete
  // dependency set therefore seeds every lane test directly, even outside
  // sourceRoots. Database paths keep their more precise routing above: a
  // deliberately wide migration hash must not undo domain-aware selection.
  if (isGlobalChange(file)) {
    globalChanges.add(file);
    return { entries: globalTests };
  }
  const out = [...(resolveCommandRoutes().get(file) ?? [])];
  for (const r of routes) if (r.entry && r.match?.test(file)) out.push(...r.entry);
  return [...new Set(out)];
};

/**
 * `@/x` resolves against the workspace that OWNS the importing file, so the
 * alias table is computed per file rather than once for the repo.
 */
const aliasesFor = (file) => {
  const owner = dirs.find((d) => file === d || file.startsWith(`${d}/`));
  return (config.aliases ?? []).map(({ prefix, replacement }) => ({
    prefix,
    replacement: replacement.replace("<workspace>", owner ?? ""),
  }));
};

let mergeBase;
try {
  mergeBase = git(["merge-base", base, "HEAD"]);
} catch {
  mergeBase = base; // a caller-supplied SHA is used as-is
}

const nameOnly = (filter) => {
  try {
    return git(["diff", "--no-renames", "--name-only", `--diff-filter=${filter}`, mergeBase, "HEAD"]).split("\n").filter(Boolean);
  } catch {
    return null;
  }
};
const changed = nameOnly("d");
const deleted = nameOnly("D") ?? [];
if (changed === null) {
  console.error(`[affected-plan] cannot diff against ${mergeBase} — running the FULL suite (refused on a pull request).`);
  emit({ mode: "full", tests: [], why: `no diff against ${mergeBase}`, stats: {}, symbols: {}, reasons: {} });
  process.exit(0);
}

const readBase = (file) => {
  try {
    // stderr silenced: "exists on disk, but not in <rev>" is the ordinary
    // answer for a file the PR adds, not a problem worth printing per file.
    return execFileSync("git", ["show", `${mergeBase}:${file}`], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null; // new file
  }
};

// Resolve globals before selection. Hash-only globals used to leave setup
// changes with no import path to a test, producing a false empty plan.
const skipGreen = laneConfig.skipGreen;
const inputRoutes = routes.filter((r) => r.match && r.entry).map((r) => ({ match: r.match, entries: r.entry }));
let globals = [];
let inputTree = null;
// `lanes.<lane>.declaredImports` (FUT-4564): a declaration that no longer
// matches its call site, or names a missing target, FAILS the plan — it must
// never answer for a computed import it was not written for.
const declaredImports = laneConfig.declaredImports ?? [];
{
  const problems = checkDeclaredImports(repoRoot, laneConfig.declaredImports, {
    globals: (laneConfig.skipGreen?.globals ?? []).map((source) => new RegExp(source)),
  });
  if (problems.length > 0) {
    console.error(`::error::affected-plan (${lane}): ${problems.length} declaredImports problem(s):\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    process.exit(1);
  }
}
let globalGraph = { edges: new Map(), unresolved: [] };
let globalState = { files: new Set(), blind: false };
let selectionGlobals = [];
let selectionGraph = { edges: new Map(), unresolved: [] };
const globalChanges = new Set();
const globalTests = laneInventory();
if (skipGreen || Object.hasOwn(laneConfig, "selectionGlobals")) {
  try {
    globals = (skipGreen?.globals ?? []).map((source) => new RegExp(source));
    // Absent preserves the legacy contract. Explicit [] opts into routes/source
    // only; null or malformed input must never silently disable runner safety.
    const declared = Object.hasOwn(laneConfig, "selectionGlobals")
      ? laneConfig.selectionGlobals : (skipGreen?.globals ?? []);
    if (!Array.isArray(declared) || declared.some((value) => typeof value !== "string")) {
      throw new Error("selectionGlobals must be an array of regex strings");
    }
    selectionGlobals = declared.map((source) => new RegExp(source));
    // Selection may be broader than skipGreen.globals. Every selection-global
    // and its closure must invalidate proof; hash-only globals stay selection-neutral.
    globals = [...globals, ...selectionGlobals];
    inputTree = treeIndex(repoRoot);
    const roots = [...inputTree.keys()].filter((file) => globals.some((re) => re.test(file)));
    // buildGraph follows source dependencies beyond these roots; data files
    // are terminal inputs. Never bound this graph with isSource/sourceRoots.
    globalGraph = buildGraph(repoRoot, roots, { packages: loadPackages(repoRoot, dirs), aliasesFor, declaredImports });
    const selectionRoots = [...inputTree.keys()].filter((file) => selectionGlobals.some((re) => re.test(file)));
    selectionGraph = Object.hasOwn(laneConfig, "selectionGlobals")
      ? buildGraph(repoRoot, selectionRoots, { packages: loadPackages(repoRoot, dirs), aliasesFor, declaredImports })
      : globalGraph;
    globalState = globalInputs({
      edges: selectionGraph.edges,
      blind: selectionGraph.unresolved.map((item) => item.file),
      globals: selectionGlobals, routes: inputRoutes, tree: inputTree,
    });
  } catch (error) {
    console.error(`::warning::affected-plan (${lane}): could not resolve global inputs — running the FULL suite, refused on a pull request (${error.message})`);
    emit({ mode: "full", tests: [], why: "global inputs could not be resolved", stats: {}, symbols: {}, reasons: {} });
    process.exit(0);
  }
}
const isGlobalChange = (file) => globalState.blind || globalState.files.has(file) ||
  (selectionGraph.globs ?? []).some((glob) => glob.matches(file)) || selectionGlobals.some((re) => re.test(file));
// If even the lane's inventory is unavailable, the runner must discover its
// full suite. Do not turn a global change into an empty classified route.
if (globalTests.length === 0 && [...changed, ...deleted].some(isGlobalChange)) {
  emit({ mode: "full", tests: [], why: "global inputs changed and the test inventory is empty", stats: {}, symbols: {}, reasons: {} });
  process.exit(0);
}

const catalogPattern = Array.isArray(laneConfig.keyedCatalogs) && laneConfig.keyedCatalogs.length > 0
  ? new RegExp(laneConfig.keyedCatalogs.map((source) => `(?:${source})`).join("|"))
  : null;

const result = selectAffected({
  repoRoot,
  changed,
  deleted,
  readBase,
  roots: laneConfig.roots ?? dirs,
  workspaceDirs: dirs,
  isTest,
  isIgnored: (f) => !isGlobalChange(f) && (Boolean(ignoreRe?.test(f)) || Boolean(laneIgnoreRe?.test(f))),
  isSource,
  routeOf,
  aliasesFor,
  calls: gherkin?.calls ?? [],
  // `lanes.<lane>.deferredImports`: calls whose arrow argument defers a dynamic
  // import until a route renders (`lazyRoute`). See select.mjs, "deferred edges".
  deferredCalls: Array.isArray(laneConfig.deferredImports) ? laneConfig.deferredImports : [],
  // `lanes.<lane>.keyedCatalogs`: patterns of the files whose objects are read
  // one key at a time (copy packs). See lib/catalogs.mjs.
  isCatalog: catalogPattern ? (f) => catalogPattern.test(f) : () => false,
  // `lanes.<lane>.declaredImports` (FUT-4564), checked above.
  declaredImports,
});

if (globalChanges.size > 0 && result.mode === "narrowed") {
  const inputs = [...globalChanges].sort();
  result.why = `${result.tests.length} test file(s) selected by runner global inputs: ${inputs.join(", ")}`;
  result.stats.globalInputsChanged = inputs.length;
  for (const test of result.tests) result.reasons[test] = inputs.map((file) => ({
    importer: test, imports: file, line: 0,
    statement: globalState.blind ? "runner global dependency is unresolved — every test runs" : "runner global input changed — every test runs",
  }));
}

// The cut comes before the input hashes, which only the kept tests need, and
// hands emit() the size of the whole selection, which the refusal judges.
if (distance && result.mode === "narrowed") {
  const cut = cutByDistance({
    setting: distance,
    tests: result.tests,
    steps: result.steps,
    paths: [...changed, ...deleted],
    label: wholeSuiteApproval(),
    isGuard: guardTest({
      guards: distance.guards,
      edges: result.graph.edges,
      read: (file) => stripComments(readFileSync(resolve(repoRoot, file), "utf8")),
    }),
  });
  result.selectedBeforeCut = result.tests.length;
  result.distance = cut.distance;
  result.tests = cut.tests;
  result.reasons = Object.fromEntries(cut.tests.map((test) => [test, result.reasons[test]]));
  if (cut.tests.length === 0) {
    result.mode = "none";
    result.whyBeforeCut = result.why;
    result.why = cut.distance.why;
  }
}

// Gherkin: the features the reached step DEFINITIONS are spoken in
// (lib/gherkin.mjs). The step files stay in `tests` for a caller that reads
// only that list; a caller selecting features reads this instead.
const gherkinReport =
  gherkin && result.affected
    ? gherkinFeatures({ repoRoot, projects: gherkin.projects, calls: gherkin.calls, affected: result.affected })
    : null;

// Per-test inputs, for a caller that skips what is already green (the
// `skip-green` action). Opt-in per lane through `skipGreen.globals`: the
// closure is the same for every consumer, but which paths a runner reads
// WITHOUT importing them — a lockfile, a setup file, a migration folder — is
// something only the consumer can declare, and a lane with no declaration
// gets no hashes rather than hashes that miss its globals.
let inputsReport = null;
if (skipGreen && result.mode === "narrowed" && result.graph) {
  try {
    const dbInputs = config.database ? databaseInputRoutes({
      repoRoot, config: config.database, lane,
      trackedFiles: [...inputTree.keys()],
      sourceFiles: [...result.graph.edges.keys()], isTest,
      facts: databaseMemo,
    }) : [];
    inputsReport = testInputs({
      tests: result.tests,
      edges: new Map([...result.graph.edges, ...globalGraph.edges]),
      blind: [...result.graph.blind, ...globalGraph.unresolved.map((item) => item.file)],
      globals,
      // The plan's static routes: a file a suite reads off disk is an input of
      // that suite even though no import reaches it (lib/inputs.mjs).
      routes: [...inputRoutes, ...dbInputs],
      tree: inputTree,
      hashTree: inputsRef ? treeIndex(repoRoot, inputsRef) : inputTree,
    });
    if (inputsRef) console.error(`[inputs] blobs read at ${inputsRef.slice(0, 12)} (the pull request head); ${inputsReport.stats.mainOnly} closure file(s) only main has, left out`);
    console.error(
      `[inputs] ${inputsReport.stats.hashed} test(s) hashed over their import closure + ${inputsReport.stats.globals} global path(s)` +
        (inputsReport.stats.unbounded ? `; ${inputsReport.stats.unbounded} unbounded (an unresolved import) — never skippable` : "") +
        (inputsReport.stats.missing ? `; ${inputsReport.stats.missing} with a closure file git does not track — never skippable` : ""),
    );
  } catch (error) {
    // No hashes is the safe answer: the caller then skips nothing. It is never
    // a reason to fail the plan — selection is unaffected by this.
    console.error(`::warning::affected-plan (${lane}): could not compute test inputs — nothing will be skipped (${error.message})`);
    inputsReport = null;
  }
}

emit({
  ...result,
  inventory: globalTests.length,
  base: mergeBase,
  lane,
  changed,
  ...(inputsReport ? { inputs: inputsReport.inputs, inputsVersion: INPUTS_VERSION, globalFiles: inputsReport.globalFiles } : {}),
  ...(keyed?.size ? { keys: Object.fromEntries([...keyed].map(([f, k]) => [f, k.report])) } : {}),
  ...(gherkin ? { gherkin: gherkinReport ?? { features: [], steps: {} } } : {}),
});

// An unclassified path is the one outcome that must stop the run. Emitting
// first means the document still lands, so the failure is inspectable: the
// artifact names every path, not just the six the message had room for.
if (result.mode === "unclassified") {
  console.error(
    `::error::affected-plan (${lane}): ${result.unclassified.length} changed path(s) match no rule.\n` +
      result.unclassified.map((f) => `  - ${f}`).join("\n") +
      `\nAdd each to the config as an \`ignore\` (it cannot change a ${lane} verdict), ` +
      `a \`route\` (its effect is carried by a source file), or a \`sourceRoots\` entry (it IS source).`,
  );
  process.exit(1);
}

/** Write the plan file, set the action outputs, and print the summary. */
function emit(plan) {
  // No pull request runs a lane's whole suite (FUT-3870, future-pay FUT-4159):
  // a plan that cannot narrow fails the job and names why, never a wide run.
  // A narrowed plan that lists the lane's whole inventory (more than one test)
  // is the same whole suite under another name, and is refused the same way.
  const tests = plan.tests ?? [];
  // Judged on the selection BEFORE the distance cut: a cut must not turn a
  // refused plan into an accepted one.
  const selected = plan.selectedBeforeCut ?? tests.length;
  const narrowed = plan.mode === "narrowed" || plan.selectedBeforeCut > 0;
  const whole = plan.mode === "full" || (narrowed && plan.inventory > 1 && selected >= plan.inventory);
  const approvedBy = whole ? wholeSuiteApproval() : null;
  if (approvedBy) {
    console.error(`::warning title=affected-plan runs a whole-suite plan::${lane}: the pull request carries \`${approvedBy}\`, so its whole plan runs (lib/whole-suite-label.mjs).`);
  } else if (whole && process.env.GITHUB_EVENT_NAME === "pull_request") {
    const why = plan.mode === "full" ? plan.why : `every one of the ${plan.inventory} test file(s) selected (${plan.whyBeforeCut ?? plan.why})`;
    console.error(`::error title=affected-plan refused a whole-suite plan::${lane}: ${why} — map the path instead; the whole suite runs only on the default branch.`);
    process.exit(1);
  }
  // A full fallback has no enumerated list, but MUST run a positive matrix.
  // Only a genuinely empty selection means an EMPTY matrix, not one idle
  // shard: the matrix is expanded before any runner exists, so a `1` here boots a machine to pay a
  // checkout, an install and a setup before exiting 0. The document and the
  // outputs must agree about that — the document is the artifact a reviewer
  // reads afterwards, so a `1` recorded beside `shards=[]` is a record of a
  // run that did not happen.
  const shardTotal =
    plan.mode === "full"
      ? maxShards
      : tests.length === 0
        ? 0
        : Math.max(1, Math.min(maxShards, Math.ceil(tests.length / perShard)));
  const cut = distance && (plan.distance ?? uncut(distance, `the plan is \`${plan.mode}\`; only a narrowed plan is cut`));
  const document = {
    lane: plan.lane ?? lane,
    base: plan.base ?? null,
    mode: plan.mode,
    // A `full` plan that DOES list its tests (`--inventory`): lane-timings
    // packs it; every other full plan enumerates nothing and is left alone.
    ...(plan.enumerated ? { enumerated: true } : {}),
    why: plan.why,
    generatedFrom: "12-apps/ci .github/actions/affected-plan",
    counts: { ...(plan.stats ?? {}), selected: tests.length, shardTotal, ...(cut ? { dropped: Object.keys(cut.dropped).length } : {}) },
    ...(cut ? { distance: cut } : {}),
    changed: plan.changed ?? [],
    // Present only on the failing mode, and complete: the log message truncates
    // at six, the artifact does not.
    ...(plan.unclassified ? { unclassified: plan.unclassified } : {}),
    ...(plan.routes && Object.keys(plan.routes).length ? { routes: plan.routes } : {}),
    // Changed files whose every edit was an erased `interface`/`type`: they
    // seeded nothing (lib/module-context.mjs `typeOnlyEdit`, FUT-3586).
    ...(plan.typeOnly?.length ? { typeOnly: plan.typeOnly } : {}),
    ...(plan.typeOnlyOff ? { typeOnlyOff: plan.typeOnlyOff } : {}),
    // What each key-routed seeder change meant, and the non-source files (a
    // `.feature`) naming its keys — the part of the answer a caller outside
    // the import graph needs.
    ...(plan.keys ? { keys: plan.keys } : {}),
    // The features the reached step definitions are spoken in, per step file.
    ...(plan.gherkin ? { gherkin: plan.gherkin } : {}),
    affectedSymbols: plan.symbols ?? {},
    tests,
    reasons: plan.reasons ?? {},
    // One hash per selected test over everything its verdict can depend on
    // (lib/inputs.mjs), present only when the lane opted into `skipGreen`.
    // `null` marks a test with no bounded inputs; the skip-green action never
    // skips one of those.
    ...(plan.inputs ? { inputsVersion: plan.inputsVersion, globalFiles: plan.globalFiles ?? [], inputs: plan.inputs } : {}),
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(document, null, 2)}\n`);

  const shards = Array.from({ length: shardTotal }, (_, i) => i + 1);
  const out = process.env.GITHUB_OUTPUT;
  if (out) {
    appendFileSync(
      out,
      [
        `mode=${plan.mode}`,
        `count=${tests.length}`,
        `shard-total=${shardTotal}`,
        `shards=${JSON.stringify(shards)}`,
        `plan-file=${outPath}`,
        "",
      ].join("\n"),
    );
  }
  console.error(`[affected-plan] ${plan.lane ?? lane}: ${plan.mode} — ${plan.why}`);
  console.error(`[affected-plan] ${tests.length} test file(s), ${shards.length} shard(s) → ${outPath}`);
  if (cut) console.error(`[affected-plan] ${plan.lane ?? lane}: ${distanceLine(cut, tests.length)}`);
  if (plan.gherkin) {
    console.error(`[gherkin] ${plan.gherkin.features.length} feature(s) speak a reached step definition`);
    for (const [file, s] of Object.entries(plan.gherkin.steps))
      console.error(`[gherkin] ${file}: ${s.definitions} definition(s) → ${s.features.length} feature(s)${s.why ? ` (${s.why})` : ""}`);
  }

  // The chain, not just the name. `• apps/web/.../route.test.ts` says a file
  // was selected; it never says by WHAT, which is the only question a reviewer
  // arguing with a wide lane actually has.
  if (explain && tests.length > 0) {
    for (const line of explainByChange(document.reasons)) console.error(line);
    for (const line of explainByTest(document.reasons, { limit: 200 })) console.error(line);
  } else {
    for (const test of tests.slice(0, 25)) console.error(`    • ${test}`);
    if (tests.length > 25) console.error(`    …and ${tests.length - 25} more (full list in the plan artifact)`);
  }
}
