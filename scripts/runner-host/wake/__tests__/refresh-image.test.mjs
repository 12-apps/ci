import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// refresh-image.sh starts on-demand m7a.2xlarge hosts; the promise that every
// one of them is terminated on exit is what makes a weekly unattended run safe.
// The first real run broke it: `golden=$(launch …)` ran launch in a subshell,
// its `started+=` never reached the EXIT trap, and both hosts outlived the run.
//
// The script runs for real against a fake `aws` that logs every call and fails
// on any call whose arguments contain one of the given strings, so the test sees
// exactly what the script asked AWS to do.

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "..", "refresh-image.sh");
const workflow = path.join(here, "..", "..", "..", "..", ".github", "workflows", "runner-image-refresh.yml");

const lambdaEnv = {
  WEBHOOK_SECRET: "s3cr3t", RUNNER_LABEL: "future-pay-ci", REPOSITORY: "12-apps/future-pay",
  REGIONS: "us-east-1", DAILY_BUDGET: "20", TOKEN_PARAMETER: "/ci-runner/live-key", SLOTS_PER_HOST: "2",
};
const templateData = {
  ImageId: "ami-base",
  UserData: Buffer.from("#cloud-config\nbootcmd: []\n").toString("base64"),
  BlockDeviceMappings: [{ DeviceName: "/dev/sda1", Ebs: { VolumeSize: 72, Iops: 6000, Throughput: 500 } }],
};

function run(...failOn) {
  return runWith({}, ...failOn);
}

function runWith(overrides, ...failOn) {
  return runWithLambda(lambdaEnv, overrides, ...failOn);
}

function runWithLambda(lambda, overrides, ...failOn) {
  const dir = mkdtempSync(path.join(tmpdir(), "refresh-image-"));
  const calls = path.join(dir, "calls.log");
  writeFileSync(path.join(dir, "lambda.json"), JSON.stringify(lambda));
  writeFileSync(path.join(dir, "template.json"), JSON.stringify(templateData));
  writeFileSync(
    path.join(dir, "aws"),
    `#!/usr/bin/env bash
echo "$*" >> "${calls}"
for f in ${failOn.map((f) => `'${f}'`).join(" ")}; do
  [[ "$*" == *"$f"* ]] && { echo "fake failure" >&2; exit 254; }
done
case " $* " in
  *" get-function-configuration "*) cat "${dir}/lambda.json" ;;
  *" describe-launch-template-versions "*) cat "${dir}/template.json" ;;
  *" describe-instances "*) echo 0 ;;
  *" describe-images "*"099720109477"*) echo ami-ubuntu ;;
  *" describe-images "*"RootDeviceName"*) echo /dev/sda1 ;;
  *" describe-images "*"VolumeSize"*) echo 72 ;;
  *" describe-images "*"State"*) key=image; states="\${REFRESH_TEST_IMAGE:-available}" ;;
  *" run-instances "*) n=$(grep -c run-instances "${calls}"); echo "i-fake$n" ;;
  *" describe-instance-information "*) key=ssm-online; states="\${REFRESH_TEST_ONLINE:-Online}" ;;
  *" send-command "*) echo cmd-1 ;;
  *" get-command-invocation "*"Status"*)
    key=command
    states="\${REFRESH_TEST_COMMAND:-Success}"
    if [[ "$*" == *"--instance-id i-fake2"* ]]; then
      key=smoke-command
      states="\${REFRESH_TEST_SMOKE_COMMAND:-Success}"
    fi
    ;;
  *" get-command-invocation "*) echo ok ;;
  *" create-image "*) echo ami-new ;;
esac
if [[ -n "\${key:-}" ]]; then
  n=$(cat "${dir}/$key.count" 2>/dev/null || echo 0)
  n=$((n + 1)); echo "$n" > "${dir}/$key.count"
  read -ra values <<< "$states"
  at=$((n - 1)); (( at < \${#values[@]} )) || at=$((\${#values[@]} - 1))
  echo "\${values[$at]}"
fi
`,
  );
  chmodSync(path.join(dir, "aws"), 0o755);
  const env = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    AWS_REGION: "us-east-1",
    CI_REF: "abc",
    REFRESH_ID: "run-42",
    SUBNET_ID: "subnet-x",
    SECURITY_GROUP_ID: "sg-x",
    INSTANCE_PROFILE_ARN: "arn:aws:iam::1:instance-profile/x",
    RUNNER_LABEL: "future-pay-ci",
    FUNCTION_NAME: "ci-runner-scale",
    // deploy.sh's stale-checkout check fetches origin; deploy-guard.test.mjs covers it.
    ALLOW_STALE: "1",
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  // Only this mocked child gets the recording clock. Production resolves real sleep.
  writeFileSync(path.join(dir, "sleep"), `#!/usr/bin/env bash
echo "sleep $*" >> "${calls}"
`);
  chmodSync(path.join(dir, "sleep"), 0o755);
  const res = spawnSync("bash", [script], { env, encoding: "utf8", timeout: 60_000 });
  const log = (existsSync(calls) ? readFileSync(calls, "utf8") : "").trim().split("\n");
  const sent = log
    .filter((l) => l.includes("send-command"))
    .map((l) => Buffer.from(/echo (\S+) \| base64 -d/.exec(l)[1], "base64").toString("utf8"));
  return { sleeps: log.filter((l) => l.startsWith("sleep ")), status: res.status, stderr: res.stderr, log, sent, terminated: log.filter((l) => l.includes("terminate-instances")) };
}

