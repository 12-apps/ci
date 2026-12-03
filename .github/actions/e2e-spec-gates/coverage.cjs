// Page ↔ e2e spec coverage.
// Moved verbatim from the quality.yml heredoc of the step "Enforce page.* ↔ e2e spec coverage" (FUT-6116),
// so a consumer can run the same gate before it pushes. Configured by env only;
// see action.yml beside this file.
const { readdirSync, readFileSync, existsSync } = require("node:fs");
const { join, dirname } = require("node:path");
// The route-page marker is configurable (default: Next.js page.*);
// a Vite/React-Router SPA passes e.g. "^index\\.tsx$".
let PAGE;
try {
  PAGE = new RegExp(process.env.PAGE_FILE || "^page\\.(js|jsx|ts|tsx)$");
} catch (e) {
  console.error(`::error::e2e-coverage-page-file is not a valid regex: ${e.message}`);
  process.exit(1);
}
const SKIP = new Set(["api", "node_modules"]);
const norm = (p) => p.replace(/\/+$/, "");
const under = (p, base) => p === base || p.startsWith(norm(base) + "/");
const roots = process.env.APP_DIRS.split(",").map((r) => r.trim()).filter(Boolean);
const SUFFIX = process.env.SPEC_SUFFIX || ".e2e.ts";
const EXEMPT = (process.env.EXEMPT || "").split(",").map((s) => s.trim()).filter(Boolean);
const exFile = process.env.EXCEPTIONS_FILE || "";

let exceptions = [];
if (exFile && existsSync(exFile)) {
  try {
    exceptions = JSON.parse(readFileSync(exFile, "utf8"));
  } catch (e) {
    console.error(`::error::${exFile} is not valid JSON: ${e.message}`);
    process.exit(1);
  }
  if (!Array.isArray(exceptions)) {
    console.error(`::error::${exFile} must be a JSON array of route-segment dirs`);
    process.exit(1);
  }
}
const exSet = new Set(exceptions.map(norm));

const pageDirs = [];
const specFiles = [];
let traversalFailed = false;
function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    console.error(`::error::${dir}: unreadable — check e2e-coverage-app-dirs`);
    traversalFailed = true;
    return;
  }
  const files = entries.filter((e) => e.isFile()).map((e) => e.name);
  if (files.some((f) => PAGE.test(f))) pageDirs.push(norm(dir));
  for (const f of files) if (f.endsWith(SUFFIX)) specFiles.push(join(dir, f));
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (SKIP.has(e.name) || e.name.startsWith("_") || e.name.startsWith(".")) continue;
    walk(join(dir, e.name));
  }
}
roots.forEach(walk);

// A single unreadable root must fail the gate even when other roots
// contain pages — otherwise that tree ships with no coverage enforced.
if (traversalFailed) {
  console.error("::error::one or more e2e-coverage-app-dirs roots were unreadable (see above) — refusing to pass with an un-scanned tree.");
  process.exit(1);
}

if (pageDirs.length === 0) {
  console.error(`::error::no page.* found under: ${roots.join(", ")} — check e2e-coverage-app-dirs`);
  process.exit(1);
}

const pageDirSet = new Set(pageDirs);
const isCovered = (pd) => specFiles.some((sf) => under(sf, pd));
const failures = [];

// (1) page → spec: every page has a co-located spec, unless grandfathered.
for (const pd of pageDirs) {
  if (isCovered(pd) || exSet.has(pd)) continue;
  failures.push(`${pd}: page.* has no ${SUFFIX} spec in its subtree — add one, or grandfather it in ${exFile}`);
}

// (2) exceptions must stay honest: a listed dir that no longer exists as
// a page, or that now HAS a spec, must be removed (drives the shrink).
for (const ex of exSet) {
  if (!pageDirSet.has(ex)) {
    failures.push(`${exFile}: "${ex}" is not a route segment with a page.* — remove it`);
  } else if (isCovered(ex)) {
    failures.push(`${exFile}: "${ex}" now has a ${SUFFIX} spec — remove it (the list only shrinks)`);
  }
}

// (3) spec → page: no orphan specs (journey/global specs are exempt).
const isExempt = (f) => EXEMPT.some((x) => f.includes(x));
const hasAncestorPage = (dir) => {
  let d = norm(dir);
  while (roots.some((r) => under(d, r))) {
    if (pageDirSet.has(d)) return true;
    const parent = norm(dirname(d));
    if (parent === d) break;
    d = parent;
  }
  return false;
};
for (const sf of specFiles) {
  if (isExempt(sf)) continue;
  if (!hasAncestorPage(dirname(sf))) {
    failures.push(`${sf}: e2e spec is not under any route segment (no page.* at or above it) — tie it to a page, or mark it ${EXEMPT.join("/") || "exempt"}`);
  }
}

for (const f of failures) console.error(`::error::${f}`);
if (failures.length > 0) {
  console.error(`${failures.length} e2e page↔spec coverage problem(s).`);
  process.exit(1);
}
console.log(`OK: ${pageDirs.length} route segment(s), ${specFiles.length} co-located ${SUFFIX} spec(s); ${exSet.size} grandfathered.`);
