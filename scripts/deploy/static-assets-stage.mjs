#!/usr/bin/env node
// Stage one static app for a Cloudflare Workers static-assets upload (FUT-4704).
//
// Shipped by .github/actions/static-assets-stage and called by
// deploy-cloudflare.yml's `deploy-assets` job. It turns the build artifact plus
// the retained archive of earlier releases into the directory wrangler uploads,
// and writes the archive the next deploy restores. Node builtins only.
//
// What it does, in order:
//   1. Copies the build into `--out`, under `--prefix` when the app is served
//      below a path (`admin` -> /admin/...). Every `*.map` is left out: a source
//      map is uploaded to Sentry by the caller's own build, never served.
//   2. Keeps the caller's `_headers` and `_redirects`: Workers reads them only
//      from the ROOT of the assets directory, so with a prefix they move up
//      there, unchanged (their rules name the full served path). With
//      `--root-index yes` the build's `index.html` is also copied to the root:
//      single-page-application fallback serves `/index.html`, never
//      `/<prefix>/index.html`, so a prefixed SPA needs its shell there.
//   3. Carries the previous releases' files from the archive (`--archive-in`):
//      a tab opened before this deploy still asks for its old hashed chunks,
//      and the Workers API never hands old files back. A file stays for less
//      than `--days` after the first deploy that no longer shipped it, then
//      goes (`--days 0` carries nothing).
//   4. Bounds the upload at `--max-files` (Cloudflare's 20,000 files per Worker
//      version): the carried files retired LONGEST ago are dropped first. The
//      current build alone above the bound fails (exit 1): that build cannot
//      deploy at all.
//   5. Writes `--archive-out`: the current build's carried-eligible files
//      (those under `--carry-dir`, never maps nor `.br`/`.gz` twins) plus what
//      was carried, with `manifest.json` recording when each one retired.
//
// Exit codes: 0 staged; 1 the current build alone exceeds --max-files;
// 2 usage error (unknown flag, bad value, an existing non-empty output dir).
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULTS = Object.freeze({ prefix: "", carryDir: "assets", days: 7, maxFiles: 20000 });
const ROOT_FILES = new Set(["_headers", "_redirects"]);
const DAY = 86400;

export class UsageError extends Error {}

/** Parse argv into options. Every flag takes one value; a repeat or an unknown flag is a usage error. */
export function parseArgs(argv) {
  const flags = {
    "--build": "build", "--out": "out", "--archive-in": "archiveIn", "--archive-out": "archiveOut",
    "--prefix": "prefix", "--carry-dir": "carryDir", "--days": "days", "--max-files": "maxFiles",
    "--now": "now", "--summary": "summary", "--root-index": "rootIndex",
  };
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = flags[argv[i]];
    if (!key) throw new UsageError(`unknown flag: ${argv[i]}`);
    if (key in o) throw new UsageError(`${argv[i]} given twice`);
    if (i + 1 >= argv.length) throw new UsageError(`${argv[i]} needs a value`);
    o[key] = argv[i + 1];
  }
  for (const k of ["build", "out", "archiveOut"]) {
    if (!o[k]) throw new UsageError(`--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} is required`);
  }
  const int = (name, v, min, max) => {
    if (!/^\d+$/.test(String(v))) throw new UsageError(`${name} must be a whole number, not '${v}'`);
    const n = Number(v);
    if (n < min || n > max) throw new UsageError(`${name} must be between ${min} and ${max}, not ${n}`);
    return n;
  };
  return {
    build: o.build,
    out: o.out,
    archiveIn: o.archiveIn ?? "",
    archiveOut: o.archiveOut,
    prefix: normalizeRel(o.prefix ?? DEFAULTS.prefix, "--prefix"),
    carryDir: normalizeRel(o.carryDir ?? DEFAULTS.carryDir, "--carry-dir"),
    days: int("--days", o.days ?? DEFAULTS.days, 0, 365),
    maxFiles: int("--max-files", o.maxFiles ?? DEFAULTS.maxFiles, 1, 1000000),
    now: o.now === undefined ? Math.floor(Date.now() / 1000) : int("--now", o.now, 0, 2 ** 40),
    summary: o.summary ?? "",
    rootIndex: yesNo(o.rootIndex ?? "no", "--root-index"),
  };
}

function yesNo(v, name) {
  if (v === "yes") return true;
  if (v === "no") return false;
  throw new UsageError(`${name} must be yes or no, not '${v}'`);
}

/** A relative posix path with no leading/trailing slash; `..` or an absolute path is refused. */
export function normalizeRel(value, name) {
  const v = String(value).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (v === "") return "";
  if (v.split("/").some((s) => s === ".." || s === "." || s === "")) {
    throw new UsageError(`${name} must be a plain relative path, not '${value}'`);
  }
  return v;
}

/** Every regular file under `dir`, as posix paths relative to it, sorted. Symlinks are not followed. */
export function listFiles(dir) {
  const out = [];
  const walk = (abs, rel) => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      const a = path.join(abs, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(a, r);
      else if (e.isFile()) out.push(r);
    }
  };
  walk(dir, "");
  return out.sort();
}

const isMap = (p) => p.endsWith(".map");
const isPrecompressed = (p) => p.endsWith(".br") || p.endsWith(".gz");
const join = (...parts) => parts.filter(Boolean).join("/");
const under = (p, dir) => dir === "" || p.startsWith(`${dir}/`);
/** A path read back from a manifest: relative, no `..`, not a root file. */
const safeEntry = (p) => {
  try {
    return typeof p === "string" && normalizeRel(p, "entry") === p && p !== "" && !ROOT_FILES.has(p);
  } catch {
    return false;
  }
};

