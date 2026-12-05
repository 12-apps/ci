/**
 * The parse that both the gate and the selector trust.
 *
 * Two failure directions, and only one is loud. A table the parse MISSES lets a
 * migration under-declare and, worse, lets the selector skip the tests that
 * touch it — green over a change nothing ran. A table it INVENTS only costs a
 * declaration line or a few extra tests. So most cases here pin a table or a
 * column being SEEN, and the rest pin grammar that looks like a write and is
 * not (`ON UPDATE CASCADE`, a string literal), because those are what would
 * make the gate demand nonsense.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { formatDeclaration, migrationEffects, readDeclaration, stripSql, walkMigrations, withoutDeclaration } from "../lib/sql.mjs";

const effect = (sql, state) => {
  const out = {};
  for (const [t, e] of migrationEffects(sql, state).effects) out[t] = e === "*" ? "*" : [...e].sort();
  return out;
};

test("reads a declaration, wherever the line sits", () => {
  const d = readDeclaration("-- a comment\n-- @domains: orders, payments\nALTER TABLE x ADD COLUMN y INT;");
  assert.deepEqual(d.domains, ["orders", "payments"]);
  assert.equal(d.line, 2);
  assert.deepEqual(d.problems, []);
});

test("no declaration is null, not an empty list — the gate must tell them apart", () => {
  assert.equal(readDeclaration("ALTER TABLE x ADD COLUMN y INT;").domains, null);
});

test("a malformed declaration names what is wrong with it", () => {
  assert.match(readDeclaration("-- @domains:\n").problems.join(), /empty/);
  assert.match(readDeclaration("-- @domains: Orders\n").problems.join(), /not a domain id/);
  assert.match(readDeclaration("-- @domains: a, a\n").problems.join(), /twice/);
  assert.match(readDeclaration("-- @domains: a\n-- @domains: b\n").problems.join(), /2 times/);
});

test("formatDeclaration and withoutDeclaration round-trip a plugin copy", () => {
  const body = "-- original header\nCREATE TABLE t (id TEXT);\n";
  const copy = `${formatDeclaration(["orders"])}\n${body}`;
  assert.equal(withoutDeclaration(copy), body);
});

test("a string literal is data: its words never name a table", () => {
  assert.doesNotMatch(stripSql("CHECK (k IN ('UPDATE orders SET x', 'DELETE FROM users'))"), /orders|users/);
  assert.deepEqual(effect("ALTER TABLE t ADD CONSTRAINT c CHECK (k IN ('INSERT INTO payments'));"), { t: "*" });
});

test("a column added WITH a default is that column; without one and NOT NULL it is every INSERT", () => {
  assert.deepEqual(effect(`ALTER TABLE "orders" ADD COLUMN "tip" INTEGER NOT NULL DEFAULT 0;`), { orders: ["tip"] });
  assert.deepEqual(effect(`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "note" TEXT;`), { orders: ["note"] });
  assert.deepEqual(effect(`ALTER TABLE "orders" ADD COLUMN "must" TEXT NOT NULL;`), { orders: "*" });
});

test("several actions in one ALTER TABLE are each read", () => {
  assert.deepEqual(effect(`ALTER TABLE orders ADD COLUMN a TEXT, DROP COLUMN b, ALTER COLUMN c TYPE BIGINT;`), {
    orders: ["a", "b", "c"],
  });
});

test("requiring a value, or removing its default, reaches every INSERT", () => {
  assert.deepEqual(effect(`ALTER TABLE orders ALTER COLUMN "c" SET NOT NULL;`), { orders: "*" });
  assert.deepEqual(effect(`ALTER TABLE orders ALTER COLUMN "c" DROP DEFAULT;`), { orders: "*" });
});

test("a backfill is the columns it SETS, not the tables it reads", () => {
  const sql = `UPDATE "clients" AS c SET "roles" = (SELECT jsonb_agg(r."id") FROM "roles" AS r) WHERE c."roles" IS NULL;`;
  assert.deepEqual(effect(sql), { clients: ["roles"] });
});

test("ON UPDATE CASCADE, FOR UPDATE and an upsert's DO UPDATE are not writes to another table", () => {
  const sql = `
    ALTER TABLE items ADD CONSTRAINT items_order_fkey FOREIGN KEY (order_id) REFERENCES orders(id) ON UPDATE CASCADE ON DELETE CASCADE;
    SELECT 1 FROM carts FOR UPDATE;
    INSERT INTO flags (k) VALUES ('') ON CONFLICT (k) DO UPDATE SET k = EXCLUDED.k;`;
  assert.deepEqual(effect(sql), { items: ["order_id"], flags: "*" });
});

test("INSERT, DELETE, TRUNCATE and DROP TABLE are the whole table", () => {
  assert.deepEqual(effect(`INSERT INTO roles (id) SELECT id FROM users; DELETE FROM carts WHERE x; TRUNCATE a, "b"; DROP TABLE IF EXISTS old;`), {
    roles: "*",
    carts: "*",
    a: "*",
    b: "*",
    old: "*",
  });
});

test("a comment and a plain index change nothing observable, but still TOUCH the table", () => {
  const r = migrationEffects(`COMMENT ON COLUMN "orders"."x" IS 'why'; CREATE INDEX "orders_x_idx" ON "orders"("x");`);
  assert.deepEqual([...r.touched], ["orders"]);
  assert.deepEqual([...r.effects.get("orders")], []);
});

test("a UNIQUE index constrains exactly its columns", () => {
  assert.deepEqual(effect(`CREATE UNIQUE INDEX "u" ON "orders"("client_id", "number") WHERE "archived_at" IS NULL;`, { columnsOf: () => new Set(["client_id", "number", "archived_at"]) }), {
    orders: ["archived_at", "client_id", "number"],
  });
});

test("a DROP INDEX resolves to the table an EARLIER migration created it on", () => {
  const out = walkMigrations([
    { name: "1", sql: `CREATE UNIQUE INDEX "orders_ref_key" ON "orders"("ref");` },
    { name: "2", sql: `DROP INDEX "orders_ref_key";` },
    { name: "3", sql: `DROP INDEX IF EXISTS "mystery_idx";` },
  ]);
  assert.deepEqual([...out.get("2").effects.get("orders")], ["ref"]);
  assert.deepEqual(out.get("3").unresolved, ["mystery_idx"]);
});

test("an index nothing recorded is attributed by Postgres's own naming", () => {
  const r = migrationEffects(`DROP INDEX IF EXISTS "realtime_outbox_events_published_at_idx";`, {
    tables: new Set(["realtime_outbox_events", "realtime"]),
  });
  assert.equal(r.effects.get("realtime_outbox_events"), "*");
  assert.deepEqual(r.unresolved, []);
});

test("a CHECK is attributed to the columns it names, known from earlier migrations", () => {
  const out = walkMigrations([
    { name: "1", sql: `CREATE TABLE "order_items" ("id" TEXT NOT NULL, "flow_status" TEXT);` },
    { name: "2", sql: `ALTER TABLE "order_items" ADD CONSTRAINT "order_items_flow_status_check" CHECK ("flow_status" IN ('A','B'));` },
    { name: "3", sql: `ALTER TABLE "order_items" DROP CONSTRAINT "order_items_flow_status_check";` },
  ]);
  assert.deepEqual([...out.get("2").effects.get("order_items")], ["flow_status"]);
  assert.deepEqual([...out.get("3").effects.get("order_items")], ["flow_status"]);
});

test("a trigger on UPDATE OF columns is those columns; any INSERT or DELETE event is the table", () => {
  assert.deepEqual(effect(`CREATE TRIGGER t AFTER UPDATE OF "name", "kind" ON "roles" FOR EACH ROW EXECUTE FUNCTION f();`), { roles: ["kind", "name"] });
  assert.deepEqual(effect(`CREATE TRIGGER t BEFORE INSERT OR UPDATE ON "clients" FOR EACH ROW EXECUTE FUNCTION f();`), { clients: "*" });
});

test("a function body and a DO block are read like top-level SQL", () => {
  const sql = `
    CREATE OR REPLACE FUNCTION bump() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE "clients" SET "catalog_version" = "catalog_version" + 1 WHERE "id" = NEW."client_id";
      RETURN NEW;
    END;
    $$;
    DO $$ BEGIN
      ALTER TABLE "menu_items" ADD CONSTRAINT "menu_items_price_check" CHECK ("price" >= 0);
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;`;
  assert.deepEqual(effect(sql, { columnsOf: () => new Set(["price"]) }), { clients: ["catalog_version"], menu_items: ["price"] });
});

test("dynamic SQL is flagged, so the declaration stands in for what the parse cannot read", () => {
  assert.equal(migrationEffects(`DO $$ BEGIN EXECUTE format('ALTER TABLE %I ADD COLUMN x INT', 't'); END $$;`).dynamic, true);
  assert.equal(migrationEffects(`CREATE TRIGGER t AFTER INSERT ON a FOR EACH ROW EXECUTE FUNCTION f();`).dynamic, false);
});

test("a table rename touches both names", () => {
  assert.deepEqual(effect(`ALTER TABLE "saved_views" RENAME TO "saved_filters";`), { saved_views: "*", saved_filters: "*" });
});

test("schema-qualified and quoted names normalize to the table", () => {
  assert.deepEqual(effect(`ALTER TABLE "public"."Orders" ADD COLUMN x INT; ALTER TABLE public.carts ADD COLUMN y INT;`), {
    Orders: ["x"],
    carts: ["y"],
  });
});

test("a FROM inside parentheses belongs to its expression — the SET list goes on past it", () => {
  const sql = `UPDATE "order_items" SET "product_name" = (SELECT "name" FROM "menu_items" WHERE "id" = 1), "discount_cents" = 0 WHERE true;`;
  assert.deepEqual(effect(sql), { order_items: ["discount_cents", "product_name"] });
  assert.deepEqual(effect(`UPDATE t SET a = trim(both ' ' FROM a), b = EXTRACT(YEAR FROM c);`), { t: ["a", "b"] });
});

test("an E'…' literal's backslash escape does not re-open SQL inside the data", () => {
  assert.deepEqual(effect(`INSERT INTO notes (b) VALUES (E'it\\'s DELETE FROM clients'); UPDATE users SET name = 'x';`), {
    notes: "*",
    users: ["name"],
  });
});

test("a dollar-quote tag with digits is still a tag", () => {
  assert.deepEqual(effect(`CREATE FUNCTION f() RETURNS trigger AS $fn1$ BEGIN UPDATE clients SET v = 1; RETURN NEW; END $fn1$ LANGUAGE plpgsql;`), {
    clients: ["v"],
  });
});

// ── FUT-5471: a notify-only trigger charges no column ───────────────────────

/** A trigger function that only tells listeners: no row is written. */
const NOTIFY = `CREATE OR REPLACE FUNCTION screen_notify() RETURNS TRIGGER AS $$
DECLARE
  store text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    store := OLD.client_id;
  ELSE
    store := NEW.client_id;
  END IF;
  -- A read is not a write: the screen's store, by its id.
  SELECT s.client_id INTO store FROM "screens" s WHERE s.id = NEW.screen_id;
  IF (to_jsonb(OLD) - 'updated_at') IS DISTINCT FROM (to_jsonb(NEW) - 'updated_at') THEN
    PERFORM pg_notify('screen_changed', coalesce(store, '*'));
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
`;
const trigger = (timing, fn = "screen_notify") =>
  `CREATE TRIGGER screen_parts_changed ${timing} ON "screen_parts" FOR EACH ROW EXECUTE FUNCTION ${fn}();`;

