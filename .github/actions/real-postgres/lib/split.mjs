/**
 * Split an affected-plan document in two: the tests that need a REAL
 * PostgreSQL (several connections racing for one lock — what an in-process,
 * single-connection database such as PGlite can never stage) and the rest.
 *
 * Pure: no I/O. `split.mjs` is the CLI around it.
 *
 * The split runs in the plan job right after the selection and BEFORE any
 * skip-green filter or timing, so:
 *  - the real-PostgreSQL list is exactly what the lane's own selection chose
 *    (the same whole-inventory refusal already passed on the full lane);
 *  - the PGlite legs never receive a file that would only skip there (a skip
 *    recorded as green would later filter it out of the selection, and a
 *    one-leg lane whose only file skips trips the zero-test guard).
 *
 * Which tests: by file-name SUFFIX (`.postgres.integration.test.ts`), one or
 * more, whitespace-separated — never a regular expression built from an input.
 */

/**
 * Parse the caller's suffixes. An empty list is a hard error: silently sending
 * race contracts to the PGlite legs, where they skip, is exactly the hole this
 * lane closes.
 * @param {string} source  whitespace-separated file-name suffixes
 * @returns {(file: string) => boolean}
 */
export function suffixMatcher(source) {
  const suffixes = String(source ?? "").split(/\s+/).filter(Boolean);
  if (suffixes.length === 0) throw new Error("no file-name suffix given");
  for (const suffix of suffixes) {
    // A suffix that is a whole extension (`.ts`) would move every test: it has
    // to name the kind of test, so it needs two dots at least.
    if ((suffix.match(/\./g) ?? []).length < 2) throw new Error(`'${suffix}' is too broad a suffix (it needs at least two dots, e.g. .postgres.integration.test.ts)`);
  }
  return (file) => suffixes.some((suffix) => file.endsWith(suffix));
}

/** Keep only the keys of `record` that `keep` accepts. */
function pick(record, keep) {
  if (!record || typeof record !== "object") return record;
  return Object.fromEntries(Object.entries(record).filter(([key]) => keep(key)));
}

/**
 * @param {object} plan  the affected-plan document (`tests`, `counts`, `reasons`, `inputs`, …)
 * @param {(file: string) => boolean} isPostgres  which tests need a real PostgreSQL
 * @returns {{ rest: object, postgres: object, moved: string[] }}
 */
export function splitPlan(plan, isPostgres) {
  if (!plan || !Array.isArray(plan.tests)) throw new Error("the plan has no `tests` list");
  const moved = plan.tests.filter((file) => isPostgres(file));
  const kept = plan.tests.filter((file) => !isPostgres(file));
  const movedSet = new Set(moved);

  const before = Number(plan.counts?.shardTotal);
  // The PGlite side never asks for MORE legs than it had, and none when empty.
  // Skip-green and the timing ledger, when the caller uses them, re-size it
  // afterwards from this reduced list.
  const restShards = kept.length === 0 ? 0 : Number.isInteger(before) && before > 0 ? Math.min(before, kept.length) : 1;

  const rest = {
    ...plan,
    counts: { ...(plan.counts ?? {}), selected: kept.length, shardTotal: restShards, realPostgres: moved.length },
    tests: kept,
    reasons: pick(plan.reasons, (key) => !movedSet.has(key)),
    ...(plan.inputs ? { inputs: pick(plan.inputs, (key) => !movedSet.has(key)) } : {}),
  };
  const postgres = {
    ...plan,
    lane: `${plan.lane ?? "integration"}-postgres`,
    // The lane's distance cut stays in the lane's own plan.
    distance: undefined,
    counts: { ...(plan.counts ?? {}), dropped: undefined, selected: moved.length, shardTotal: moved.length === 0 ? 0 : 1 },
    tests: moved,
    reasons: pick(plan.reasons, (key) => movedSet.has(key)),
    ...(plan.inputs ? { inputs: pick(plan.inputs, (key) => movedSet.has(key)) } : {}),
  };
  return { rest, postgres, moved };
}
