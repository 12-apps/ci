/**
 * The database router, through the CLI a lane actually runs.
 *
 * The case this exists for: a migration used to route to the client entry,
 * which every database test loads, so ANY migration selected every one of
 * them. Each test below pins one half of the replacement — a migration or a
 * schema edit selects the tests that can observe what it changed, and only
 * those — and the refusals that keep it honest: an undeclared migration stops
 * the plan, and a migration nothing can observe still runs the `always` suite.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "plan.mjs");
const { databaseFacts, databaseRoutes } = await import("../lib/database.mjs");

const CONFIG = {
  workspaces: [],
  ignore: String.raw`\.md$`,
  sourceRoots: ["src", "db"],
  // The old answer, kept to prove the database block overrides it.
  routes: [{ match: String.raw`\.prisma$|migration\.sql$`, entry: ["src/client.ts"] }],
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
  lanes: { unit: { roots: ["src"], test: String.raw`\.test\.ts$` } },
};

const SCHEMA = `
model Client {
  id        String  @id
  name      String
  cancelRoles Json? @map("cancel_roles")
  orders    Order[]
  @@map("clients")
}
model Order {
  id       String @id
  clientId String @map("client_id")
  status   String
  client   Client @relation(fields: [clientId], references: [id])
  @@map("orders")
}
`;

const REGISTRY = {
  domains: {
    tenancy: { description: "", tables: ["clients"] },
    orders: { description: "", tables: ["orders"] },
  },
};

/** Source every "real" repo has: a client entry every test loads, and repositories. */
const SOURCE = {
  "src/client.ts": "export const prisma = {} as any;\n",
  "src/template.ts": `import { readdirSync } from "node:fs";\nexport const replay = () => readdirSync("db/migrations/");\n`,
  "src/tenant.ts": `import { prisma } from "./client";
export async function findTenant(slug: string) {
  return prisma.client.findUnique({ where: { id: slug } });
}
export async function cancelRolesOf(id: string) {
  const row = await prisma.client.findUnique({ where: { id } });
  return row?.cancelRoles ?? null;
}
`,
  "src/orders.ts": `import { prisma } from "./client";
export async function listOrders(clientId: string) {
  return prisma.order.findMany({ where: { clientId } });
}
export function label(status: string) {
  return status.toUpperCase();
}
`,
  "src/client.test.ts": `import { prisma } from "./client";\n`,
  "src/tenant.test.ts": `import { findTenant } from "./tenant";\n`,
  "src/cancel-roles.test.ts": `import { cancelRolesOf } from "./tenant";\n`,
  "src/orders.test.ts": `import { listOrders } from "./orders";\n`,
  "src/label.test.ts": `import { label } from "./orders";\n`,
  "src/replay.test.ts": `import { replay } from "./template";\n`,
  "src/sql-text.test.ts": `import { readFileSync } from "node:fs";\nconst dir = "db/migrations/";\n`,
  "src/backfill.test.ts": `const file = "20260102000000_backfill";\n`,
  // A listener of a notification channel (FUT-5471): it hears a write it never makes.
  "src/order-feed.ts": `export function onOrders(listen: (channel: string) => void) {\n  listen("orders_changed");\n}\nexport const unrelatedFeed = () => 1;\n`,
  "src/order-feed.test.ts": `import { onOrders } from "./order-feed";\n`,
  "src/unrelated-feed.test.ts": `import { unrelatedFeed } from "./order-feed";\n`,
  "db/domains.json": JSON.stringify(REGISTRY),
  "db/schema/schema.prisma": SCHEMA,
  "db/migrations/20260101000000_init/migration.sql": `-- @domains: orders, tenancy
CREATE TABLE "clients" ("id" TEXT NOT NULL, "name" TEXT NOT NULL, "cancel_roles" JSONB);
CREATE TABLE "orders" ("id" TEXT NOT NULL, "client_id" TEXT NOT NULL, "status" TEXT NOT NULL);
`,
};