test("a failure reading the live settings stops the run before any host starts", () => {
  const { status, log, terminated } = run("get-function-configuration");
  assert.notEqual(status, 0);
  assert.ok(!log.some((l) => l.includes("run-instances")));
  assert.deepEqual(terminated, []);
});

test("a failure on the golden host terminates it", () => {
  const { status, terminated } = run("send-command");
  assert.notEqual(status, 0);
  assert.equal(terminated.length, 1, "cleanup terminates once");
  assert.match(terminated[0], /--instance-ids i-fake1$/);
});

test("a failure after the smoke host started terminates both hosts", () => {
  const { status, terminated, log } = run("--instance-ids i-fake2 --document-name");
  assert.notEqual(status, 0);
  assert.equal(log.filter((l) => l.includes("run-instances")).length, 2);
  assert.match(terminated[0], /--instance-ids i-fake1 i-fake2$/);
});

test("a failure launching the golden terminates nothing and stops the run", () => {
  const { status, terminated, log } = run("run-instances");
  assert.notEqual(status, 0);
  assert.deepEqual(terminated, []);
  assert.ok(!log.some((l) => l.includes("create-image")), "no image from a host that never started");
});

test("a terminate that fails is reported and fails the run", () => {
  const { status, stderr } = run("send-command", "terminate-instances");
  assert.notEqual(status, 0);
  assert.match(stderr, /COULD NOT TERMINATE i-fake1.*ci-runner-refresh=run-42/);
  assert.doesNotMatch(stderr, /refresh: terminated/);
});

test("every host is tagged with the run, so a killed run's hosts can be found", () => {
  const { log } = run("--instance-ids i-fake2 --document-name");
  const launches = log.filter((l) => l.includes("run-instances"));
  for (const l of launches) assert.match(l, /\{Key=ci-runner-refresh,Value=run-42\}/);
});

