// The Cloudflare Workers static-assets target's wiring (FUT-4704): the inputs
// and their backward-compatible defaults, the per-environment binding and
// queues, the exact wrangler pin, the carry-over archive's order (restored
// before the stage, saved only after the deploy), and the two shell bodies a
// typo would silently break, run for real against sample input.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { runBlock } from "./run-block.mjs";

const read = (name) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8");
const job = (text, name) => text.match(new RegExp(`\\n  ${name}:\\n[\\s\\S]*?(?=\\n  [a-z][\\w-]*:\\n|$)`))?.[0] ?? "";
const adapter = read("deploy-cloudflare.yml");
const cd = read("cd.yml");

/** The declaration of one workflow_call input, through its default. */
const input = (text, name) => text.match(new RegExp(`\\n      ${name}:\\n[\\s\\S]*?\\n        default: [^\\n]*`))?.[0] ?? "";

test("every new input is optional with an empty default, so today's callers see no change", () => {
  for (const [text, name] of [[adapter, "environment"], [adapter, "worker_name_suffix"],
    [cd, "static_build_env"], [cd, "cloudflare_worker_suffix"]]) {
    const decl = input(text, name);
    assert.ok(decl, `${name} is declared`);
    assert.match(decl, /\n        required: false\n/, `${name} is optional`);
    assert.match(decl, /\n        default: ''$/, `${name} defaults to empty`);
  }
});

test("every adapter job that reads Cloudflare secrets binds to the environment it is given", () => {
  for (const name of ["validate-secrets", "deploy-workers", "deploy-pages", "deploy-assets"]) {
    assert.match(job(adapter, name), /\n    environment: \$\{\{ inputs\.environment \}\}\n/, name);
  }
});

test("cd.yml hands the adapter its environment and suffix, queues per environment, and stays flag-gated", () => {
  const cf = job(cd, "cloudflare");
  assert.match(cf, /\n      environment: \$\{\{ inputs\.environment \}\}\n/);
  assert.match(cf, /\n      worker_name_suffix: \$\{\{ inputs\.cloudflare_worker_suffix \}\}\n/);
  assert.match(cf, /group: deploy-cloudflare\$\{\{ inputs\.environment && format\('-\{0\}', inputs\.environment\) \|\| '' \}\}/);
  assert.match(cf, /cancel-in-progress: false/);
  assert.match(cf, /vars\.ENABLE_DEPLOY_CLOUDFLARE == 'true'/);
});

test("each Workers static-assets Worker queues on its own per environment, never cancelled mid-upload", () => {
  const assets = job(adapter, "deploy-assets");
  assert.match(assets, /group: cf-assets\/\$\{\{ inputs\.environment \}\}\/\$\{\{ matrix\.worker\.name \}\}\$\{\{ inputs\.worker_name_suffix \}\}\n/);
  assert.match(assets, /cancel-in-progress: false/);
});

test("wrangler is pinned to an exact version on the static-assets deploy", () => {
  const assets = job(adapter, "deploy-assets");
  const pin = assets.match(/wranglerVersion: '([^']*)'/);
  assert.ok(pin, "deploy-assets passes wranglerVersion");
  assert.match(pin[1], /^\d+\.\d+\.\d+$/, `'${pin[1]}' is not an exact version`);
  assert.match(assets, /command: deploy --config wrangler\.json\n/);
});

test("the archive is restored before the stage and saved only after the deploy", () => {
  const assets = job(adapter, "deploy-assets");
  const at = (s) => {
    const i = assets.indexOf(s);
    assert.ok(i >= 0, `deploy-assets has ${s}`);
    return i;
  };
  const restore = at("actions/cache/restore@");
  const stage = at("12-apps/ci/.github/actions/static-assets-stage@v2");
  const deploy = at("cloudflare/wrangler-action@");
  const keep = at("- name: Keep this release's archive");
  const save = at("actions/cache/save@");
  assert.ok(restore < stage && stage < deploy && deploy < keep && keep < save);
  // Default step condition (success()): a failed deploy never overwrites the archive.
  assert.doesNotMatch(assets.slice(deploy), /\n        if: /);
  // One key prefix for restore and save: environment + full Worker name.
  assert.match(assets, /ARCHIVE_KEY: cf-assets\/\$\{\{ inputs\.environment \}\}\/\$\{\{ matrix\.worker\.name \}\}\$\{\{ inputs\.worker_name_suffix \}\}\/\n/);
  assert.ok(at("- name: Check the archive key parts") < restore, "the key parts are checked before the restore");
  assert.match(assets, /restore-keys: \$\{\{ env\.ARCHIVE_KEY \}\}\n/);
  assert.equal(assets.match(/key: \$\{\{ env\.ARCHIVE_KEY \}\}\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/g)?.length, 2);
  assert.match(assets, /max-files: '20000'/);
  // The root shell copy is for a prefixed SPA only.
  assert.match(assets, /root-index: \$\{\{ matrix\.worker\.notFoundHandling == 'single-page-application' && matrix\.worker\.pathPrefix != '' && 'yes' \|\| 'no' \}\}\n/);
});

