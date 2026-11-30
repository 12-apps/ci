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
 */

/**
 * Compile the caller's pattern. A pattern that does not compile is a hard
 * error: silently sending race contracts to the PGlite legs, where they skip,
 * is exactly the hole this lane closes.
 * @param {string} source
 */
export function compilePattern(source) {
  if (typeof source !== "string" || source.trim() === "") throw new Error("the tests pattern is empty");
  try {
    return new RegExp(source);
  } catch (error) {
    throw new Error(`the tests pattern does not compile: ${error.message}`);
  }
}

/** Keep only the keys of `record` that `keep` accepts. */
function pick(record, keep) {
  if (!record || typeof record !== "object") return record;
  return Object.fromEntries(Object.entries(record).filter(([key]) => keep(key)));
}

/**
 * @param {object} plan  the affected-plan document (`tests`, `counts`, `reasons`, `inputs`, …)
 * @param {RegExp} pattern  which tests need a real PostgreSQL
 * @returns {{ rest: object, postgres: object, moved: string[] }}
 */
export function splitPlan(plan, pattern) {
  if (!plan || !Array.isArray(plan.tests)) throw new Error("the plan has no `tests` list");
  const isPostgres = (file) => pattern.test(file);
  const moved = plan.tests.filter(isPostgres);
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
    counts: { ...(plan.counts ?? {}), selected: moved.length, shardTotal: moved.length === 0 ? 0 : 1 },
    tests: moved,
    reasons: pick(plan.reasons, (key) => movedSet.has(key)),
    ...(plan.inputs ? { inputs: pick(plan.inputs, (key) => movedSet.has(key)) } : {}),
  };
  return { rest, postgres, moved };
}
