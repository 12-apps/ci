import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { liveSettings } from "../live-settings.mjs";

// FUT-4536: a light pool is a second deploy of the same scaler from the same
// image, with its own label (HOST_LABELS rewrites the image's at boot) and a
// webhook secret the owner keeps in SSM (WEBHOOK_SECRET_PARAMETER). Every
// setting is optional, and a deploy that sets neither must hand AWS exactly
// what it handed it before: that is the existing fleet's whole guarantee.
// The blocks of deploy.sh run here for real, against fakes, like
// deploy-package.test.mjs's queue-table block.

const here = path.dirname(fileURLToPath(import.meta.url));
const deployPath = path.join(here, "..", "deploy.sh");
const deploy = readFileSync(deployPath, "utf8");

function block(from, to) {
  const start = deploy.indexOf(from);
  const end = deploy.indexOf(to, start);
  assert.ok(start !== -1 && end !== -1, `deploy.sh still has the block from ${JSON.stringify(from)}`);
  return deploy.slice(start, end);
}
const bash = (script) => spawnSync("bash", ["-c", `set -euo pipefail\n${script}`], { encoding: "utf8" });

// ── user data ─────────────────────────────────────────────────────────────
function userData({ store = "off", labels = "", share = {} } = {}) {
  const r = bash(`idle_minutes=2 pnpm_store=${store} host_labels='${labels}' host_share_labels='${share.labels ?? ""}' host_share_slots='${share.slots ?? ""}' host_share_check='${share.check ?? ""}'
${block('store_cmd=""', "\n# gp3's baseline")}
printf '%s' "$user_data" | base64 -d`);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test("without HOST_LABELS the user data is what it was: no labels line", () => {
  for (const store of ["off", "on"]) {
    const ud = userData({ store });
    assert.doesNotMatch(ud, /CI_RUNNER_LABELS/);
    // The lines every fleet host boots with (one fewer with the store on).
    const lines = ud.trimEnd().split("\n");
    assert.equal(lines[0], "#cloud-config");
    assert.equal(lines[1], "bootcmd:");
    assert.match(lines[2], /CI_RUNNER_IDLE_MINUTES=2\//);
    assert.match(lines[3], /CI_RUNNER_NAME=/);
    assert.match(lines[4], /systemctl mask --now apt-daily\.timer apt-daily-upgrade\.timer/);
    if (store === "off") {
      assert.equal(lines.length, 6);
      assert.match(lines[5], /CI_RUNNER_PNPM_STORE=\//);
    } else {
      assert.equal(lines.length, 5);
    }
  }
});

// FUT-5281: a fleet host never changes its own packages. Ubuntu's
// unattended-upgrades upgraded libc a minute after boot, its service restart
// took containerd and dockerd down, and both slots lost their jobs.
test("every fleet host masks the apt timers and unattended-upgrades, and disables the image rebuild apart, before any can fire", () => {
  for (const opts of [{}, { store: "on" }, { labels: "future-pay-ci-light" }]) {
    const ud = userData(opts);
    const line = ud.split("\n").find((l) => l.includes("apt-daily-upgrade.timer"));
    assert.ok(line, "the freeze line is in the user data");
    assert.match(line, /^ {2}- \[sh, -c, "systemctl mask --now apt-daily\.timer apt-daily-upgrade\.timer apt-daily\.service apt-daily-upgrade\.service unattended-upgrades\.service \|\| true; systemctl disable --now ci-runner-image\.timer \|\| true"\]$/);
  }
});

test("HOST_LABELS rewrites the image's labels at boot, with the store off or on", () => {
  const off = userData({ labels: "future-pay-ci-light" });
  assert.match(off, /CI_RUNNER_PNPM_STORE=\/' \/etc\/ci-runner\/env"\]\n {2}- \[sh, -c, "sed -i 's\/\^CI_RUNNER_LABELS=\.\*\/CI_RUNNER_LABELS=future-pay-ci-light\/' \/etc\/ci-runner\/env"\]\n/);
  const on = userData({ store: "on", labels: "future-pay-ci-light" });
  assert.doesNotMatch(on, /CI_RUNNER_PNPM_STORE/);
  assert.match(on, /^ {2}- \[sh, -c, "sed -i 's\/\^CI_RUNNER_LABELS=\.\*\/CI_RUNNER_LABELS=future-pay-ci-light\/'/m);
});

test("live-settings reads HOST_LABELS back from the user data, and nothing when there is none", () => {
  const lambda = { RUNNER_LABEL: "future-pay-ci-light", REPOSITORY: "o/r", REGIONS: "us-east-1", DAILY_BUDGET: "3", WEBHOOK_SECRET_PARAMETER: "/ci-runner/webhook-secret-future-pay-ci-light" };
  const template = (ud) => ({ UserData: Buffer.from(ud).toString("base64") });
  const light = liveSettings(lambda, template(userData({ labels: "future-pay-ci-light" })));
  assert.equal(light.env.HOST_LABELS, "future-pay-ci-light");
  assert.equal(light.env.WEBHOOK_SECRET_PARAMETER, "/ci-runner/webhook-secret-future-pay-ci-light");
  assert.equal(light.env.PNPM_STORE, "off");
  const { WEBHOOK_SECRET_PARAMETER, ...main } = lambda;
  const plain = liveSettings({ ...main, WEBHOOK_SECRET: "s" }, template(userData()));
  assert.equal(plain.env.HOST_LABELS, undefined);
  assert.equal(plain.env.WEBHOOK_SECRET_PARAMETER, undefined);
  assert.equal(plain.secret, "s");
});

// FUT-6459: the main pool's hosts also offer the light and medium labels on
// an idle slot. Unset, nothing is written; set, each is one bootcmd line.
test("without HOST_SHARE_* the user data is what it was: no share line", () => {
  for (const store of ["off", "on"]) {
    for (const labels of ["", "future-pay-ci-light"]) {
      const ud = userData({ store, labels });
      assert.equal(ud, userData({ store, labels, share: {} }));
      assert.doesNotMatch(ud, /CI_RUNNER_SHARE/);
    }
  }
});

test("HOST_SHARE_* write their CI_RUNNER_SHARE_* lines at boot, last, as valid bootcmd items", () => {
  const ud = userData({ share: { labels: "future-pay-ci-light,future-pay-ci-medium", slots: "1", check: "0" } });
  const lines = ud.trimEnd().split("\n");
  assert.equal(lines.at(-3), `  - [sh, -c, "sed -i '/^CI_RUNNER_SHARE_LABELS=/d' /etc/ci-runner/env; echo CI_RUNNER_SHARE_LABELS=future-pay-ci-light,future-pay-ci-medium >> /etc/ci-runner/env"]`);
  assert.equal(lines.at(-2), `  - [sh, -c, "sed -i '/^CI_RUNNER_SHARE_SLOTS=/d' /etc/ci-runner/env; echo CI_RUNNER_SHARE_SLOTS=1 >> /etc/ci-runner/env"]`);
  assert.equal(lines.at(-1), `  - [sh, -c, "sed -i '/^CI_RUNNER_SHARE_CHECK=/d' /etc/ci-runner/env; echo CI_RUNNER_SHARE_CHECK=0 >> /etc/ci-runner/env"]`);
  assert.match(lines.at(-4), /CI_RUNNER_PNPM_STORE=\//, "after the store line");
  // Labels alone: one line, the slots and the check stay supervisor.sh's defaults.
  const only = userData({ store: "on", share: { labels: "future-pay-ci-light" } });
  assert.equal(only.match(/CI_RUNNER_SHARE_/g).length, 2, "one line, the variable named twice");
  for (const line of only.trimEnd().split("\n").slice(2)) assert.match(line, /^ {2}- \[sh, -c, ".*"\]$/);
  // The line does what it says on a copy of the env file, and twice is once.
  const dir = mkdtempSync(path.join(tmpdir(), "share-env-"));
  const env = path.join(dir, "env");
  writeFileSync(env, "CI_RUNNER_LABELS=future-pay-ci\nCI_RUNNER_SHARE_CHECK=1\n");
  const cmds = ud.trimEnd().split("\n").slice(-3).map((l) => /^ {2}- \[sh, -c, "(.*)"\]$/.exec(l)[1].replaceAll("/etc/ci-runner/env", env));
  for (const c of [...cmds, ...cmds]) assert.equal(spawnSync("sh", ["-c", c]).status, 0);
  assert.equal(readFileSync(env, "utf8"), "CI_RUNNER_LABELS=future-pay-ci\nCI_RUNNER_SHARE_LABELS=future-pay-ci-light,future-pay-ci-medium\nCI_RUNNER_SHARE_SLOTS=1\nCI_RUNNER_SHARE_CHECK=0\n");
});

test("live-settings reads HOST_SHARE_* back, so a refresh keeps the main pool's arm", () => {
  const lambda = { RUNNER_LABEL: "future-pay-ci", REPOSITORY: "o/r", REGIONS: "us-east-1", DAILY_BUDGET: "3", WEBHOOK_SECRET: "s" };
  const template = (ud) => ({ UserData: Buffer.from(ud).toString("base64") });
  const all = liveSettings(lambda, template(userData({ share: { labels: "future-pay-ci-light,future-pay-ci-medium", slots: "1,2", check: "0" } })));
  assert.equal(all.env.HOST_SHARE_LABELS, "future-pay-ci-light,future-pay-ci-medium");
  assert.equal(all.env.HOST_SHARE_SLOTS, "1,2");
  assert.equal(all.env.HOST_SHARE_CHECK, "0");
  const only = liveSettings(lambda, template(userData({ store: "on", share: { labels: "future-pay-ci-light", slots: "all" } })));
  assert.equal(only.env.HOST_SHARE_LABELS, "future-pay-ci-light");
  assert.equal(only.env.HOST_SHARE_SLOTS, "all");
  assert.equal(only.env.HOST_SHARE_CHECK, undefined);
  const none = liveSettings(lambda, template(userData({ labels: "future-pay-ci-light" })));
  for (const k of ["HOST_SHARE_LABELS", "HOST_SHARE_SLOTS", "HOST_SHARE_CHECK"]) assert.equal(none.env[k], undefined, k);
});

test("the live-settings CLI needs no secret file for a scaler whose secret is in SSM", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "live-light-"));
  writeFileSync(path.join(dir, "env.json"), JSON.stringify({ RUNNER_LABEL: "l", REPOSITORY: "o/r", REGIONS: "us-east-1", DAILY_BUDGET: "3", WEBHOOK_SECRET_PARAMETER: "/p" }));
  writeFileSync(path.join(dir, "lt.json"), JSON.stringify({ UserData: "" }));
  const r = spawnSync("node", [path.join(here, "..", "live-settings.mjs"), path.join(dir, "env.json"), path.join(dir, "lt.json"), "0", path.join(dir, "secret")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^export WEBHOOK_SECRET_PARAMETER='\/p'$/m);
  assert.equal(spawnSync("test", ["-e", path.join(dir, "secret")]).status, 1, "no secret file written");
});

// ── the scaler's environment and role ───────────────────────────────────────
function lambdaEnv(secretParam, { strategy = "capacity-optimized", priority = "", app = "", appKey = "", idle = "" } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "deploy-env-"));
  writeFileSync(path.join(dir, "secret"), "file-secret\n");
  const r = bash(`work='${dir}' secret_file='${dir}/secret' secret_param='${secretParam}' label=l repo=o/r template=t param=/p types=m7a.large \\
live_regions=us-east-1 slots=2 max_hosts=10 daily_budget=3 degraded_max_hosts=1 budget_utc_offset=-3 alert_param=/a spot_strategy=${strategy} settle_seconds=30 \\
type_priority='${priority}' ${app ? `app_id='${app}' app_key_param='${appKey}'` : ""} ${idle ? `idle_param='${idle}'` : ""}
${block('(umask 077; jq -n --rawfile s "$secret_file"', "\ncp ")}
cat '${dir}/env.json'`);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).Variables;
}

test("without WEBHOOK_SECRET_PARAMETER the scaler's environment carries the secret, as before", () => {
  const env = lambdaEnv("");
  assert.equal(env.WEBHOOK_SECRET, "file-secret");
  assert.equal(env.WEBHOOK_SECRET_PARAMETER, undefined);
  assert.deepEqual(Object.keys(env).sort(), [
    "ALERT_PARAMETER", "BUDGET_UTC_OFFSET", "DAILY_BUDGET", "DEGRADED_MAX_HOSTS", "INSTANCE_TYPES", "LAUNCH_TEMPLATE", "MAX_HOSTS",
    "MODE", "REGIONS", "REPOSITORY", "RUNNER_LABEL", "SETTLE_SECONDS", "SLOTS_PER_HOST", "SPOT_STRATEGY", "TOKEN_PARAMETER", "WEBHOOK_SECRET",
  ]);
});

test("with WEBHOOK_SECRET_PARAMETER the scaler's environment names the parameter and never holds the value", () => {
  const env = lambdaEnv("/ci-runner/webhook-secret-l");
  assert.equal(env.WEBHOOK_SECRET_PARAMETER, "/ci-runner/webhook-secret-l");
  assert.equal(env.WEBHOOK_SECRET, undefined);
  assert.ok(!JSON.stringify(env).includes("file-secret"));
});

function rolePolicy(secretParam, appKey = "", idle = "") {
  return roleStatements(secretParam, appKey, idle).find((st) => st.Action === "ssm:GetParameter").Resource;
}
function roleStatements(secretParam, appKey = "", idle = "") {
  const r = bash(`template_arns=arn:lt host_role=arn:role label=l region=us-east-1 account=1 param=/p alert_param=/a \\
fn=f queue_table=q secret_param='${secretParam}' ${appKey ? `app_key_param='${appKey}'` : ""} ${idle ? `idle_param='${idle}'` : ""}
${block("policy=$(jq -n", "\naws iam put-role-policy")}
printf '%s' "$policy"`);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).Statement;
}

test("the role may read the webhook secret's parameter only when there is one", () => {
  assert.deepEqual(rolePolicy(""), ["arn:aws:ssm:us-east-1:1:parameter/p", "arn:aws:ssm:us-east-1:1:parameter/a"]);
  assert.deepEqual(rolePolicy("/ci-runner/webhook-secret-l"), [
    "arn:aws:ssm:us-east-1:1:parameter/p", "arn:aws:ssm:us-east-1:1:parameter/a",
    "arn:aws:ssm:us-east-1:1:parameter/ci-runner/webhook-secret-l",
  ]);
});

// A scaler that reads GitHub as an App: its environment names the App and
// the key's parameter, and its role may read that parameter. Without APP_ID
// neither appears (the key list of the first test above is unchanged).
test("with APP_ID the scaler's environment names the App and its key, never the key itself", () => {
  const env = lambdaEnv("", { app: "6066134", appKey: "/ci-runner/github-app-private-key" });
  assert.equal(env.GITHUB_APP_ID, "6066134");
  assert.equal(env.GITHUB_APP_KEY_PARAMETER, "/ci-runner/github-app-private-key");
  assert.equal(env.TOKEN_PARAMETER, "/p", "the personal token stays named, for the webhook");
});

test("the role may read the App's key parameter only when there is one", () => {
  assert.deepEqual(rolePolicy("", "/ci-runner/github-app-private-key"), [
    "arn:aws:ssm:us-east-1:1:parameter/p", "arn:aws:ssm:us-east-1:1:parameter/a",
    "arn:aws:ssm:us-east-1:1:parameter/ci-runner/github-app-private-key",
  ]);
});

// ── the secret read itself ──────────────────────────────────────────────────
function secretBlock(secretParam, answer) {
  const dir = mkdtempSync(path.join(tmpdir(), "deploy-secret-"));
  const r = bash(`secret_param='${secretParam}' secret_file='${dir}/local' HOME='${dir}'
aws() { echo "$*" >> '${dir}/calls'; ${answer}; }
openssl() { echo generated; }
${block("work=$(mktemp -d)\ntrap 'rm -rf \"$work\"' EXIT", "\n(umask 077; jq -n")}
printf 'file=%s\\n' "$secret_file"; stat -c %a "$secret_file"; wc -c < "$secret_file"
cat '${dir}/calls' 2>/dev/null || true`);
  return { ...r, dir };
}

test("a secret in SSM is read into a private file; the local secret file is never made", () => {
  const r = secretBlock("/ci-runner/webhook-secret-l", "echo from-ssm");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /file=.*\/webhook-secret\n600\n9\n/, "the value and its newline, which jq and $(cat) trim");
  assert.match(r.stdout, /ssm get-parameter --name \/ci-runner\/webhook-secret-l --with-decryption --query Parameter\.Value/);
  assert.ok(!r.stdout.includes("from-ssm"), "the value is never printed");
  assert.equal(spawnSync("test", ["-e", path.join(r.dir, "local")]).status, 1);
});

