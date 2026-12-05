// E2E spec content quality.
// Moved verbatim from the quality.yml heredoc of the step "Enforce e2e spec content-quality" (FUT-6116),
// so a consumer can run the same gate before it pushes. Configured by env only;
// see action.yml beside this file.
const { readdirSync, readFileSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const norm = (p) => p.replace(/\/+$/, "");
const SKIP = new Set(["api", "node_modules"]);
const roots = process.env.APP_DIRS.split(",").map((r) => r.trim()).filter(Boolean);
const SUFFIX = process.env.SPEC_SUFFIX || ".e2e.ts";
const EXEMPT = (process.env.EXEMPT || "").split(",").map((s) => s.trim()).filter(Boolean);
const MIN_ASSERT = Number.parseInt(process.env.MIN_ASSERT || "3", 10);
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
    console.error(`::error::${exFile} must be a JSON array of spec file paths`);
    process.exit(1);
  }
}
const exSet = new Set(exceptions.map(norm));

// Collect every co-located spec under the roots.
const specFiles = [];
let traversalFailed = false;
function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    console.error(`::error::${dir}: unreadable — check e2e-content-app-dirs`);
    traversalFailed = true;
    return;
  }
  for (const e of entries) {
    if (e.isFile()) {
      if (e.name.endsWith(SUFFIX)) specFiles.push(norm(join(dir, e.name)));
      continue;
    }
    if (!e.isDirectory()) continue;
    if (SKIP.has(e.name) || e.name.startsWith("_") || e.name.startsWith(".")) continue;
    walk(join(dir, e.name));
  }
}
roots.forEach(walk);

// A single unreadable root must fail — never pass with an un-scanned tree.
if (traversalFailed) {
  console.error("::error::one or more e2e-content-app-dirs roots were unreadable (see above) — refusing to pass with an un-scanned tree.");
  process.exit(1);
}
if (specFiles.length === 0) {
  console.error(`::error::no ${SUFFIX} spec found under: ${roots.join(", ")} — check e2e-content-app-dirs`);
  process.exit(1);
}

