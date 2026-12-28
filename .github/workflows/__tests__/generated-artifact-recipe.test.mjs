import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

// CONSUMING.md gives callers a script that asks before it skips a generate.
// They paste it into a `pre-*-command`, which the workflows start with
// `bash -e -o pipefail -c`: there, one failing assignment ends the script.
// So the text itself is extracted and run under that shell.

const guide = readFileSync(new URL("../../../CONSUMING.md", import.meta.url), "utf8");
const recipe = [...guide.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]).filter((s) => s.includes(".generated-artifact/"));

/** Run the recipe in a tree with this receipt; `answer` is the check's exit code. */
function run(t, receipt, { answer = 0, generate = 0 } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "recipe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const log = path.join(root, "ran.log");
  mkdirSync(path.join(root, "bin"));
  mkdirSync(path.join(root, "node_modules/.generated-artifact"), { recursive: true });
  const cli = path.join(root, "cli.mjs");
  writeFileSync(cli, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(log)}, "cli " + process.argv.slice(2).join(" ") + "\\n"); process.exit(${answer});`);
  writeFileSync(path.join(root, "bin/generator"), `#!/bin/sh\necho "generator $*" >> ${JSON.stringify(log)}\nexit ${generate}\n`);
  chmodSync(path.join(root, "bin/generator"), 0o755);
  if (receipt) writeFileSync(path.join(root, "node_modules/.generated-artifact/db-client.json"), JSON.stringify(receipt(cli)));
  const { status, stderr } = spawnSync("bash", ["-e", "-o", "pipefail", "-c", recipe[0]], {
    cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${path.join(root, "bin")}:${process.env.PATH}` },
  });
  return { status, stderr, ran: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [], ask: `cli check ${root} db-client` };
}

test("the guide has one such script", () => assert.equal(recipe.length, 1));

test("no receipt, or a receipt of a refused restore: the script generates", (t) => {
  for (const receipt of [null, () => ({ restored: false, reported: true })]) {
    const { status, stderr, ran } = run(t, receipt);
    assert.equal(status, 0, stderr);
    assert.deepEqual(ran, ["generator generate"]);
  }
});

test("a valid receipt: the script asks, and does not generate", (t) => {
  const { status, stderr, ran, ask } = run(t, (cli) => ({ restored: true, cli }));
  assert.equal(status, 0, stderr);
  assert.deepEqual(ran, [ask]);
});

test("a check that says no: the script generates, and a failed generate fails it", (t) => {
  const refused = run(t, (cli) => ({ restored: true, cli }), { answer: 1 });
  assert.equal(refused.status, 0, refused.stderr);
  assert.deepEqual(refused.ran, [refused.ask, "generator generate"]);
  assert.equal(run(t, null, { generate: 4 }).status, 4);
});
