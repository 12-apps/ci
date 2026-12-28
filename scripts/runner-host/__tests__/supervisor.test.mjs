import { strict as assert } from "node:assert";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, linkSync, statSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// What one runner slot actually does against GitHub and Docker.
//
// `supervisor.sh` is the only code between a host and a job, and each thing it
// can get wrong is quiet: a runner registered without the label never gets a
// job (CI just queues), a JIT config on `docker run`'s argv sits in the host's
// `ps` for the length of the job, a container without a big /dev/shm crashes
// Chromium mid-suite, a cleanup that matches too loosely deregisters the
// neighbouring slot's live runner, and a job that never ends holds its slot for
// ever. So iterations are run for real here, with `curl` and `docker` replaced
// by stubs that record what they were asked, and each property is asserted on
// the record.
//
// Dependency-free (node: builtins + bash + jq + openssl) so it runs in
// self-test.yml, which has no install step.

const SCRIPT = fileURLToPath(new URL("../supervisor.sh", import.meta.url));
const JIT = "SECRET-JIT-CONFIG-VALUE";
const INSTALL_TOKEN = "ghs_INSTALLATION_TOKEN_VALUE";

/**
 * Stub `curl` and `docker` on PATH. Each appends {bin, argv, jit} to a log.
 * docker: `inspect ...Running` answers true for `runPolls` calls, then false;
 * `logs` prints `logs`. That is how a job's life is simulated.
 */
function stubs({ queue = null, jitFails = false, runPolls = 0, logs = "", staleImage = false, busy = false, drain = false, state = null, daemonDownPolls = 0, diag = null, usage = null } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "supervisor-"));
  const log = path.join(dir, "calls.jsonl");
  const record = (bin) => `#!/usr/bin/env bash
jq -cn --arg bin ${bin} --arg jit "\${RUNNER_JITCONFIG:-}" '{bin:$bin, argv:$ARGS.positional, jit:$jit}' --args -- "$@" >> "${log}"
`;
  writeFileSync(
    path.join(dir, "curl"),
    `${record("curl")}
url=""
for a in "$@"; do case "$a" in https://*) url="$a";; esac; done
case "$url" in
  */actions/runners/[0-9]*)
    # busy: GitHub answers 422 to deleting a runner it has handed a job.
    if [[ " $* " == *" DELETE "* && ${busy ? 1 : 0} == 1 ]]; then exit 22; fi
    echo '{}' ;;
  */generate-jitconfig)
    prev=""; for a in "$@"; do [[ "$prev" == -d ]] && jq -r .name <<<"$a" > "${dir}/registered"; prev="$a"; done
    ${jitFails ? "exit 22" : `echo '{"encoded_jit_config":"${JIT}"}'`} ;;
  */actions/runs\\?status=*|*/actions/runs/*/jobs\\?*)
    # queue (FUT-6459): runs-<status>.json and jobs-<id>.json, or a failure.
    q="${dir}/queue"
    [[ -f "$q/fail" ]] && { case "$(cat "$q/fail")" in timeout) exit 28 ;; garbage) echo 'not json'; exit 0 ;; *) exit 22 ;; esac; }
    case "$url" in
      */jobs\\?*) id="\${url%/jobs\\?*}"; id="\${id##*/}"; cat "$q/jobs-$id.json" 2>/dev/null || echo '{"jobs":[]}' ;;
      *) st="\${url#*status=}"; st="\${st%%&*}"; cat "$q/runs-$st.json" 2>/dev/null || echo '{"workflow_runs":[]}' ;;
    esac ;;
  */repos/acme/app/installation) echo '{"id":42}' ;;
  */app/installations/42/access_tokens) echo '{"token":"${INSTALL_TOKEN}"}' ;;
  */actions/runners\\?*) jq -n --arg mine "$(cat "${dir}/registered" 2>/dev/null)" '{runners: ([
      {id:7, name:"host-1-1700000000", status:"offline"},
      {id:8, name:"host-1-1700000001", status:"online"},
      {id:9, name:"host-10-1700000002", status:"offline"},
      {id:10, name:"other-1-1", status:"offline"}]
      + (if $mine == "" then [] else [{id:99, name:$mine, status:"online"}] end))}' ;;
  *) echo '{}' ;;
esac
`,
  );
  const counter = path.join(dir, "polls");
  writeFileSync(counter, "0");
  const downCounter = path.join(dir, "down-polls");
  writeFileSync(downCounter, "0");
  const downFlag = path.join(dir, "daemon-down");
  writeFileSync(path.join(dir, "logs.txt"), logs);
  writeFileSync(
    path.join(dir, "docker"),
    `${record("docker")}
case "$1" in
  image) echo sha-current ;;
  inspect)
    if [[ "$*" == *'{{.Image}}'* ]]; then echo ${staleImage ? "sha-previous" : "sha-current"}
    elif [[ "$*" == *Running* ]]; then
      # daemonDownPolls: the first inspects find no daemon (a dockerd or
      # containerd restart); \`info\` fails too while it is down.
      d=$(cat "${downCounter}")
      if (( d < ${daemonDownPolls} )); then echo $((d + 1)) > "${downCounter}"; touch "${downFlag}"; exit 1; fi
      rm -f "${downFlag}"
      n=$(cat "${counter}"); echo $((n + 1)) > "${counter}"
      if (( n < ${runPolls} )); then echo true; else echo false; fi
    else echo 4242; fi ;;
  logs) cat "${path.join(dir, "logs.txt")}" ;;
  # \`docker cp <container>:<path> -\` streams a tar: the runner's _diag, or
  # the job's usage ledger (FUT-5837).
  cp) case "$2" in
        *:/run/ci-runner-usage/ledger) [[ -f "${dir}/usage.tar" ]] || exit 1; cat "${dir}/usage.tar" ;;
        *) [[ -f "${dir}/diag.tar" ]] || exit 1; cat "${dir}/diag.tar" ;;
      esac ;;
  info) [[ -e "${downFlag}" ]] && exit 1 ;;
  run) echo cid ;;
esac
exit 0
`,
  );
  for (const bin of ["curl", "docker"]) chmodSync(path.join(dir, bin), 0o755);
  if (queue) {
    const q = path.join(dir, "queue");
    mkdirSync(q);
    if (queue.fail) writeFileSync(path.join(q, "fail"), queue.fail);
    for (const [status, ids] of Object.entries(queue.runs ?? {})) {
      writeFileSync(path.join(q, `runs-${status}.json`), JSON.stringify({ workflow_runs: ids.map((id) => ({ id })) }));
    }
    for (const [id, jobs] of Object.entries(queue.jobs ?? {})) writeFileSync(path.join(q, `jobs-${id}.json`), JSON.stringify({ jobs }));
  }
  if (state) writeFileSync(path.join(dir, "slot-1.json"), JSON.stringify(state));
  if (diag) {
    const src = path.join(dir, "diag-src", "_diag");
    mkdirSync(src, { recursive: true });
    for (const [name, body] of Object.entries(diag)) writeFileSync(path.join(src, name), body);
    execFileSync("tar", ["-cf", path.join(dir, "diag.tar"), "-C", path.dirname(src), "_diag"]);
  }
  if (usage !== null) {
    const src = path.join(dir, "usage-src");
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, "ledger"), usage);
    execFileSync("tar", ["-cf", path.join(dir, "usage.tar"), "-C", src, "ledger"]);
  }
  if (drain) {
    // install.sh touches it AFTER the slot started: an mtime in the future
    // stands for that without sleeping in the test.
    const f = path.join(dir, "drain");
    writeFileSync(f, "");
    const later = new Date(Date.now() + 60_000);
    utimesSync(f, later, later);
  }
  return { dir, log };
}

function runOnce(env = {}, opts = {}) {
  const { dir, log } = stubs(opts);
  // stderr goes to a FILE: on timeout spawnSync closes its pipes, and the
  // stopping supervisor's own log line would die of SIGPIPE — journald, what
  // it writes to in production, never goes away under it.
  const errPath = path.join(dir, "stderr.txt");
  const errFd = openSync(errPath, "w");
  const result = spawnSync("bash", [SCRIPT, opts.slot ?? "1"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", errFd],
    timeout: opts.stopAfterMs ?? 30_000,
    killSignal: "SIGTERM",
    env: {
      PATH: `${opts.extraPath ? `${opts.extraPath}:` : ""}${dir}:${process.env.PATH}`,
      CI_RUNNER_TOKEN: "pat",
      CI_RUNNER_SCOPE: "repos/acme/app",
      CI_RUNNER_LABELS: "acme-ci, gpu ,",
      CI_RUNNER_NAME: "host",
      CI_RUNNER_API: "https://api.test",
      CI_RUNNER_ONCE: "1",
      CI_RUNNER_STATE_DIR: dir,
      CI_RUNNER_DATA_DIR: dir,
      CI_RUNNER_POLL_SECONDS: "0.2",
      CI_RUNNER_GITHUB_PIN: "0",
      ...env,
    },
  });
  closeSync(errFd);
  result.stderr = readFileSync(errPath, "utf8");
  let calls = [];
  try {
    calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    // no calls recorded
  }
  const statePath = path.join(dir, "slot-1.json");
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : null;
  return { ...result, calls, state, dir };
}

const argAfter = (argv, flag) => argv[argv.indexOf(flag) + 1];
const dockerRun = (calls) => calls.find((c) => c.bin === "docker" && c.argv[0] === "run");

test("registers a JIT runner with the labels, group and a slot-scoped name", () => {
  const { status, stderr, calls } = runOnce();
  assert.equal(status, 0, stderr);
  const url = "https://api.test/repos/acme/app/actions/runners/generate-jitconfig";
  const post = calls.find((c) => c.bin === "curl" && c.argv.some((arg) => arg === url));
  assert.ok(post, "no generate-jitconfig call was made on the configured scope");
  assert.equal(argAfter(post.argv, "-X"), "POST");
  const body = JSON.parse(argAfter(post.argv, "-d"));
  // Whitespace and empty entries are dropped: a label GitHub stores as " gpu "
  // is a label `runs-on: gpu` never matches, and the job queues forever.
  assert.deepEqual(body.labels, ["acme-ci", "gpu"]);
  // GitHub's own work folder: actions/cache restores paths outside the
  // workspace relative to it, so any other depth restores them elsewhere.
  assert.equal(body.work_folder, "/home/runner/work");
  assert.equal(body.runner_group_id, 1);
  assert.match(body.name, /^host-1-\d+$/);
});

test("starts the job container isolated, capped, sized for Chromium, without the JIT on argv", () => {
  const { calls } = runOnce({ CI_RUNNER_MEMORY: "6000m", CI_RUNNER_CPUS: "2.5", CI_RUNNER_IMAGE: "img:tag" });
  const run = dockerRun(calls);
  assert.ok(run, "the job container was never started");
  const a = run.argv;
  assert.ok(a.includes("--privileged"), "the job's own dockerd needs --privileged");
  assert.equal(argAfter(a, "--shm-size"), "2g");
  assert.equal(argAfter(a, "--volume"), "/var/lib/docker");
  assert.equal(argAfter(a, "--memory"), "6000m");
  assert.equal(argAfter(a, "--memory-swap"), "6000m");
  assert.equal(argAfter(a, "--cpus"), "2.5");
  assert.equal(argAfter(a, "--log-driver"), "journald");
  assert.equal(argAfter(a, "--log-opt"), "tag=ci-runner-1");
  assert.equal(a.at(-1), "img:tag");
  assert.equal(argAfter(a, "--env"), "RUNNER_JITCONFIG", "the JIT must be passed by name");
  assert.ok(!a.some((x) => x.includes(JIT)), "the JIT config leaked onto docker's argv");
  assert.equal(run.jit, JIT, "docker did not receive the JIT config through its environment");
});

