import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { listFiles, parseArgs, stage, UsageError } from "../static-assets-stage.mjs";

// The Workers static-assets staging (FUT-4704): what one deploy uploads and
// what it hands the next one. Every case is a deploy sequence on real files.

const SCRIPT = fileURLToPath(new URL("../static-assets-stage.mjs", import.meta.url));
const DAY = 86400;
const T0 = 1_800_000_000;

function tree(files) {
  const dir = mkdtempSync(path.join(tmpdir(), "stage-build-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

/** One deploy: stage `files` against the archive `archiveIn`; returns the result and its dirs. */
function deploy(files, { archiveIn = "", now = T0, ...rest } = {}) {
  const work = mkdtempSync(path.join(tmpdir(), "stage-work-"));
  const opts = {
    build: tree(files), out: path.join(work, "out"), archiveIn, archiveOut: path.join(work, "archive"),
    prefix: "", carryDir: "assets", days: 7, maxFiles: 20000, now, summary: "", ...rest,
  };
  const warnings = [];
  const res = stage(opts, (m) => warnings.push(m));
  return { ...res, out: opts.out, archive: opts.archiveOut, warnings, uploaded: res.ok ? listFiles(opts.out) : [] };
}

const manifest = (archive) => JSON.parse(readFileSync(path.join(archive, "manifest.json"), "utf8")).files;

test("source maps never reach the upload nor the archive", () => {
  const r = deploy({ "index.html": "i", "assets/a.js": "a", "assets/a.js.map": "m", "assets/s.css.map": "m" });
  assert.equal(r.ok, true);
  assert.deepEqual(r.uploaded, ["assets/a.js", "index.html"]);
  assert.equal(r.summary.mapsLeftOut, 2);
  assert.deepEqual(Object.keys(manifest(r.archive)), ["assets/a.js"]);
});

test("the caller's _headers and _redirects are shipped at the assets root, unchanged", () => {
  const flat = deploy({ "index.html": "i", _headers: "/assets/*\n  Cache-Control: immutable\n", _redirects: "/a /b 301\n" });
  assert.deepEqual(flat.uploaded, ["_headers", "_redirects", "index.html"]);
  assert.equal(readFileSync(path.join(flat.out, "_headers"), "utf8"), "/assets/*\n  Cache-Control: immutable\n");

  // Under a prefix the app moves down, but Workers reads _headers only at the root.
  const admin = deploy({ "index.html": "i", "assets/x.js": "x", _headers: "/admin/*\n  X-Frame-Options: DENY\n" }, { prefix: "admin" });
  assert.deepEqual(admin.uploaded, ["_headers", "admin/assets/x.js", "admin/index.html"]);
  assert.equal(readFileSync(path.join(admin.out, "_headers"), "utf8"), "/admin/*\n  X-Frame-Options: DENY\n");
  assert.deepEqual(admin.summary.rootFiles, ["_headers"]);
  assert.deepEqual(Object.keys(manifest(admin.archive)), ["admin/assets/x.js"]);
});

test("a prefixed SPA gets its shell at /index.html too, only when asked", () => {
  const spa = deploy({ "index.html": "shell", "assets/a.js": "a" }, { prefix: "admin", rootIndex: true });
  assert.deepEqual(spa.uploaded, ["admin/assets/a.js", "admin/index.html", "index.html"]);
  assert.equal(readFileSync(path.join(spa.out, "index.html"), "utf8"), "shell");
  assert.ok(!("index.html" in manifest(spa.archive)));
  const plain = deploy({ "index.html": "shell" }, { prefix: "admin" });
  assert.deepEqual(plain.uploaded, ["admin/index.html"]);
  const root = deploy({ "index.html": "shell" }, { rootIndex: true });
  assert.deepEqual(root.uploaded, ["index.html"], "no prefix: nothing to copy");
});

test("a nested _headers is an ordinary file, not moved", () => {
  const r = deploy({ "index.html": "i", "docs/_headers": "x" }, { prefix: "app" });
  assert.deepEqual(r.uploaded, ["app/docs/_headers", "app/index.html"]);
});

test("the previous release's chunks are carried, and only the carry dir is archived", () => {
  const first = deploy({ "index.html": "v1", "assets/old.js": "o", "assets/old.js.br": "b", "logo.svg": "l" });
  assert.deepEqual(Object.keys(manifest(first.archive)), ["assets/old.js"], ".br twins and files outside assets/ are not archived");

  const second = deploy({ "index.html": "v2", "assets/new.js": "n" }, { archiveIn: first.archive, now: T0 + DAY });
  assert.deepEqual(second.uploaded, ["assets/new.js", "assets/old.js", "index.html"]);
  assert.equal(readFileSync(path.join(second.out, "index.html"), "utf8"), "v2", "the current build always wins");
  assert.equal(second.summary.carried, 1);
  assert.deepEqual(manifest(second.archive), {
    "assets/new.js": { retiredAt: null },
    "assets/old.js": { retiredAt: T0 + DAY },
  });
});

test("a carried file keeps its retirement date and leaves after `days`", () => {
  const a = deploy({ "assets/1.js": "1" }, { now: T0 });
  const b = deploy({ "assets/2.js": "2" }, { archiveIn: a.archive, now: T0 + DAY });
  // 1.js retired at T0+1d: still carried 1 s before T0+8d, gone at T0+8d.
  const c = deploy({ "assets/3.js": "3" }, { archiveIn: b.archive, now: T0 + 8 * DAY - 1 });
  assert.deepEqual(c.uploaded, ["assets/1.js", "assets/2.js", "assets/3.js"]);
  assert.equal(manifest(c.archive)["assets/1.js"].retiredAt, T0 + DAY, "carrying never refreshes the date");
  const d = deploy({ "assets/3.js": "3" }, { archiveIn: c.archive, now: T0 + 8 * DAY });
  assert.deepEqual(d.uploaded, ["assets/2.js", "assets/3.js"]);
  assert.equal(d.summary.expired, 1);
});

test("a file that comes back is current again, and days 0 carries nothing", () => {
  const a = deploy({ "assets/x.js": "x" }, { now: T0 });
  const b = deploy({ "assets/y.js": "y" }, { archiveIn: a.archive, now: T0 + DAY });
  const c = deploy({ "assets/x.js": "x" }, { archiveIn: b.archive, now: T0 + 2 * DAY });
  assert.equal(manifest(c.archive)["assets/x.js"].retiredAt, null);
  const none = deploy({ "assets/z.js": "z" }, { archiveIn: c.archive, now: T0 + 2 * DAY + 1, days: 0 });
  assert.deepEqual(none.uploaded, ["assets/z.js"]);
});

test("the file bound drops the carried files retired longest ago first", () => {
  const a = deploy({ "assets/a.js": "a" }, { now: T0 });
  const b = deploy({ "assets/b.js": "b" }, { archiveIn: a.archive, now: T0 + DAY });
  const c = deploy({ "assets/c.js": "c" }, { archiveIn: b.archive, now: T0 + 2 * DAY });
  const d = deploy({ "assets/d.js": "d", "index.html": "i" }, { archiveIn: c.archive, now: T0 + 3 * DAY, maxFiles: 4 });
  assert.equal(d.ok, true);
  // Candidates: c (retired now), b (+2d), a (+1d); room for 2 next to d.js and index.html.
  assert.deepEqual(d.uploaded, ["assets/b.js", "assets/c.js", "assets/d.js", "index.html"]);
  assert.equal(d.summary.droppedForLimit, 1);
  assert.ok(!("assets/a.js" in manifest(d.archive)));
  assert.match(d.warnings.join("\n"), /1 carried file\(s\) dropped to stay within 4 files/);
});

test("a build alone above the bound fails, writing nothing", () => {
  const r = deploy({ "a.js": "a", "b.js": "b", "c.js": "c", _headers: "h" }, { maxFiles: 2 });
  assert.equal(r.ok, false);
  assert.match(r.error, /3 files, above the 2-file bound/);
  assert.ok(!existsSync(r.archive), "no archive is written for a build that cannot deploy");

  const cli = spawnSync(process.execPath, [SCRIPT, "--build", tree({ "a.js": "a", "b.js": "b" }),
    "--out", path.join(mkdtempSync(path.join(tmpdir(), "o-")), "o"),
    "--archive-out", path.join(mkdtempSync(path.join(tmpdir(), "a-")), "a"), "--max-files", "1"], { encoding: "utf8" });
  assert.equal(cli.status, 1, cli.stderr);
  assert.match(cli.stderr, /::error::the build alone has 2 files/);
});

test("an unreadable or hostile archive never blocks the deploy", () => {
  const bad = tree({ "manifest.json": "{not json" });
  const r = deploy({ "assets/a.js": "a" }, { archiveIn: bad });
  assert.equal(r.ok, true);
  assert.match(r.warnings.join("\n"), /manifest is unreadable/);

  const hostile = tree({
    "manifest.json": JSON.stringify({ version: 1, files: {
      "../escape.js": { retiredAt: T0 }, "/abs.js": { retiredAt: T0 }, _headers: { retiredAt: T0 },
      "assets/gone.js": { retiredAt: T0 }, "assets/ok.js": { retiredAt: T0 },
    } }),
    "files/assets/ok.js": "ok", "files/_headers": "evil",
  });
  const h = deploy({ "assets/a.js": "a" }, { archiveIn: hostile, now: T0 + 1 });
  assert.deepEqual(h.uploaded, ["assets/a.js", "assets/ok.js"]);
  assert.equal(h.summary.missing, 1);
  assert.match(h.warnings.join("\n"), /1 archived file\(s\) listed in the manifest were not in the archive/);
});

test("an absent archive (the first deploy, an evicted cache) carries nothing", () => {
  const r = deploy({ "assets/a.js": "a" }, { archiveIn: path.join(tmpdir(), "no-such-archive-dir") });
  assert.equal(r.ok, true);
  assert.equal(r.summary.carried, 0);
  assert.deepEqual(r.warnings, []);
});

test("usage errors are one line and exit 2", () => {
  const base = ["--build", "b", "--out", "o", "--archive-out", "a"];
  for (const [argv, msg] of [
    [[...base, "--nope", "x"], /unknown flag: --nope/],
    [[...base, "--days", "1", "--days", "2"], /--days given twice/],
    [[...base, "--days", "seven"], /--days must be a whole number/],
    [[...base, "--days", ""], /--days must be a whole number/],
    [[...base, "--days", "400"], /--days must be between 0 and 365/],
    [[...base, "--max-files", "0"], /--max-files must be between 1/],
    [[...base, "--prefix", "../up"], /--prefix must be a plain relative path/],
    [[...base, "--carry-dir", "a//b"], /--carry-dir must be a plain relative path/],
    [["--out", "o", "--archive-out", "a"], /--build is required/],
    [[...base, "--summary"], /--summary needs a value/],
    [[...base, "--root-index", "true"], /--root-index must be yes or no/],
  ]) {
    assert.throws(() => parseArgs(argv), (e) => e instanceof UsageError && msg.test(e.message), argv.join(" "));
  }
  assert.equal(parseArgs([...base, "--prefix", "/admin/"]).prefix, "admin");

  const out = mkdtempSync(path.join(tmpdir(), "full-"));
  writeFileSync(path.join(out, "x"), "x");
  const cli = spawnSync(process.execPath, [SCRIPT, "--build", tree({ "a.js": "a" }), "--out", out,
    "--archive-out", path.join(out, "a")], { encoding: "utf8" });
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /::error::static-assets-stage: --out '.*' already holds files/);
});

test("the CLI stages, prints a summary line and writes the summary file", () => {
  const work = mkdtempSync(path.join(tmpdir(), "cli-"));
  const summary = path.join(work, "s.json");
  const r = spawnSync(process.execPath, [SCRIPT, "--build", tree({ "assets/a.js": "a", "assets/a.js.map": "m" }),
    "--out", path.join(work, "out"), "--archive-in", "", "--archive-out", path.join(work, "arch"),
    "--prefix", "", "--summary", summary], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /staged 1 current \+ 0 carried file\(s\) .*1 source map\(s\) left out/);
  assert.deepEqual(JSON.parse(readFileSync(summary, "utf8")).current, 1);
});