function copy(from, to) {
  mkdirSync(path.dirname(to), { recursive: true });
  copyFileSync(from, to);
}

function emptyOrAbsent(dir) {
  return !existsSync(dir) || readdirSync(dir).length === 0;
}

/** Read the archive manifest; a missing or unreadable one is an empty archive plus a warning. */
export function readManifest(archiveIn, warn) {
  if (!archiveIn || !existsSync(path.join(archiveIn, "manifest.json"))) return {};
  try {
    const m = JSON.parse(readFileSync(path.join(archiveIn, "manifest.json"), "utf8"));
    if (!m || typeof m.files !== "object" || m.files === null || Array.isArray(m.files)) throw new Error("no files map");
    return m.files;
  } catch (e) {
    warn(`the carry-over archive's manifest is unreadable (${e.message}): starting without carried files`);
    return {};
  }
}

/**
 * Stage the upload. Returns the summary; throws UsageError on bad input and
 * returns `{ ok: false }` when the current build alone exceeds the bound.
 */
export function stage(opts, warn = (m) => process.stderr.write(`::warning::${m}\n`)) {
  const { build, out, archiveIn, archiveOut, prefix, carryDir, days, maxFiles, now, rootIndex = false } = opts;
  if (!existsSync(build) || !lstatSync(build).isDirectory()) throw new UsageError(`--build '${build}' is not a directory`);
  if (!emptyOrAbsent(out)) throw new UsageError(`--out '${out}' already holds files`);
  if (!emptyOrAbsent(archiveOut)) throw new UsageError(`--archive-out '${archiveOut}' already holds files`);

  const summary = { current: 0, carried: 0, expired: 0, droppedForLimit: 0, missing: 0, mapsLeftOut: 0, rootFiles: [], maxFiles, days };
  const carryRoot = join(prefix, carryDir);
  const current = new Set();
  const plan = []; // [from, to]

  for (const rel of listFiles(build)) {
    if (isMap(rel)) { summary.mapsLeftOut++; continue; }
    if (ROOT_FILES.has(rel)) { plan.push([path.join(build, rel), rel]); summary.rootFiles.push(rel); continue; }
    const dest = join(prefix, rel);
    plan.push([path.join(build, rel), dest]);
    current.add(dest);
    if (rootIndex && prefix && rel === "index.html") {
      plan.push([path.join(build, rel), "index.html"]);
      current.add("index.html");
      summary.rootFiles.push("index.html");
    }
  }
  summary.current = current.size;
  if (current.size > maxFiles) {
    return { ok: false, summary, error: `the build alone has ${current.size} files, above the ${maxFiles}-file bound of one Worker version` };
  }

  // Previous releases: what is not in this build and retired less than `days` ago.
  const old = readManifest(archiveIn, warn);
  const candidates = [];
  for (const [p, entry] of Object.entries(old)) {
    if (!safeEntry(p) || current.has(p)) continue;
    const r = entry && Number.isInteger(entry.retiredAt) ? entry.retiredAt : now;
    if (now - r >= days * DAY) { summary.expired++; continue; }
    const from = path.join(archiveIn, "files", p);
    if (!existsSync(from)) { summary.missing++; continue; }
    candidates.push({ p, retiredAt: r, from });
  }
  // Newest retirement first: under the bound, the chunks a recent tab needs stay.
  candidates.sort((a, b) => b.retiredAt - a.retiredAt || a.p.localeCompare(b.p));
  const room = maxFiles - current.size;
  const kept = candidates.slice(0, room);
  summary.droppedForLimit = candidates.length - kept.length;
  summary.carried = kept.length;
  if (summary.missing) warn(`${summary.missing} archived file(s) listed in the manifest were not in the archive`);
  if (summary.droppedForLimit) {
    warn(`${summary.droppedForLimit} carried file(s) dropped to stay within ${maxFiles} files (oldest retirements first)`);
  }

  // Write the upload and the next archive.
  const files = {};
  for (const [from, to] of plan) {
    copy(from, path.join(out, to));
    if (current.has(to) && under(to, carryRoot) && !isPrecompressed(to)) {
      copy(from, path.join(archiveOut, "files", to));
      files[to] = { retiredAt: null };
    }
  }
  for (const k of kept) {
    copy(k.from, path.join(out, k.p));
    copy(k.from, path.join(archiveOut, "files", k.p));
    files[k.p] = { retiredAt: k.retiredAt };
  }
  mkdirSync(archiveOut, { recursive: true });
  writeFileSync(path.join(archiveOut, "manifest.json"), `${JSON.stringify({ version: 1, files }, null, 1)}\n`);
  mkdirSync(out, { recursive: true });
  return { ok: true, summary };
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
    const res = stage(opts);
    const s = res.summary;
    if (opts.summary) writeFileSync(opts.summary, `${JSON.stringify(s)}\n`);
    if (!res.ok) {
      process.stderr.write(`::error::${res.error}\n`);
      process.exit(1);
    }
    process.stdout.write(
      `staged ${s.current} current + ${s.carried} carried file(s) ` +
        `(${s.expired} expired after ${s.days} day(s), ${s.droppedForLimit} dropped for the ${s.maxFiles}-file bound, ` +
        `${s.mapsLeftOut} source map(s) left out; root files: ${s.rootFiles.join(", ") || "none"})\n`,
    );
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`::error::static-assets-stage: ${e.message}\n`);
      process.exit(2);
    }
    throw e;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