test("each slot owns its own cores, so the tools inside size themselves to what they get", () => {
  const cpuset = (slot, env = {}) =>
    argAfter(dockerRun(runOnce({ CI_RUNNER_SLOTS: "2", CI_RUNNER_NPROC: "8", ...env }, { slot }).calls).argv, "--cpuset-cpus");
  assert.equal(cpuset("1"), "0-3");
  assert.equal(cpuset("2"), "4-7");
  assert.equal(cpuset("2", { CI_RUNNER_SLOTS: "3" }), "2-3", "8 cores / 3 slots = 2 each; the spare core is left over");
});

test("a one-slot host's slot owns both of its cores and 90% of its RAM (README, A medium pool)", () => {
  // FUT-4944: HOST_SLOTS=1 on a 2-vCPU host, one shape the medium pool may take.
  const run = dockerRun(runOnce({ CI_RUNNER_SLOTS: "1", CI_RUNNER_NPROC: "2", CI_RUNNER_MEMORY: "auto", CI_RUNNER_MEM_MB: "15800" }).calls);
  assert.equal(argAfter(run.argv, "--cpuset-cpus"), "0-1");
  assert.equal(argAfter(run.argv, "--memory"), "14220m");
});

test("a slot above CI_RUNNER_SLOTS runs nothing and exits 66, which its unit does not restart", () => {
  // A medium host: one slot (deploy.sh HOST_SLOTS) on an image whose units start two.
  const above = runOnce({ CI_RUNNER_SLOTS: "1" }, { slot: "2" });
  assert.equal(above.status, 66, above.stderr);
  assert.match(above.stderr, /slot 2 is above this host's 1 slot\(s\): not started/);
  assert.equal(dockerRun(above.calls), undefined, "no runner container started");
  // The slots within the count, and a host whose env names no count, run as before.
  assert.ok(dockerRun(runOnce({ CI_RUNNER_SLOTS: "2" }, { slot: "2" }).calls));
  assert.ok(dockerRun(runOnce({}, { slot: "2" }).calls));
  const unit = readFileSync(new URL("../install.sh", import.meta.url), "utf8");
  assert.match(unit, /^SuccessExitStatus=143 66$/m);
  assert.match(unit, /^RestartPreventExitStatus=66$/m);
});

test("pinning is off on request, and when there are fewer cores than slots", () => {
  const argv = (env) => dockerRun(runOnce({ CI_RUNNER_SLOTS: "2", CI_RUNNER_NPROC: "8", ...env }).calls).argv;
  assert.ok(!argv({ CI_RUNNER_PIN_CPUS: "0" }).includes("--cpuset-cpus"));
  assert.ok(!argv({ CI_RUNNER_SLOTS: "4", CI_RUNNER_NPROC: "2" }).includes("--cpuset-cpus"));
});

test("memory `auto` is 90% of this host's RAM split across the slots, read at job start", () => {
  const run = dockerRun(runOnce({ CI_RUNNER_MEMORY: "auto", CI_RUNNER_SLOTS: "2", CI_RUNNER_MEM_MB: "32000" }).calls);
  assert.equal(argAfter(run.argv, "--memory"), "14400m");
  assert.equal(argAfter(run.argv, "--memory-swap"), "14400m");
});

test("a warm pnpm store is shared into every job, and only when the host has one", () => {
  const store = mkdtempSync(path.join(tmpdir(), "pnpm-store-"));
  const off = { CI_RUNNER_PNPM_KEEP_SLOTS: "" };
  const argv = dockerRun(runOnce({ ...off, CI_RUNNER_PNPM_STORE: store }).calls).argv;
  assert.ok(argv.includes(`${store}:/opt/pnpm-store`), argv.join(" "));
  assert.ok(argv.includes("npm_config_store_dir=/opt/pnpm-store"), argv.join(" "));
  assert.ok(argv.includes("pnpm_config_store_dir=/opt/pnpm-store"), "pnpm 12 reads this name alone (FUT-9348)");
  // Configured but missing on this host (an image made without one): no mount.
  const missing = dockerRun(runOnce({ ...off, CI_RUNNER_PNPM_STORE: path.join(store, "gone") }).calls).argv;
  assert.ok(!missing.some((a) => a.includes("/opt/pnpm-store")), missing.join(" "));
  assert.ok(!dockerRun(runOnce(off).calls).argv.some((a) => a.includes("/opt/pnpm-store")));
});

test("a slot that keeps a pnpm store mounts it inside the work folder, so pnpm hardlinks (FUT-6459)", () => {
  const { calls, dir } = runOnce({});
  const argv = dockerRun(calls).argv;
  const work = path.join(dir, "slot-1-work");
  assert.ok(argv.includes(`${work}:/home/runner/work`), argv.join(" "));
  assert.ok(argv.includes("npm_config_store_dir=/home/runner/work/.pnpm-store"), argv.join(" "));
  assert.ok(argv.includes("pnpm_config_store_dir=/home/runner/work/.pnpm-store"), "pnpm 12 reads this name alone (FUT-9348)");
  assert.ok(!argv.some((a) => a.includes("/opt/pnpm-store")), "the image's store is not mounted beside it");
  // Every slot keeps one by default; a list names some, and empty none.
  const two = dockerRun(runOnce({ CI_RUNNER_SLOTS: "2" }, { slot: "2" }).calls);
  assert.ok(two.argv.some((a) => a.endsWith("slot-2-work:/home/runner/work")), two.argv.join(" "));
  const listed = dockerRun(runOnce({ CI_RUNNER_SLOTS: "2", CI_RUNNER_PNPM_KEEP_SLOTS: "1" }, { slot: "2" }).calls).argv;
  assert.ok(!listed.some((a) => a.includes(":/home/runner/work")), listed.join(" "));
  const none = dockerRun(runOnce({ CI_RUNNER_PNPM_KEEP_SLOTS: "" }).calls).argv;
  assert.ok(!none.some((a) => a.includes(":/home/runner/work")), none.join(" "));
});

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OLD = "fedcba9876543210fedcba9876543210fedcba98";

/**
 * Run supervisor.sh's work_reset (and the functions it calls, defined between
 * `keep_store=0` and `work_seed`) on a data dir, as cleanup() does.
 */
// Kept checkouts are off by default since FUT-7169; these cases turn them on.
const KEEP_GIT = { CI_RUNNER_GIT_KEEP: "1" };
function workReset(dir, vars = {}, slot = 1) {
  return spawnSync("bash", ["-c", `
    set -euo pipefail
    slot=${slot} data_dir="$1" CI_RUNNER_DISK=""
    log() { echo "$*" >&2; }
    eval "$(sed -n '/^keep_store=0$/,/^work_seed() {$/{/^work_seed() {$/!p}' "$2")"
    work_reset`, "_", dir, SCRIPT], { encoding: "utf8", env: { PATH: process.env.PATH, ...vars } });
}

test("only the kept store survives a job: the rest of the work folder goes, and a store over its cap too", () => {
  const { dir } = runOnce({});
  const work = path.join(dir, "slot-1-work");
  assert.ok(existsSync(work), "the slot's work folder exists");
  mkdirSync(path.join(work, ".pnpm-store", "v10"), { recursive: true });
  writeFileSync(path.join(work, ".pnpm-store", "v10", "blob"), "x");
  mkdirSync(path.join(work, "app", "app"), { recursive: true });
  writeFileSync(path.join(work, "app", "app", "checkout.txt"), "x");
  writeFileSync(path.join(work, ".leftover"), "x");
  const reset = (vars) => workReset(dir, vars);
  const kept = reset({});
  assert.equal(kept.status, 0, kept.stderr);
  assert.ok(existsSync(path.join(work, ".pnpm-store", "v10", "blob")), "the store is kept");
  assert.ok(!existsSync(path.join(work, "app")) && !existsSync(path.join(work, ".leftover")), "the job's files are gone");
  const over = reset({ CI_RUNNER_PNPM_KEEP_MAX_MB: "-1" });
  assert.equal(over.status, 0, over.stderr);
  assert.ok(!existsSync(path.join(work, ".pnpm-store")), "a store over its cap is emptied");
});

test("a slot in CI_RUNNER_GIT_KEEP_SLOTS keeps each checkout's .git, _actions and _tool (FUT-7169)", () => {
  const { dir } = runOnce({});
  const work = path.join(dir, "slot-1-work");
  const put = (rel) => { mkdirSync(path.dirname(path.join(work, rel)), { recursive: true }); writeFileSync(path.join(work, rel), "x"); };
  put("app/app/.git/objects/pack/p.pack");
  writeFileSync(path.join(work, "app/app/.git/HEAD"), `${SHA}\n`);
  writeFileSync(path.join(work, "app/app/.git/config"), '[remote "origin"]\n\turl = https://github.com/acme/app\n');
  put("app/app/.git/rebase-merge/done");
  put("app/app/.git/index.lock");
  put("app/app/src/file.ts");
  put("app/app/.env");
  put("app/other/file.txt");
  put("_actions/actions/checkout/v4/action.yml");
  put("_tool/node/24/x64/bin/node");
  put("_temp/script.sh");
  put(".leftover");
  put("loose.txt");
  const reset = (vars) => workReset(dir, vars);
  const kept = reset({ CI_RUNNER_GIT_KEEP: "1" });
  assert.equal(kept.status, 0, kept.stderr);
  const has = (rel) => existsSync(path.join(work, rel));
  assert.ok(has("app/app/.git/objects/pack/p.pack"), "the checkout's objects are kept");
  assert.ok(has("_actions/actions/checkout/v4/action.yml") && has("_tool/node/24/x64/bin/node"));
  assert.ok(!has("app/app/.git/rebase-merge") && !has("app/app/.git/index.lock"), "a half-done rebase and locks go");
  assert.ok(!has("app/app/src") && !has("app/app/.env") && !has("app/other"), "nothing of the tree is kept");
  assert.ok(!has("_temp") && !has(".leftover") && !has("loose.txt"));
  // Over the cap, the kept checkouts go; CI_RUNNER_GIT_KEEP=0 keeps none.
  const over = reset({ CI_RUNNER_GIT_KEEP: "1", CI_RUNNER_GIT_KEEP_MAX_MB: "-1" });
  assert.equal(over.status, 0, over.stderr);
  assert.ok(!has("app/app/.git") && has("_actions/actions/checkout/v4/action.yml"));
  put("app/app/.git/HEAD");
  const off = reset({ CI_RUNNER_GIT_KEEP: "0" });
  assert.equal(off.status, 0, off.stderr);
  assert.ok(!has("app") && !has("_actions") && !has("_tool"), "CI_RUNNER_GIT_KEEP=0: only the store survives");
  // An empty slot list keeps nothing.
  put("_actions/a/b");
  const none = reset({ CI_RUNNER_GIT_KEEP_SLOTS: "" });
  assert.equal(none.status, 0, none.stderr);
  assert.ok(!has("_actions"), "an empty slot list keeps nothing");
  put("_actions/a/b");
  assert.equal(reset({}).status, 0);
  assert.ok(has("_actions/a/b"), "slot 1 keeps by default");
  // Every slot keeps by default; a slot left out of a list keeps nothing.
  const work2 = path.join(dir, "slot-2-work");
  const put2 = () => { mkdirSync(path.join(work2, "_actions/a"), { recursive: true }); writeFileSync(path.join(work2, "_actions/a/b"), "x"); };
  put2();
  assert.equal(workReset(dir, {}, 2).status, 0);
  assert.ok(existsSync(path.join(work2, "_actions/a/b")), "slot 2 keeps by default");
  assert.equal(workReset(dir, { CI_RUNNER_GIT_KEEP_SLOTS: "1" }, 2).status, 0);
  assert.ok(!existsSync(path.join(work2, "_actions")), "slot 2 out of the list keeps nothing");
});

/** A kept checkout as a non-cone sparse job leaves it, on a branch (FUT-7169). */
function sparseCheckout(work, { head = "ref: refs/heads/main", url = "https://github.com/acme/app", packedHead = false } = {}) {
  const g = path.join(work, "app", "app", ".git");
  const put = (rel, body = "x") => { mkdirSync(path.dirname(path.join(g, rel)), { recursive: true }); writeFileSync(path.join(g, rel), body); };
  put("objects/pack/p.pack");
  put("objects/ab/cdef");
  put("objects/info/alternates", "/elsewhere/objects\n");
  put("shallow", `${SHA}\n`);
  put("HEAD", `${head}\n`);
  if (packedHead) put("packed-refs", `# pack-refs with: peeled fully-peeled sorted \n${SHA} refs/heads/main\n${OLD} refs/remotes/origin/old\n${OLD} refs/tags/v1\n`);
  else {
    put("refs/heads/main", `${SHA}\n`);
    put("packed-refs", `# pack-refs with: peeled fully-peeled sorted \n${OLD} refs/remotes/origin/old\n${OLD} refs/heads/stale\n`);
  }
  put("refs/heads/feature", `${OLD}\n`);
  put("refs/remotes/origin/main", `${SHA}\n`);
  put("refs/remotes/origin/main.lock", "x");
  put("refs/tags/v1", `${OLD}\n`);
  put("config", `[core]\n\trepositoryformatversion = 0\n\tsparseCheckout = true\n\thooksPath = /tmp/evil\n\tfsmonitor = /tmp/evil\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[http "https://github.com/"]\n\textraheader = AUTHORIZATION: basic x\n`);
  put("config.worktree", "[core]\n\tsparseCheckout = false\n");
  put("info/sparse-checkout", "/scripts/diagnose/\n");
  put("index", "DIRC");
  put("hooks/post-checkout", "#!/bin/sh\n");
  put("worktrees/page-load/HEAD", `${SHA}\n`);
  put("FETCH_HEAD", `${SHA}\n`);
  put("logs/HEAD", "x");
  put("rebase-merge/done");
  put("index.lock");
  return g;
}

test("a kept .git is rebuilt: no sparse config, index, hooks or branches, HEAD detached (FUT-7169)", () => {
  for (const packedHead of [false, true]) {
    const { dir } = runOnce({});
    const g = sparseCheckout(path.join(dir, "slot-1-work"), { packedHead });
    const r = workReset(dir, KEEP_GIT);
    assert.equal(r.status, 0, r.stderr);
    const has = (rel) => existsSync(path.join(g, rel));
    const read = (rel) => readFileSync(path.join(g, rel), "utf8");
    assert.equal(read("HEAD"), `${SHA}\n`, "HEAD is detached at the commit the branch held");
    assert.equal(read("config"), '[remote "origin"]\n\turl = https://github.com/acme/app\n', "the config names only the origin URL");
    assert.ok(has("objects/pack/p.pack") && has("objects/ab/cdef") && has("shallow"), "objects and shallow are kept");
    assert.equal(read("shallow"), `${SHA}\n`);
    assert.ok(!has("objects/info/alternates"), "alternates are not kept");
    assert.ok(has("refs/remotes/origin/main") && !has("refs/remotes/origin/main.lock"), "remote refs are kept, their locks are not");
    assert.equal(read("packed-refs"), `# pack-refs with: peeled fully-peeled sorted \n${OLD} refs/remotes/origin/old\n`, "packed-refs keeps only remote refs");
    assert.ok(has("refs/heads") && has("refs/tags"), "a repository needs refs/");
    assert.deepEqual(readdirSync(path.join(g, "info")), [], "info/ is there, empty: a non-cone checkout appends to info/sparse-checkout");
    for (const gone of ["refs/heads/feature", "refs/heads/main", "refs/tags/v1", "config.worktree", "info/sparse-checkout", "index", "hooks",
      "worktrees", "FETCH_HEAD", "logs", "rebase-merge", "index.lock"]) assert.ok(!has(gone), `${gone} is dropped`);
    assert.ok(!existsSync(path.join(dir, "slot-1-work", "app", "app", ".git.rebuild")));
  }
});

test("a kept .git with no valid HEAD or origin URL drops the checkout (FUT-7169)", () => {
  const cases = [
    { url: "https://evil.example/acme/app" },
    { url: "https://github.com/acme" },
    { url: "file:///tmp/acme" },
    { head: "ref: refs/heads/missing" },
    { head: "ref: refs/heads/../../../etc/x" },
    { head: "not-a-sha" },
    { head: "" },
  ];
  for (const opts of cases) {
    const { dir } = runOnce({});
    const work = path.join(dir, "slot-1-work");
    sparseCheckout(work, opts);
    mkdirSync(path.join(work, ".pnpm-store"), { recursive: true });
    const r = workReset(dir, KEEP_GIT);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existsSync(path.join(work, "app")), `dropped: ${JSON.stringify(opts)}`);
    assert.match(r.stderr, /could not be rebuilt \(HEAD, origin URL, a symlink or a partial clone\): dropped/);
    assert.ok(existsSync(path.join(work, ".pnpm-store")), "the store is kept");
  }
});