function repo(changes, padding = 0, baseExtra = {}) {
  const root = mkdtempSync(join(tmpdir(), "affected-plan-db-"));
  const git = (...args) => spawnSync("git", args, { cwd: root, stdio: "ignore" });
  const put = (path, body) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.test");
  git("config", "user.name", "T");
  put(".affected-plan.json", JSON.stringify(CONFIG));
  for (const [path, body] of Object.entries({ ...SOURCE, ...baseExtra })) put(path, body);
  // Ignored files (CONFIG.ignore) that only make the tracked list long.
  for (let i = 0; i < padding; i += 1) put(`docs/padding/a-long-enough-file-name-to-fill-the-tree-listing-${i}.md`, "");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
  for (const [path, body] of Object.entries(changes)) put(path, body);
  git("add", "-A");
  git("commit", "-qm", "head");
  return { root, base };
}

function plan(root, base) {
  const r = spawnSync(
    "node",
    [CLI, "--lane", "unit", "--base", base, "--config", ".affected-plan.json", "--out", "plan.json", "--explain", "false"],
    { cwd: root, encoding: "utf8", env: { ...process.env, GITHUB_EVENT_NAME: "", GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: "" } },
  );
  return { code: r.status, err: r.stderr, doc: JSON.parse(readFileSync(join(root, "plan.json"), "utf8")) };
}

test("a one-column backfill selects the code that reads that column — not every test of the table", () => {
  const { root, base } = repo({
    "db/migrations/20260102000000_backfill/migration.sql": `-- @domains: tenancy\nUPDATE "clients" SET "cancel_roles" = '[]' WHERE "cancel_roles" IS NULL;\n`,
  });
  const { code, doc, err } = plan(root, base);
  assert.equal(code, 0, err);
  assert.deepEqual(doc.tests, ["src/backfill.test.ts", "src/cancel-roles.test.ts", "src/replay.test.ts", "src/sql-text.test.ts"]);
  // Not the client entry, and not the other export of the same repository.
  assert.equal(doc.tests.includes("src/client.test.ts"), false);
  assert.equal(doc.tests.includes("src/tenant.test.ts"), false);
  assert.deepEqual(doc.affectedSymbols["src/tenant.ts"], ["cancelRolesOf"]);
});

test("a whole-table effect selects every symbol that queries the table, and only that table's", () => {
  const { root, base } = repo({
    "db/migrations/20260102000000_trigger/migration.sql": `-- @domains: orders\nCREATE TRIGGER t BEFORE INSERT ON "orders" FOR EACH ROW EXECUTE FUNCTION f();\n`,
  });
  const { doc } = plan(root, base);
  assert.deepEqual(doc.tests, ["src/orders.test.ts", "src/replay.test.ts", "src/sql-text.test.ts"]);
  assert.equal(doc.tests.includes("src/label.test.ts"), false);
});

test("a shared, one-word field only counts beside its model — `status` alone is not orders.status", () => {
  const { root, base } = repo({
    "db/migrations/20260102000000_status/migration.sql": `-- @domains: orders\nUPDATE "orders" SET "status" = 'NEW' WHERE "status" = 'new';\n`,
  });
  const { doc } = plan(root, base);
  assert.equal(doc.tests.includes("src/label.test.ts"), false, "label() mentions `status` but never touches the model");
});

test("a migration whose SQL did not change — a comment, a declaration — changes nothing it builds", () => {
  const { root, base } = repo({
    "db/migrations/20260101000000_init/migration.sql": `${SOURCE["db/migrations/20260101000000_init/migration.sql"]}-- explained\n`,
  });
  const { doc } = plan(root, base);
  // Only the suite that reads migration TEXT.
  assert.deepEqual(doc.tests, ["src/sql-text.test.ts"]);
});

test("a migration nothing can observe still runs the `always` suite that proves it applies", () => {
  const { root, base } = repo({
    "db/migrations/20260102000000_index/migration.sql": `-- @domains: orders\nCREATE INDEX "orders_status_idx" ON "orders"("status");\n`,
  });
  const { doc } = plan(root, base);
  assert.deepEqual(doc.tests, ["src/replay.test.ts", "src/sql-text.test.ts"]);
});

test("an undeclared migration is UNCLASSIFIED — the plan stops in red, it is never routed to everything", () => {
  const { root, base } = repo({
    "db/migrations/20260102000000_bare/migration.sql": `ALTER TABLE "orders" ADD COLUMN "tip" INT;\n`,
  });
  const { code, doc, err } = plan(root, base);
  assert.equal(code, 1);
  assert.equal(doc.mode, "unclassified");
  assert.match(err, /declares no valid `-- @domains:` line/);
});