test("a secret parameter that cannot be read, or is empty, stops the deploy", () => {
  const missing = secretBlock("/x", "return 254");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /cannot read the webhook secret \/x/);
  const empty = secretBlock("/x", "return 0");
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /\/x is empty/);
});

test("without a parameter the local secret file is used (and made once), as before", () => {
  const r = secretBlock("", "echo never");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /file=.*\/local\n/);
  assert.doesNotMatch(r.stdout, /get-parameter/);
});

// ── early refusals, before any AWS call ─────────────────────────────────────
const fleet = { ALLOW_STALE: "1", AWS_REGION: "us-east-1", REPOSITORY: "o/r", RUNNER_LABEL: "future-pay-ci-light", FUNCTION_NAME: "f" };
const run = (env) => spawnSync("bash", [deployPath], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME, ...fleet, ...env }, timeout: 30_000 });

for (const [env, message] of [
  [{ HOST_LABELS: "future-pay-ci" }, /HOST_LABELS 'future-pay-ci' must include RUNNER_LABEL 'future-pay-ci-light'/],
  [{ HOST_LABELS: "a b" }, /HOST_LABELS must be comma-separated runner labels/],
  [{ HOST_LABELS: "x/' /etc/passwd #" }, /HOST_LABELS must be comma-separated runner labels/],
  [{ WEBHOOK_SECRET_PARAMETER: "no-slash" }, /WEBHOOK_SECRET_PARAMETER must be an SSM parameter name/],
  [{ HOST_SHARE_LABELS: "a b" }, /HOST_SHARE_LABELS must be comma-separated runner labels/],
  [{ HOST_SHARE_LABELS: "x; reboot" }, /HOST_SHARE_LABELS must be comma-separated runner labels/],
  [{ HOST_SHARE_LABELS: "future-pay-ci-light" }, /HOST_SHARE_LABELS 'future-pay-ci-light' must not include RUNNER_LABEL/],
  [{ HOST_SHARE_SLOTS: "1" }, /HOST_SHARE_SLOTS and HOST_SHARE_CHECK need HOST_SHARE_LABELS/],
  [{ HOST_SHARE_CHECK: "0" }, /HOST_SHARE_SLOTS and HOST_SHARE_CHECK need HOST_SHARE_LABELS/],
  [{ HOST_SHARE_LABELS: "x", HOST_SHARE_SLOTS: "1;reboot" }, /HOST_SHARE_SLOTS must be all or comma-separated slot numbers/],
  [{ HOST_SHARE_LABELS: "x", HOST_SHARE_CHECK: "no" }, /HOST_SHARE_CHECK must be 0, 1 or idle/],
  [{ HOST_SHARE_LABELS: "x", HOST_SHARE_CHECK: "idle;reboot" }, /HOST_SHARE_CHECK must be 0, 1 or idle/],
  [{ PUBLISH_IDLE: "yes" }, /PUBLISH_IDLE must be 0 or 1/],
]) {
  test(`${JSON.stringify(env)} stops the deploy before any AWS call`, () => {
    const r = run(env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, message);
  });
}