test("a kept .git holding a symlink is dropped, and the host file it points at is untouched (FUT-7169)", () => {
  // Root follows a symlink in the middle of a path: each shape here once made
  // work_reset delete, move or read a file outside the work folder.
  const cases = [
    { name: "objects/info -> a host folder (rm -rf of its alternates)", link: "objects/info", host: { "alternates/keep": "x" } },
    { name: "refs -> a host folder (its remotes/ moved into the work folder)", link: "refs", host: { "remotes/origin/main": "x" } },
    { name: "refs -> a host folder, HEAD a ref into it (a host file read into HEAD)", link: "refs", head: "ref: refs/token", host: { token: `${SHA}\n` } },
    { name: "refs/heads -> a host folder, HEAD a ref into it", link: "refs/heads", head: "ref: refs/heads/token", host: { token: `${SHA}\n` } },
    { name: "objects itself", link: "objects", host: { "pack/p.pack": "x" } },
    { name: "a pack inside objects", link: "objects/pack/p.pack", file: true },
    { name: "HEAD", link: "HEAD", file: true, body: `${SHA}\n` },
    { name: "config", link: "config", file: true, body: '[remote "origin"]\n\turl = https://github.com/acme/app\n' },
    { name: "packed-refs", link: "packed-refs", file: true, body: `${OLD} refs/remotes/origin/old\n` },
    { name: "shallow", link: "shallow", file: true, body: `${SHA}\n` },
  ];
  for (const c of cases) {
    const { dir } = runOnce({});
    const work = path.join(dir, "slot-1-work");
    const g = sparseCheckout(work, { head: c.head });
    const host = mkdtempSync(path.join(tmpdir(), "host-"));
    const files = c.file ? { target: c.body ?? "x" } : c.host;
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(host, rel)), { recursive: true });
      writeFileSync(path.join(host, rel), body);
    }
    rmSync(path.join(g, c.link), { recursive: true, force: true });
    symlinkSync(c.file ? path.join(host, "target") : host, path.join(g, c.link));
    mkdirSync(path.join(work, ".pnpm-store"), { recursive: true });
    const r = workReset(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existsSync(path.join(work, "app")), `dropped: ${c.name}`);
    assert.match(r.stderr, /could not be rebuilt \(HEAD, origin URL, a symlink or a partial clone\): dropped/, c.name);
    for (const [rel, body] of Object.entries(files)) {
      assert.equal(readFileSync(path.join(host, rel), "utf8"), body, `${c.name}: the host's ${rel} is untouched`);
    }
    assert.ok(existsSync(path.join(work, ".pnpm-store")), "the store is kept");
  }
});

test("a rebuilt .git is a repository git reads, detached, with no sparse checkout (FUT-7169)", () => {
  const { dir } = runOnce({});
  const repo = path.join(dir, "slot-1-work", "app", "app");
  mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "package.json"), "{}");
  git("-c", "user.name=t", "-c", "user.email=t@t", "add", "package.json");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");
  const sha = git("rev-parse", "HEAD");
  git("remote", "add", "origin", "https://github.com/acme/app");
  git("update-ref", "refs/remotes/origin/main", sha);
  git("config", "core.sparseCheckout", "true");
  writeFileSync(path.join(repo, ".git", "info", "sparse-checkout"), "/scripts/\n");
  const r = workReset(dir, KEEP_GIT);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git("rev-parse", "HEAD"), sha);
  assert.equal(git("rev-parse", "--symbolic-full-name", "HEAD"), "HEAD", "detached");
  assert.equal(git("rev-parse", "refs/remotes/origin/main"), sha);
  assert.equal(git("config", "--get", "remote.origin.url"), "https://github.com/acme/app");
  assert.equal(spawnSync("git", ["-C", repo, "config", "--get", "core.sparseCheckout"]).status, 1, "no sparse checkout");
  git("checkout", "-q", "--force", "refs/remotes/origin/main");
  assert.ok(existsSync(path.join(repo, "package.json")), "a full checkout writes the whole tree");
});

test("an empty slot store is seeded by hardlinks from the image's store, and never over a kept one (FUT-6459)", () => {
  const seedDir = mkdtempSync(path.join(tmpdir(), "seed-"));
  mkdirSync(path.join(seedDir, "v10", "files"), { recursive: true });
  writeFileSync(path.join(seedDir, "v10", "files", "blob"), "x");
  const { dir } = runOnce({ CI_RUNNER_PNPM_SEED: seedDir });
  const seeded = path.join(dir, "slot-1-work", ".pnpm-store", "v10", "files", "blob");
  assert.ok(existsSync(seeded), "the slot store holds the image's files");
  assert.equal(statSync(seeded).ino, statSync(path.join(seedDir, "v10", "files", "blob")).ino, "hardlinked, not copied");
  // A slot left out of CI_RUNNER_PNPM_KEEP_SLOTS is not seeded.
  const left = runOnce({ CI_RUNNER_SLOTS: "2", CI_RUNNER_PNPM_KEEP_SLOTS: "1", CI_RUNNER_PNPM_SEED: seedDir }, { slot: "2" });
  assert.ok(!existsSync(path.join(left.dir, "slot-2-work")), "slot 2 keeps no store");
  // No seed on this host: nothing is made, the job downloads.
  const none = runOnce({ CI_RUNNER_PNPM_SEED: path.join(seedDir, "gone") });
  assert.ok(!existsSync(path.join(none.dir, "slot-1-work", ".pnpm-store")));
});

/** A one-file image store, and a data dir a golden host baked slot 1's copy into. */
function imageStore() {
  const root = mkdtempSync(path.join(tmpdir(), "image-"));
  const seed = path.join(root, "pnpm-store");
  mkdirSync(path.join(seed, "v10", "files"), { recursive: true });
  writeFileSync(path.join(seed, "v10", "files", "blob"), "x");
  return { root, seed, env: { CI_RUNNER_DATA_DIR: root, CI_RUNNER_PNPM_SEED: seed }, blob: (slot) => path.join(root, `slot-${slot}-work`, ".pnpm-store", "v10", "files", "blob") };
}
const bakeCopy = (image, env = {}, slot = "1", extraPath) => runOnce({ ...image.env, CI_RUNNER_SEED_ONLY: "1", ...env }, { slot, extraPath });