// ── Heuristics ──────────────────────────────────────────────────────
// A known-matcher allowlist keeps plain JS methods (toString, toFixed,
// toISOString, toLowerCase…) from being miscounted as assertions.
// Render-only = "it's there on load". toBeHidden is deliberately NOT
// here: asserting an element is hidden/absent (empty state, filtered
// out, gated feature) is a state assertion, the positive twin of the
// `.not.toBeVisible()` we already credit below.
const RENDER_ONLY = new Set(["toBeVisible", "toBeAttached", "toBeInViewport"]);
const KNOWN_MATCHERS = new Set([
  ...RENDER_ONLY, "toBeHidden",
  "toHaveText", "toContainText", "toHaveValue", "toHaveValues", "toHaveURL", "toHaveTitle",
  "toHaveCount", "toHaveAttribute", "toHaveClass", "toHaveId", "toHaveJSProperty", "toHaveCSS",
  "toBeChecked", "toBeEnabled", "toBeDisabled", "toBeEditable", "toBeEmpty", "toBeFocused",
  "toHaveScreenshot", "toHaveAccessibleName", "toHaveAccessibleDescription", "toHaveRole", "toBeOK",
  "toBe", "toEqual", "toStrictEqual", "toContain", "toContainEqual", "toMatch", "toMatchObject",
  "toMatchSnapshot", "toMatchInlineSnapshot", "toBeTruthy", "toBeFalsy", "toBeNull", "toBeNaN",
  "toBeDefined", "toBeUndefined", "toBeGreaterThan", "toBeGreaterThanOrEqual", "toBeLessThan",
  "toBeLessThanOrEqual", "toBeCloseTo", "toHaveLength", "toHaveProperty", "toThrow", "toThrowError",
  "toHaveBeenCalled", "toHaveBeenCalledTimes", "toHaveBeenCalledWith", "toHaveReturned",
]);
const ACTION_RE = /\.\s*(click|dblclick|fill|type|press|pressSequentially|check|uncheck|setChecked|selectOption|selectText|setInputFiles|dragTo|tap|clear|hover|focus)\s*\(/g;
// Optional `not.` prefix so a negated visibility check (e.g. asserting a
// row disappeared after delete) counts as a behavioral assertion.
const MATCHER_RE = /\.\s*(not\s*\.\s*)?(to[A-Z][A-Za-z0-9]*)\s*\(/g;
// Test-block openers segment the file so the assert-after-action check
// cannot pair an action in one test with an assertion in a different one.
// ONLY real per-test declarations are boundaries — `test`/`it` and the
// per-test modifiers only/skip/fixme/fail. NOT test.step() (a sub-step
// WITHIN a test — an action and its assertion may sit in separate steps),
// NOT test.describe()/beforeEach()/use()/… (groups and hooks).
const TEST_OPENER_RE = /\b(?:test|it)(?:\s*\.\s*(?:only|skip|fixme|fail))?\s*\(/g;

// Blank out comment AND string/template/regex contents in a single
// left-to-right pass so the regexes above only ever see executable code —
// a `.click(` or `.toHaveText(` inside a test title, fixture value, or
// regex literal must NOT count as a real call. Conversely, code inside a
// template placeholder (`${ await btn.click() }`) IS executable and must
// be kept. This is a small JS lexer:
//   - one pass, so a `//` inside a string ("http://…") isn't a comment;
//   - `${…}` in a template re-enters code state (brace-depth tracked for
//     nested `{}`), so interactions/assertions inside it still count;
//   - regex literals are recognised (only where a `/` can legally begin
//     one — not division) and their bodies blanked, incl. `[…]` classes;
//   - newlines preserved so error line numbers stay meaningful.
// `prev` is the last non-space CODE char, used to tell a regex `/` from a
// division `/`: a regex cannot follow a value (identifier/digit/`)`/`]`).
function sanitize(src) {
  let out = "";
  const blank = (ch) => { out += ch === "\n" ? "\n" : ch === "\t" ? "\t" : " "; };
  const stack = [{ t: "code", fromTpl: false, depth: 0 }];
  let prev = "";
  const regexOk = (p) => p === "" || !/[A-Za-z0-9_$)\]]/.test(p);
  for (let i = 0; i < src.length; i++) {
    const c = src[i], d = src[i + 1];
    const top = stack[stack.length - 1];
    if (top.t === "code") {
      if (c === "/" && d === "/") { stack.push({ t: "line" }); blank(c); blank(d); i++; continue; }
      if (c === "/" && d === "*") { stack.push({ t: "block" }); blank(c); blank(d); i++; continue; }
      if (c === "'") { stack.push({ t: "sq" }); blank(c); continue; }
      if (c === '"') { stack.push({ t: "dq" }); blank(c); continue; }
      if (c === "`") { stack.push({ t: "tpl" }); blank(c); continue; }
      if (c === "/" && regexOk(prev)) { stack.push({ t: "regex", cls: false }); blank(c); continue; }
      if (c === "{") { top.depth++; out += c; prev = "{"; continue; }
      if (c === "}") {
        if (top.fromTpl && top.depth === 0) { stack.pop(); blank(c); continue; }
        if (top.depth > 0) top.depth--;
        out += c; prev = "}"; continue;
      }
      out += c;
      if (!/\s/.test(c)) prev = c;
      continue;
    }
    if (top.t === "line") {
      if (c === "\n") { stack.pop(); out += "\n"; } else { blank(c); }
      continue;
    }
    if (top.t === "block") {
      if (c === "*" && d === "/") { stack.pop(); blank(c); blank(d); i++; } else { blank(c); }
      continue;
    }
    if (top.t === "sq" || top.t === "dq") {
      const q = top.t === "sq" ? "'" : '"';
      if (c === "\\") { blank(c); blank(d); i++; continue; }
      if (c === q) { stack.pop(); blank(c); prev = "x"; continue; }
      blank(c); continue;
    }
    if (top.t === "tpl") {
      if (c === "\\") { blank(c); blank(d); i++; continue; }
      if (c === "`") { stack.pop(); blank(c); prev = "x"; continue; }
      if (c === "$" && d === "{") { stack.push({ t: "code", fromTpl: true, depth: 0 }); blank(c); blank(d); i++; continue; }
      blank(c); continue;
    }
    // regex literal
    if (c === "\\") { blank(c); blank(d); i++; continue; }
    if (top.cls) { if (c === "]") top.cls = false; blank(c); continue; }
    if (c === "[") { top.cls = true; blank(c); continue; }
    if (c === "\n") { stack.pop(); out += "\n"; continue; } // unterminated — bail
    if (c === "/") { stack.pop(); blank(c); prev = "x"; continue; }
    blank(c);
  }
  return out;
}

function scanAll(re, code) {
  const hits = [];
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(code))) hits.push(m);
  return hits;
}