// ── old images: another fleet's template holds its image ───────────────────
test("prune holds the image every other fleet template launches, and adds nothing without one", () => {
  const fn = block("other_fleet_images() {", "\nprune_region() {");
  const answer = (templates) => bash(`template=ci-runner-fleet-future-pay-ci
in_region() {
  shift
  case "$*" in
    *describe-launch-templates*) echo "${templates}" ;;
    *"--launch-template-name ci-runner-fleet-future-pay-ci-light"*) echo ami-light ;;
    *) echo "unexpected: $*" >&2; return 1 ;;
  esac
}
${fn}
other_fleet_images us-east-1`);
  const alone = answer("ci-runner-fleet-future-pay-ci");
  assert.equal(alone.status, 0, alone.stderr);
  assert.equal(alone.stdout.trim(), "");
  const two = answer("ci-runner-fleet-future-pay-ci\tci-runner-fleet-future-pay-ci-light");
  assert.equal(two.status, 0, two.stderr);
  assert.equal(two.stdout.trim(), "ami-light");
  assert.match(deploy, /others=\$\(other_fleet_images "\$r"\) \|\| return 1\n {2}live="\$\{live\} \$\{others\}"/);
});

// ── TYPE_PRIORITY (FUT-4427) ───────────────────────────────────────────────
test("without TYPE_PRIORITY the scaler's environment has no such key: a deploy hands AWS what it did", () => {
  assert.ok(!("TYPE_PRIORITY" in lambdaEnv("")));
  assert.ok(!("TYPE_PRIORITY" in lambdaEnv("", { strategy: "capacity-optimized-prioritized" })));
});