test("a schema edit selects the code reading the changed field", () => {
  const { root, base } = repo({
    "db/schema/schema.prisma": SCHEMA.replace("cancelRoles Json? @map(\"cancel_roles\")", "cancelRoles Json? @map(\"cancel_roles\") @default(\"[]\")"),
  });
  const { doc } = plan(root, base);
  assert.deepEqual(doc.tests, ["src/cancel-roles.test.ts", "src/replay.test.ts"]);
});

test("a schema edit that only moves comments selects nothing but the replay", () => {
  const { root, base } = repo({ "db/schema/schema.prisma": SCHEMA.replace("model Order {", "// why\nmodel Order {") });
  const { doc } = plan(root, base);
  assert.deepEqual(doc.tests, ["src/replay.test.ts"]);
});

test("a generator edit reaches the whole client, honestly, through `global`", () => {
  const { root, base } = repo({ "db/schema/schema.prisma": `generator client {\n  provider = "prisma-client-js"\n}\n${SCHEMA}` });
  const { doc } = plan(root, base);
  assert.ok(doc.tests.includes("src/client.test.ts"));
});

test("dynamic SQL widens every declared-domain table the parse did not see, even beside one it did", () => {
  const { root, base } = repo({
    "db/migrations/20260102000000_dyn/migration.sql": `-- @domains: orders, tenancy
DO $$ BEGIN EXECUTE format('ALTER TABLE %I ADD COLUMN x INT', 'clients'); END $$;
UPDATE "orders" SET "status" = 'x' WHERE false;
`,
  });
  const { doc } = plan(root, base);
  // clients was never named, so every client query runs — not just the status reader.
  assert.ok(doc.tests.includes("src/tenant.test.ts"), JSON.stringify(doc.tests));
  assert.ok(doc.tests.includes("src/cancel-roles.test.ts"));
});

// ── F1: the readers' inputs ────────────────────────────────────────────────────

test("F1: every migration joins the skip hash of a test that replays or lists them — and of no other", () => {
  // The audit renamed a migration: the reader's assertion went red while its
  // hash, computed over its imports alone, stayed put. The database block's
  // readers, carriers and always-run files now bring every tracked migration
  // into their hash; a test that never touches the folder is unmoved.
  // Without the legacy client-entry route: it is a STATIC route, so it would
  // hand every migration to every test that loads the client — the very
  // over-selection the database block replaced.
  const withSkip = { ...CONFIG, routes: [], lanes: { unit: { ...CONFIG.lanes.unit, skipGreen: { globals: [] } } } };
  const run = (migration) => {
    const { root, base } = repo({
      "src/orders.ts": SOURCE["src/orders.ts"].replace("return status", "return status.trim()"),
      "db/migrations/20260103000000_note/migration.sql": migration,
    });
    writeFileSync(join(root, ".affected-plan.json"), JSON.stringify(withSkip));
    const { code, doc, err } = plan(root, base);
    assert.equal(code, 0, err);
    assert.ok(doc.tests.includes("src/replay.test.ts") && doc.tests.includes("src/label.test.ts"), doc.tests.join(","));
    return doc.inputs;
  };
  const one = run(`-- @domains: orders\nCREATE INDEX "orders_status" ON "orders" ("status");\n`);
  const two = run(`-- @domains: orders\nCREATE INDEX "orders_status_2" ON "orders" ("status");\n`);
  assert.ok(one["src/replay.test.ts"] && two["src/replay.test.ts"], "the replayer is hashed");
  assert.notEqual(one["src/replay.test.ts"], two["src/replay.test.ts"], "the migration's content is the replayer's input");
  assert.equal(one["src/label.test.ts"], two["src/label.test.ts"], "a test that never reads the folder is unmoved");
});