test("the golden host holds its slots and idle timer, and images the live token parameter", () => {
  const { sent } = run("--instance-ids i-fake2 --document-name");
  const golden = sent[0];
  const hold = golden.indexOf("refresh-hold.conf");
  const prepare = golden.indexOf("prepare-golden.sh");
  assert.ok(hold !== -1 && hold < prepare, "the hold is in place before install.sh starts anything");
  assert.match(golden, /for unit in ci-runner@\.service ci-runner-idle\.service/);
  assert.match(golden, /\/run\/systemd\/system\//, "a runtime drop-in, which the image does not capture");
  assert.match(golden, /CI_RUNNER_TOKEN_PARAMETER='\/ci-runner\/live-key' \.\/scripts\/runner-host\/wake\/prepare-golden\.sh '2'/);
});

// FUT-8091: the hosts register as the App the scaler reads GitHub as.
const appEnv = { ...lambdaEnv, GITHUB_APP_ID: "123", GITHUB_APP_KEY_PARAMETER: "/ci-runner/app-key" };

test("a scaler on a GitHub App gets an image whose hosts register as that App, not with the token", () => {
  const { sent, stderr } = runWithLambda(appEnv, {}, "--instance-ids i-fake2 --document-name");
  assert.match(sent[0], /^CI_RUNNER_APP_ID='123' CI_RUNNER_APP_KEY_PARAMETER='\/ci-runner\/app-key' \.\/scripts\/runner-host\/wake\/prepare-golden\.sh '2'/m);
  assert.doesNotMatch(sent[0], /CI_RUNNER_TOKEN_PARAMETER/);
  assert.match(stderr, /hosts register as GitHub App 123/);
});

test("the smoke host's user data blanks the App too, so it registers no runner", () => {
  const source = readFileSync(script, "utf8");
  const line = /^ {2}- \[sh, -c, "(.*CI_RUNNER_APP_ID.*)"\]$/m.exec(source)[1];
  const dir = mkdtempSync(path.join(tmpdir(), "refresh-ud-"));
  const file = path.join(dir, "env");
  writeFileSync(file, "CI_RUNNER_APP_ID=123\nCI_RUNNER_APP_KEY_PARAMETER=/k\nCI_RUNNER_SCOPE=repos/o/r\n");
  const res = spawnSync("sh", ["-c", line.replaceAll("/etc/ci-runner/env", file)], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(readFileSync(file, "utf8"), "CI_RUNNER_APP_ID=\nCI_RUNNER_APP_KEY_PARAMETER=\nCI_RUNNER_SCOPE=repos/o/r\n");
});

test("BUILD_ONLY=1 makes and checks the image and changes nothing the fleet runs on", () => {
  const { status, stderr, log, terminated } = runWithLambda(appEnv, { BUILD_ONLY: "1", LIGHT_FUNCTION_NAME: undefined });
  assert.equal(status, 0, stderr);
  assert.match(stderr, /BUILD_ONLY: ami-new \(ci-runner-future-pay-ci-\d{8}-\d{4}\) passed its checks/);
  assert.equal(log.filter((l) => l.includes("run-instances")).length, 2, "the fresh host was still checked");
  assert.ok(!log.some((l) => /launch-template-version |modify-launch-template|update-function|put-role-policy|deregister-image|copy-image/.test(l)));
  assert.match(terminated[0], /--instance-ids i-fake1 i-fake2$/);
});

test("BUILD_ONLY takes 0 or 1, and anything else is refused before any AWS call", () => {
  const { status, stderr, log } = runWith({ BUILD_ONLY: "yes" });
  assert.notEqual(status, 0);
  assert.match(stderr, /BUILD_ONLY must be 0 or 1/);
  assert.deepEqual(log, [""]);
});

for (const name of ["AWS_REGION", "RUNNER_LABEL", "FUNCTION_NAME"]) {
  test(`without ${name} nothing is read or launched: no default names a fleet`, () => {
    const { status, stderr, log } = runWith({ [name]: undefined });
    assert.notEqual(status, 0);
    assert.match(stderr, new RegExp(`${name}: set ${name}`));
    assert.deepEqual(log, [""], "not one AWS call");
  });
}

test("a scaler that serves another fleet stops the run before any host starts", () => {
  const { status, stderr, log } = runWith({ RUNNER_LABEL: "other-ci" });
  assert.notEqual(status, 0);
  assert.match(stderr, /ci-runner-scale scales the future-pay-ci fleet, not other-ci/);
  assert.ok(!log.some((l) => l.includes("run-instances")));
});

test("by default the golden starts from the fleet's image, at its size, with the kit it already has", () => {
  const { log, sent } = run("--instance-ids i-fake2 --document-name");
  const golden = log.find((l) => l.includes("run-instances"));
  assert.match(golden, /--image-id ami-base /);
  assert.match(golden, /VolumeSize=72,/);
  assert.ok(!log.some((l) => l.includes("099720109477")), "no Ubuntu lookup");
  assert.doesNotMatch(sent[0], /git clone|snap install|CI_RUNNER_SCOPE/);
});

test("GOLDEN_BASE=ubuntu starts the golden from Canonical's newest noble image on a ROOT_GB root", () => {
  const { log, sent } = runWith({ GOLDEN_BASE: "ubuntu", ROOT_GB: "64" }, "--instance-ids i-fake2 --document-name");
  const lookup = log.find((l) => l.includes("099720109477"));
  assert.match(lookup, /ubuntu-noble-24\.04-amd64-server-\*/);
  const [golden, smoke] = log.filter((l) => l.includes("run-instances"));
  assert.match(golden, /--image-id ami-ubuntu /);
  assert.match(golden, /VolumeSize=64,/);
  assert.match(smoke, /--image-id ami-new /);
  assert.match(smoke, /VolumeSize=72,/, "the smoke host takes the new image's own size");
});

test("a clean golden installs the kit, the aws CLI and the fleet's scope and label before prepare-golden", () => {
  const { sent } = runWith({ GOLDEN_BASE: "ubuntu", ROOT_GB: "64" }, "--instance-ids i-fake2 --document-name");
  const golden = sent[0];
  const prepare = golden.indexOf("prepare-golden.sh");
  for (const step of [
    "git clone -q 'https://github.com/12-apps/ci.git' /opt/src/ci",
    "snap install aws-cli --classic",
    "export CI_RUNNER_SCOPE='repos/12-apps/future-pay' CI_RUNNER_LABELS='future-pay-ci'",
  ]) {
    const at = golden.indexOf(step);
    assert.ok(at !== -1 && at < prepare, `${step} before prepare-golden.sh`);
  }
  assert.ok(golden.indexOf("refresh-hold.conf") < golden.indexOf("git clone"), "the hold still comes first");
});

for (const [env, message] of [
  [{ ROOT_GB: "64" }, /ROOT_GB needs GOLDEN_BASE=ubuntu/],
  [{ GOLDEN_BASE: "ubuntu" }, /GOLDEN_BASE=ubuntu needs ROOT_GB/],
  [{ GOLDEN_BASE: "ubuntu", ROOT_GB: "64GB" }, /GOLDEN_BASE=ubuntu needs ROOT_GB/],
  [{ GOLDEN_BASE: "debian" }, /GOLDEN_BASE must be fleet or ubuntu/],
]) {
  test(`${JSON.stringify(env)} is refused before any AWS call`, () => {
    const { status, stderr, log } = runWith(env);
    assert.notEqual(status, 0);
    assert.match(stderr, message);
    assert.deepEqual(log, [""], "not one AWS call");
  });
}

test("a region with no Ubuntu image stops the run before any host starts", () => {
  const { status, stderr, log } = runWith({ GOLDEN_BASE: "ubuntu", ROOT_GB: "64" }, "099720109477");
  assert.notEqual(status, 0);
  assert.ok(!log.some((l) => l.includes("run-instances")));
  assert.doesNotMatch(stderr, /base image ami-/);
});

test("the smoke host's user data tolerates a machine without the kit", () => {
  const source = readFileSync(script, "utf8");
  assert.match(source, /\[ ! -f \/etc\/ci-runner\/env \] \|\| sed -i 's\|\^CI_RUNNER_TOKEN_PARAMETER=/);
});

test("the workflow passes golden_base and root_gb through, defaulting to today's behaviour", () => {
  const source = readFileSync(workflow, "utf8");
  assert.match(source, /golden_base:\n(?: {8}.*\n)*? {8}default: fleet\n/);
  assert.match(source, /root_gb:\n(?: {8}.*\n)*? {8}default: ''\n/);
  assert.match(source, /GOLDEN_BASE: \$\{\{ inputs\.golden_base \}\}/);
  assert.match(source, /ROOT_GB: \$\{\{ inputs\.root_gb \}\}/);
});

test("the workflow is reusable and schedules nothing: its logs belong to the consumer", () => {
  // In this public repository every run's log is public, and a refresh logs
  // the account, the fleet's subnets and regions and the scaler's URL.
  const source = readFileSync(workflow, "utf8");
  const on = /^on:\n((?: .*\n|\n)*)/m.exec(source)[1];
  assert.match(on, /^ {2}workflow_call:/m);
  assert.doesNotMatch(on, /^ {2}(schedule|workflow_dispatch|push|pull_request\w*):/m);
  assert.doesNotMatch(source, /vars\./, "every value comes from the caller's inputs");
});

test("the recording clock preserves the SSM sleep-before-poll order", () => {
  const { log, sleeps } = runWith({ REFRESH_TEST_SMOKE_COMMAND: "Failed" });
  const poll = log.findIndex((l) => l.includes("get-command-invocation") && l.includes("--query Status"));
  assert.equal(log[poll - 1], "sleep 10");
  assert.deepEqual(sleeps, ["sleep 10", "sleep 10"]);
});

test("pending SSM command becomes successful after three polls, before imaging", () => {
  const { log, sleeps } = runWith({ REFRESH_TEST_COMMAND: "Pending InProgress Success", REFRESH_TEST_SMOKE_COMMAND: "Failed" });
  const polls = log.filter((l) => l.includes("get-command-invocation") && l.includes("--instance-id i-fake1") && l.includes("--query Status"));
  assert.equal(polls.length, 3);
  assert.deepEqual(sleeps, ["sleep 10", "sleep 10", "sleep 10", "sleep 10"]);
  assert.ok(log.findIndex((l) => l.includes("create-image")) > log.indexOf(polls[2]));
});

for (const terminal of ["Failed", "TimedOut", "Cancelled"]) {
  test(`pending SSM command stops at ${terminal} and cleans the golden host`, () => {
    const { status, log, sleeps, terminated } = runWith({ REFRESH_TEST_COMMAND: `Pending ${terminal}` });
    assert.notEqual(status, 0);
    assert.deepEqual(sleeps, ["sleep 10", "sleep 10"]);
    assert.equal(log.filter((l) => l.includes("--query Status")).length, 2);
    assert.ok(!log.some((l) => l.includes("create-image")));
    assert.match(terminated[0], /--instance-ids i-fake1$/);
  });
}

test("a perpetually pending command exhausts exactly 390 ten-second polls", () => {
  const { status, log, sleeps, terminated } = runWith({ REFRESH_TEST_COMMAND: "Pending" });
  assert.notEqual(status, 0);
  assert.equal(log.filter((l) => l.includes("--query Status")).length, 390);
  assert.deepEqual(sleeps, Array(390).fill("sleep 10"));
  assert.ok(!log.some((l) => l.includes("create-image")));
  assert.match(terminated[0], /--instance-ids i-fake1$/);
});

test("offline SSM retries before sending the command", () => {
  const { log, sleeps } = runWith({ REFRESH_TEST_ONLINE: "None Offline Online" }, "send-command");
  assert.deepEqual(sleeps, ["sleep 10", "sleep 10"]);
  const polls = log.filter((l) => l.includes("describe-instance-information"));
  assert.equal(polls.length, 3);
  const first = log.indexOf(polls[0]);
  assert.equal(log[first + 1], "sleep 10");
  assert.ok(log.findIndex((l) => l.includes("send-command")) > log.indexOf(polls[2]));
});

test("offline SSM stops after 90 waits and sends no command", () => {
  const { status, log, sleeps, stderr } = runWith({ REFRESH_TEST_ONLINE: "Offline" });
  assert.notEqual(status, 0);
  assert.equal(log.filter((l) => l.includes("describe-instance-information")).length, 90);
  assert.deepEqual(sleeps, Array(90).fill("sleep 10"));
  assert.match(stderr, /never came online in SSM/);
  assert.ok(!log.some((l) => l.includes("send-command")));
});

test("a pending image waits twenty seconds before the next poll and smoke launch", () => {
  const { log, sleeps } = runWith({ REFRESH_TEST_IMAGE: "pending available", REFRESH_TEST_SMOKE_COMMAND: "Failed" });
  assert.deepEqual(sleeps, ["sleep 10", "sleep 20", "sleep 10"]);
  const imagePoll = log.findIndex((l) => l.includes("--query Images[0].State"));
  assert.equal(log[imagePoll + 1], "sleep 20");
  assert.ok(log[imagePoll + 2].includes("--query Images[0].State"));
  assert.equal(log.filter((l) => l.includes("run-instances")).length, 2);
});

test("a failed image never launches the smoke host", () => {
  const { status, log, sleeps, stderr } = runWith({ REFRESH_TEST_IMAGE: "pending failed" });
  assert.notEqual(status, 0);
  assert.match(stderr, /image ami-new failed/);
  assert.deepEqual(sleeps, ["sleep 10", "sleep 20"]);
  assert.equal(log.filter((l) => l.includes("run-instances")).length, 1);
});

test("a pending image stops after 270 twenty-second waits", () => {
  const { status, log, sleeps, stderr } = runWith({ REFRESH_TEST_IMAGE: "pending" });
  assert.notEqual(status, 0);
  assert.match(stderr, /still pending after 90 minutes/);
  assert.equal(log.filter((l) => l.includes("--query Images[0].State")).length, 270);
  assert.deepEqual(sleeps, ["sleep 10", ...Array(270).fill("sleep 20")]);
  assert.equal(log.filter((l) => l.includes("run-instances")).length, 1);
});

// FUT-4539: a refresh carries the scaler's live settings over, so changing
// SETTLE_SECONDS by hand on the Lambda would be invisible and changing it in
// deploy.sh's default would be ignored. SETTLE_OVERRIDE is the reviewed way.
test("without SETTLE_OVERRIDE the deploy keeps the scaler's live settle", () => {
  const live = { ...lambdaEnv, SETTLE_SECONDS: "30" };
  // The fake AWS cannot finish deploy.sh itself; what matters is what it was handed.
  const { stderr } = runWithLambda(live, { SETTLE_OVERRIDE: undefined });
  assert.doesNotMatch(stderr, /SETTLE_OVERRIDE/);
  assert.match(stderr, /deploying ami-new with the live settings: .*settle 30$/m);
});

test("SETTLE_OVERRIDE replaces the live settle for the deploy", () => {
  const live = { ...lambdaEnv, SETTLE_SECONDS: "30" };
  const { stderr } = runWithLambda(live, { SETTLE_OVERRIDE: "60" });
  assert.match(stderr, /settle: 30 -> 60 \(SETTLE_OVERRIDE\)/);
  assert.match(stderr, /deploying ami-new with the live settings: .*settle 60$/m);
});

for (const bad of ["60s", "-1", "1.5", " 60", "91", "120", "1e20"]) {
  test(`SETTLE_OVERRIDE=${JSON.stringify(bad)} is refused before any host starts`, () => {
    const { status, stderr, log } = runWith({ SETTLE_OVERRIDE: bad });
    assert.equal(status, 64);
    assert.match(stderr, /SETTLE_OVERRIDE must be a whole number of seconds from 0 to 90/);
    assert.ok(!log.some((l) => l.includes("run-instances")), "no host launched");
  });
}

test("the workflow passes settle_seconds through, empty by default", () => {
  const source = readFileSync(workflow, "utf8");
  assert.match(source, /settle_seconds:\n(?: {8}.*\n)*? {8}default: ''\n/);
  assert.match(source, /SETTLE_OVERRIDE: \$\{\{ inputs\.settle_seconds \}\}/);
});

test("SETTLE_OVERRIDE 0 and 90 are accepted, and a leading zero is read as decimal", () => {
  const live = { ...lambdaEnv, SETTLE_SECONDS: "30" };
  for (const [given, want] of [["0", "0"], ["90", "90"], ["060", "60"]]) {
    const { stderr } = runWithLambda(live, { SETTLE_OVERRIDE: given });
    assert.match(stderr, new RegExp(`settle: 30 -> ${want} \\(SETTLE_OVERRIDE\\)`));
    assert.match(stderr, new RegExp(`deploying ami-new with the live settings: .*settle ${want}$`, "m"));
  }
});

test("SETTLE_OVERRIDE equal to the live settle says unchanged", () => {
  const live = { ...lambdaEnv, SETTLE_SECONDS: "60" };
  const { stderr } = runWithLambda(live, { SETTLE_OVERRIDE: "60" });
  assert.match(stderr, /settle: 60 \(SETTLE_OVERRIDE, unchanged\)/);
});

test("a live settle outside 0 to 90 stops a refresh with no override before any host starts", () => {
  const live = { ...lambdaEnv, SETTLE_SECONDS: "120" };
  const { status, stderr, log } = runWithLambda(live, { SETTLE_OVERRIDE: undefined });
  assert.equal(status, 64);
  assert.match(stderr, /the live SETTLE_SECONDS '120' is outside 0 to 90/);
  assert.ok(!log.some((l) => l.includes("run-instances")), "no host launched");
});

test("an override replaces an out-of-range live settle", () => {
  const live = { ...lambdaEnv, SETTLE_SECONDS: "120" };
  const { stderr } = runWithLambda(live, { SETTLE_OVERRIDE: "60" });
  assert.match(stderr, /settle: 120 -> 60 \(SETTLE_OVERRIDE\)/);
  assert.doesNotMatch(stderr, /is outside 0 to 90/);
});

// FUT-4427: a trial of capacity-optimized-prioritized lives in the scaler's
// environment, and a refresh carries it over: its log says so, so a trial left
// on past its verdict is visible in the weekly run.
test("a live TYPE_PRIORITY is carried over and named in the deploy line; without one nothing is added", () => {
  const trial = { ...lambdaEnv, SPOT_STRATEGY: "capacity-optimized-prioritized", TYPE_PRIORITY: "r7a.2xlarge,m7a.2xlarge", SETTLE_SECONDS: "30" };
  assert.match(runWithLambda(trial, {}).stderr,
    /deploying ami-new with the live settings: .*spot capacity-optimized-prioritized \(first: r7a\.2xlarge,m7a\.2xlarge\), settle 30$/m);
  const plain = { ...lambdaEnv, SPOT_STRATEGY: "capacity-optimized", SETTLE_SECONDS: "30" };
  assert.match(runWithLambda(plain, {}).stderr, /deploying ami-new with the live settings: .*spot capacity-optimized, settle 30$/m);
});

// FUT-9375: the smoke script the refresh sends to the fresh host runs for real
// here. The fake docker runs the container's command on this machine, with the
// tool cache moved to a temp folder.
function smokeWith(...nodes) {
  const dir = mkdtempSync(path.join(tmpdir(), "refresh-smoke-"));
  for (const v of nodes) mkdirSync(path.join(dir, "cache/node", v), { recursive: true });
  const bin = (name, body) => writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  bin("systemctl", "exit 0");
  bin("Runner.Listener", "echo 2.0.0");
  bin("docker", 'if [[ "$1" == run ]]; then exec bash -c "${@: -1}"; fi');
  const smoke = run().sent.find((s) => s.includes("SMOKE-OK"))
    .replaceAll("/opt/hostedtoolcache", path.join(dir, "cache"))
    .replaceAll("/home/runner/actions-runner/bin", dir);
  return spawnSync("bash", ["-c", smoke], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8" });
}

test("the smoke check passes with a Node 24 and a Node 26 in the tool cache", () => {
  const { status, stdout, stderr } = smokeWith("20.1.0", "22.1.0", "24.1.0", "26.1.0");
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^node 20\.1\.0 22\.1\.0 24\.1\.0 26\.1\.0$/m);
  assert.match(stdout, /^SMOKE-OK$/m);
});

for (const [missing, nodes] of [["24", ["22.1.0", "26.1.0"]], ["26", ["22.1.0", "24.1.0"]]]) {
  test(`the smoke check fails with no Node ${missing} in the tool cache`, () => {
    const { status, stdout } = smokeWith(...nodes);
    assert.notEqual(status, 0);
    assert.match(stdout, /^runner 2\.0\.0$/m, "it got as far as the Node check");
    assert.doesNotMatch(stdout, /SMOKE-OK/);
  });
}

test("the Dockerfile puts the Node lines the smoke check asks for in the tool cache", () => {
  const dockerfile = readFileSync(path.join(here, "..", "..", "Dockerfile"), "utf8");
  const majors = /^ARG TOOLCACHE_NODE_MAJORS="([^"]*)"$/m.exec(dockerfile)[1].split(" ");
  for (const major of ["24", "26"]) assert.ok(majors.includes(major), `${major} is in "${majors.join(" ")}"`);
});