test("with TYPE_PRIORITY the scaler's environment carries it next to the strategy", () => {
  const env = lambdaEnv("", { strategy: "capacity-optimized-prioritized", priority: "r7a.2xlarge,m7a.2xlarge" });
  assert.equal(env.SPOT_STRATEGY, "capacity-optimized-prioritized");
  assert.equal(env.TYPE_PRIORITY, "r7a.2xlarge,m7a.2xlarge");
});

function priorityCheck(priority, strategy = "capacity-optimized-prioritized") {
  return bash(`types=m7a.2xlarge,m6a.2xlarge,m7i.2xlarge,m6i.2xlarge,r7a.2xlarge,r7i.2xlarge SPOT_STRATEGY='${strategy}' TYPE_PRIORITY='${priority}'
${block('spot_strategy="${SPOT_STRATEGY:-capacity-optimized}"', "\nidle_minutes=")}
printf 'priority=%s' "$type_priority"`);
}

test("deploy.sh takes a TYPE_PRIORITY of INSTANCE_TYPES and refuses a type the fleet does not launch", () => {
  const ok = priorityCheck("r7a.2xlarge,m7a.2xlarge,m6a.2xlarge");
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, "priority=r7a.2xlarge,m7a.2xlarge,m6a.2xlarge");
  assert.equal(ok.stderr, "");
  // A typo would otherwise rank nothing first and the trial would measure nothing.
  const typo = priorityCheck("r7a.2xlarge,m7a.2xlarg");
  assert.notEqual(typo.status, 0);
  assert.match(typo.stderr, /TYPE_PRIORITY names m7a\.2xlarg, which is not in INSTANCE_TYPES/);
  for (const bad of ["r7a.2xlarge m7a.2xlarge", "r7a.2xlarge,", "$(id)"]) assert.notEqual(priorityCheck(bad).status, 0, bad);
  // Unset is the default, and passes silently.
  const none = priorityCheck("", "capacity-optimized");
  assert.equal(none.status, 0, none.stderr);
  assert.equal(none.stderr, "");
});