test("an AFTER trigger whose function only notifies charges no column, and names its channel", () => {
  const out = migrationEffects(`${NOTIFY}${trigger("AFTER INSERT OR UPDATE OR DELETE")}`);
  assert.deepEqual([...out.effects.get("screen_parts")], [], "touched (the gate still sees it), but nothing observable");
  assert.deepEqual([...out.notifies], ["screen_changed"]);
  assert.deepEqual(effect(`${NOTIFY}${trigger("AFTER TRUNCATE")}`), { screen_parts: [] });
  assert.deepEqual(effect(`${NOTIFY}${trigger("AFTER UPDATE OF status")}`), { screen_parts: [] });
});

test("a notify-only function defined by an EARLIER migration narrows its later trigger", () => {
  const out = walkMigrations([
    { name: "1", sql: NOTIFY },
    { name: "2", sql: trigger("AFTER INSERT OR DELETE") },
  ]);
  assert.deepEqual([...out.get("2").effects.get("screen_parts")], []);
  assert.deepEqual([...out.get("2").notifies], ["screen_changed"]);
});

test("COUNTEREXAMPLE: a trigger whose function writes a row still charges its whole table", () => {
  const writes = NOTIFY.replace("RETURN NULL;", `UPDATE "clients" SET "catalog_version" = "catalog_version" + 1 WHERE "id" = store;\n  RETURN NULL;`);
  assert.deepEqual(effect(`${writes}${trigger("AFTER INSERT OR UPDATE OR DELETE")}`), { clients: ["catalog_version"], screen_parts: "*" });
  const inserts = NOTIFY.replace("RETURN NULL;", `INSERT INTO "audit" ("id") VALUES (NEW.id);\n  RETURN NULL;`);
  assert.equal(migrationEffects(`${inserts}${trigger("AFTER INSERT")}`).effects.get("screen_parts"), "*");
});