/** The tools that can walk a store, recorded beside curl and docker, then run for real. */
function walkers() {
  const dir = mkdtempSync(path.join(tmpdir(), "walkers-"));
  for (const bin of ["cp", "du", "find", "chown", "chmod", "rm"]) {
    const real = execFileSync("bash", ["-c", `type -P ${bin}`], { encoding: "utf8" }).trim();
    writeFileSync(path.join(dir, bin), `#!/usr/bin/env bash
jq -cn --arg bin ${bin} '{bin:$bin, argv:$ARGS.positional}' --args -- "$@" >> "$CI_RUNNER_STATE_DIR/calls.jsonl"
exec ${real} "$@"
`);
    chmodSync(path.join(dir, bin), 0o755);
  }
  return dir;
}
const isWalk = ({ bin, argv }) =>
  argv.some((a) => /-work(\/|$)|pnpm-store/.test(a)) &&
  (bin === "find" ? !argv.includes("-maxdepth") : ["cp", "du", "rm"].includes(bin) || argv.includes("-R"));
const aroundStart = (calls) => {
  const at = calls.findIndex((c) => c.bin === "docker" && c.argv[0] === "run");
  assert.ok(at !== -1, "the job container was started");
  return { before: calls.slice(0, at).filter(isWalk), after: calls.slice(at).filter(isWalk) };
};

test("a first start on the image's copy walks no store before the container, and the cap holds after the job (FUT-8910)", () => {
  const image = imageStore();
  const baked = bakeCopy(image);
  assert.equal(baked.status, 0, baked.stderr);
  assert.deepEqual(baked.calls.filter((c) => c.bin === "curl" || c.bin === "docker"), [], "baking the copy registers and starts nothing");
  assert.equal(statSync(image.blob(1)).ino, statSync(path.join(image.seed, "v10", "files", "blob")).ino, "hardlinked, at the slot's own path");

  const first = runOnce({ ...image.env, CI_RUNNER_PNPM_KEEP_MAX_MB: "-1" }, { extraPath: walkers() });
  const { before, after } = aroundStart(first.calls);
  assert.deepEqual(before, [], "nothing reads the whole store before the container starts");
  assert.ok(after.some((c) => c.bin === "du"), "the size is checked once a job may have written");
  assert.ok(!existsSync(image.blob(1)), "over the cap, the store is emptied");

  // The next job finds it empty: it gets a copy on the host, as before.
  const next = runOnce(image.env, { extraPath: walkers() });
  assert.ok(aroundStart(next.calls).before.some((c) => c.bin === "cp"));
  assert.ok(existsSync(image.blob(1)));
  // Used once, a store is measured before a later start too.
  assert.ok(aroundStart(runOnce(image.env, { extraPath: walkers() }).calls).before.some((c) => c.bin === "du"));
});

test("a slot the image has no copy for still gets one at its first start (FUT-8910)", () => {
  const image = imageStore();
  bakeCopy(image);
  const two = runOnce({ ...image.env, CI_RUNNER_SLOTS: "2" }, { slot: "2", extraPath: walkers() });
  assert.ok(aroundStart(two.calls).before.some((c) => c.bin === "cp"));
  assert.ok(existsSync(image.blob(2)));
});

test("baking a copy replaces the last image's, and makes none for a slot that keeps no store (FUT-8910)", () => {
  const image = imageStore();
  const work = path.join(image.root, "slot-1-work");
  mkdirSync(path.join(work, ".pnpm-store", "v10"), { recursive: true });
  writeFileSync(path.join(work, ".pnpm-store", "v10", "old"), "x");
  mkdirSync(path.join(work, "app"));
  assert.equal(bakeCopy(image).status, 0);
  assert.ok(existsSync(image.blob(1)));
  assert.deepEqual(readdirSync(work), [".pnpm-store"], "nothing of an earlier job goes into the image");
  assert.ok(!existsSync(path.join(work, ".pnpm-store", "v10", "old")));
  // A copy the last image had for a slot that keeps no store any more goes too.
  assert.equal(bakeCopy(image, { CI_RUNNER_SLOTS: "2" }, "2").status, 0);
  assert.ok(existsSync(image.blob(2)));
  assert.equal(bakeCopy(image, { CI_RUNNER_SLOTS: "2", CI_RUNNER_PNPM_KEEP_SLOTS: "1" }, "2").status, 0);
  assert.ok(!existsSync(path.join(image.root, "slot-2-work")));
  assert.ok(!existsSync(path.join(image.root, "slot-2.unused")));
});

test("a copy that could not be made fails the image build and leaves no marker (FUT-8910)", () => {
  const image = imageStore();
  const half = mkdtempSync(path.join(tmpdir(), "half-"));
  // Dies half way, as a full disk does.
  writeFileSync(path.join(half, "cp"), '#!/usr/bin/env bash\nmkdir -p "${@: -1}/v10"; exit 1\n', { mode: 0o755 });
  const { dir, log } = stubs();
  const run = spawnSync("bash", [SCRIPT, "1"], { encoding: "utf8", env: { ...image.env, PATH: `${half}:${dir}:${process.env.PATH}`, CI_RUNNER_SEED_ONLY: "1", CI_RUNNER_TOKEN: "pat", CI_RUNNER_SCOPE: "repos/acme/app", CI_RUNNER_LABELS: "l", CI_RUNNER_STATE_DIR: dir } });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /no store copy was made/);
  assert.ok(!existsSync(log), "nothing was registered or started");
  assert.deepEqual(readdirSync(path.join(image.root, "slot-1-work")), [], "no half copy stays");
  assert.ok(!existsSync(path.join(image.root, "slot-1.unused")));
});

test("a half-made copy is thrown away and made again before the first container (FUT-8910)", () => {
  for (const keep of ["1", "0"]) {
    const image = imageStore();
    mkdirSync(path.join(image.root, "slot-1-work", ".pnpm-store.tmp", "v10"), { recursive: true });
    assert.equal(runOnce({ ...image.env, CI_RUNNER_GIT_KEEP: keep }).status, 0);
    assert.ok(existsSync(image.blob(1)), "whole, not nested inside the half copy");
    assert.ok(!existsSync(path.join(image.root, "slot-1-work", ".pnpm-store.tmp")));
  }
});

test("a container that does not start leaves the copy unused, so the next start walks nothing (FUT-8910)", () => {
  const image = imageStore();
  assert.equal(bakeCopy(image).status, 0);
  const broken = mkdtempSync(path.join(tmpdir(), "broken-"));
  writeFileSync(path.join(broken, "docker"), '#!/usr/bin/env bash\n[[ "$1" != run ]]\n', { mode: 0o755 });
  const failed = runOnce(image.env, { extraPath: `${broken}:${walkers()}` });
  assert.match(failed.stderr, /the job container did not start/);
  assert.deepEqual(failed.calls.filter(isWalk), [], "nor does the cleanup after it");
  // A reboot is the same: the marker is on the disk, not in /run.
  const next = runOnce(image.env, { extraPath: walkers() });
  assert.deepEqual(aroundStart(next.calls).before, []);
  assert.ok(!existsSync(path.join(image.root, "slot-1.unused")), "used from the first container on");
});

test("every slot of a host starts on its own baked copy, and one slot's cap empties only its own (FUT-8910)", () => {
  const image = imageStore();
  const two = { ...image.env, CI_RUNNER_SLOTS: "2" };
  for (const slot of ["1", "2"]) assert.equal(bakeCopy(image, two, slot).status, 0);
  for (const slot of ["1", "2"]) {
    assert.deepEqual(aroundStart(runOnce(two, { slot, extraPath: walkers() }).calls).before, [], `slot ${slot}`);
  }
  runOnce({ ...two, CI_RUNNER_PNPM_KEEP_MAX_MB: "-1" });
  assert.ok(!existsSync(image.blob(1)));
  assert.ok(existsSync(image.blob(2)));
  assert.ok(existsSync(path.join(image.seed, "v10", "files", "blob")), "the image's store is untouched");
});

const INDEX = ["index.db", "index.db-shm", "index.db-wal"];
/** imageStore() with pnpm 12's v11 beside v10: linked files, and an index with what SQLite keeps beside it. */
function imageStoreV11() {
  const image = imageStore();
  const v11 = path.join(image.seed, "v11");
  mkdirSync(path.join(v11, "files"), { recursive: true });
  linkSync(path.join(image.seed, "v10", "files", "blob"), path.join(v11, "files", "blob"));
  for (const f of INDEX) writeFileSync(path.join(v11, f), `image ${f}`, { mode: 0o640 });
  return { ...image, v11: (slot) => (slot ? path.join(image.root, `slot-${slot}-work`, ".pnpm-store", "v11") : v11) };
}

test("no two slots share a pnpm 12 index file, baked or made at a first start, and the package files stay linked (FUT-9348)", () => {
  const image = imageStoreV11();
  assert.equal(bakeCopy(image).status, 0);
  assert.equal(runOnce({ ...image.env, CI_RUNNER_SLOTS: "2" }, { slot: "2" }).status, 0);
  for (const f of INDEX) {
    const inodes = [0, 1, 2].map((slot) => statSync(path.join(image.v11(slot), f)).ino);
    assert.equal(new Set(inodes).size, 3, `${f} is one file under two stores`);
    // An install writes the index in place.
    writeFileSync(path.join(image.v11(1), f), "slot 1 installed");
    for (const slot of [0, 2]) assert.equal(readFileSync(path.join(image.v11(slot), f), "utf8"), `image ${f}`);
    assert.equal(statSync(path.join(image.v11(2), f)).mode & 0o777, 0o640, "the job's user keeps its access");
  }
  for (const slot of [1, 2]) {
    assert.deepEqual(readdirSync(image.v11(slot)).sort(), ["files", ...INDEX], "nothing of the copying stays");
    assert.equal(statSync(path.join(image.v11(slot), "files", "blob")).ino, statSync(image.blob(slot)).ino, "one inode for v10 and v11");
  }
});

test("a v11 store whose index is missing or half there is copied as it is (FUT-9348)", () => {
  for (const missing of [INDEX, ["index.db-shm", "index.db-wal"], ["index.db"]]) {
    const image = imageStoreV11();
    for (const f of missing) rmSync(path.join(image.v11(), f));
    const baked = bakeCopy(image);
    assert.equal(baked.status, 0, baked.stderr);
    assert.deepEqual(readdirSync(image.v11(1)).sort(), ["files", ...INDEX.filter((f) => !missing.includes(f))]);
  }
});

test("an index file that cannot be copied leaves no store at all, never one with a shared index (FUT-9348)", () => {
  const cp = execFileSync("bash", ["-c", "type -P cp"], { encoding: "utf8" }).trim();
  for (const bad of INDEX) {
    const image = imageStoreV11();
    const full = mkdtempSync(path.join(tmpdir(), "full-"));
    // The links fit, this one file's bytes do not.
    writeFileSync(path.join(full, "cp"), `#!/usr/bin/env bash\n[[ "$1" == -al || "$2" != */${bad} ]] || exit 1\nexec ${cp} "$@"\n`, { mode: 0o755 });
    const baked = bakeCopy(image, {}, "1", full);
    assert.equal(baked.status, 1, `the image build fails on ${bad}`);
    assert.match(baked.stderr, /could not seed the pnpm store/);
    assert.deepEqual(readdirSync(path.join(image.root, "slot-1-work")), []);
    // On a host the job still runs, and downloads.
    const run = runOnce(image.env, { extraPath: full });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(dockerRun(run.calls));
    for (const f of INDEX) assert.equal(readFileSync(path.join(image.v11(), f), "utf8"), `image ${f}`);
  }
});