test("a TYPE_PRIORITY with a strategy that ignores it deploys, with a warning", () => {
  const r = priorityCheck("r7a.2xlarge", "capacity-optimized");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /TYPE_PRIORITY is ignored unless SPOT_STRATEGY=capacity-optimized-prioritized/);
});

// FUT-6459: PUBLISH_IDLE makes a light or medium scaler write its idle runners
// to /ci-runner/<label>/idle; HOST_SHARE_CHECK=idle makes the main hosts read
// them. Neither set, the environment and the roles are what they were.
test("PUBLISH_IDLE names the idle parameter in the scaler's environment and lets its role write that one parameter", () => {
  const env = lambdaEnv("/s", { idle: "/ci-runner/l/idle" });
  assert.equal(env.IDLE_PARAMETER, "/ci-runner/l/idle");
  assert.equal(lambdaEnv("/s").IDLE_PARAMETER, undefined);
  const put = roleStatements("", "", "/ci-runner/l/idle").filter((st) => st.Action === "ssm:PutParameter");
  assert.deepEqual(put, [{ Effect: "Allow", Action: "ssm:PutParameter", Resource: "arn:aws:ssm:us-east-1:1:parameter/ci-runner/l/idle" }]);
  assert.equal(roleStatements("").filter((st) => st.Action === "ssm:PutParameter").length, 0, "no statement without it");
  const r = bash(`label=l
${block('publish_idle="${PUBLISH_IDLE:-0}"', "\nsecret_param=")}
echo "$idle_param"`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "\n", "PUBLISH_IDLE unset: no parameter");
  const on = bash(`label=l PUBLISH_IDLE=1
${block('publish_idle="${PUBLISH_IDLE:-0}"', "\nsecret_param=")}
echo "$idle_param"`);
  assert.equal(on.stdout, "/ci-runner/l/idle\n");
});

