/**
 * The four e2e spec gates, RUN the way the action runs them, over throwaway
 * trees and repositories: each gate's positive control (a tree it must pass)
 * and its counterexamples (a tree it must fail, with the message naming why).
 * The scripts were moved verbatim from quality.yml's heredocs (FUT-6116); these
 * cases are what keeps the move, and any later edit, honest.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ACTION_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

const STRONG = `import { expect, test } from "@playwright/test";
test("saves", async ({ page }) => {
  await page.goto("/x");
  await page.getByRole("button").click();
  await expect(page).toHaveURL(/done/);
  await expect(page.getByText("ok")).toHaveText("ok");
  await expect(page.getByText("ok")).toBeVisible();
});
`;
const RENDER_ONLY = `import { expect, test } from "@playwright/test";
test("renders", async ({ page }) => {
  await page.goto("/x");
  await expect(page.getByText("a")).toBeVisible();
  await expect(page.getByText("b")).toBeVisible();
});
`;

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "e2e-gates-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

const cleanEnv = (values) => {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  for (const [k, v] of Object.entries(values)) if (v !== undefined) env[k] = v;
  return env;
};

/** The action's `run: |` body, dedented, run as the runner runs it. */
function actionStep() {
  const lines = readFileSync(join(ACTION_DIR, "action.yml"), "utf8").split("\n");
  const at = lines.findIndex((l) => /^\s+run: \|$/.test(l));
  const indent = lines[at].indexOf("run:");
  const body = [];
  for (const l of lines.slice(at + 1)) {
    if (l.trim() !== "" && l.length - l.trimStart().length <= indent) break;
    body.push(l.slice(indent + 2));
  }
  return body.join("\n");
}

function run(cwd, values) {
  const r = spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", actionStep()], {
    cwd,
    encoding: "utf8",
    env: cleanEnv({ GITHUB_ACTION_PATH: ACTION_DIR, SPEC_SUFFIX: ".e2e.ts", ...values }),
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

const coverage = (cwd, extra = {}) =>
  run(cwd, { CHECK: "coverage", APP_DIRS: "pages", PAGE_FILE: "^index\\.tsx$", EXEMPT: ".journey.", EXCEPTIONS_FILE: "ex.json", ...extra });
const content = (cwd, extra = {}) =>
  run(cwd, { CHECK: "content", APP_DIRS: "pages", MIN_ASSERT: "2", EXEMPT: ".journey.", EXCEPTIONS_FILE: "ex.json", ...extra });

test("coverage passes a page with a spec in its subtree", (t) => {
  const root = tree({ "pages/a/index.tsx": "", "pages/a/a.e2e.ts": STRONG });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = coverage(root);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /OK: 1 route segment\(s\), 1 co-located \.e2e\.ts spec\(s\); 0 grandfathered\./);
});

test("coverage fails a new page folder with no spec, naming it", (t) => {
  const root = tree({ "pages/a/index.tsx": "", "pages/a/a.e2e.ts": STRONG, "pages/b/index.tsx": "" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = coverage(root);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /::error::pages\/b: page\.\* has no \.e2e\.ts spec in its subtree/);
});

test("coverage accepts a grandfathered page and refuses a listed one that gained a spec", (t) => {
  const root = tree({ "pages/a/index.tsx": "", "pages/b/index.tsx": "", "ex.json": '["pages/a","pages/b"]', "pages/b/b.e2e.ts": STRONG });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = coverage(root);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /"pages\/b" now has a \.e2e\.ts spec — remove it/);
  assert.doesNotMatch(r.out, /pages\/a: page/);
});

test("coverage refuses an orphan spec, but not an exempt one", (t) => {
  const root = tree({ "pages/a/index.tsx": "", "pages/a/a.e2e.ts": STRONG, "pages/x.e2e.ts": STRONG, "pages/y.journey.e2e.ts": STRONG });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = coverage(root);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /pages\/x\.e2e\.ts: e2e spec is not under any route segment/);
  assert.doesNotMatch(r.out, /y\.journey/);
});

test("coverage fails on an unreadable root and on an invalid page regex", (t) => {
  const root = tree({ "pages/a/index.tsx": "", "pages/a/a.e2e.ts": STRONG });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.match(coverage(root, { APP_DIRS: "pages,nope" }).out, /nope: unreadable/);
  const bad = coverage(root, { PAGE_FILE: "(" });
  assert.equal(bad.status, 1);
  assert.match(bad.out, /e2e-coverage-page-file is not a valid regex/);
});

test("content passes a spec that acts and then asserts a behaviour", (t) => {
  const root = tree({ "pages/a/a.e2e.ts": STRONG });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = content(root);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /OK: 1 \.e2e\.ts spec\(s\) scanned/);
});

