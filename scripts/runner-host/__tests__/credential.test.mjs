import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// FUT-8091. The fleet's hosts registered their runners with one person's
// token, whose hourly allowance ran out five times on 2026-12-22: no host could
// register and CI stopped, with every scaler already on a GitHub App. The hosts
// now read that App's private key at boot. What is pinned here: the key gets to
// the file the supervisor signs with, 0600; the personal token is then not even
// read; a bad value never replaces a good one or reaches a log; and an image
// built from the previous one keeps nothing of the credential it had.

const kit = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(path.join(kit, p), "utf8");
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
const APP_KEY = "/ci-runner/github-app-private-key";
const PAT = "/ci-runner/github-app-key";

function fetchCredential(env, value, { awsStatus = 0, before = {} } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "credential-"));
  for (const [name, text] of Object.entries(before)) writeFileSync(path.join(dir, name), text);
  writeFileSync(path.join(dir, "value"), value);
  writeFileSync(path.join(dir, "aws"), `#!/usr/bin/env bash
echo "$*" >> "${dir}/calls"
cat "${dir}/value"
exit ${awsStatus}
`, { mode: 0o755 });
  const res = spawnSync("bash", [path.join(kit, "fetch-credential.sh")], {
    encoding: "utf8",
    env: { PATH: `${dir}:${process.env.PATH}`, CI_RUNNER_CONFIG_DIR: dir, CI_RUNNER_REGION: "us-east-1", ...env },
  });
  const file = (name) => (existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), "utf8") : null);
  return { ...res, dir, file, calls: (file("calls") ?? "").trim().split("\n").filter(Boolean) };
}

test("the App's key is written 0600 to the file the supervisor signs with", () => {
  const r = fetchCredential({ CI_RUNNER_APP_KEY_PARAMETER: APP_KEY }, pem);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.file("app.pem"), pem);
  assert.equal(statSync(path.join(r.dir, "app.pem")).mode & 0o777, 0o600);
  assert.equal(r.file("app.pem.tmp"), null);
  assert.equal(r.calls.length, 1);
  assert.match(r.calls[0], /--region us-east-1 .*--name \/ci-runner\/github-app-private-key /);
});

test("with the App's key, the personal token is not read, and one left behind is removed", () => {
  const r = fetchCredential({ CI_RUNNER_APP_KEY_PARAMETER: APP_KEY, CI_RUNNER_TOKEN_PARAMETER: PAT }, pem,
    { before: { "token.env": "CI_RUNNER_TOKEN=old\n" } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.calls.some((c) => c.includes(PAT)));
  assert.equal(r.file("token.env"), null);
});

test("a value that is not a private key fails, keeps the key in place and is not printed", () => {
  const r = fetchCredential({ CI_RUNNER_APP_KEY_PARAMETER: APP_KEY }, "not-a-key-value\n", { before: { "app.pem": pem } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /github-app-private-key does not hold a private key/);
  assert.doesNotMatch(r.stdout + r.stderr, /not-a-key-value/);
  assert.equal(r.file("app.pem"), pem);
  assert.equal(r.file("app.pem.tmp"), null);
});

test("a refused read fails the unit, so systemd tries again, and writes no key", () => {
  const r = fetchCredential({ CI_RUNNER_APP_KEY_PARAMETER: APP_KEY }, "", { awsStatus: 254 });
  assert.notEqual(r.status, 0);
  assert.equal(r.file("app.pem"), null);
  assert.equal(r.file("app.pem.tmp"), null);
});

test("without the App the personal token is written as before, and with neither nothing is read", () => {
  const token = fetchCredential({ CI_RUNNER_TOKEN_PARAMETER: PAT }, "a-value\n");
  assert.equal(token.status, 0, token.stderr);
  assert.equal(token.file("token.env"), "CI_RUNNER_TOKEN=a-value\n");
  const none = fetchCredential({}, "a-value\n");
  assert.equal(none.status, 0);
  assert.deepEqual(none.calls, []);
});

// install.sh needs root and apt, so its configuration section runs alone, on a
// throwaway env file.
function configure(env, previous) {
  const dir = mkdtempSync(path.join(tmpdir(), "install-config-"));
  if (previous) writeFileSync(path.join(dir, "env"), previous);
  // The metadata service: a file on PATH, since install.sh calls it through xargs.
  writeFileSync(path.join(dir, "curl"), "#!/usr/bin/env bash\necho us-east-1\n", { mode: 0o755 });
  const src = read("install.sh");
  const section = src.slice(src.indexOf("# ── configuration"), src.indexOf("cpus=$(nproc)"));
  assert.ok(section.length > 500, "the configuration section was found");
  const script = `set -euo pipefail
die() { echo "install: $*" >&2; exit 1; }
envfile="${dir}/env"
${section}
for v in APP_ID APP_KEY_FILE APP_KEY_PARAMETER TOKEN TOKEN_PARAMETER REGION; do n="CI_RUNNER_$v"; echo "$v=\${!n:-}"; done
bash -c 'echo "CHILD=\${CI_RUNNER_APP_KEY_PARAMETER:-}|\${CI_RUNNER_APP_KEY_FILE:-}|\${CI_RUNNER_REGION:-}"'`;
  const res = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { PATH: `${dir}:${process.env.PATH}`, CI_RUNNER_SCOPE: "repos/o/r", CI_RUNNER_LABELS: "l", ...env },
  });
  return { ...res, out: Object.fromEntries(res.stdout.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])) };
}