function hostShare(check, putFails = false) {
  const dir = mkdtempSync(path.join(tmpdir(), "host-share-"));
  const r = bash(`host_share_check='${check}' host_share_labels=fp-light,fp-medium host_role=arn:aws:iam::1:role/ci-runner-host region=us-east-1 account=1
aws() { printf '%s\\n' "$@" > '${dir}/argv'; ${putFails ? "return 254" : "return 0"}; }
${block('if [[ "$host_share_check" == idle ]]; then', "\n# ── secret, function, URL")}
cat '${dir}/argv' 2>/dev/null || true`);
  return r;
}

test("HOST_SHARE_CHECK=idle lets the hosts' role read the share labels' idle parameters, and a role it cannot change only warns", () => {
  const r = hostShare("idle");
  assert.equal(r.status, 0, r.stderr);
  const argv = r.stdout.trimEnd().split("\n");
  assert.deepEqual(argv.slice(0, 7), ["iam", "put-role-policy", "--role-name", "ci-runner-host", "--policy-name", "share-idle", "--policy-document"]);
  assert.deepEqual(JSON.parse(argv.slice(7).join("\n")), { Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "ssm:GetParameters", Resource: [
    "arn:aws:ssm:us-east-1:1:parameter/ci-runner/fp-light/idle", "arn:aws:ssm:us-east-1:1:parameter/ci-runner/fp-medium/idle",
  ] }] });
  for (const check of ["", "0", "1"]) assert.equal(hostShare(check).stdout, "", `HOST_SHARE_CHECK='${check}' changes no role`);
  const denied = hostShare("idle", true);
  assert.equal(denied.status, 0, "the deploy goes on");
  assert.match(denied.stderr, /WARNING: could not give ci-runner-host ssm:GetParameters/);
});

