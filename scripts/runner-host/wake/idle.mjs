// What a pool's scaler tells the main pool's hosts about its idle runners
// (FUT-6459, README "An idle main slot takes light and medium jobs").
//
// A main host's slot 1 may also offer the light and medium labels. It must
// not while a light or medium runner sits idle: the light job would take the
// main slot, a main job arriving then would boot a 2xlarge, and the cheap
// light host would idle out. The scaler reads the runners on every evaluation
// already (github.mjs, idleSets), so it writes what it saw to an SSM String
// parameter, and the host reads that, with no GitHub request of its own:
//
//   {"idle": 2, "by": {"future-pay-ci-light": 1, "future-pay-ci,future-pay-ci-light": 1}, "at": 1766500000}
//
// `by` counts the idle runners by their custom labels, so a host can leave out
// the main hosts' sharing runners, which carry the light label too. `at` is
// when the scaler last saw it, in epoch seconds: a host shares only on a
// fresh value. So the parameter is written when the value changes, and again
// once it is `refreshSeconds` old (a heartbeat); never more than once per
// evaluation.

/** The value without `at`, keys sorted, so two reads of the same runners compare equal. */
function canonical({ count, by = {} }) {
  return JSON.stringify({ idle: count, by: Object.fromEntries(Object.entries(by).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) });
}

// SSM's standard tier holds 4 KB. Past it the value goes without `by`, and a
// host then counts every idle runner, its peers' too: it shares less, never more.
const MAX_VALUE = 4096;

/**
 * @param {object} cfg
 * @param {(value: string) => Promise<void>} cfg.put writes the parameter
 * @param {() => number} [cfg.now]
 * @param {number} [cfg.refreshSeconds]
 * @param {(line: string) => void} [cfg.log]
 * @returns {(seen: { count: number, by?: Record<string, number> }) => Promise<boolean>} true when it wrote
 */
export function makeIdlePublisher({ put, now = () => Date.now(), refreshSeconds = 120, log = console.log }) {
  let last; // { key, at } of the last value this container wrote
  return async (seen) => {
    const key = canonical(seen);
    const t = now();
    if (last && last.key === key && t - last.at < refreshSeconds * 1000) return false;
    const at = Math.floor(t / 1000);
    let value = JSON.stringify({ ...JSON.parse(key), at });
    if (value.length > MAX_VALUE) value = JSON.stringify({ idle: seen.count, at });
    try {
      await put(value);
      last = { key, at: t };
      return true;
    } catch (e) {
      // A failed write leaves the old value to go stale: the hosts stop sharing.
      log(`idle: cannot write the idle runners (${e.name}: ${e.message})`);
      return false;
    }
  };
}