function analyze(src) {
  const code = sanitize(src);
  const matchers = scanAll(MATCHER_RE, code)
    .filter((m) => KNOWN_MATCHERS.has(m[2]))
    .map((m) => ({ name: m[2], negated: Boolean(m[1]), idx: m.index }));
  const actions = scanAll(ACTION_RE, code).map((m) => m.index);

  // Segment [start, end) per test block; matchers/actions before the first
  // test (imports, describe, hooks) sit in a leading segment ignored by the
  // ordering rule but still counted for the existence rules below.
  const opens = scanAll(TEST_OPENER_RE, code).map((m) => m.index);
  const segments = opens.length
    ? opens.map((s, k) => [s, k + 1 < opens.length ? opens[k + 1] : code.length])
    : [[0, code.length]];
  const assertAfterAction = segments.some(([s, e]) => {
    const acts = actions.filter((x) => x >= s && x < e);
    if (!acts.length) return false;
    const firstAct = Math.min(...acts);
    return matchers.some((x) => x.idx > firstAct && x.idx < e);
  });

  return {
    assertionCount: matchers.length,
    hasAction: actions.length > 0,
    hasBehavioral: matchers.some((x) => x.negated || !RENDER_ONLY.has(x.name)),
    assertAfterAction,
  };
}

const isExempt = (f) => EXEMPT.some((x) => f.includes(x));
const weak = new Map(); // spec -> reasons[]
for (const sf of specFiles) {
  if (isExempt(sf)) continue;
  let src;
  try {
    src = readFileSync(sf, "utf8");
  } catch {
    weak.set(sf, ["unreadable"]);
    continue;
  }
  const r = analyze(src);
  const reasons = [];
  if (!r.hasAction) reasons.push("no interaction (click/fill/press/selectOption/…) — a nav-only render smoke test");
  if (!r.hasBehavioral) reasons.push("no behavioral assertion — only toBeVisible/toBeHidden-style render checks");
  if (!r.assertAfterAction) reasons.push("no assertion after an interaction — nothing verifies a state change");
  if (r.assertionCount < MIN_ASSERT) reasons.push(`only ${r.assertionCount} assertion(s), need ≥ ${MIN_ASSERT}`);
  if (reasons.length) weak.set(sf, reasons);
}

const failures = [];
// (1) every non-exempt spec must clear the bar, unless grandfathered.
for (const [sf, reasons] of weak) {
  if (exSet.has(sf)) continue;
  failures.push(`${sf}: weak e2e spec — ${reasons.join("; ")}. Strengthen it, or grandfather it in ${exFile}`);
}
// (2) exceptions stay honest: a listed spec that no longer exists, or
// now clears the bar, must be removed (drives the shrink).
const specSet = new Set(specFiles);
for (const ex of exSet) {
  if (!specSet.has(ex)) {
    failures.push(`${exFile}: "${ex}" is not a ${SUFFIX} spec — remove it`);
  } else if (!weak.has(ex)) {
    failures.push(`${exFile}: "${ex}" now meets the content bar — remove it (the list only shrinks)`);
  }
}

for (const f of failures) console.error(`::error::${f}`);
if (failures.length > 0) {
  console.error(`${failures.length} e2e content-quality problem(s).`);
  process.exit(1);
}
console.log(`OK: ${specFiles.length} ${SUFFIX} spec(s) scanned; ${weak.size} weak (all grandfathered); ${exSet.size} listed.`);
