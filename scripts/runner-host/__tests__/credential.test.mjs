import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, linkSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
const MEMORY = "/run/ci-runner-credential";

function fetchCredential(env, value, { awsStatus = 0, before = {}, snap = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "credential-"));
  for (const [name, text] of Object.entries(before)) writeFileSync(path.join(dir, name), text);
  writeFileSync(path.join(dir, "value"), value);
  writeFileSync(path.join(dir, "aws"), `#!/usr/bin/env bash
echo "$*" >> "${dir}/calls"
${snap ? "[[ -p /dev/stdout ]] || exit 0" : ""}
cat "${dir}/value"
exit ${awsStatus}
`, { mode: 0o755 });
  const res = spawnSync("bash", [path.join(kit, "fetch-credential.sh")], {
    encoding: "utf8",
    env: { PATH: `${dir}:${process.env.PATH}`, CI_RUNNER_CREDENTIAL_DIR: dir, CI_RUNNER_REGION: "us-east-1", ...env },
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

test("on a fresh boot, with nothing in /run yet, both kinds make their own private directory", () => {
  for (const [env, value, name] of [[{ CI_RUNNER_APP_KEY_PARAMETER: APP_KEY }, pem, "app.pem"], [{ CI_RUNNER_TOKEN_PARAMETER: PAT }, "a-value\n", "token.env"]]) {
    const memory = path.join(mkdtempSync(path.join(tmpdir(), "run-")), "ci-runner-credential");
    const res = fetchCredential({ ...env, CI_RUNNER_CREDENTIAL_DIR: memory }, value);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(statSync(memory).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(memory, name)).mode & 0o777, 0o600);
  }
});

test("with the App's key, the personal token is not read, and one left behind is removed", () => {
  const r = fetchCredential({ CI_RUNNER_APP_KEY_PARAMETER: APP_KEY, CI_RUNNER_TOKEN_PARAMETER: PAT }, pem,
    { before: { "token.env": "CI_RUNNER_TOKEN=old\n" } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.calls.some((c) => c.includes(PAT)));
  assert.equal(r.file("token.env"), null);
});

// A clean Ubuntu's aws is a snap: handed a file under /run as its stdout, it
// writes nothing and exits 0 (measured on a host, 2026-12-23), and the first
// App image was refused for an empty key.
test("both kinds are read through a pipe: the snap's aws writes nothing to a file in /run", () => {
  for (const [env, value, name] of [[{ CI_RUNNER_APP_KEY_PARAMETER: APP_KEY }, pem, "app.pem"], [{ CI_RUNNER_TOKEN_PARAMETER: PAT }, "a-value\n", "token.env"]]) {
    const r = fetchCredential(env, value, { snap: true });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.file(name).includes(value.trim()), name);
  }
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
  const section = src.slice(src.indexOf("# ── configuration"), src.indexOf("cpus=$(nproc)"))
    .replaceAll("install -d -m 0700 /etc/ci-runner", ":").replaceAll("/etc/ci-runner/", `${dir}/`);
  assert.ok(section.length > 500, "the configuration section was found");
  const script = `set -euo pipefail
die() { echo "install: $*" >&2; exit 1; }
envfile="${dir}/env"
${section}
for v in APP_ID APP_KEY_FILE APP_KEY_PARAMETER APP_INSTALLATION_ID TOKEN TOKEN_PARAMETER REGION; do n="CI_RUNNER_$v"; echo "$v=\${!n:-}"; done
bash -c 'echo "CHILD=\${CI_RUNNER_APP_KEY_PARAMETER:-}|\${CI_RUNNER_APP_KEY_FILE:-}|\${CI_RUNNER_REGION:-}"'`;
  const res = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { PATH: `${dir}:${process.env.PATH}`, CI_RUNNER_SCOPE: "repos/o/r", CI_RUNNER_LABELS: "l", ...env },
  });
  return { ...res, dir, out: Object.fromEntries(res.stdout.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])) };
}

test("install.sh takes the App by its key's parameter, with no key on the disk yet and no token", () => {
  const r = configure({ CI_RUNNER_APP_ID: "123", CI_RUNNER_APP_KEY_PARAMETER: APP_KEY }, `CI_RUNNER_TOKEN_PARAMETER=${PAT}\n`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.out, {
    APP_ID: "123", APP_KEY_FILE: `${MEMORY}/app.pem`, APP_KEY_PARAMETER: APP_KEY, APP_INSTALLATION_ID: "",
    TOKEN: "", TOKEN_PARAMETER: "", REGION: "us-east-1",
    CHILD: `${APP_KEY}|${MEMORY}/app.pem|us-east-1`,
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

// A re-run: what the caller passes replaces the previous credential whole.
const appHost = `CI_RUNNER_TOKEN=\nCI_RUNNER_APP_ID=123\nCI_RUNNER_APP_KEY_FILE=${MEMORY}/app.pem\nCI_RUNNER_APP_KEY_PARAMETER=${APP_KEY}\nCI_RUNNER_APP_INSTALLATION_ID=9\nCI_RUNNER_REGION=us-east-1\n`;
const newKey = () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "new-key-")), "new.pem");
  writeFileSync(file, pem);
  return file;
};