test("HOST_SHARE_CHECK=idle is written at boot and read back; PUBLISH_IDLE is read back from the scaler", () => {
  const ud = userData({ share: { labels: "future-pay-ci-light,future-pay-ci-medium", check: "idle" } });
  assert.equal(ud.trimEnd().split("\n").at(-1), `  - [sh, -c, "sed -i '/^CI_RUNNER_SHARE_CHECK=/d' /etc/ci-runner/env; echo CI_RUNNER_SHARE_CHECK=idle >> /etc/ci-runner/env"]`);
  const lambda = { RUNNER_LABEL: "future-pay-ci", REPOSITORY: "o/r", REGIONS: "us-east-1", DAILY_BUDGET: "3", WEBHOOK_SECRET: "s" };
  const template = { UserData: Buffer.from(ud).toString("base64") };
  const main = liveSettings(lambda, template);
  assert.equal(main.env.HOST_SHARE_CHECK, "idle");
  assert.equal(main.env.PUBLISH_IDLE, undefined);
  const light = liveSettings({ ...lambda, RUNNER_LABEL: "future-pay-ci-light", IDLE_PARAMETER: "/ci-runner/future-pay-ci-light/idle" }, { UserData: "" });
  assert.equal(light.env.PUBLISH_IDLE, "1");
});