test("COUNTEREXAMPLE: every way a function can do more than notify keeps the table whole", () => {
  const cases = {
    "BEFORE: its return value decides the row": [NOTIFY, "BEFORE INSERT OR UPDATE"],
    "RAISE aborts the write": [NOTIFY.replace("RETURN NULL;", "RAISE EXCEPTION 'no';\n  RETURN NULL;"), "AFTER INSERT"],
    "an unknown call may write": [NOTIFY.replace("RETURN NULL;", "PERFORM audit_row(NEW.id);\n  RETURN NULL;"), "AFTER INSERT"],
    "an unknown call inside a read may write": [NOTIFY.replace("s.client_id INTO", "bump(s.client_id) INTO"), "AFTER INSERT"],
    "a computed channel names no listener": [NOTIFY.replace("pg_notify('screen_changed',", "pg_notify(TG_ARGV[0],"), "AFTER INSERT"],
    "a row lock is not a read": [NOTIFY.replace("WHERE s.id = NEW.screen_id;", "WHERE s.id = NEW.screen_id FOR UPDATE;"), "AFTER INSERT"],
    "INTO STRICT raises when no row matches": [NOTIFY.replace("INTO store", "INTO STRICT store"), "AFTER INSERT"],
    "a SELECT with no INTO raises in PL/pgSQL": [NOTIFY.replace("s.client_id INTO store FROM", "s.client_id FROM"), "AFTER INSERT"],
    "dynamic SQL": [NOTIFY.replace("RETURN NULL;", "EXECUTE 'SELECT 1';\n  RETURN NULL;"), "AFTER INSERT"],
    "another language": [NOTIFY.replace("LANGUAGE plpgsql", "LANGUAGE plv8"), "AFTER INSERT"],
    "a body that notifies nothing (a BEFORE-style NEW bump)": [
      `CREATE FUNCTION screen_notify() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.version := OLD.version + 1; RETURN NEW; END; $$;`,
      "AFTER UPDATE",
    ],
  };
  for (const [why, [fn, timing]] of Object.entries(cases)) {
    const out = migrationEffects(`${fn}${trigger(timing)}`);
    assert.equal(out.effects.get("screen_parts"), "*", why);
    assert.deepEqual([...out.notifies], [], why);
  }
  // A WHEN condition runs as the trigger fires: an unknown call there may write.
  const guarded = `${NOTIFY}CREATE TRIGGER g AFTER INSERT ON "screen_parts" FOR EACH ROW WHEN (audit(NEW.id)) EXECUTE FUNCTION screen_notify();`;
  assert.deepEqual(effect(guarded), { screen_parts: "*" });
  const plain = `${NOTIFY}CREATE TRIGGER g AFTER INSERT ON "screen_parts" FOR EACH ROW WHEN (NEW.id IS NOT NULL) EXECUTE FUNCTION screen_notify();`;
  assert.deepEqual(effect(plain), { screen_parts: [] });
  // A function no migration defines is unknown, and unknown is the whole table.
  assert.deepEqual(effect(trigger("AFTER INSERT", "nobody_defined_this")), { screen_parts: "*" });
});

