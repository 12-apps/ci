/**
 * The plan's memory, through the CLI a lane actually runs, under a heap small
 * enough that holding the source tree more than once does not fit.
 *
 * The case this exists for (FUT-9060): on a repository of 30,000 source files
 * and 600 migrations the plan died with `JavaScript heap out of memory` at a
 * 2 GB heap. Two things held it, and the fixture has both in small:
 *
 *   - every import record kept in the graph was cut from its file's text, and
 *     so kept that whole text alive — raw and comment-stripped — to the end;
 *   - the database router runs twice (the selection, then the input hashes of
 *     every migration), and the second run read and indexed every source file
 *     again while the first run's copy was still reachable.
 *
 * The fixture is 240 source files of 100 KB behind 200 migrations: 24 MB of
 * source. Measured on Node 22, the plan finishes in a 150 MB heap when it
 * holds the source once, and did not finish in 260 MB when it held it as it
 * used to, so the limit below sits between the two with room on both sides.
 * The plan itself is asserted too: a plan that fits because it dropped work
 * is not one.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "plan.mjs");
const MODULES = pathToFileURL(join(dirname(CLI), "lib", "modules.mjs")).href;

const SOURCES = 240;
const MIGRATIONS = 200;
const BYTES = 100_000;
/** MB of old space the plan may use. See the header for the two sides of it. */
const HEAP_MB = 200;

const CONFIG = {
  workspaces: [],
  ignore: String.raw`\.md$`,
  sourceRoots: ["src", "db"],
  database: {
    registry: "db/domains.json",
    schema: ["db/schema"],
    migrations: String.raw`^db/migrations/[^/]+/migration\.sql$`,
    schemaFiles: String.raw`^db/schema/[^/]+\.prisma$`,
    global: ["src/client.ts"],
    readerMarker: String.raw`["'/]migrations["'/]`,
    carriers: ["src/template.ts"],
    always: ["src/replay.test.ts"],
    lanes: { unit: "effects" },
  },
  lanes: { unit: { roots: ["src"], test: String.raw`\.test\.ts$`, skipGreen: { globals: [] } } },
};

const SCHEMA = `
model Client {
  id          String  @id
  name        String
  cancelRoles Json?   @map("cancel_roles")
  @@map("clients")
}
`;

/**
 * One module of about `BYTES` bytes: an import of the client, one query the
 * router can find, and filler in distinct words — a text nothing can share
 * with another file's, as real source is.
 */
function moduleSource(index) {
  const lines = [
    `import { prisma } from "./client";`,
    `export async function read${index}(id: string) {`,
    `  const row = await prisma.client.findUnique({ where: { id } });`,
    `  return row?.cancelRoles ?? null;`,
    `}`,
    `export const table${index} = [`,
  ];
  let size = lines.join("\n").length;
  for (let n = 0; size < BYTES; n += 1) {
    const line = `  "module ${index} keeps entry_${index}_${n} of its own table",`;
    lines.push(line);
    size += line.length + 1;
  }
  lines.push("];");
  return `${lines.join("\n")}\n`;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "affected-plan-memory-"));
  const git = (...args) => spawnSync("git", args, { cwd: root, stdio: "ignore" });
  const put = (path, body) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.test");
  git("config", "user.name", "T");
  put(".affected-plan.json", JSON.stringify(CONFIG));
  put("db/domains.json", JSON.stringify({ domains: { tenancy: { description: "", tables: ["clients"] } } }));
  put("db/schema/schema.prisma", SCHEMA);
  put("src/client.ts", "export const prisma = {} as any;\n");
  put("src/template.ts", `import { readdirSync } from "node:fs";\nexport const replay = () => readdirSync("db/migrations/");\n`);
  put("src/replay.test.ts", `import { replay } from "./template";\n`);
  for (let i = 0; i < SOURCES; i += 1) {
    put(`src/module-${i}.ts`, moduleSource(i));
    put(`src/module-${i}.test.ts`, `import { read${i} } from "./module-${i}";\n`);
  }
  put(
    "db/migrations/20260101000000_init/migration.sql",
    `-- @domains: tenancy\nCREATE TABLE "clients" ("id" TEXT NOT NULL, "name" TEXT NOT NULL, "cancel_roles" JSONB);\n`,
  );
  for (let i = 1; i < MIGRATIONS; i += 1) {
    put(
      `db/migrations/2026010200${String(i).padStart(4, "0")}_step_${i}/migration.sql`,
      `-- @domains: tenancy\nUPDATE "clients" SET "name" = 'step ${i}' WHERE "name" IS NULL;\n`,
    );
  }
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
  // The change: one more migration, so the selection asks the router too.
  put(
    "db/migrations/20260103000000_roles/migration.sql",
    `-- @domains: tenancy\nUPDATE "clients" SET "cancel_roles" = '[]' WHERE "cancel_roles" IS NULL;\n`,
  );
  git("add", "-A");
  git("commit", "-qm", "head");
  return { root, base };
}