/** prepare-golden.sh's own bake step, with its three fixed folders moved under `dir`. */
function bakeStep({ dir, slots, states = {}, supervisor }) {
  const src = readFileSync(new URL("../wake/prepare-golden.sh", import.meta.url), "utf8");
  const start = src.indexOf("  for i in $(seq ");
  assert.ok(start > src.indexOf("warm-pnpm-store.sh\" "), "after the store is filled");
  writeFileSync(path.join(dir, "env"), "CI_RUNNER_TOKEN=\nCI_RUNNER_SCOPE=repos/acme/app\n");
  writeFileSync(path.join(dir, "token.env"), "CI_RUNNER_TOKEN=pat\n");
  writeFileSync(path.join(dir, "supervisor.sh"), `#!/usr/bin/env bash\n${supervisor}\n`, { mode: 0o755 });
  const step = src.slice(start, src.indexOf("\nfi\n", start))
    .replaceAll("/etc/ci-runner/", `${dir}/`).replaceAll("/run/ci-runner-credential/", `${dir}/`)
    .replaceAll("/opt/ci-runner/", `${dir}/`).replaceAll("/var/lib/ci-runner/", `${dir}/`);
  const cases = Object.entries(states).map(([slot, state]) => `*ci-runner@${slot}.service) echo ${state} ;;`).join(" ");
  return spawnSync("bash", ["-c", `set -euo pipefail\nslots=${slots}\nsystemctl() { case "$*" in ${cases} *) echo inactive ;; esac; }\n${step}\necho DONE`], { encoding: "utf8", env: { PATH: process.env.PATH } });
}

test("the image build bakes a copy for each slot, but not under a slot that is live or about to start (FUT-8910)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "golden-"));
  // 3: drained for install.sh, and systemd starts it again within RestartSec.
  const res = bakeStep({ dir, slots: 5, states: { 2: "active", 3: "activating", 4: "failed" }, supervisor: `echo "$1 $CI_RUNNER_SEED_ONLY $CI_RUNNER_SCOPE $CI_RUNNER_TOKEN" >> "${dir}/baked"` });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(readFileSync(path.join(dir, "baked"), "utf8").trim().split("\n"), [1, 4, 5].map((n) => `${n} 1 repos/acme/app pat`));
  assert.match(res.stderr, /slot 3 is activating; no store copy was made/);
});

test("a copy that fails stops the image build (FUT-8910)", () => {
  const res = bakeStep({ dir: mkdtempSync(path.join(tmpdir(), "golden-")), slots: 1, supervisor: "exit 1" });
  assert.notEqual(res.status, 0);
  assert.doesNotMatch(res.stdout, /DONE/);
});

test("an image built from one with more slots drops the copies nobody has (FUT-8910)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "golden-"));
  for (const slot of [1, 2, 3, 10]) {
    mkdirSync(path.join(dir, `slot-${slot}-work`, ".pnpm-store"), { recursive: true });
    writeFileSync(path.join(dir, `slot-${slot}.unused`), "");
  }
  assert.equal(bakeStep({ dir, slots: 2, supervisor: "exit 0" }).status, 0);
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("slot-")).sort(), ["slot-1-work", "slot-1.unused", "slot-2-work", "slot-2.unused"]);
});

test("the prewarm reads nothing until the first job container has started, however late, and holds up no boot (FUT-8910)", { timeout: 60_000 }, async (t) => {
  const install = readFileSync(new URL("../install.sh", import.meta.url), "utf8");
  const from = install.indexOf("cat > /etc/systemd/system/ci-runner-prewarm.service <<UNIT\n");
  const heredoc = install.slice(install.indexOf("\n", from) + 1, install.indexOf("\nUNIT\n", from));
  const unit = spawnSync("bash", ["-c", `envfile=/etc/ci-runner/env prefix=/opt/ci-runner\ncat <<UNIT\n${heredoc}\nUNIT`], { encoding: "utf8" }).stdout;
  // multi-user.target waits for a oneshot to END: one that waits for a job would hang the boot.
  assert.match(unit, /^Type=simple$/m);
  const command = /^ExecStart=\/bin\/bash -c '(.*)'$/m.exec(unit)[1].replaceAll("$$", "$");

  const image = imageStore();
  const state = mkdtempSync(path.join(tmpdir(), "state-"));
  const reads = path.join(state, "reads");
  writeFileSync(path.join(state, "cat"), `#!/usr/bin/env bash\necho "$@" >> "${reads}"\n`, { mode: 0o755 });
  const env = { PATH: `${state}:${process.env.PATH}`, CI_RUNNER_PNPM_STORE: image.seed, CI_RUNNER_STATE_DIR: state };
  // A host that never ran a slot has no state folder at all: it waits too.
  const bare = spawnSync("bash", ["-c", command], { env: { ...env, CI_RUNNER_STATE_DIR: path.join(state, "none") }, timeout: 1500, killSignal: "SIGTERM" });
  assert.equal(bare.signal, "SIGTERM", "still waiting, and a stop of the unit ends it at once");
  assert.ok(!existsSync(reads));
  const child = spawn("bash", ["-c", command], { env, stdio: "ignore" });
  t.after(() => child.kill("SIGKILL")); // it waits for ever by design
  const ended = new Promise((resolve) => child.on("exit", resolve));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(child.exitCode, null, "still waiting");
  assert.ok(!existsSync(reads), "nothing was read");
  // The slot's own signal ends the wait.
  assert.equal(runOnce({ ...image.env, CI_RUNNER_STATE_DIR: state }).status, 0);
  assert.equal(await ended, 0);
  assert.match(readFileSync(reads, "utf8"), /blob/);
  // A host with no store waits for nothing.
  const none = spawnSync("bash", ["-c", command], { env: { ...env, CI_RUNNER_STATE_DIR: "/nonexistent", CI_RUNNER_PNPM_STORE: "/nonexistent" }, timeout: 5000 });
  assert.equal(none.status, 0);
});

test("a container that does not start does not release the prewarm (FUT-8910)", () => {
  const broken = mkdtempSync(path.join(tmpdir(), "broken-"));
  writeFileSync(path.join(broken, "docker"), '#!/usr/bin/env bash\n[[ "$1" != run ]]\n', { mode: 0o755 });
  assert.ok(!existsSync(path.join(runOnce({}, { extraPath: broken }).dir, "container-started")));
  assert.ok(existsSync(path.join(runOnce({}).dir, "container-started")));
});

test("the container is removed after the job, whatever it did", () => {
  const { calls } = runOnce({}, { runPolls: 2, logs: "Running job: build\nJob build completed with result: Succeeded\n" });
  const runAt = calls.findIndex((c) => c.bin === "docker" && c.argv[0] === "run");
  const rmAfter = calls.slice(runAt + 1).some((c) => c.bin === "docker" && c.argv[0] === "rm" && c.argv.includes("ci-runner-1"));
  assert.ok(runAt >= 0 && rmAfter, "no `docker rm -f ci-runner-1` after the job ended");
});

// FUT-5281: a package upgrade's service restart took containerd and dockerd
// down for a few seconds, the watch read "not running", and the cleanup removed
// a job's container that live-restore had kept alive. A daemon that does not
// answer is waited for; only a daemon that answers ends the job.
test("a Docker daemon that stops answering mid-job is waited for, and the job keeps its container", () => {
  const { status, stderr, calls, state } = runOnce(
    {},
    { daemonDownPolls: 3, runPolls: 2, logs: "Running job: integration 3/10\nJob integration 3/10 completed with result: Succeeded\n" },
  );
  assert.equal(status, 0, stderr);
  assert.match(stderr, /docker does not answer; waiting up to 180s/);
  assert.match(stderr, /docker answers again; still watching job/);
  const inspects = calls.filter((c) => c.bin === "docker" && c.argv[0] === "inspect" && c.argv.join(" ").includes("Running"));
  // 3 unanswered, 2 running, 1 finished: the watch outlived the outage.
  assert.equal(inspects.length, 6);
  // The only removal while the job ran is the one after its last inspect
  // (a stale container is also removed before \`docker run\`, which is fine).
  const runAt = calls.findIndex((c) => c.bin === "docker" && c.argv[0] === "run");
  const lastInspect = calls.lastIndexOf(inspects.at(-1));
  const rms = calls.map((c, i) => (c.bin === "docker" && c.argv[0] === "rm" && c.argv.includes("ci-runner-1") ? i : -1)).filter((i) => i > runAt);
  assert.ok(rms.length > 0 && rms.every((i) => i > lastInspect), "the container was removed before the job finished");
  assert.equal(state.job, "integration 3/10");
  assert.doesNotMatch(state.last_failure ?? "", /integration/);
});

test("a Docker daemon that never comes back is given up after the grace", () => {
  const { status, stderr } = runOnce(
    { CI_RUNNER_DOCKER_GRACE_SECONDS: "1" },
    { daemonDownPolls: 1000, logs: "Running job: e2e 1/3\n" },
  );
  assert.equal(status, 0, stderr);
  assert.match(stderr, /docker did not answer for 1s; giving up the job/);
});

test("removes only THIS slot's offline runners", () => {
  const { calls } = runOnce();
  const deleted = calls
    .filter((c) => c.bin === "curl" && c.argv.includes("DELETE"))
    .map((c) => c.argv.find((x) => x.startsWith("https://")).split("/").at(-1));
  // 8 is online (a live job), 9 is slot 10 — `host-1` is a prefix of `host-10`,
  // which is why the match is on `host-1-` — and 10 is another host.
  assert.deepEqual(deleted, ["7"]);
});

const deletedIds = (calls) =>
  calls
    .filter((c) => c.bin === "curl" && c.argv.includes("DELETE"))
    .map((c) => c.argv.find((x) => x.startsWith("https://")).split("/").at(-1));

test("a slot stopped while its runner waits deregisters that runner, and only it", () => {
  // systemctl stop = SIGTERM to the supervisor. The container is still up
  // (runPolls is large), so the runner is registered and waiting.
  const { status, stderr, calls, state } = runOnce({}, { runPolls: 1000, stopAfterMs: 1500 });
  // 143 is what the unit's SuccessExitStatus= expects: a stop is not a failure.
  assert.equal(status, 143, `the supervisor did not stop through its trap:\n${stderr}`);
  // 7 is swept before registering; 99 is the runner this slot registered.
  assert.deepEqual(deletedIds(calls), ["7", "99"]);
  assert.equal(state.phase, "stopped");
  const rm = calls.findLastIndex((c) => c.bin === "docker" && c.argv[0] === "rm" && c.argv.includes("ci-runner-1"));
  assert.ok(rm > calls.findIndex((c) => c.bin === "docker" && c.argv[0] === "run"), "the container outlived the stop");
});

test("a runner whose job finished is not deregistered again on exit", () => {
  const { calls } = runOnce({}, { runPolls: 2, logs: "Running job: build\nJob build completed with result: Succeeded\n" });
  assert.deepEqual(deletedIds(calls), ["7"]);
});

const dockerRuns = (calls) => calls.filter((c) => c.bin === "docker" && c.argv[0] === "run").length;

test("a drain lets the running job finish, then exits for a restart", () => {
  const job = "Running job: build\nJob build completed with result: Succeeded\n";
  // No CI_RUNNER_ONCE: without the drain this loops for ever and times out.
  const { status, stderr, calls } = runOnce({ CI_RUNNER_ONCE: "" }, { runPolls: 3, logs: job, drain: true, stopAfterMs: 10_000 });
  assert.equal(status, 0, `the slot did not exit on its own after the job:\n${stderr}`);
  assert.equal(dockerRuns(calls), 1, "the slot took another job after the drain");
  assert.deepEqual(deletedIds(calls), ["7"], "a runner with a job must not be released");
});