test("content fails a render-only spec, and passes it while grandfathered", (t) => {
  const root = tree({ "pages/a/a.e2e.ts": RENDER_ONLY });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = content(root);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /pages\/a\/a\.e2e\.ts/);
  writeFileSync(join(root, "ex.json"), '["pages/a/a.e2e.ts"]');
  const listed = content(root);
  assert.equal(listed.status, 0, listed.out);
});

test("an unknown check fails rather than pass having run nothing", (t) => {
  const root = tree({});
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = run(root, { CHECK: "coverag" });
  assert.equal(r.status, 2);
  assert.match(r.out, /unknown check 'coverag'/);
});

// --- the ratchets, in a repository with an `origin` holding the base ---

function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A repo whose origin/main holds `base`, with `head` committed on top. */
function repoWith(base, head) {
  const root = mkdtempSync(join(tmpdir(), "e2e-ratchet-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "init", "-q", "-b", "main", work);
  git(work, "config", "user.email", "t@example.com");
  git(work, "config", "user.name", "t");
  const put = (files) => {
    for (const [path, body] of Object.entries(files)) {
      if (body === null) { rmSync(join(work, path), { force: true }); continue; }
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), body);
    }
    git(work, "add", "-A");
    git(work, "commit", "-q", "--allow-empty", "-m", "c");
  };
  put({ "README": "x", ...base });
  git(work, "remote", "add", "origin", origin);
  git(work, "push", "-q", "origin", "main");
  git(work, "checkout", "-q", "-b", "feat");
  put(head);
  return { root, work };
}

const ratchet = (work, check) => run(work, { CHECK: check, EXCEPTIONS_FILE: "ex.json", BASE_REF: "main" });

test("coverage ratchet passes a shrink and refuses a growth", (t) => {
  const { root, work } = repoWith({ "ex.json": '["pages/a","pages/b"]' }, { "ex.json": '["pages/a"]' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ok = ratchet(work, "coverage-ratchet");
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /ratchet OK/);
  git(work, "checkout", "-q", "-b", "grow", "main");
  writeFileSync(join(work, "ex.json"), '["pages/a","pages/b","pages/c"]');
  git(work, "commit", "-qam", "grow");
  const r = ratchet(work, "coverage-ratchet");
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /may only shrink, never grow\. Added:\n {2}\+ pages\/c/);
});

test("coverage ratchet refuses a touched file under a listed segment, by prefix", (t) => {
  const { root, work } = repoWith({ "ex.json": '["pages/a"]', "pages/a/index.tsx": "1", "pages/ab/index.tsx": "1" },
    { "pages/a/deep/x.tsx": "2", "pages/ab/index.tsx": "2" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = ratchet(work, "coverage-ratchet");
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /still grandfathered[^\n]*\n {2}- pages\/a\n/);
  assert.doesNotMatch(r.out, /- pages\/ab/);
});

test("content ratchet refuses a touched listed spec, by exact path", (t) => {
  const { root, work } = repoWith({ "ex.json": '["pages/a/a.e2e.ts"]', "pages/a/a.e2e.ts": RENDER_ONLY },
    { "pages/a/a.e2e.ts": RENDER_ONLY + "\n" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = ratchet(work, "content-ratchet");
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /You changed specs still grandfathered/);
});

test("a ratchet with no exceptions file, or a file new at the base, passes", (t) => {
  const { root, work } = repoWith({}, { "ex.json": '["pages/a"]' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = ratchet(work, "coverage-ratchet");
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /establishing the grandfather baseline/);
  rmSync(join(work, "ex.json"));
  const none = ratchet(work, "content-ratchet");
  assert.equal(none.status, 0, none.out);
  assert.match(none.out, /nothing to ratchet/);
});

test("SKIP_FETCH lets a local pre-push ratchet against the origin/<base> it already has", (t) => {
  const { root, work } = repoWith({ "ex.json": '["pages/a"]' }, { "ex.json": '["pages/a","pages/z"]' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(work, "remote", "set-url", "origin", join(root, "gone.git"));
  const r = run(work, { CHECK: "coverage-ratchet", EXCEPTIONS_FILE: "ex.json", BASE_REF: "main", SKIP_FETCH: "1" });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /\+ pages\/z/);
  assert.doesNotMatch(r.out, /fatal:/);
  // Without it the fetch runs, and a fetch that fails fails the step
  // (the runner's errexit, kept by ratchet.sh) rather than ratchet on a stale base.
  const fetched = ratchet(work, "coverage-ratchet");
  assert.notEqual(fetched.status, 0, fetched.out);
  assert.match(fetched.out, /fatal:/);
  assert.doesNotMatch(fetched.out, /\+ pages\/z/);
});
