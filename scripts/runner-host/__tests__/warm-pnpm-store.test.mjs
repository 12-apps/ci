import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// The image's pnpm store, filled for pnpm 10 and pnpm 12 (FUT-9348).
//
// warm-pnpm-store.sh runs for real; `docker` is a stub that does to the mounted
// store what each pnpm does: a file the store already has is left alone, any
// other is written, and the index is the version's own.

const SCRIPT = fileURLToPath(new URL("../warm-pnpm-store.sh", import.meta.url));

function host() {
  const dir = mkdtempSync(path.join(tmpdir(), "warm-"));
  const at = (...p) => path.join(dir, ...p);
  writeFileSync(at("packages.txt"), "left@1.0.0\nright@2.0.0\n");
  writeFileSync(at("docker"), `#!/usr/bin/env bash
if [[ "$*" == *"--entrypoint id"* ]]; then id "\${@: -2:1}"; exit; fi
for a in "$@"; do case "$a" in
  *:/tmp/packages.txt:ro) list="\${a%%:*}" ;;
  *:/opt/pnpm-store) store="\${a%%:*}" ;;
esac; done
[[ "\${@: -1}" =~ pnpm@([^ ]+)\\ store\\ add\\ --store-dir\\ /opt/pnpm-store ]] || exit 64
version="\${BASH_REMATCH[1]}"
echo "$version" >> "${dir}/fills"
[[ "$version" != "\${FAIL_VERSION:-}" ]] || exit 123
v=v10; [[ "$version" != 12* ]] || v=v11
mkdir -p "$store/$v/files"
while read -r p; do [[ -e "$store/$v/files/$p" ]] || echo "$p" > "$store/$v/files/$p"; done < "$list"
if [[ $v == v10 ]]; then mkdir -p "$store/v10/index"; elif [[ -z "\${NO_INDEX:-}" ]]; then echo rows > "$store/v11/index.db"; fi
`, { mode: 0o755 });
  const warm = (vars = {}) => spawnSync("bash", [SCRIPT, at("packages.txt"), at("store")], { encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, ...vars } });
  const ino = (v, p) => statSync(at("store", v, "files", p)).ino;
  return { at, warm, ino, fills: () => readFileSync(at("fills"), "utf8").trim().split("\n") };
}

test("the store is filled for pnpm 10, then for pnpm 12 with the same files", () => {
  const h = host();
  const run = h.warm();
  assert.equal(run.status, 0, run.stderr);
  const [first, second, ...rest] = h.fills();
  assert.equal(first, "10");
  assert.match(second, /^12\.\d+\.\d+$/, "an exact version");
  assert.deepEqual(rest, []);
  assert.deepEqual(readdirSync(h.at("store")).sort(), ["v10", "v11"]);
  for (const p of ["left@1.0.0", "right@2.0.0"]) assert.equal(h.ino("v11", p), h.ino("v10", p), `${p} is written twice`);
  assert.ok(existsSync(h.at("store", "v11", "index.db")));
  assert.match(run.stdout, /2 packages in \d+s, \d+ MB at .*: v10 \d+ MB, v11 adds \d+ MB/);
});

test("PNPM_VERSION names the first pnpm, as before, and PNPM_12_VERSION the second", () => {
  const h = host();
  assert.equal(h.warm({ PNPM_VERSION: "10.34.5", PNPM_12_VERSION: "12.30.1" }).status, 0);
  assert.deepEqual(h.fills(), ["10.34.5", "12.30.1"]);
});

test("a store an earlier image filled is filled again, and a file v11 had of its own becomes v10's", () => {
  const h = host();
  assert.equal(h.warm().status, 0);
  rmSync(h.at("store", "v11", "files", "left@1.0.0"));
  writeFileSync(h.at("store", "v11", "files", "left@1.0.0"), "left@1.0.0\n");
  writeFileSync(h.at("packages.txt"), "left@1.0.0\nnew@3.0.0\n");
  const again = h.warm();
  assert.equal(again.status, 0, again.stderr);
  for (const p of ["left@1.0.0", "right@2.0.0", "new@3.0.0"]) assert.equal(h.ino("v11", p), h.ino("v10", p), p);
});

test("a v11 fill that fails, or leaves no index, stops the image build and says so", () => {
  const refused = (run) => {
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /pnpm 12\.\d+\.\d+ did not fill .*\/v11; stopping, so no image is made without it/);
    assert.doesNotMatch(run.stdout, /packages in/);
  };
  for (const vars of [{ PNPM_12_VERSION: "12.0.0", FAIL_VERSION: "12.0.0" }, { NO_INDEX: "1" }]) refused(host().warm(vars));
  // Last week's image left an index: it does not hide this week's failure.
  const old = host();
  assert.equal(old.warm().status, 0);
  refused(old.warm({ PNPM_12_VERSION: "12.0.0", FAIL_VERSION: "12.0.0" }));
  // prepare-golden.sh runs it under `set -e`, with nothing that swallows its status.
  const golden = readFileSync(new URL("../wake/prepare-golden.sh", import.meta.url), "utf8");
  assert.match(golden, /^set -euo pipefail$/m);
  assert.match(golden, /^ {2}"\$here\/\.\.\/warm-pnpm-store\.sh" "\$PNPM_STORE_PACKAGES" \S+$/m);
});

test("a v10 fill that fails stops before v11", () => {
  const h = host();
  assert.notEqual(h.warm({ FAIL_VERSION: "10" }).status, 0);
  assert.deepEqual(h.fills(), ["10"]);
});