test("a re-run that passes no credential keeps the one the host has", () => {
  const r = configure({}, appHost);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.out.APP_ID, "123");
  assert.equal(r.out.APP_KEY_PARAMETER, APP_KEY);
  assert.equal(r.out.APP_KEY_FILE, `${MEMORY}/app.pem`);
  assert.equal(r.out.APP_INSTALLATION_ID, "9");
});

test("a key file passed to a host installed by parameter is the key it uses: the parameter goes", () => {
  const r = configure({ CI_RUNNER_APP_KEY_FILE: newKey() }, appHost);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.out.APP_ID, "123", "the App stays");
  assert.equal(r.out.APP_INSTALLATION_ID, "9");
  assert.equal(r.out.APP_KEY_PARAMETER, "");
  assert.equal(r.out.APP_KEY_FILE, path.join(r.dir, "app.pem"));
  assert.equal(readFileSync(path.join(r.dir, "app.pem"), "utf8"), pem);
});

test("a token, or its parameter, passed to an App host replaces the App", () => {
  for (const [env, want] of [[{ CI_RUNNER_TOKEN: "t" }, { TOKEN: "t", TOKEN_PARAMETER: "" }], [{ CI_RUNNER_TOKEN_PARAMETER: PAT }, { TOKEN: "", TOKEN_PARAMETER: PAT }]]) {
    const r = configure(env, appHost);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.out, { APP_ID: "", APP_KEY_FILE: "", APP_KEY_PARAMETER: "", APP_INSTALLATION_ID: "", REGION: "us-east-1", CHILD: "||us-east-1", ...want });
  }
});

test("a new token passed to a host installed by the token's parameter is the one it uses", () => {
  const r = configure({ CI_RUNNER_TOKEN: "new" }, `CI_RUNNER_TOKEN_PARAMETER=${PAT}\n`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.out.TOKEN, "new");
  assert.equal(r.out.TOKEN_PARAMETER, "");
});

test("a key file and a key parameter together are refused, in one line", () => {
  const r = configure({ CI_RUNNER_APP_ID: "123", CI_RUNNER_APP_KEY_FILE: newKey(), CI_RUNNER_APP_KEY_PARAMETER: APP_KEY });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /^install: pass CI_RUNNER_APP_KEY_FILE or CI_RUNNER_APP_KEY_PARAMETER, not both\n$/);
});

// A part of a script, run alone on a throwaway /etc/ci-runner that holds a copy
// of each credential. A hard link beside each copy shows what became of its
// bytes on the disk once the name is gone.
function onDisk(file, from, to, vars = {}, before = "") {
  const dir = mkdtempSync(path.join(tmpdir(), "on-disk-"));
  for (const name of ["token.env", "app.pem"]) {
    writeFileSync(path.join(dir, name), "old-secret\n");
    linkSync(path.join(dir, name), path.join(dir, `${name}.bytes`));
  }
  writeFileSync(path.join(dir, "fetch-credential.sh"), `#!/usr/bin/env bash\ntouch "${dir}/fetched"\n`, { mode: 0o755 });
  const src = read(file);
  const start = src.indexOf(from);
  const end = src.indexOf(to, start);
  assert.ok(start !== -1 && end > start, `the part of ${file} was found`);
  const part = src.slice(start, end).replaceAll("/etc/ci-runner/", `${dir}/`);
  const res = spawnSync("bash", ["-c", `set -euo pipefail\ndie() { exit 1; }\nprefix="${dir}"\ntoken_file="${dir}/memory/token.env"\n${before}\n${part}`], { encoding: "utf8", env: { PATH: process.env.PATH, ...vars } });
  assert.equal(res.status, 0, res.stderr);
  const state = (name) => {
    if (existsSync(path.join(dir, name))) return "there";
    return readFileSync(path.join(dir, `${name}.bytes`), "utf8").includes("old-secret") ? "deleted" : "overwritten";
  };
  return { fetched: existsSync(path.join(dir, "fetched")), token: state("token.env"), key: state("app.pem") };
}