test("a tree whose file list outgrows 1 MiB still plans — git's output is not capped at execFileSync's default", () => {
  // 15,000 tracked names of ~75 bytes put `git ls-files` past 1 MiB, the
  // default maxBuffer that made a real consumer's plan die with ENOBUFS.
  const { root, base } = repo(
    { "db/migrations/20260102000000_backfill/migration.sql": `-- @domains: tenancy\nUPDATE "clients" SET "cancel_roles" = '[]' WHERE "cancel_roles" IS NULL;\n` },
    15000,
  );
  const listed = spawnSync("git", ["ls-files"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout.length;
  assert.ok(listed > 1024 * 1024, `fixture lists only ${listed} bytes`);
  const { code, doc, err } = plan(root, base);
  assert.equal(code, 0, err);
  assert.ok(doc.tests.includes("src/backfill.test.ts"));
});

// ── FUT-5471: a notify-only trigger charges no column; its listeners run ──────

const NOTIFY_FN = `CREATE OR REPLACE FUNCTION orders_notify() RETURNS TRIGGER AS $$
BEGIN
  PERFORM pg_notify('orders_changed', coalesce(NEW."client_id", OLD."client_id"));
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
`;

test("a notify-only trigger selects the channel's listeners — not every query of its table", () => {
  const { root, base } = repo({
    "db/migrations/20260102000000_notify/migration.sql": `-- @domains: orders
${NOTIFY_FN}CREATE TRIGGER orders_changed AFTER INSERT OR UPDATE OR DELETE ON "orders" FOR EACH ROW EXECUTE FUNCTION orders_notify();
`,
  });
  const { code, doc, err } = plan(root, base);
  assert.equal(code, 0, err);
  assert.deepEqual(doc.tests, ["src/order-feed.test.ts", "src/replay.test.ts", "src/sql-text.test.ts"]);
  assert.equal(doc.tests.includes("src/orders.test.ts"), false, "listOrders reads orders; no row it reads or writes changed");
  assert.match(err, /notify:orders_changed/);
});

test("COUNTEREXAMPLE: a trigger whose function writes a row still selects every query of its table", () => {
  const writes = NOTIFY_FN.replace("RETURN NULL;", `UPDATE "clients" SET "name" = 'x' WHERE "id" = NEW."client_id";\n  RETURN NULL;`);
  const { root, base } = repo({
    "db/migrations/20260102000000_notify/migration.sql": `-- @domains: orders, tenancy
${writes}CREATE TRIGGER orders_changed AFTER INSERT ON "orders" FOR EACH ROW EXECUTE FUNCTION orders_notify();
`,
  });
  const { code, doc, err } = plan(root, base);
  assert.equal(code, 0, err);
  assert.ok(doc.tests.includes("src/orders.test.ts"), doc.tests.join(","));
  assert.ok(doc.tests.includes("src/label.test.ts") === false);
});

test("COUNTEREXAMPLE: CREATE OR REPLACE TRIGGER that swaps a writer for a notifier still selects the table's queries", () => {
  const writer = `-- @domains: orders
CREATE FUNCTION orders_fix() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW."status" := lower(NEW."status"); RETURN NEW; END; $$;
CREATE TRIGGER orders_changed BEFORE INSERT ON "orders" FOR EACH ROW EXECUTE FUNCTION orders_fix();
`;
  const { root, base } = repo(
    {
      "db/migrations/20260103000000_swap/migration.sql": `-- @domains: orders
${NOTIFY_FN}CREATE OR REPLACE TRIGGER orders_changed AFTER INSERT ON "orders" FOR EACH ROW EXECUTE FUNCTION orders_notify();
`,
    },
    0,
    { "db/migrations/20260102000000_fix/migration.sql": writer },
  );
  const { code, doc, err } = plan(root, base);
  assert.equal(code, 0, err);
  assert.ok(doc.tests.includes("src/orders.test.ts"), "the row rewrite is gone: every write to orders reads back differently");
});

test("COUNTEREXAMPLE: a narrowed trigger's function redefined later in the diff selects the table's queries", () => {
  const raises = NOTIFY_FN.replace("RETURN NULL;", "RAISE EXCEPTION 'no';\n  RETURN NULL;");
  const { root, base } = repo({
    "db/migrations/20260102000000_notify/migration.sql": `-- @domains: orders
${NOTIFY_FN}CREATE TRIGGER orders_changed AFTER INSERT ON "orders" FOR EACH ROW EXECUTE FUNCTION orders_notify();
`,
    "db/migrations/20260103000000_raise/migration.sql": `-- @domains: orders
${raises}`,
  });
  const { code, doc, err } = plan(root, base);
  assert.equal(code, 0, err);
  assert.ok(doc.tests.includes("src/orders.test.ts"), doc.tests.join(","));
});

// ── FUT-5471: an `@@index` line is as inert as the CREATE INDEX it stands for ──

test("an @@index line added or removed selects nothing but the replay", () => {
  const indexed = SCHEMA.replace('  @@map("orders")', '  @@index([clientId, status])\n  @@map("orders")');
  const added = repo({ "db/schema/schema.prisma": indexed });
  assert.deepEqual(plan(added.root, added.base).doc.tests, ["src/replay.test.ts"]);
  const edited = repo({ "db/schema/schema.prisma": indexed.replace("@@index([clientId, status])", "@@index([clientId, status], map: \"orders_by_status\")") });
  assert.deepEqual(plan(edited.root, edited.base).doc.tests, ["src/replay.test.ts"]);
});

test("COUNTEREXAMPLE: an @@unique line still charges its fields, and a column edit beside an index still counts", () => {
  const unique = repo({ "db/schema/schema.prisma": SCHEMA.replace('  @@map("orders")', '  @@unique([clientId, status])\n  @@map("orders")') });
  assert.ok(plan(unique.root, unique.base).doc.tests.includes("src/orders.test.ts"), "a compound unique is client surface (`where: { clientId_status }`)");
  const both = repo({
    "db/schema/schema.prisma": SCHEMA.replace('  @@map("orders")', '  @@index([status])\n  @@map("orders")')
      .replace('clientId String @map("client_id")', 'clientId String @map("client_id") @default("")'),
  });
  assert.ok(plan(both.root, both.base).doc.tests.includes("src/orders.test.ts"));
});

test("changedFields: @@index lines name no field; @@unique and table-level attributes still do", async () => {
  const { changedFields } = await import("../../migration-domains/lib/prisma-schema.mjs");
  const body = "\n  id String @id\n  a  String\n  b  String\n";
  assert.deepEqual([...changedFields(body, `${body}  @@index([a, b])\n`)], []);
  assert.deepEqual([...changedFields(`${body}  @@index([a])\n`, body)], []);
  assert.deepEqual([...changedFields(body, `${body}  @@unique([a, b])\n`)].sort(), ["a", "b"]);
  assert.equal(changedFields(body, `${body}  @@id([a, b])\n`), "*");
  assert.equal(changedFields(body, `${body}  @@fulltext([a])\n`), "*");
});

test("a second router run handed the first run's store reads no source file again", () => {
  // A plan runs the router twice over one checkout — the selection, then the
  // input hashes — and the second run used to read, strip and index every
  // source file again beside the first run's copy (FUT-9060). The store is
  // what the first run read; emptying the files between the runs shows which
  // run reads.
  const migration = "db/migrations/20260102000000_backfill/migration.sql";
  const { root } = repo({ [migration]: `-- @domains: tenancy\nUPDATE "clients" SET "cancel_roles" = '[]' WHERE "cancel_roles" IS NULL;\n` });
  const tracked = spawnSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  const sourceFiles = tracked.filter((f) => f.startsWith("src/"));
  const run = (facts) =>
    databaseRoutes({
      repoRoot: root,
      config: CONFIG.database,
      lane: "unit",
      changed: [migration],
      deleted: [],
      readBase: () => null,
      trackedFiles: tracked,
      sourceFiles,
      isTest: (f) => f.endsWith(".test.ts"),
      ...(facts ? { facts } : {}),
    });
  const answer = (result) => [...result.routes].map(([file, route]) => [file, route.entries]);
  const facts = databaseFacts();
  const first = answer(run(facts));
  assert.ok(first[0][1].includes("src/tenant.ts#cancelRolesOf"), JSON.stringify(first));
  assert.deepEqual(answer(run()), first, "with or without a store, the same answer");

  for (const file of sourceFiles) writeFileSync(join(root, file), "");
  assert.deepEqual(answer(run(facts)), first, "the store answered: nothing was read again");
  assert.notDeepEqual(answer(run()), first, "a run with no store reads the files as they now are");
});