/** The archive key prefix as the runner renders it from the ARCHIVE_KEY template. */
function archivePrefix(environment, worker, suffix) {
  const tpl = job(adapter, "deploy-assets").match(/\n      ARCHIVE_KEY: ([^\n]*)\n/)[1];
  return tpl
    .replace("${{ inputs.environment }}", environment)
    .replace("${{ matrix.worker.name }}", worker)
    .replace("${{ inputs.worker_name_suffix }}", suffix);
}

/** Whether the "Check the archive key parts" step accepts this environment and Worker. */
function keyPartsAccepted(environment, worker, suffix) {
  const r = spawnSync("bash", ["-c", runBlock(adapter, "Check the archive key parts")], {
    env: { PATH: process.env.PATH, ENVIRONMENT: environment, WORKER_NAME: `${worker}${suffix}` }, encoding: "utf8",
  });
  return r.status === 0;
}

test("no accepted environment/Worker pair has a restore prefix that is a prefix of another's", () => {
  const envs = ["", "qa", "prod", "default", "q", "qa-a", "a/b", "a"];
  const workers = ["client", "client-qa", "client-legacy", "clien", "b", "b-c", "Client", "a/b", "-x"];
  const suffixes = ["", "-qa", "-legacy", "/x"];
  const seen = new Map(); // prefix -> the Worker it belongs to
  for (const e of envs) for (const w of workers) for (const x of suffixes) {
    if (!keyPartsAccepted(e, w, x)) continue;
    // `client` + `-qa` and `client-qa` + `` ARE the same Worker: same archive, rightly.
    seen.set(archivePrefix(e, w, x), `${e}|${w}${x}`);
  }
  assert.ok(seen.size > 20, `the sweep covers enough pairs (${seen.size})`);
  const keys = [...seen.keys()];
  const clashes = [];
  for (const a of keys) for (const b of keys) {
    if (a !== b && `${b}123-1`.startsWith(a)) clashes.push(`${seen.get(a)} restores ${seen.get(b)}`);
  }
  assert.deepEqual(clashes, []);
  // The review's own case, and the refused shapes.
  assert.ok(!archivePrefix("", "client", "-qa").startsWith(archivePrefix("", "client", "")));
  assert.equal(keyPartsAccepted("a/b", "client", ""), false);
  assert.equal(keyPartsAccepted("qa", "Client", ""), false);
  assert.equal(keyPartsAccepted("qa", "client", "/x"), false);
  assert.equal(keyPartsAccepted("qa", "client-", ""), false);
});

test("post-cd fires after a static-assets deploy too", () => {
  const post = job(adapter, "trigger-post-cd");
  assert.match(post, /needs: \[validate-secrets, deploy-workers, deploy-pages, deploy-assets\]/);
  assert.match(post, /needs\.deploy-assets\.result == 'success'/);
});

function bash(script, env) {
  return spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
}

test("the plan splits statics by deploy.worker: none -> Pages, an object -> Workers", () => {
  const out = path.join(mkdtempSync(path.join(tmpdir(), "cf-plan-")), "out");
  writeFileSync(out, "");
  const statics = [
    { app: "site", projectName: "site" },
    { app: "old", projectName: "old", worker: null },
    { app: "admin", worker: { name: "admin" } },
  ];
  const r = bash(runBlock(adapter, "Split static targets"), { STATICS: JSON.stringify(statics), GITHUB_OUTPUT: out });
  assert.equal(r.status, 0, r.stderr);
  const kv = Object.fromEntries(readFileSync(out, "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  assert.deepEqual(JSON.parse(kv.pages).map((s) => s.app), ["site", "old"]);
  assert.deepEqual(JSON.parse(kv.assets).map((s) => s.app), ["admin"]);
  assert.equal(kv.has_pages, "true");
  assert.equal(kv.has_assets, "true");

  writeFileSync(out, "");
  assert.equal(bash(runBlock(adapter, "Split static targets"), { STATICS: JSON.stringify(statics.slice(0, 1)), GITHUB_OUTPUT: out }).status, 0);
  assert.match(readFileSync(out, "utf8"), /\nhas_assets=false\n/);
  // Pages consumes only its half.
  assert.match(job(adapter, "deploy-pages"), /include: \$\{\{ fromJson\(needs\.plan\.outputs\.pages\) \}\}/);
  assert.match(job(adapter, "deploy-assets"), /include: \$\{\{ fromJson\(needs\.plan\.outputs\.assets\) \}\}/);
});

test("the Worker config is an assets-only Worker with the descriptor's handling", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cf-cfg-"));
  const r = spawnSync("bash", ["-c", `mkdir -p .cf-assets/site && ${runBlock(adapter, "Write the Worker config")}`], {
    cwd: dir,
    env: { PATH: process.env.PATH, WORKER_NAME: "admin-qa", COMPAT_DATE: "2026-12-01", NOT_FOUND: "single-page-application", HTML_HANDLING: "auto-trailing-slash" },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, ".cf-assets/site/wrangler.json"), "utf8")), {
    name: "admin-qa", compatibility_date: "2026-12-01",
    assets: { directory: "./public", not_found_handling: "single-page-application", html_handling: "auto-trailing-slash" },
  });
});