test("COUNTEREXAMPLE: an overload f(int) does not make trigger f() notify-only (FUT-5471 review N1)", () => {
  const writes = `CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO audit (id) VALUES (NEW.id); RETURN NULL; END; $$;`;
  const overload = `CREATE FUNCTION f(x int) RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_notify('chan', ''); RETURN NULL; END; $$;`;
  const trig = `CREATE TRIGGER t AFTER UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION f();`;
  const same = migrationEffects(`${writes}${overload}${trig}`);
  assert.equal(same.effects.get("orders"), "*");
  assert.deepEqual([...same.notifies], []);
  const across = walkMigrations([{ name: "1", sql: writes }, { name: "2", sql: overload }, { name: "3", sql: trig }]);
  assert.equal(across.get("3").effects.get("orders"), "*");
  // Once overloaded, a later parameterless notify-only definition does not clear it.
  const later = walkMigrations([{ name: "1", sql: overload }, { name: "2", sql: NOTIFY.replace(/screen_notify/g, "f") }, { name: "3", sql: trig }]);
  assert.equal(later.get("3").effects.get("orders"), "*");
  // A function returning something else is not a trigger function either.
  const notTrigger = `CREATE FUNCTION g() RETURNS void LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_notify('chan', ''); END; $$;`;
  assert.equal(migrationEffects(`${notTrigger}CREATE TRIGGER t AFTER UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION g();`).effects.get("orders"), "*");
});

