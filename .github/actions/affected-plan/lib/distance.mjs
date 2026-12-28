/**
 * `lanes.<lane>.distance`: drop the selected tests that sit more than
 * `maxSteps` import steps from the change. Opt-in: such a test can then go red
 * only in the full run, so the consumer decides whether the trade is worth it.
 */
const KEYS = ["maxSteps", "fullReach", "keep", "keepGuards"];
const GUARD_KEYS = ["source", "hubs", "hubSteps", "except"];

/** One optional list of regex strings, compiled. */
function patterns(raw, key) {
  if (!Object.hasOwn(raw, key)) return [];
  const sources = raw[key];
  if (!Array.isArray(sources) || sources.some((source) => typeof source !== "string"))
    throw new Error(`distance.${key} must be an array of regex strings`);
  return sources.map((source) => {
    try {
      return { source, re: new RegExp(source) };
    } catch (error) {
      throw new Error(`distance.${key} pattern does not compile: ${error.message}`);
    }
  });
}

/** `distance.keepGuards`, checked: what makes a far test look like a guard, and the tests that are not one. */
function guardSetting(raw) {
  if (!Object.hasOwn(raw, "keepGuards")) return null;
  const guards = raw.keepGuards;
  if (guards === null || typeof guards !== "object" || Array.isArray(guards)) throw new Error("distance.keepGuards must be an object");
  const unknown = Object.keys(guards).filter((key) => !GUARD_KEYS.includes(key));
  if (unknown.length > 0) throw new Error(`distance.keepGuards has unknown key(s): ${unknown.join(", ")}`);
  if (typeof guards.source !== "string") throw new Error("distance.keepGuards.source must be a regex string");
  const list = (key) => {
    const files = guards[key] ?? [];
    if (!Array.isArray(files) || files.some((file) => typeof file !== "string")) throw new Error(`distance.keepGuards.${key} must be an array of file paths`);
    return files;
  };
  const hubs = list("hubs");
  if (hubs.length > 0 && !(Number.isInteger(guards.hubSteps) && guards.hubSteps >= 0)) throw new Error("distance.keepGuards.hubSteps must be a whole number >= 0");
  let source;
  try {
    source = new RegExp(guards.source);
  } catch (error) {
    throw new Error(`distance.keepGuards.source does not compile: ${error.message}`);
  }
  return { source, hubs, hubSteps: guards.hubSteps, except: new Set(list("except")) };
}

/**
 * The lane's setting with its patterns compiled, or null when it has none.
 * Throws on anything malformed: a typo must neither cut silently nor silently
 * stop cutting.
 */
export function distanceSetting(laneConfig) {
  if (!Object.hasOwn(laneConfig, "distance")) return null;
  const raw = laneConfig.distance;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("distance must be an object");
  const unknown = Object.keys(raw).filter((key) => !KEYS.includes(key));
  if (unknown.length > 0) throw new Error(`distance has unknown key(s): ${unknown.join(", ")}`);
  if (!Number.isInteger(raw.maxSteps) || raw.maxSteps < 0) throw new Error("distance.maxSteps must be a whole number >= 0");
  const fullReach = patterns(raw, "fullReach");
  const keep = patterns(raw, "keep");
  // The caller of a Gherkin lane runs `gherkin.features`, which no cut reaches.
  if (laneConfig.gherkin) throw new Error("distance cannot be combined with a gherkin block");
  return { maxSteps: raw.maxSteps, fullReach, keep, guards: guardSetting(raw) };
}

/** Shortest number of steps from any seed, over `hops` (file -> the importers the walk reached from it). */
export function importSteps(seeds, hops) {
  const steps = new Map([...seeds].map((file) => [file, 0]));
  // A Map iterates the entries added while it is read, so it is its own queue.
  for (const [file, at] of steps)
    for (const importer of hops.get(file) ?? []) if (!steps.has(importer)) steps.set(importer, at + 1);
  return steps;
}

/**
 * Whether a test looks like a guard over the whole repository: its source
 * matches `guards.source`, or it imports a hub within `hubSteps` steps, from
 * where it can see every member the hub imports.
 *
 * @param {object} options
 * @param {ReturnType<typeof guardSetting>} options.guards
 * @param {Map<string, {target:string}[]>} options.edges  file -> what it imports
 * @param {(file: string) => string} options.read  a file's source without its comments
 */
export function guardTest({ guards, edges, read }) {
  if (!guards) return () => false;
  const importers = new Map();
  for (const [file, targets] of edges)
    for (const { target } of targets) {
      if (!importers.has(target)) importers.set(target, []);
      importers.get(target).push(file);
    }
  const near = guards.hubs.map((hub) => importSteps([hub], importers));
  return (test) => !guards.except.has(test) && (near.some((steps) => steps.get(test) <= guards.hubSteps) || guards.source.test(read(test)));
}

/**
 * Split one narrowed selection.
 *
 * @param {object} options
 * @param {{maxSteps:number, fullReach:{source:string, re:RegExp}[], keep:{source:string, re:RegExp}[]}} options.setting
 *   `keep` holds a selected test at any distance; it adds no test to the selection
 * @param {string[]} options.tests
 * @param {Map<string, number>} options.steps  a test missing here is KEPT: no distance is no proof it is far
 * @param {string[]} options.paths  the raw diff, ignored and deleted paths included
 * @param {(test: string) => boolean} [options.isGuard]  asked only about a test that would be dropped (`guardTest`)
 * @param {string|null} options.label  the whole-suite label the pull request carries
 * @returns {{ tests: string[], distance: { maxSteps: number, applied: boolean, why: string, dropped: Record<string, number>, guarded?: string[] } }}
 */
export function cutByDistance({ setting, tests, steps, paths, label, isGuard = () => false }) {
  const { maxSteps, fullReach, keep } = setting;
  if (label) return { tests, distance: uncut(setting, `the pull request carries \`${label}\``) };
  for (const file of paths) {
    const hit = fullReach.find(({ re }) => re.test(file));
    if (hit) return { tests, distance: uncut(setting, `${file} matches the full-reach pattern ${hit.source}`) };
  }
  const far = (test) => steps.has(test) && steps.get(test) > maxSteps;
  const kept = (test) => keep.some(({ re }) => re.test(test));
  const guarded = tests.filter((test) => far(test) && !kept(test) && isGuard(test));
  const drop = (test) => far(test) && !kept(test) && !guarded.includes(test);
  const dropped = Object.fromEntries(tests.filter(drop).map((test) => [test, steps.get(test)]));
  const held = tests.filter((test) => far(test) && kept(test)).length;
  const why = [
    `${tests.filter(far).length} of ${tests.length} selected test(s) are more than ${maxSteps} import step(s) from the change`,
    ...(held ? [`${held} of them match a keep pattern`] : []),
    ...(guarded.length ? [`${guarded.length} of them look like a guard over the whole repository`] : []),
  ].join("; ");
  return {
    tests: tests.filter((test) => !drop(test)),
    distance: { maxSteps, applied: true, why, dropped, ...(guarded.length ? { guarded } : {}) },
  };
}

export const uncut = ({ maxSteps }, why) => ({ maxSteps, applied: false, why, dropped: {} });

/** The one line the log prints; action.yml's summary step renders the same text. */
export function distanceLine({ maxSteps, applied, why, dropped }, kept) {
  if (!applied) return `distance cut not applied — ${why}`;
  const gone = Object.keys(dropped).length;
  return `distance cut at ${maxSteps} step(s) — ${kept} of ${kept + gone} test(s) kept, ${gone} dropped (list in the plan artifact)`;
}