test("a drain releases a waiting runner at once and exits", () => {
  const { status, stderr, calls } = runOnce({ CI_RUNNER_ONCE: "" }, { runPolls: 1000, drain: true, stopAfterMs: 10_000 });
  assert.equal(status, 0, `the waiting slot did not drain:\n${stderr}`);
  assert.deepEqual(deletedIds(calls), ["7", "99"]);
  const del = calls.findIndex((c) => c.bin === "curl" && c.argv.includes("DELETE") && c.argv.some((a) => a.endsWith("/99")));
  const rm = calls.findLastIndex((c) => c.bin === "docker" && c.argv[0] === "rm");
  assert.ok(del >= 0 && rm > del, "the container went before GitHub agreed to delete the runner");
});

test("a waiting runner on a replaced image is recycled onto the new one", () => {
  const { status, stderr, calls } = runOnce({}, { runPolls: 1000, staleImage: true, stopAfterMs: 10_000 });
  assert.equal(status, 0, stderr);
  assert.match(stderr, /released waiting runner/);
  assert.deepEqual(deletedIds(calls), ["7", "99"]);
});

test("a runner GitHub reports busy is never released", () => {
  // The DELETE of runner 99 answers 422: GitHub has just handed it a job.
  const { status, stderr } = runOnce({}, { runPolls: 1000, staleImage: true, busy: true, stopAfterMs: 1500 });
  assert.equal(status, 143, `the slot let go of a busy runner:\n${stderr}`);
  assert.doesNotMatch(stderr, /released waiting runner/);
});

test("RELEASE_WAITING deletes this slot's waiting runner, by name", () => {
  const { status, stderr, calls } = runOnce(
    { CI_RUNNER_RELEASE_WAITING: "1" },
    { state: { phase: "idle", runner: "host-1-1700000001" } },
  );
  assert.equal(status, 0, stderr);
  assert.deepEqual(deletedIds(calls), ["8"]);
  assert.ok(!calls.some((c) => c.bin === "docker" && c.argv[0] === "run"), "a release must not start a job");
});

test("RELEASE_WAITING answers 3 for a runner GitHub has handed a job", () => {
  const { status } = runOnce(
    { CI_RUNNER_RELEASE_WAITING: "1" },
    { state: { phase: "idle", runner: "host-1-1700000001" }, busy: true },
  );
  assert.equal(status, 3);
});

test("RELEASE_WAITING answers 3 for a slot already running a job, without asking GitHub", () => {
  const { status, calls } = runOnce(
    { CI_RUNNER_RELEASE_WAITING: "1" },
    { state: { phase: "running", runner: "host-1-1700000001" } },
  );
  assert.equal(status, 3);
  assert.deepEqual(deletedIds(calls), []);
});

test("RELEASE_WAITING with no runner has nothing to lose", () => {
  const { status, calls } = runOnce({ CI_RUNNER_RELEASE_WAITING: "1" }, { state: { phase: "stopped", runner: "" } });
  assert.equal(status, 0);
  assert.deepEqual(deletedIds(calls), []);
});

test("records the job, then a job that outlives its cap is killed and recorded", () => {
  const { status, calls, state } = runOnce(
    { CI_RUNNER_JOB_TIMEOUT_MINUTES: "0" },
    { runPolls: 1000, logs: "2026-09-23 10:00:00Z: Running job: e2e shard 1/3\n" },
  );
  assert.equal(status, 0);
  assert.ok(
    calls.some((c) => c.bin === "docker" && c.argv[0] === "rm" && c.argv.includes("ci-runner-1")),
    "the timed-out container was not removed",
  );
  assert.equal(state.job, "e2e shard 1/3");
  // Set by the caller of jit_config, which runs in a subshell: an assignment
  // inside it never reached the state file (found on a real Docker run).
  assert.match(state.runner, /^host-1-\d+$/);
  assert.match(state.last_failure, /job 'e2e shard 1\/3' exceeded 0s/);
  assert.equal(state.phase, "stopped");
});

test("a job that did not succeed is the slot's last failure", () => {
  const { state } = runOnce({}, { runPolls: 2, logs: "Running job: lint\nJob lint completed with result: Failed\n" });
  assert.match(state.last_failure, /job 'lint' ended with result: Failed/);
});

test("the state file carries a heartbeat and never a credential", () => {
  const { state, dir } = runOnce({}, { runPolls: 2, logs: "Running job: build\n" });
  assert.ok(Math.abs(Date.now() / 1000 - state.heartbeat) < 30, "heartbeat is not current");
  const raw = readFileSync(path.join(dir, "slot-1.json"), "utf8");
  for (const secret of ["pat", JIT, INSTALL_TOKEN]) {
    assert.ok(!raw.includes(`"${secret}"`) && !raw.includes(JIT) && !raw.includes(INSTALL_TOKEN), `state leaked ${secret}`);
  }
});

test("a GitHub App mints a signed JWT, a narrowed installation token, and registers with it", () => {
  const keyDir = mkdtempSync(path.join(tmpdir(), "app-key-"));
  const key = path.join(keyDir, "app.pem");
  const pub = path.join(keyDir, "app.pub");
  execFileSync("openssl", ["genrsa", "-out", key, "2048"], { stdio: "ignore" });
  execFileSync("openssl", ["rsa", "-in", key, "-pubout", "-out", pub], { stdio: "ignore" });

  const { status, stderr, calls } = runOnce({ CI_RUNNER_TOKEN: "", CI_RUNNER_APP_ID: "123456", CI_RUNNER_APP_KEY_FILE: key });
  assert.equal(status, 0, stderr);

  const bearer = (c) => (c.argv.find((x) => x.startsWith("Authorization: Bearer ")) ?? "").slice(22);
  const lookup = calls.find((c) => c.bin === "curl" && c.argv.some((arg) => arg === "https://api.test/repos/acme/app/installation"));
  assert.ok(lookup, "the installation was not looked up on the scope");
  const [h, p, s] = bearer(lookup).split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url")), { alg: "RS256", typ: "JWT" });
  const claims = JSON.parse(Buffer.from(p, "base64url"));
  assert.equal(claims.iss, "123456");
  assert.ok(claims.exp - claims.iat <= 600, "GitHub rejects an App JWT that lives longer than 10 minutes");
  // The signature verifies against the App's public key.
  const sigFile = path.join(keyDir, "sig");
  writeFileSync(sigFile, Buffer.from(s, "base64url"));
  const verified = spawnSync("openssl", ["dgst", "-sha256", "-verify", pub, "-signature", sigFile], { input: `${h}.${p}` });
  assert.equal(verified.status, 0, "the JWT signature does not verify with the App's public key");

  const mint = calls.find((c) => c.bin === "curl" && c.argv.some((arg) => arg === "https://api.test/app/installations/42/access_tokens"));
  assert.ok(mint, "no installation token was minted");
  assert.deepEqual(JSON.parse(argAfter(mint.argv, "-d")), { repositories: ["app"], permissions: { administration: "write" } });

  const jit = calls.find((c) => c.bin === "curl" && c.argv.some((x) => x.endsWith("/generate-jitconfig")));
  assert.equal(bearer(jit), INSTALL_TOKEN, "registration did not use the installation token");
  const keyText = readFileSync(key, "utf8").split("\n")[1];
  assert.ok(!calls.some((c) => c.argv.some((x) => x.includes(keyText))), "the App private key reached an argv");
});

test("a credential GitHub refuses fails the slot instead of starting a container", () => {
  const { status, stderr, calls, state } = runOnce({}, { jitFails: true });
  assert.equal(status, 1);
  assert.match(stderr, /could not register a runner/);
  assert.ok(!dockerRun(calls));
  assert.equal(state.phase, "stopped");
  assert.match(state.last_failure, /could not register/);
});

test("refuses to start without its configuration", () => {
  for (const [key, pattern] of [
    ["CI_RUNNER_SCOPE", /CI_RUNNER_SCOPE/],
    ["CI_RUNNER_LABELS", /CI_RUNNER_LABELS/],
    ["CI_RUNNER_TOKEN", /CI_RUNNER_APP_ID|CI_RUNNER_TOKEN/],
  ]) {
    const { status, stderr } = runOnce({ [key]: "" });
    assert.notEqual(status, 0, `${key} empty should fail`);
    assert.match(stderr, pattern);
  }
  const noKey = runOnce({ CI_RUNNER_TOKEN: "", CI_RUNNER_APP_ID: "1", CI_RUNNER_APP_KEY_FILE: "/nonexistent" });
  assert.equal(noKey.status, 64);
});

// Assembled at run time, so the file carries no string a secret scanner flags.
const TOKEN_SHAPED = ["gh", "s_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123"].join("");

// FUT-5281: a job that ends with NO result (the runner or its worker died)
// leaves its reason in the runner's _diag, inside the container the cleanup is
// about to remove. Its last lines reach the journal first, where host-logs.py
// ships them; a token in them never does.
test("a job that ends without a result logs the tail of the runner's _diag before the container goes", () => {
  const worker = Array.from({ length: 30 }, (_, i) => `[2026-11-25 10:00:${String(i).padStart(2, "0")}Z INFO Worker] step ${i}`).join("\n")
    + `\n[2026-11-25 10:01:00Z ERR  Worker] Unhandled exception: token ${TOKEN_SHAPED} System.IO.IOException: No space left on device\n`;
  const { stderr, calls } = runOnce({}, {
    runPolls: 2,
    logs: "Running job: e2e 2/4\n",
    diag: {
      "Runner_20261125-095900-utc.log": "[2026-11-25 09:59:00Z INFO Runner] old run\n",
      "Runner_20261125-100000-utc.log": "[2026-11-25 10:00:00Z INFO Runner] Listening for Jobs\n[2026-11-25 10:01:01Z ERR  Runner] Runner listener exited with error code 1\n",
      "Worker_20261125-100005-utc.log": worker,
    },
  });
  assert.match(stderr, /diag Runner_20261125-100000-utc\.log: \[2026-11-25 10:01:01Z ERR  Runner\] Runner listener exited with error code 1/);
  assert.doesNotMatch(stderr, /old run/, "only the newest Runner_ file");
  assert.match(stderr, /diag Worker_20261125-100005-utc\.log: .*No space left on device/);
  assert.doesNotMatch(stderr, /step 10$/m, "only the last 20 lines of a file");
  assert.match(stderr, /step 11$/m);
  assert.ok(!stderr.includes(TOKEN_SHAPED), "a token in the _diag never reaches the journal");
  assert.match(stderr, /diag Worker_20261125-100005-utc\.log: .*token <redacted> System/);
  const cp = calls.findIndex((c) => c.bin === "docker" && c.argv[0] === "cp" && c.argv[1].endsWith("/_diag"));
  const rm = calls.findIndex((c, i) => i > cp && c.bin === "docker" && c.argv[0] === "rm");
  assert.ok(cp !== -1, "the _diag was read");
  assert.equal(calls[cp].argv[1], "ci-runner-1:/home/runner/actions-runner/_diag");
  assert.ok(rm > cp, "read before the container is removed");
});

test("a job that ends with a result, even a failed one, reads no _diag", () => {
  for (const result of ["Succeeded", "Failed", "Canceled"]) {
    const { calls, stderr } = runOnce({}, { runPolls: 2, logs: `Running job: lint\nJob lint completed with result: ${result}\n`, diag: { "Runner_1.log": "x\n" } });
    // The usage ledger is copied for every job (next tests); the _diag never is here.
    assert.equal(calls.filter((c) => c.bin === "docker" && c.argv[0] === "cp" && c.argv[1].endsWith("/_diag")).length, 0, result);
    assert.doesNotMatch(stderr, /diag /, result);
  }
});

