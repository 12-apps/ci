import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// discover.sh carries a static target's `deploy.worker` (Workers static assets,
// FUT-4704) and `build.headers` into the statics matrix. A static without
// `deploy.worker` keeps `worker: null`, which is what sends it to Pages as before.

const SCRIPT = fileURLToPath(new URL("../discover.sh", import.meta.url));
const SCHEMA = JSON.parse(readFileSync(fileURLToPath(new URL("../../../.github/deploy/app.schema.json", import.meta.url)), "utf8"));

function statics(targets) {
  const repo = mkdtempSync(path.join(tmpdir(), "discover-static-"));
  targets.forEach((target, i) => {
    const dir = path.join(repo, "apps", `app${i}`, "deploy");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ name: `app${i}`, targets: [{ provider: "cloudflare", ...target }] }));
  });
  const out = path.join(repo, "out.txt");
  writeFileSync(out, "");
  const r = spawnSync("bash", [SCRIPT], {
    cwd: repo,
    env: { PATH: process.env.PATH, GITHUB_REPOSITORY: "Owner/Repo", GITHUB_OUTPUT: out },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  const line = readFileSync(out, "utf8").split("\n").find((l) => l.startsWith("statics="));
  return { list: JSON.parse(line.slice("statics=".length)).sort((a, b) => a.app.localeCompare(b.app)), stderr: r.stderr };
}

const build = { type: "static", command: "pnpm build", outputPath: "dist" };

test("a static without deploy.worker stays a Pages target, exactly as before", () => {
  const { list } = statics([{ build, deploy: { projectName: "site" } }]);
  assert.deepEqual(list, [{
    app: "app0", dir: "apps/app0", provider: "cloudflare", command: "pnpm build", outputPath: "dist",
    artifact: "deploy-static-site", projectName: "site", headers: "", worker: null,
  }]);
});

test("deploy.worker gets every default, and the summary names the Worker", () => {
  const { list, stderr } = statics([{ build, deploy: { worker: {} } }]);
  assert.deepEqual(list[0].worker, {
    name: "app0", compatibilityDate: "2026-12-01", notFoundHandling: "none",
    htmlHandling: "auto-trailing-slash", pathPrefix: "", carryDir: "assets", carryDays: 7,
  });
  assert.equal(list[0].artifact, "deploy-static-app0");
  assert.match(stderr, /statics: app0->worker:app0/);
});

test("deploy.worker and build.headers are carried as written, the prefix trimmed of slashes", () => {
  const { list } = statics([{
    build: { ...build, headers: "./apps/admin/deploy/_headers" },
    deploy: { worker: {
      name: "fp-admin", compatibilityDate: "2026-11-01", notFoundHandling: "single-page-application",
      htmlHandling: "none", pathPrefix: "/admin/", carryDir: "static", carryDays: 3,
    } },
  }]);
  assert.equal(list[0].headers, "apps/admin/deploy/_headers");
  assert.deepEqual(list[0].worker, {
    name: "fp-admin", compatibilityDate: "2026-11-01", notFoundHandling: "single-page-application",
    htmlHandling: "none", pathPrefix: "admin", carryDir: "static", carryDays: 3,
  });
});

test("every default discover.sh fills in is a value the schema allows", () => {
  const worker = SCHEMA.properties.targets.items.properties.deploy.properties.worker.properties;
  assert.ok(worker.notFoundHandling.enum.includes("none"));
  assert.ok(worker.htmlHandling.enum.includes("auto-trailing-slash"));
  assert.match("2026-12-01", new RegExp(worker.compatibilityDate.pattern));
  assert.ok(7 >= worker.carryDays.minimum && 7 <= worker.carryDays.maximum);
  const staticBuild = SCHEMA.properties.targets.items.properties.build.oneOf.find((b) => b.properties.type.const === "static");
  assert.equal(staticBuild.properties.headers.type, "string");
});