test("the install fetches for either parameter, and leaves the copies on the disk to the units still loaded", () => {
  const step = (vars) => onDisk("install.sh", "# Fail here, not in a restart loop", "set -a\n", vars);
  assert.deepEqual(step({ CI_RUNNER_APP_KEY_PARAMETER: APP_KEY }), { fetched: true, token: "there", key: "there" });
  assert.deepEqual(step({ CI_RUNNER_TOKEN_PARAMETER: PAT }), { fetched: true, token: "there", key: "there" });
  assert.deepEqual(step({}), { fetched: false, token: "deleted", key: "there" }, "a passed credential must not be overridden by the old token");
});

test("once the new units are loaded the install overwrites the old token, and leaves the key a draining slot signs with", () => {
  const src = read("install.sh");
  const from = "systemctl daemon-reload\n";
  assert.equal(src.split(from).length - 1, 1);
  assert.equal(src.slice(0, src.indexOf(from)).includes("shred"), false, "nothing is overwritten before");
  const done = onDisk("install.sh", from, "# ── image", {}, "systemctl() { :; }");
  assert.deepEqual(done, { fetched: false, token: "overwritten", key: "there" });
});

test("the image build, which can fail, starts only when the loaded units read the new credential", () => {
  const src = read("install.sh");
  const at = (text) => {
    assert.equal(src.split(text).length - 1, 1, text);
    return src.indexOf(text);
  };
  const reload = at("\nsystemctl daemon-reload\n");
  const build = at('\n  "$prefix/build-image.sh"\n');
  const slots = at('systemctl enable "ci-runner@${i}.service"');
  assert.ok(reload < build && build < slots, "units, then image, then slots");
});

test("the image build overwrites both copies: deleted bytes would be in the image", () => {
  const done = onDisk("wake/prepare-golden.sh", "for old in ", "sed -i ");
  assert.deepEqual(done, { fetched: false, token: "overwritten", key: "overwritten" });
});

test("what is fetched is written in memory only, and the slots read it there", () => {
  assert.match(read("fetch-credential.sh"), /^dir="\$\{CI_RUNNER_CREDENTIAL_DIR:-\/run\/ci-runner-credential\}"/m);
  const src = read("install.sh");
  assert.match(src, /^credential_dir=\/run\/ci-runner-credential$/m);
  assert.match(src, /^token_file="\$credential_dir\/token\.env"$/m);
  assert.equal(src.split("EnvironmentFile=-${token_file}").length - 1, 2, "the slots and the idle check");
  assert.match(read("uninstall.sh"), /\. \/run\/ci-runner-credential\/token\.env$/m);
});

// prepare-golden.sh picks the credential; install.sh then runs on what it gets
// and on the env file of the image the golden host was booted from.
function golden(vars, previous) {
  const src = read("wake/prepare-golden.sh");
  const start = src.indexOf('if [[ -n "${CI_RUNNER_APP_ID:-}" ]]; then');
  const end = src.indexOf('  "$here/../install.sh" "$slots"');
  assert.ok(start !== -1 && end > start, "the credential block was found");
  const names = 'bash -c \'for n in "${!CI_RUNNER_@}"; do echo "$n=${!n}"; done\'';
  const res = spawnSync("bash", ["-c", `set -euo pipefail\n${src.slice(start, end)}  ${names}`], { encoding: "utf8", env: { PATH: process.env.PATH, ...vars } });
  assert.equal(res.status, 0, res.stderr);
  const given = Object.fromEntries(res.stdout.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const r = configure(given, previous);
  assert.equal(r.status, 0, r.stderr);
  return r.out;
}

test("an App image built from a token image has the App and drops the token's parameter", () => {
  const out = golden({ CI_RUNNER_APP_ID: "123", CI_RUNNER_TOKEN_PARAMETER: PAT }, `CI_RUNNER_TOKEN_PARAMETER=${PAT}\n`);
  assert.equal(out.APP_ID, "123");
  assert.equal(out.APP_KEY_PARAMETER, APP_KEY, "the default parameter");
  assert.equal(out.TOKEN_PARAMETER, "");
});

test("an image for another App does not keep the previous App's installation", () => {
  const out = golden({ CI_RUNNER_APP_ID: "456" }, appHost);
  assert.equal(out.APP_ID, "456");
  assert.equal(out.APP_INSTALLATION_ID, "");
});

test("a token image built from an App image goes back to the token: that is the rollback", () => {
  const out = golden({}, appHost);
  assert.equal(out.TOKEN_PARAMETER, PAT);
  assert.equal(out.APP_ID, "");
  assert.equal(out.APP_KEY_PARAMETER, "");
  assert.equal(out.APP_KEY_FILE, "");
});
