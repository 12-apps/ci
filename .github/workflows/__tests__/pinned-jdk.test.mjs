import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { runBlock } from "./run-block.mjs";

// The JDK that expo-apk.yml and the runner image install: one exact build,
// its sha256 checked before it is unpacked (future-pay FUT-9003).
//
// A check that never fails looks exactly like one that passes, so both
// downloads are RUN here, against a stub curl that serves a small archive:
// once with that archive's own digest in the pin's place (it must install),
// once with the real pin (the archive does not match it, so nothing may be
// unpacked).

const here = path.dirname(fileURLToPath(import.meta.url));
const workflows = path.join(here, "..");
const root = path.join(workflows, "..", "..");
const step = runBlock(readFileSync(path.join(workflows, "expo-apk.yml"), "utf8"), "Install the pinned JDK");
const dockerfile = readFileSync(path.join(root, "scripts/runner-host/Dockerfile"), "utf8");

const PINS = {
  17: "d8a350b5988f58e6186ddc1db584af170e9d56862816d4a578e9570d85307e2c",
  21: "2aaa2a9a43143b20ff0b28c8d0da27407b97dc40b160d9a2f60a26965815e948",
};

/** A scratch folder with a JDK-shaped archive and a curl that serves it and records its arguments. */
function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pinned-jdk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  mkdirSync(path.join(dir, "src/jdk/bin"), { recursive: true });
  mkdirSync(bin);
  mkdirSync(path.join(dir, "temp"));
  const java = path.join(dir, "src/jdk/bin/java");
  writeFileSync(java, "#!/bin/sh\necho stub-java\n");
  chmodSync(java, 0o755);
  const archive = path.join(dir, "served.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", path.join(dir, "src"), "jdk"]);
  const curl = path.join(bin, "curl");
  writeFileSync(curl, `#!/bin/bash
echo "$*" >> "${dir}/curl.log"
while [ $# -gt 0 ]; do [ "$1" = -o ] && { cp "${archive}" "$2"; exit; }; shift; done
cat "${archive}"
`);
  chmodSync(curl, 0o755);
  return {
    dir,
    temp: path.join(dir, "temp"),
    sha: createHash("sha256").update(readFileSync(archive)).digest("hex"),
    env: { PATH: `${bin}:${process.env.PATH}` },
    urls: () => (existsSync(`${dir}/curl.log`) ? readFileSync(`${dir}/curl.log`, "utf8") : ""),
  };
}

function runStep(s, body, version) {
  const out = { env: path.join(s.dir, "github-env"), path: path.join(s.dir, "github-path") };
  writeFileSync(out.env, "");
  writeFileSync(out.path, "");
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", body], {
    encoding: "utf8",
    env: { ...s.env, JAVA_VERSION: version, RUNNER_TEMP: s.temp, GITHUB_ENV: out.env, GITHUB_PATH: out.path },
  });
  return { ...r, exported: readFileSync(out.env, "utf8"), onPath: readFileSync(out.path, "utf8") };
}

for (const [major, pin] of Object.entries(PINS)) {
  test(`expo-apk: JDK ${major} with the right checksum is installed and exported`, (t) => {
    const s = scratch(t);
    assert.ok(step.includes(pin), `the step pins no ${major}`);
    const r = runStep(s, step.replace(pin, s.sha), major);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const home = /^JAVA_HOME=(.+)$/m.exec(r.exported)?.[1];
    assert.ok(home && existsSync(path.join(home, "bin/java")), "JAVA_HOME names no JDK");
    assert.match(r.exported, new RegExp(`^JAVA_HOME_${major}_X64=${home}$`, "m"));
    assert.equal(r.onPath, `${home}/bin\n`);
    assert.match(s.urls(), new RegExp(`https://corretto\\.aws/downloads/resources/${major}\\.[0-9.]+/`));
  });

  test(`expo-apk: JDK ${major} with a wrong checksum stops, nothing unpacked or exported`, (t) => {
    const s = scratch(t);
    const r = runStep(s, step, major);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /::error::Amazon Corretto \S+ does not match its pinned sha256/);
    assert.deepEqual(readdirSync(s.temp), []);
    assert.equal(r.exported + r.onPath, "");
  });
}

for (const version of ["11", "17.0.9", "latest", ""]) {
  test(`expo-apk: java-version "${version}" has no pin, so it stops before any download`, (t) => {
    const s = scratch(t);
    const r = runStep(s, step, version);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /::error::expo-apk\.yml has no pinned JDK for java-version/);
    assert.equal(s.urls(), "");
  });
}

/** The image's own download, check and unpack lines, with /tmp moved into the scratch folder. */
function imageInstall(s, sha) {
  const url = /^ARG SDKMANAGER_JDK=(\S+)$/m.exec(dockerfile)[1];
  const lines = dockerfile.split("\n");
  const from = lines.findIndex((l) => l.includes('"$SDKMANAGER_JDK"'));
  const to = lines.findIndex((l) => l.includes("export JAVA_HOME=/tmp/jdk"));
  assert.ok(from >= 0 && to > from, "the Dockerfile's JDK lines moved");
  const body = `mkdir -p /tmp/jdk \\\n${lines.slice(from, to).join("\n").replace(/\\$/, "")}`.replaceAll("/tmp/", `${s.temp}/`);
  return spawnSync("sh", ["-c", body], {
    encoding: "utf8",
    env: { ...s.env, SDKMANAGER_JDK: url, SDKMANAGER_JDK_SHA256: sha },
  });
}

test("runner image: the right checksum unpacks the JDK", (t) => {
  const s = scratch(t);
  const r = imageInstall(s, s.sha);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(path.join(s.temp, "jdk/bin/java")));
});

test("runner image: a wrong checksum stops the build, nothing unpacked", (t) => {
  const s = scratch(t);
  const r = imageInstall(s, /^ARG SDKMANAGER_JDK_SHA256=(\S+)$/m.exec(dockerfile)[1]);
  assert.notEqual(r.status, 0);
  assert.deepEqual(readdirSync(path.join(s.temp, "jdk")), []);
});

test("the runner image installs the same JDK 17 as expo-apk", () => {
  const version = /version=(17\S+)/.exec(step)[1];
  assert.match(dockerfile, new RegExp(`^ARG SDKMANAGER_JDK=\\S+/amazon-corretto-${version}-linux-x64\\.tar\\.gz$`, "m"));
  assert.match(dockerfile, new RegExp(`^ARG SDKMANAGER_JDK_SHA256=${PINS[17]}$`, "m"));
});

test("no workflow or runner-host file downloads a JDK from Adoptium", () => {
  const files = [
    ...readdirSync(workflows).filter((f) => f.endsWith(".yml")).map((f) => path.join(workflows, f)),
    path.join(root, "scripts/runner-host/Dockerfile"),
  ];
  for (const file of files) {
    const live = readFileSync(file, "utf8").split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");
    assert.doesNotMatch(live, /adoptium|temurin/i, path.basename(file));
  }
});