test("install.sh takes the App by its key's parameter, with no key on the disk yet and no token", () => {
  const r = configure({ CI_RUNNER_APP_ID: "123", CI_RUNNER_APP_KEY_PARAMETER: APP_KEY }, `CI_RUNNER_TOKEN_PARAMETER=${PAT}\n`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.out, {
    APP_ID: "123", APP_KEY_FILE: "/etc/ci-runner/app.pem", APP_KEY_PARAMETER: APP_KEY,
    TOKEN: "", TOKEN_PARAMETER: "", REGION: "us-east-1",
    CHILD: `${APP_KEY}|/etc/ci-runner/app.pem|us-east-1`,
  });
});

test("install.sh refuses a key parameter without the App's id, and an App with no key at all", () => {
  const noId = configure({ CI_RUNNER_APP_KEY_PARAMETER: APP_KEY });
  assert.notEqual(noId.status, 0);
  assert.match(noId.stderr, /no CI_RUNNER_APP_ID/);
  const noKey = configure({ CI_RUNNER_APP_ID: "123" });
  assert.notEqual(noKey.status, 0);
  assert.match(noKey.stderr, /no private key/);
});

test("install.sh keeps the parameter in the env file and fetches the key before it checks the credential", () => {
  const src = read("install.sh");
  assert.match(src, /^CI_RUNNER_APP_KEY_PARAMETER=\$\{CI_RUNNER_APP_KEY_PARAMETER:-\}$/m);
  const fetch = src.indexOf('"$prefix/fetch-credential.sh" || die');
  assert.ok(fetch !== -1 && fetch < src.indexOf("CI_RUNNER_CHECK_ONLY=1"));
});

// prepare-golden.sh likewise: the block that picks the credential, up to the
// install, with the install replaced by a dump of what it would receive.
function golden(env, previous) {
  const dir = mkdtempSync(path.join(tmpdir(), "golden-"));
  writeFileSync(path.join(dir, "env"), previous);
  const src = read("wake/prepare-golden.sh");
  const start = src.indexOf("if [[ -f /etc/ci-runner/env ]]; then");
  const end = src.indexOf('  "$here/../install.sh" "$slots"');
  assert.ok(start !== -1 && end > start, "the credential block was found");
  const block = src.slice(start, end).replaceAll("/etc/ci-runner/env", `${dir}/env`);
  const res = spawnSync("bash", ["-c", `set -euo pipefail\n${block}  env`], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
  assert.equal(res.status, 0, res.stderr);
  const given = Object.fromEntries(res.stdout.split("\n").filter((l) => /^CI_RUNNER_/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  return { given, left: readFileSync(path.join(dir, "env"), "utf8") };
}
const APP_ENV = `CI_RUNNER_TOKEN=\nCI_RUNNER_APP_ID=123\nCI_RUNNER_APP_KEY_FILE=/etc/ci-runner/app.pem\nCI_RUNNER_APP_KEY_PARAMETER=${APP_KEY}\nCI_RUNNER_APP_INSTALLATION_ID=\nCI_RUNNER_SCOPE=repos/o/r\n`;

test("an App image built from a token image passes the App and drops the token's parameter", () => {
  const { given, left } = golden({ CI_RUNNER_APP_ID: "123", CI_RUNNER_TOKEN_PARAMETER: PAT }, `CI_RUNNER_TOKEN_PARAMETER=${PAT}\nCI_RUNNER_SCOPE=repos/o/r\n`);
  assert.equal(given.CI_RUNNER_APP_ID, "123");
  assert.equal(given.CI_RUNNER_APP_KEY_PARAMETER, APP_KEY, "the default parameter");
  assert.equal(given.CI_RUNNER_TOKEN_PARAMETER, undefined);
  assert.equal(left, "CI_RUNNER_SCOPE=repos/o/r\n", "everything but the credential stays");
});

test("a token image built from an App image goes back to the token: that is the rollback", () => {
  const { given, left } = golden({}, APP_ENV);
  assert.equal(given.CI_RUNNER_TOKEN_PARAMETER, PAT);
  assert.equal(given.CI_RUNNER_APP_ID, undefined);
  assert.equal(given.CI_RUNNER_APP_KEY_PARAMETER, undefined);
  assert.equal(left, "CI_RUNNER_SCOPE=repos/o/r\n");
});

test("the image carries neither the token nor the key", () => {
  assert.match(read("wake/prepare-golden.sh"), /^rm -f \/etc\/ci-runner\/token\.env \/etc\/ci-runner\/app\.pem$/m);
});
