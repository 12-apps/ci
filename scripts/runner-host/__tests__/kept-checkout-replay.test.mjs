// FUT-7169: a slot that keeps its checkouts' git objects (CI_RUNNER_GIT_KEEP=1)
// must hand every next job the same tree a fresh clone would. The unit tests
// look at the files work_reset leaves; this one runs real git: actions/checkout
// v4's own command order against a local origin, job after job on one slot,
// with the supervisor's work_reset in between, and checks each job's tree.
// The FUT-6459 reset passed its unit tests and still broke a full checkout that
// followed a non-cone sparse one; that order is the first case here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SUPERVISOR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "supervisor.sh");
const URL = "https://github.com/acme/app";

function sh(cmd, opts = {}) {
  const r = spawnSync("bash", ["-c", `set -euo pipefail\n${cmd}`], { encoding: "utf8", ...opts });
  if (r.status !== 0) throw new Error(`${cmd}\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

// An origin with two commits: A, then B, which edits, adds and deletes files.
function origin(root) {
  const src = path.join(root, "src");
  const files = {
    "package.json": '{"name":"app","packageManager":"pnpm@10.0.0"}\n',
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "scripts/diagnose/read.sh": "echo read\n",
    "scripts/diagnose/alert.sh": "echo alert\n",
    "scripts/build.mjs": "export {}\n",
  };
  for (let i = 0; i < 40; i++) files[`apps/web/src/m${i}.ts`] = `export const m${i} = ${i};\n`;
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    writeFileSync(path.join(src, rel), body);
  }
  sh(`cd "${src}" && git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm A
      echo 'export const b = 1;' > apps/web/src/b.ts && echo changed > scripts/diagnose/read.sh && git rm -q apps/web/src/m0.ts
      git add -A && git -c user.name=t -c user.email=t@t commit -qm B
      echo 'export const c = 1;' > apps/web/src/c.ts && git add -A && git -c user.name=t -c user.email=t@t commit -qm C
      git clone -q --bare . "${root}/origin.git" && git -C "${root}/origin.git" config uploadpack.allowAnySHA1InWant true`);
  const [c, b, a] = sh(`git -C "${src}" rev-list main`).trim().split("\n");
  return { a, b, c, src };
}

// One job's checkout, in actions/checkout v4's order (src/git-source-provider.ts,
// src/git-directory-helper.ts): reuse an existing repository with the same
// origin URL, else start one; fetch (a sparse one with --filter=blob:none, as
// v4 does); then sparse or not; then check out. It prints whether the job
// reused the kept repository or started fresh, and "killed" stops a job between
// its fetch and its checkout, as a cancelled run does.
const CHECKOUT = String.raw`
checkout() {
  local repo="$1" sha="$2" depth="$3" sparse="$4" patterns="$5" killed="$6"
  mkdir -p "$repo" && cd "$repo"
  mode=fresh
  if [[ -d .git ]]; then
    mode=reused
    if [[ "$(git config --local --get remote.origin.url || true)" != "$URL" ]]; then
      find . -mindepth 1 -maxdepth 1 -exec rm -rf {} +; mode=fresh
    else
      rm -f .git/index.lock .git/shallow.lock
      if git rev-parse --symbolic-full-name --verify --quiet HEAD >/dev/null; then git checkout -q --detach; fi
      for b in $(git for-each-ref --format='%(refname:short)' refs/heads); do git branch --delete --force "$b" >/dev/null; done
      if ! { git clean -ffdx >/dev/null && git reset -q --hard HEAD; } 2>/dev/null; then
        find . -mindepth 1 -maxdepth 1 -exec rm -rf {} +; mode=fresh
      fi
    fi
  fi
  if [[ ! -d .git ]]; then git init -q && git remote add origin "$URL"; fi
  git config --local gc.auto 0
  if [[ "$sparse" == none ]]; then
    git sparse-checkout disable
    git config --local --unset-all extensions.worktreeConfig || true
  fi
  echo "mode=$mode"
  local filter=""; [[ "$sparse" != none ]] && filter=--filter=blob:none
  if [[ "$depth" == 0 ]]; then
    local unshallow=""; [[ -f .git/shallow ]] && unshallow=--unshallow
    git -c protocol.version=2 fetch -q --prune --no-recurse-submodules $unshallow $filter origin '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*'
  else
    git -c protocol.version=2 fetch -q --no-tags --prune --no-recurse-submodules --depth="$depth" $filter origin "+$sha:refs/remotes/origin/main"
  fi
  [[ "$killed" == 1 ]] && { echo killed; return 0; }
  case "$sparse" in
    cone) git sparse-checkout set $patterns ;;
    nocone) git config core.sparseCheckout true; for p in $patterns; do echo "$p" >> .git/info/sparse-checkout; done ;;
  esac
  git checkout -q --progress --force "$sha"
}
`;

// One slot, several jobs. Each job: work_reset, checkout, check the tree.
function slot(jobs, { keep = "1" } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "replay-"));
  try {
    const o = origin(root);
    const gitconfig = path.join(root, "gitconfig");
    writeFileSync(gitconfig, `[url "file://${root}/origin.git"]\n\tinsteadOf = ${URL}\n[user]\n\tname = t\n\temail = t@t\n`);
    const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1", URL, CI_RUNNER_GIT_KEEP: keep };
    const work = path.join(root, "slot-1-work");
    const repo = path.join(work, "app", "app");
    const results = [];
    for (const job of jobs) {
      const sha = o[job.ref];
      const r = spawnSync("bash", ["-c", `set -euo pipefail
        slot=1 data_dir="$1" CI_RUNNER_DISK=""
        log() { echo "$*" >&2; }
        eval "$(sed -n '/^keep_store=0$/,/^work_seed() {$/{/^work_seed() {$/!p}' "$2")"
        ${CHECKOUT}
        work_reset
        checkout "$3" "$4" "$5" "$6" "$7" "$8"
        [[ "$8" == 1 ]] && exit 0
        # The tree a fresh clone of this commit has, against the one on disk.
        cd "$3"
        want=$(git ls-tree -r --name-only "$4" | sort)
        if [[ "$6" != none ]]; then want=$(git ls-files -t | awk '$1 == "H" { print $2 }' | sort); fi
        have=$(cd "$3" && find . -path ./.git -prune -o -type f -print | sed 's#^\\./##' | sort)
        echo "status=$(git status --porcelain | wc -l) want=$(echo "$want" | grep -c . || true) have=$(echo "$have" | grep -c . || true)"
        [[ "$want" == "$have" ]] && echo same || { echo differ; diff <(echo "$want") <(echo "$have") | head -5; }`,
        "_", root, SUPERVISOR, repo, sha, String(job.depth ?? 1), job.sparse ?? "none", job.patterns ?? "", job.killed ? "1" : ""],
        { encoding: "utf8", env });
      results.push({ job, status: r.status, out: r.stdout, err: r.stderr });
    }
    return { results, o };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function assertJobs({ results }) {
  for (const { job, status, out, err } of results) {
    const label = JSON.stringify(job);
    assert.equal(status, 0, `${label}\n${out}\n${err}`);
    if (job.killed) continue;
    assert.match(out, /status=0 /, `${label}: git status is not clean\n${out}`);
    assert.match(out, /\bsame\b/, `${label}: the tree on disk is not the commit's\n${out}`);
  }
}

