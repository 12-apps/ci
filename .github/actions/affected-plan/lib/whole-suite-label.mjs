/* global process */
import { readFileSync } from "node:fs";

/**
 * The one door through which a pull request may run a lane's whole plan
 * (future-pay FUT-6250, owner 2026-12-04). By default a plan that lists every
 * test of a lane is refused on a pull request: the whole suite runs on the
 * default branch only. A consumer may name a label — `whole-suite-label` —
 * and a pull request that carries it runs its whole plan instead, with a
 * warning. It exists for a dependency bump that every test reaches (a
 * security advisory on zod, vite, react-router): its plan is honestly the
 * whole inventory, and no mapping can narrow it.
 *
 * Off unless the consumer names a label, so every other caller is unchanged.
 * The labels are read from the event payload GitHub writes, never from an
 * input a step could set.
 *
 * @param {{ env?: Record<string, string | undefined>, read?: (path: string) => string }} [options]
 * @returns {string | null} the label that approves the whole plan, or null
 */
export function wholeSuiteApproval({ env = process.env, read = (path) => readFileSync(path, "utf8") } = {}) {
  const label = (env.WHOLE_SUITE_LABEL ?? "").trim();
  if (!label || env.GITHUB_EVENT_NAME !== "pull_request" || !env.GITHUB_EVENT_PATH) return null;
  let event;
  try {
    event = JSON.parse(read(env.GITHUB_EVENT_PATH));
  } catch {
    return null;
  }
  const labels = event?.pull_request?.labels;
  if (!Array.isArray(labels)) return null;
  return labels.some((one) => one?.name === label) ? label : null;
}