function exportEnv(value) {
  const env = path.join(mkdtempSync(path.join(tmpdir(), "cf-env-")), "env");
  writeFileSync(env, "");
  const r = bash(runBlock(cd, "Export the static build environment"), { STATIC_BUILD_ENV: value, GITHUB_ENV: env });
  return { status: r.status, out: r.stdout + r.stderr, env: readFileSync(env, "utf8") };
}

test("static_build_env lines reach $GITHUB_ENV; blanks and comments are skipped", () => {
  const r = exportEnv("SENTRY_ORG=acme\n\n  # a comment\n  SENTRY_RELEASE=abc123\r\nSITE_ORIGIN=https://x.example/a=b\nEMPTY=");
  assert.equal(r.status, 0, r.out);
  assert.equal(r.env, "SENTRY_ORG=acme\nSENTRY_RELEASE=abc123\nSITE_ORIGIN=https://x.example/a=b\nEMPTY=\n");
  assert.doesNotMatch(r.out, /x\.example/, "values are not echoed");
});

test("a malformed or reserved static_build_env line fails, naming the line, never the value", () => {
  for (const [value, msg] of [
    ["GOOD=1\nnot a pair", /line 2 is not KEY=value/],
    ["1BAD=x", /line 1 is not KEY=value/],
    ["MY-VAR=x", /line 1 is not KEY=value/],
    ["NODE_AUTH_TOKEN=secret-value", /line 1 sets NODE_AUTH_TOKEN/],
    ["GITHUB_TOKEN=secret-value", /line 1 sets GITHUB_TOKEN/],
    ["SENTRY_AUTH_TOKEN=secret-value", /line 1 sets SENTRY_AUTH_TOKEN/],
    ["PATH=/tmp", /line 1 sets PATH/],
    ["BASH_ENV=/tmp/x", /line 1 sets BASH_ENV/],
    ["LD_PRELOAD=/tmp/x.so", /line 1 sets LD_PRELOAD/],
    ["NODE_OPTIONS=--require=/tmp/x", /line 1 sets NODE_OPTIONS/],
    ["NODE_EXTRA_CA_CERTS=/tmp/ca", /line 1 sets NODE_EXTRA_CA_CERTS/],
    ["HOME=/tmp", /line 1 sets HOME/],
  ]) {
    const r = exportEnv(value);
    assert.equal(r.status, 1, value);
    assert.match(r.out, msg, value);
    assert.doesNotMatch(r.out, /secret-value/);
  }
  assert.match(job(cd, "build-static"), /- name: Export the static build environment\n        if: inputs\.static_build_env != ''/);
});

test("NPM_TOKEN reaches the install as NODE_AUTH_TOKEN only when set", () => {
  const body = runBlock(cd, "Install dependencies").replace("pnpm install --frozen-lockfile", 'echo "token:${NODE_AUTH_TOKEN-unset}"');
  assert.match(bash(body, { NPM_TOKEN: "" }).stdout, /token:unset/);
  assert.match(bash(body, { NPM_TOKEN: "t0k" }).stdout, /token:t0k/);
  const step = job(cd, "build-static");
  assert.match(step, /NPM_TOKEN: \$\{\{ secrets\.NPM_TOKEN \}\}/);
  assert.match(step, /SENTRY_AUTH_TOKEN: \$\{\{ secrets\.SENTRY_AUTH_TOKEN \}\}\n        run: \$\{\{ matrix\.command \}\}/);
});

test("a descriptor's _headers is copied to the output root, and two sources fail", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cf-headers-"));
  const body = runBlock(cd, "Add the _headers file");
  const sh = (cmd) => spawnSync("bash", ["-c", cmd], { cwd: dir, encoding: "utf8" });
  sh("mkdir -p dist && printf '/assets/*\\n  Cache-Control: immutable\\n' > h");
  const run = () => spawnSync("bash", ["-c", body], { cwd: dir, env: { PATH: process.env.PATH, HEADERS: "h", OUTPUT_PATH: "dist" }, encoding: "utf8" });
  assert.equal(run().status, 0);
  assert.equal(readFileSync(path.join(dir, "dist/_headers"), "utf8"), "/assets/*\n  Cache-Control: immutable\n");
  const again = run();
  assert.equal(again.status, 1);
  assert.match(again.stdout, /already exists: name build\.headers or write it in the build, not both/);
  const missing = spawnSync("bash", ["-c", body], { cwd: dir, env: { PATH: process.env.PATH, HEADERS: "nope", OUTPUT_PATH: "dist" }, encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /build\.headers 'nope' is not a file/);
});
