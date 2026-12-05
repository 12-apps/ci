// Content exceptions ratchet: shrink-only + touch-must-fix (by spec path).
// Moved verbatim from the quality.yml heredoc of the step "Enforce exceptions ratchet" (FUT-6116),
// so a consumer can run the same gate before it pushes. Configured by env only;
// see action.yml beside this file.
const { readFileSync } = require("node:fs");
const { execSync } = require("node:child_process");
const norm = (p) => String(p).replace(/\/+$/, "");
const load = (f) => {
  try { const v = JSON.parse(readFileSync(f, "utf8")); return Array.isArray(v) ? v.map(norm) : []; }
  catch { return []; }
};
const base = new Set(load(process.env.BASE_JSON));
const head = load(process.env.HEAD_FILE);
let fail = false;

// (A) shrink-only: no entry may be ADDED vs base — EXCEPT on the PR
// that first creates the file (which establishes the baseline).
if (process.env.BASE_EXISTED === "1") {
  const added = head.filter((p) => !base.has(p));
  if (added.length) {
    console.error("::error::" + process.env.HEAD_FILE + " may only shrink, never grow. Added:");
    added.forEach((p) => console.error(`  + ${p}`));
    console.error("You cannot grandfather a weak spec — strengthen it instead of listing it.");
    fail = true;
  }
} else {
  console.log(`(initial ${process.env.HEAD_FILE} — establishing the grandfather baseline; shrink-only enforced from the next PR.)`);
}

// (B) touch-must-fix: a changed listed spec must be de-listed (i.e.
// strengthened). A rename/delete counts as touching (check both sides).
const listed = head;
const mb = process.env.MERGE_BASE;
const diff = execSync(`git diff --name-status -M --diff-filter=ACMRD ${mb} HEAD`, { encoding: "utf8" });
const touched = new Set();
for (const line of diff.split("\n")) {
  if (!line.trim()) continue;
  const parts = line.split("\t");
  const status = parts[0];
  const paths = status.startsWith("R") || status.startsWith("C") ? [parts[1], parts[2]] : [parts[1]];
  for (const p of paths) if (p) touched.add(p);
}
const offenders = listed.filter((sf) => touched.has(sf));
if (offenders.length) {
  console.error("::error::You changed specs still grandfathered in " + process.env.HEAD_FILE + " (a rename or delete counts as touching):");
  offenders.forEach((s) => console.error(`  - ${s}`));
  console.error("Policy: a touched spec must be removed from the exceptions file AND strengthened to clear the content bar.");
  fail = true;
}

if (fail) process.exit(1);
console.log(`✓ ${process.env.HEAD_FILE} ratchet OK (shrink-only; no touched spec left grandfathered).`);