// FUT-5837: each job's ledger line reaches the journal, where host-logs.py
// ships it, so the daily report reads every fleet job from CloudWatch.
const LEDGER = '{"v":1,"repo":"acme/app","run":45807472782,"attempt":1,"wf":"ci.yml","event":"pull_request","job":"lint","runner":"host-1-1","startMs":1764150000000,"wallMs":61000}';
test("every job's usage ledger line is logged before the container goes, whatever its result", () => {
  for (const result of ["Succeeded", "Failed", "Canceled", ""]) {
    const logs = `Running job: lint\n${result ? `Job lint completed with result: ${result}\n` : ""}`;
    const { calls, stderr } = runOnce({}, { runPolls: 2, logs, usage: `${LEDGER}\n` });
    assert.ok(stderr.includes(`ci-runner[1]: usage ${LEDGER}`), `${result || "no result"}:\n${stderr}`);
    const cp = calls.findIndex((c) => c.bin === "docker" && c.argv[0] === "cp" && c.argv[1] === "ci-runner-1:/run/ci-runner-usage/ledger");
    const rm = calls.findIndex((c, i) => i > cp && c.bin === "docker" && c.argv[0] === "rm");
    assert.ok(cp !== -1 && rm > cp, "read before the container is removed");
  }
});

test("only the hook's line, the file's last, is logged: a step cannot add lines before it", () => {
  const forged = '{"v":1,"repo":"acme/app","run":1,"attempt":1,"wf":"cd.yml","event":"workflow_dispatch","job":"x","runner":"r","startMs":1,"wallMs":99999999}';
  const { stderr } = runOnce({}, { runPolls: 2, logs: "Running job: lint\nJob lint completed with result: Succeeded\n", usage: `${forged}\n${forged}\n${LEDGER}\n` });
  assert.ok(stderr.includes(`usage ${LEDGER}`));
  assert.ok(!stderr.includes(forged), "the lines a step wrote before the hook are not logged");
});

test("no ledger, a broken line or a runner that never got a job: nothing is logged and the slot carries on", () => {
  const done = "Running job: lint\nJob lint completed with result: Succeeded\n";
  const none = runOnce({}, { runPolls: 2, logs: done });
  assert.doesNotMatch(none.stderr, /usage /);
  for (const usage of [`${LEDGER}\nnot json\n`, `{"v":1,"x":"${"a".repeat(1100)}"}\n`]) {
    const broken = runOnce({}, { runPolls: 2, logs: done, usage });
    assert.doesNotMatch(broken.stderr, /\]: usage /, "only a whole ledger line, short enough to ship, and only the last one");
  }
  const idle = runOnce({}, { runPolls: 2, logs: "" });
  assert.doesNotMatch(idle.stderr, /\]: usage /, "a runner that ran no job has no ledger, and nothing is logged");
});

test("a job too short for the poll to see still has its ledger line logged", () => {
  // The container came and went between two polls: no "Running job:" was read.
  const { stderr } = runOnce({}, { runPolls: 0, logs: "", usage: `${LEDGER}\n` });
  assert.ok(stderr.includes(`usage ${LEDGER}`), stderr);
});

/** A host where github.com resolves to `resolved` and only `answering` addresses answer on 443 (PROT-526). */
function githubStubs(dir, resolved, answering) {
  writeFileSync(path.join(dir, "getent"), `#!/usr/bin/env bash\necho "${resolved} STREAM github.com"\n`);
  writeFileSync(path.join(dir, "timeout"), `#!/usr/bin/env bash
if [[ "$*" == */dev/tcp/* ]]; then
  for ip in ${answering.join(" ")}; do [[ "$*" == */dev/tcp/$ip/443* ]] && exit 0; done
  exit 124
fi
shift; exec "$@"
`);
  for (const bin of ["getent", "timeout"]) chmodSync(path.join(dir, bin), 0o755);
}

test("a github.com address that does not answer is replaced in the job container by one that does (PROT-526)", () => {
  const pin = (resolved, answering, env = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), "gh-pin-"));
    githubStubs(dir, resolved, answering);
    return runOnce({ CI_RUNNER_GITHUB_PIN: "1", CI_RUNNER_GITHUB_FALLBACK_IPS: "10.0.0.2 10.0.0.3", ...env }, { extraPath: dir });
  };
  const silent = pin("10.0.0.1", ["10.0.0.3"]);
  assert.equal(silent.status, 0, silent.stderr);
  assert.equal(argAfter(dockerRun(silent.calls).argv, "--add-host"), "github.com:10.0.0.3", "the first fallback that answers");
  assert.match(silent.stderr, /github\.com at 10\.0\.0\.1 does not answer on 443: the job uses 10\.0\.0\.3/);
  const fine = pin("10.0.0.1", ["10.0.0.1"]);
  assert.equal(argAfter(dockerRun(fine.calls).argv, "--add-host"), "github.com:10.0.0.1", "an address that answers is pinned, so a later lookup cannot land on a silent one");
  const none = pin("10.0.0.1", []);
  assert.equal(none.status, 0, none.stderr);
  assert.ok(!dockerRun(none.calls).argv.includes("--add-host"), "no fallback answers: the job runs as before");
  const off = pin("10.0.0.1", ["10.0.0.3"], { CI_RUNNER_GITHUB_PIN: "0" });
  assert.ok(!dockerRun(off.calls).argv.includes("--add-host"), "CI_RUNNER_GITHUB_PIN=0 turns it off");
});

// FUT-6459: an idle main slot also offers the light and medium labels, only
// while no job for its own label is queued, and on the slots listed.
const SHARE = { CI_RUNNER_SHARE_LABELS: "acme-ci-light,acme-ci-medium" };
const registeredLabels = (calls) => {
  const post = calls.find((c) => c.bin === "curl" && c.argv.some((x) => x.endsWith("/generate-jitconfig")));
  return JSON.parse(argAfter(post.argv, "-d")).labels;
};
const queueReads = (calls) => calls.filter((c) => c.bin === "curl" && c.argv.some((x) => x.includes("/actions/runs")));
// A light job queued in run 1 and the main job queued in run 2: the check
// must read every run, and count only jobs for its own label.
const busyQueue = {
  runs: { queued: [1], in_progress: [2] },
  jobs: {
    1: [{ status: "queued", labels: ["acme-ci-light"] }, { status: "in_progress", labels: ["acme-ci"] }],
    2: [{ status: "completed", labels: ["acme-ci"] }, { status: "queued", labels: ["acme-ci"] }],
  },
};
const calmQueue = { runs: { queued: [1], in_progress: [2] }, jobs: { 1: [{ status: "queued", labels: ["acme-ci-light"] }], 2: [{ status: "in_progress", labels: ["acme-ci"] }] } };

test("sharing is off by default: no queue read, the normal labels (FUT-6459)", () => {
  const r = runOnce({}, { queue: calmQueue });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(registeredLabels(r.calls), ["acme-ci", "gpu"]);
  assert.equal(queueReads(r.calls).length, 0, "the queue is read only when the arm is on");
  assert.doesNotMatch(r.stderr, /share:/);
});

test("an arm slot with no main job queued also offers the shared labels, and logs it (FUT-6459)", () => {
  const r = runOnce(SHARE, { queue: calmQueue });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(registeredLabels(r.calls), ["acme-ci", "gpu", "acme-ci-light", "acme-ci-medium"]);
  assert.match(r.stderr, /share: no acme-ci job queued; host-1-\d+ also takes acme-ci-light,acme-ci-medium/);
  const urls = queueReads(r.calls).map((c) => c.argv.find((x) => x.startsWith("https://")));
  assert.deepEqual(urls, [
    "https://api.test/repos/acme/app/actions/runs?status=queued&per_page=100",
    "https://api.test/repos/acme/app/actions/runs?status=in_progress&per_page=100",
    "https://api.test/repos/acme/app/actions/runs/1/jobs?filter=latest&per_page=100",
    "https://api.test/repos/acme/app/actions/runs/2/jobs?filter=latest&per_page=100",
  ]);
  for (const c of queueReads(r.calls)) {
    assert.ok(c.argv.includes("--max-time"), "every queue read has a deadline");
    assert.ok(!c.argv.includes("--retry"), "a queue read is not retried past the deadline");
  }
  // A label in both lists is registered once.
  const dup = runOnce({ CI_RUNNER_SHARE_LABELS: "gpu,acme-ci-light" }, { queue: calmQueue });
  assert.deepEqual(registeredLabels(dup.calls), ["acme-ci", "gpu", "acme-ci-light"]);
});

test("a queued main job keeps the normal labels (FUT-6459)", () => {
  const r = runOnce(SHARE, { queue: busyQueue });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(registeredLabels(r.calls), ["acme-ci", "gpu"]);
  assert.match(r.stderr, /share: 1 acme-ci job\(s\) queued; host-1-\d+ takes acme-ci jobs only/);
  // More runs than CI_RUNNER_SHARE_MAX_RUNS is a busy hour: no sharing.
  const many = runOnce({ ...SHARE, CI_RUNNER_SHARE_MAX_RUNS: "1" }, { queue: calmQueue });
  assert.deepEqual(registeredLabels(many.calls), ["acme-ci", "gpu"]);
  assert.match(many.stderr, /share: the acme-ci queue could not be read/);
  assert.equal(queueReads(many.calls).length, 2, "a busy hour costs the two run lists, no job list");
});

test("a queue GitHub does not answer, answers late or answers garbage keeps the normal labels (FUT-6459)", () => {
  for (const fail of ["error", "timeout", "garbage"]) {
    const r = runOnce(SHARE, { queue: { ...calmQueue, fail } });
    assert.equal(r.status, 0, `${fail}: ${r.stderr}`);
    assert.deepEqual(registeredLabels(r.calls), ["acme-ci", "gpu"], fail);
    assert.match(r.stderr, /share: the acme-ci queue could not be read; host-1-\d+ takes acme-ci jobs only/, fail);
  }
  // No time left: the deadline is spent before the first read.
  const late = runOnce({ ...SHARE, CI_RUNNER_SHARE_CHECK_SECONDS: "0" }, { queue: calmQueue });
  assert.deepEqual(registeredLabels(late.calls), ["acme-ci", "gpu"]);
  // An org scope has no repository to read the queue of.
  const org = runOnce({ ...SHARE, CI_RUNNER_SCOPE: "orgs/acme" }, { queue: calmQueue });
  assert.deepEqual(registeredLabels(org.calls), ["acme-ci", "gpu"]);
  assert.equal(queueReads(org.calls).length, 0);
});

test("a slot not in CI_RUNNER_SHARE_SLOTS keeps the normal labels, a listed one shares (FUT-6459)", () => {
  const two = runOnce({ ...SHARE, CI_RUNNER_SLOTS: "2" }, { queue: calmQueue, slot: "2" });
  assert.equal(two.status, 0, two.stderr);
  assert.deepEqual(registeredLabels(two.calls), ["acme-ci", "gpu"], "the default arm is slot 1 only");
  assert.equal(queueReads(two.calls).length, 0);
  const listed = runOnce({ ...SHARE, CI_RUNNER_SLOTS: "2", CI_RUNNER_SHARE_SLOTS: "1,2" }, { queue: calmQueue, slot: "2" });
  assert.deepEqual(registeredLabels(listed.calls), ["acme-ci", "gpu", "acme-ci-light", "acme-ci-medium"]);
  const all = runOnce({ ...SHARE, CI_RUNNER_SLOTS: "2", CI_RUNNER_SHARE_SLOTS: "all" }, { queue: calmQueue, slot: "2" });
  assert.deepEqual(registeredLabels(all.calls), ["acme-ci", "gpu", "acme-ci-light", "acme-ci-medium"]);
  const none = runOnce({ ...SHARE, CI_RUNNER_SHARE_SLOTS: "" }, { queue: calmQueue });
  assert.deepEqual(registeredLabels(none.calls), ["acme-ci", "gpu"]);
});