test("COUNTEREXAMPLE: CREATE OR REPLACE TRIGGER may replace a writer, so it is never narrowed (FUT-5471 review)", () => {
  const writer = `CREATE FUNCTION screen_fix() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.status := lower(NEW.status); RETURN NEW; END; $$;
CREATE TRIGGER screen_parts_changed BEFORE INSERT ON "screen_parts" FOR EACH ROW EXECUTE FUNCTION screen_fix();`;
  const swap = `${NOTIFY}${trigger("AFTER INSERT").replace("CREATE TRIGGER", "CREATE OR REPLACE TRIGGER")}`;
  const out = walkMigrations([{ name: "1", sql: writer }, { name: "2", sql: swap }]);
  assert.equal(out.get("2").effects.get("screen_parts"), "*", "the row rewrite is gone: every write's result changes");
  assert.equal(migrationEffects(swap).effects.get("screen_parts"), "*", "even with no earlier trigger in view");
  // The same narrowing is still taken for a plain CREATE TRIGGER.
  assert.deepEqual(effect(`${NOTIFY}${trigger("AFTER INSERT")}`), { screen_parts: [] });
});

test("COUNTEREXAMPLE: a later redefinition of a narrowed trigger's function decides for its table (FUT-5471 review)", () => {
  const raises = NOTIFY.replace("RETURN NULL;", "RAISE EXCEPTION 'no';\n  RETURN NULL;");
  const out = walkMigrations([
    { name: "1", sql: `${NOTIFY}${trigger("AFTER INSERT")}` },
    { name: "2", sql: raises },
  ]);
  assert.deepEqual([...out.get("1").effects.get("screen_parts")], []);
  assert.equal(out.get("2").effects.get("screen_parts"), "*", "the function now aborts writes on the table it is bound to");
  // Redefined to another notify-only body: still nothing, and its channels go to the caller.
  const renamed = NOTIFY.replace("'screen_changed'", "'screen_moved'");
  const quiet = walkMigrations([
    { name: "1", sql: `${NOTIFY}${trigger("AFTER INSERT")}` },
    { name: "2", sql: renamed },
  ]);
  assert.equal(quiet.get("2").effects.get("screen_parts"), undefined);
  assert.deepEqual([...quiet.get("2").notifies], ["screen_moved"]);
});

test("COUNTEREXAMPLE: a function of the same name in another schema is not the one the trigger runs (FUT-5471 review)", () => {
  const writes = `CREATE FUNCTION audit.screen_notify() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO audit.log (id) VALUES (NEW.id); RETURN NULL; END; $$;`;
  const both = migrationEffects(`${writes}${NOTIFY}${trigger("AFTER INSERT", "audit.screen_notify")}`);
  assert.equal(both.effects.get("screen_parts"), "*");
  const qualifiedOnly = migrationEffects(`${NOTIFY}${trigger("AFTER INSERT", "audit.screen_notify")}`);
  assert.equal(qualifiedOnly.effects.get("screen_parts"), "*", "public.screen_notify is not audit.screen_notify");
  // `public.f` and a bare `f` are the same function.
  assert.deepEqual(effect(`${NOTIFY}${trigger("AFTER INSERT", "public.screen_notify")}`), { screen_parts: [] });
});