test("a plan over many migrations and a large source tree fits a heap that holds the source once", () => {
  const { root, base } = fixture();
  try {
    const run = spawnSync(
      process.execPath,
      [
        `--max-old-space-size=${HEAP_MB}`,
        CLI, "--lane", "unit", "--base", base, "--config", ".affected-plan.json", "--out", "plan.json", "--explain", "false",
      ],
      { cwd: root, encoding: "utf8", env: { ...process.env, GITHUB_EVENT_NAME: "", GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: "" } },
    );
    assert.doesNotMatch(run.stderr, /heap out of memory/, `the plan ran out of a ${HEAP_MB} MB heap`);
    assert.equal(run.status, 0, run.stderr.slice(-2000));
    const doc = JSON.parse(readFileSync(join(root, "plan.json"), "utf8"));
    // Every module reads the table the migration writes, and the replayer always runs.
    assert.equal(doc.tests.length, SOURCES + 1, doc.tests.slice(0, 5).join(","));
    assert.ok(doc.tests.includes("src/replay.test.ts") && doc.tests.includes(`src/module-${SOURCES - 1}.test.ts`));
    // The input hashes are the second router run: all of them, not a pass cut short.
    assert.equal(Object.keys(doc.inputs).length, SOURCES + 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an import record does not keep its file's text alive", () => {
  // 1,000 modules of about 16 KB, of which only the import records are kept:
  // a few hundred bytes each. A record that is a view into the text it was cut
  // from keeps all 16 MB of it, twice — raw and comment-stripped; the graph of
  // a large tree held 490 MB that way. Measured on Node 22: the copies fit a
  // 16 MB heap, the views do not fit 40 MB. The names are long on purpose: the
  // engine copies a short substring and keeps a view only of a longer one, and
  // every part of a record — its names, its bindings, a glob's patterns, the
  // names a deferred import reads — has to be a copy for the text to be free.
  const script = `
    import { parseImports } from ${JSON.stringify(MODULES)};
    const kept = [];
    for (let i = 0; i < 1000; i += 1) {
      const lines = [
        'import { firstBindingOfModule' + i + ' as localNameOfModule' + i + ', secondBindingOfModule' + i + ' } from "./dependency-' + i + '";',
        'export { thirdBindingOfModule' + i + ' as publicNameOfModule' + i + ' } from "./another-dependency-' + i + '";',
        'const pagesOfModule = import.meta.glob("./pages-of-module-' + i + '/**/*.page.ts", { eager: true });',
        'const { deferredBindingOfModule' + i + ' } = await import("./a-deferred-dependency-' + i + '");',
      ];
      for (let n = 0; n < 340; n += 1) lines.push('const value_' + i + '_' + n + ' = "module ' + i + ' keeps entry ' + n + '";');
      kept.push(parseImports(lines.join("\\n") + "\\n"));
    }
    process.stdout.write(JSON.stringify([kept.length, kept.flat().length, kept[999]]));
  `;
  const run = spawnSync(process.execPath, ["--max-old-space-size=28", "--input-type=module", "-e", script], { encoding: "utf8" });
  assert.doesNotMatch(run.stderr, /heap out of memory/, "the records held their files' text past a 28 MB heap");
  assert.equal(run.status, 0, run.stderr.slice(-2000));
  const [files, records, last] = JSON.parse(run.stdout);
  assert.deepEqual([files, records], [1000, 4000]);
  // Copies, character for character.
  const [named, reexport, glob, deferred] = last;
  assert.equal(named.spec, "./dependency-999");
  assert.equal(named.text, 'import { firstBindingOfModule999 as localNameOfModule999, secondBindingOfModule999 } from "./dependency-999";');
  assert.equal(named.statement, named.text.slice(0, -1));
  assert.deepEqual(named.names, ["firstBindingOfModule999", "secondBindingOfModule999"]);
  assert.deepEqual(named.bindings, [["firstBindingOfModule999", "localNameOfModule999"], ["secondBindingOfModule999", "secondBindingOfModule999"]]);
  assert.deepEqual(reexport.bindings, [["thirdBindingOfModule999", "publicNameOfModule999"]]);
  assert.deepEqual(glob.glob.patterns, ["./pages-of-module-999/**/*.page.ts"]);
  assert.deepEqual(deferred.reads, ["deferredBindingOfModule999"]);
});