test("a non-cone sparse job, then full ones, on one slot: each gets its whole tree (FUT-7169)", () => {
  assertJobs(slot([
    { ref: "b", sparse: "nocone", patterns: "/scripts/diagnose/" },
    { ref: "a" },
    { ref: "b" },
  ]));
});

test("full, cone sparse, full, and a second non-cone sparse in a row (FUT-7169)", () => {
  const run = slot([
    { ref: "b" },
    { ref: "a", sparse: "cone", patterns: "scripts" },
    { ref: "b" },
    { ref: "b", sparse: "nocone", patterns: "/package.json" },
    { ref: "b", sparse: "nocone", patterns: "/scripts/" },
    { ref: "a" },
  ]);
  assertJobs(run);
  // A sparse job has only its patterns on disk, never the last job's.
  assert.match(run.results[3].out, /want=1 have=1/, run.results[3].out);
});

test("a shallow checkout, then a full-history one, then shallow again, each reusing the last (FUT-7169)", () => {
  const run = slot([{ ref: "a" }, { ref: "b", depth: 0 }, { ref: "a" }, { ref: "b" }]);
  assertJobs(run);
  // The point of keeping: every job after the first reuses the repository.
  assert.deepEqual(run.results.map((r) => /mode=(\w+)/.exec(r.out)?.[1]), ["fresh", "reused", "reused", "reused"]);
});

test("a sparse job cancelled between its fetch and its checkout: the next jobs still work (FUT-7169)", () => {
  // The sparse fetch is a partial clone (--filter=blob:none). Kept, its tip
  // would be a "have" whose blobs never come, and every later fetch of B or
  // its child would fail. The rebuild drops a partial clone instead.
  const run = slot([
    { ref: "a" },
    { ref: "b", sparse: "nocone", patterns: "/scripts/", killed: true },
    { ref: "b" },
    { ref: "c" },
    { ref: "c" },
  ]);
  assertJobs(run);
  assert.deepEqual(run.results.map((r) => /mode=(\w+)/.exec(r.out)?.[1]), ["fresh", "reused", "fresh", "reused", "reused"]);
});

test("with kept checkouts off, every job starts fresh and still passes", () => {
  assertJobs(slot([
    { ref: "b", sparse: "nocone", patterns: "/scripts/diagnose/" },
    { ref: "a" },
    { ref: "b", depth: 0 },
  ], { keep: "0" }));
});