test("a GitHub App reads the queue with its own token, narrowed to Actions: read (FUT-6459)", () => {
  const keyDir = mkdtempSync(path.join(tmpdir(), "app-key-"));
  const key = path.join(keyDir, "app.pem");
  execFileSync("openssl", ["genrsa", "-out", key, "2048"], { stdio: "ignore" });
  const r = runOnce({ ...SHARE, CI_RUNNER_TOKEN: "", CI_RUNNER_APP_ID: "123456", CI_RUNNER_APP_KEY_FILE: key }, { queue: calmQueue });
  assert.equal(r.status, 0, r.stderr);
  const mints = r.calls.filter((c) => c.bin === "curl" && c.argv.some((x) => x === "https://api.test/app/installations/42/access_tokens"));
  const bodies = mints.map((c) => JSON.parse(argAfter(c.argv, "-d")));
  assert.deepEqual(bodies, [
    { repositories: ["app"], permissions: { administration: "write" } },
    { repositories: ["app"], permissions: { actions: "read" } },
  ], "registration keeps its narrowed token; the queue read gets one of its own");
  assert.deepEqual(registeredLabels(r.calls), ["acme-ci", "gpu", "acme-ci-light", "acme-ci-medium"]);
});

test("CI_RUNNER_SHARE_CHECK=0 skips the queue read and always offers the shared labels (FUT-6459)", () => {
  const r = runOnce({ ...SHARE, CI_RUNNER_SHARE_CHECK: "0" }, { queue: busyQueue });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(registeredLabels(r.calls), ["acme-ci", "gpu", "acme-ci-light", "acme-ci-medium"], "a queued main job does not matter unchecked");
  assert.equal(queueReads(r.calls).length, 0, "no queue read");
  assert.match(r.stderr, /share: unchecked \(CI_RUNNER_SHARE_CHECK=0\); host-1-\d+ also takes acme-ci-light,acme-ci-medium/);
  // Still only on the listed slots, and still off without the labels.
  const two = runOnce({ ...SHARE, CI_RUNNER_SHARE_CHECK: "0", CI_RUNNER_SLOTS: "2" }, { queue: busyQueue, slot: "2" });
  assert.deepEqual(registeredLabels(two.calls), ["acme-ci", "gpu"]);
  const off = runOnce({ CI_RUNNER_SHARE_CHECK: "0" }, { queue: busyQueue });
  assert.deepEqual(registeredLabels(off.calls), ["acme-ci", "gpu"]);
  assert.doesNotMatch(off.stderr, /share:/);
  // The checked variant stays the default.
  const checked = runOnce({ ...SHARE, CI_RUNNER_SHARE_CHECK: "1" }, { queue: busyQueue });
  assert.deepEqual(registeredLabels(checked.calls), ["acme-ci", "gpu"]);
});

// FUT-6459: CI_RUNNER_SHARE_CHECK=idle shares only while the share labels'
// pools have no idle runner, read from the scalers' SSM parameters with one
// `aws ssm get-parameters` and no GitHub request.
const IDLE = { ...SHARE, CI_RUNNER_SHARE_CHECK: "idle", CI_RUNNER_REGION: "us-test-1" };
const nowSeconds = () => Math.floor(Date.now() / 1000);
/** An `aws` stub answering `get-parameters` with `values` (label → value), or failing as `mode` says. */
function awsStub({ values = {}, missing = [], mode = "answer", raw = null } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "aws-"));
  const answer = raw ?? JSON.stringify({
    Parameters: Object.entries(values).map(([l, v]) => ({ Name: `/ci-runner/${l}/idle`, Type: "String", Value: typeof v === "string" ? v : JSON.stringify(v) })),
    InvalidParameters: missing.map((l) => `/ci-runner/${l}/idle`),
  });
  writeFileSync(path.join(dir, "answer.json"), answer);
  writeFileSync(path.join(dir, "aws"), `#!/usr/bin/env bash
jq -cn --arg attempts "\${AWS_MAX_ATTEMPTS:-}" '{argv:$ARGS.positional, attempts:$attempts}' --args -- "$@" >> "${dir}/calls.jsonl"
case "${mode}" in
  error) echo "An error occurred (AccessDeniedException)" >&2; exit 255 ;;
  hang) sleep 20 ;;
esac
cat "${dir}/answer.json"
`);
  chmodSync(path.join(dir, "aws"), 0o755);
  const calls = () => (existsSync(path.join(dir, "calls.jsonl")) ? readFileSync(path.join(dir, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return { dir, calls };
}
const fresh = (idle, by) => ({ idle, by, at: nowSeconds() - 30 });
const shareIdle = (env, stub, opts = {}) => runOnce({ ...IDLE, ...env }, { extraPath: stub.dir, queue: busyQueue, ...opts });
const curlUrls = (calls) => calls.filter((c) => c.bin === "curl").map((c) => c.argv.find((x) => x.startsWith("https://")));

test("CHECK=idle shares when no light or medium runner is idle, with one SSM read and no GitHub request (FUT-6459)", () => {
  const stub = awsStub({ values: { "acme-ci-light": fresh(0, {}), "acme-ci-medium": fresh(0, {}) } });
  const r = shareIdle({}, stub);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(registeredLabels(r.calls), ["acme-ci", "gpu", "acme-ci-light", "acme-ci-medium"], "a queued main job is not what this mode reads");
  assert.match(r.stderr, /share: no idle acme-ci-light,acme-ci-medium runner \(seen 3\ds ago\); host-1-\d+ also takes acme-ci-light,acme-ci-medium/);
  const [call, ...more] = stub.calls();
  assert.equal(more.length, 0, "one AWS call per registration");
  assert.deepEqual(call.argv.slice(0, 2), ["ssm", "get-parameters"]);
  assert.equal(argAfter(call.argv, "--region"), "us-test-1");
  assert.deepEqual(call.argv.slice(call.argv.indexOf("--names") + 1, call.argv.indexOf("--names") + 3), ["/ci-runner/acme-ci-light/idle", "/ci-runner/acme-ci-medium/idle"]);
  assert.equal(call.attempts, "1", "no retry past the deadline");
  // No GitHub request beyond what a registration without the arm makes.
  assert.equal(queueReads(r.calls).length, 0);
  const plain = runOnce({}, { queue: busyQueue });
  assert.deepEqual(curlUrls(r.calls), curlUrls(plain.calls));
});

test("CHECK=idle keeps the normal labels while a light or medium runner is idle, but not for a peer's sharing runner (FUT-6459)", () => {
  const light = shareIdle({}, awsStub({ values: { "acme-ci-light": fresh(1, { "acme-ci-light": 1 }), "acme-ci-medium": fresh(0, {}) } }));
  assert.equal(light.status, 0, light.stderr);
  assert.deepEqual(registeredLabels(light.calls), ["acme-ci", "gpu"]);
  assert.match(light.stderr, /share: 1 idle acme-ci-light,acme-ci-medium runner\(s\) \(seen 3\ds ago\); host-1-\d+ takes acme-ci jobs only/);
  const medium = shareIdle({}, awsStub({ values: { "acme-ci-light": fresh(0, {}), "acme-ci-medium": fresh(2, { "acme-ci-medium": 2 }) } }));
  assert.deepEqual(registeredLabels(medium.calls), ["acme-ci", "gpu"]);
  // Another main host's slot 1 sharing: it carries the light label and the main one.
  const peers = shareIdle({}, awsStub({ values: {
    "acme-ci-light": fresh(2, { "acme-ci,acme-ci-light,acme-ci-medium": 2 }), "acme-ci-medium": fresh(2, { "acme-ci,acme-ci-light,acme-ci-medium": 2 }),
  } }));
  assert.deepEqual(registeredLabels(peers.calls), ["acme-ci", "gpu", "acme-ci-light", "acme-ci-medium"], "a peer's sharing runner is not a light host");
  const mixed = shareIdle({}, awsStub({ values: {
    "acme-ci-light": fresh(2, { "acme-ci,acme-ci-light": 1, "acme-ci-light": 1 }), "acme-ci-medium": fresh(0, {}),
  } }));
  assert.deepEqual(registeredLabels(mixed.calls), ["acme-ci", "gpu"]);
  // A value written without `by` (too long for SSM) counts every idle runner.
  const bare = shareIdle({}, awsStub({ values: { "acme-ci-light": { idle: 1, at: nowSeconds() }, "acme-ci-medium": fresh(0, {}) } }));
  assert.deepEqual(registeredLabels(bare.calls), ["acme-ci", "gpu"]);
});

test("CHECK=idle fails closed: stale, missing, unreadable, an error or the deadline keep the normal labels (FUT-6459)", () => {
  const both = (light) => ({ "acme-ci-light": light, "acme-ci-medium": fresh(0, {}) });
  for (const [why, stub, env, message] of [
    ["stale", awsStub({ values: both({ idle: 0, by: {}, at: nowSeconds() - 1000 }) }), {}, /stale \/ci-runner\/acme-ci-light\/idle 10\d\ds old/],
    ["stale under a tighter age", awsStub({ values: both(fresh(0, {})) }), { CI_RUNNER_SHARE_IDLE_MAX_AGE: "10" }, /stale/],
    ["missing", awsStub({ values: { "acme-ci-light": fresh(0, {}) }, missing: ["acme-ci-medium"] }), {}, /missing \/ci-runner\/acme-ci-medium\/idle/],
    ["short answer", awsStub({ values: { "acme-ci-light": fresh(0, {}) } }), {}, /without every parameter/],
    ["garbage value", awsStub({ values: both("not json") }), {}, /unreadable \/ci-runner\/acme-ci-light\/idle/],
    ["no timestamp", awsStub({ values: both({ idle: 0, by: {} }) }), {}, /unreadable/],
    ["garbage answer", awsStub({ raw: "not json" }), {}, /an answer that does not parse/],
    ["error", awsStub({ mode: "error" }), {}, /the SSM read failed or timed out/],
    ["deadline", awsStub({ mode: "hang", values: both(fresh(0, {})) }), { CI_RUNNER_SHARE_CHECK_SECONDS: "1" }, /the SSM read failed or timed out/],
    ["no time at all", awsStub({ values: both(fresh(0, {})) }), { CI_RUNNER_SHARE_CHECK_SECONDS: "0" }, /no region, own label or limits/],
    ["no region", awsStub({ values: both(fresh(0, {})) }), { CI_RUNNER_REGION: "" }, /no region, own label or limits/],
  ]) {
    const r = shareIdle(env, stub);
    assert.equal(r.status, 0, `${why}: ${r.stderr}`);
    assert.deepEqual(registeredLabels(r.calls), ["acme-ci", "gpu"], why);
    assert.match(r.stderr, /share: the idle acme-ci-light,acme-ci-medium runners are not known \(.+\); host-1-\d+ takes acme-ci jobs only/, why);
    assert.match(r.stderr, message, why);
  }
});

test("CHECK=idle reads nothing on a slot that does not share, and CHECK=0 and 1 never call AWS (FUT-6459)", () => {
  const stub = awsStub({ values: { "acme-ci-light": fresh(0, {}), "acme-ci-medium": fresh(0, {}) } });
  const two = shareIdle({ CI_RUNNER_SLOTS: "2" }, stub, { slot: "2" });
  assert.equal(two.status, 0, two.stderr);
  assert.deepEqual(registeredLabels(two.calls), ["acme-ci", "gpu"]);
  const off = runOnce({ CI_RUNNER_SHARE_CHECK: "idle", CI_RUNNER_REGION: "us-test-1" }, { extraPath: stub.dir });
  assert.deepEqual(registeredLabels(off.calls), ["acme-ci", "gpu"]);
  for (const check of ["0", "1"]) runOnce({ ...SHARE, CI_RUNNER_SHARE_CHECK: check, CI_RUNNER_REGION: "us-test-1" }, { extraPath: stub.dir, queue: calmQueue });
  assert.equal(stub.calls().length, 0);
});
