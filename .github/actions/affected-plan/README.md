# `affected-plan` — symbol-level test selection

Decide which test files a lane must run, and write that list to a JSON plan the
lane executes verbatim.

## Why not file-level selection

`vitest related` and every tool like it answer one question:

> does this test **load** the changed file?

On a repo with a shared entry module that question selects most of the suite for
almost any diff, because the entry is loaded by nearly everything. Measured on a
real pull request in a consumer repo — 13 changed files, of which two were a
shared route entry and a component every app shell renders:

| lane | file-level | symbol-level |
|---|---|---|
| unit | 462 of 761 files (61%), 3,550 tests, 794s | **125 (16%)** |
| integration | 65 of 143 files (45%), 776 cases, 503s | **0** |

Those are historical measurements of the original implementation, not a
coverage proof. Identical export names and bodies in different files can
observe different imported bindings or module initialization. The selector now
reruns callers of import/re-export rewrites rather than assuming relocation is
behavior-preserving. The cost of that correction needs a new consumer run.

## How it decides

1. **Compare same-file exported bodies**, preserving literal bytes while
   stripping comments. A string, template or regular-expression edit is a
   behavior change even when it only changes whitespace.
2. **Compare module context too.** Import targets, bindings, re-exports and
   top-level statements can change behavior without changing a function body.
   Equality with an export in another file is not evidence of equivalence.
3. **Narrow deferred functions by the bindings they observe.** Independent
   unchanged function exports can still avoid unrelated tests.
4. **Propagate module evaluation effects through every runtime importer.** An
   eager initializer may throw before the imported binding is used. Unknown
   initialization and import rewrites therefore widen that module's importers,
   including barrels and unused imports.
5. **Re-prove a module-context edit before widening it.** A new import or a
   private helper used to make its file `*`. `lib/module-context.mjs` now
   cuts both versions of the file into top-level units on the literal-masked
   text and narrows only when nothing new can run at load:
   - load-time code is unchanged and cannot reach the edit;
   - the modules evaluated stay the same, in the same order, plus additions;
   - each added module is pure (only declarations, and imports of pure
     modules or `node:` builtins) and exports every name the file binds from it.
   Anything else stays `*`. `module-context.test.mjs` pins each shape that must
   stay wide as an executable before/after counterexample.
6. **Follow resolved source dependencies beyond the configured roots.** Roots
   discover the lane's test inventory; they do not truncate import closures.
   Computed imports are unbounded. Their owners and dependent tests run, and
   those closures cannot produce reusable per-test hashes.

A literal dynamic `import()` inside a function body runs when the function
runs, not when its module loads (FUT-5471). The change it can see — a name it
reads, or the target's own load-time effect — taints that FUNCTION, and the
rest of the file is reached only through the function's readers. The names are
read from three shapes, `const { a } = await import("./x");`,
`(await import("./x")).a` and `import("./x").then(({ a }) => …)`; a call that
reads only names the change did not reach carries nothing, as `import { a }`
would, and any other shape may read every export. The function must be an
inert unit (a function declaration, or a `const` bound to an arrow). A
top-level `import()`, one inside an initializer that calls something
(`defineJob({ handle: async () => import(…) })`), and a function that
load-time code calls stay load-time edges of the whole module.
`dynamic-import-scope.test.mjs` pins each of them. Whatever carries a change
into a declaration, the file reports it under every name an importer can bind,
including an alias from a local `export { load as go }` list (one line or
several), which the walk used to lose for static imports as well.

`export * from "./x"` binds no local name and runs nothing of its own, so the
barrel forwards exactly the names that changed behind it, and its importers are
reached by those names (FUT-5471). A file holding a star line still brackets
its other declarations: a named re-export or a local function beside it
narrows as anywhere else. Before, one star line made the whole barrel `*` with
a load-time effect, so a change to any export behind a package entry reached
every importer of the package. The target's own load-time effect still
crosses the barrel whole, a namespace import of it is still reached by any
change, `export * as ns` keeps the wide reading, and a step file (bracketed
calls) still refuses a star line (`export-star.test.mjs`).

Whole-statement `import type` / `export type` declarations are erased and are
not runtime edges. Inline-only clauses such as `import { type Foo }` can still
evaluate the target module (including under Node's TypeScript stripping), so
they retain a module-evaluation edge even though they bind no runtime value.

A file whose every changed export is an `interface` or `type` declaration on
both sides seeds nothing, and the plan lists it under `typeOnly`: the edit is
erased before a runtime lane loads the file (FUT-3586). Three proofs must all
agree (`typeOnlyEdit` in `lib/module-context.mjs`): the changed names are
declared only by erased units, every other top-level unit (imports included)
is identical, and Node's type stripper, which blanks types in place, leaves
both sides byte-identical once the erased lines are removed. An `enum`, a
`const enum`, a `declare` value, a class, a namespace, a value sharing the
type's name and any import change keep the ordinary reading, and so do:

- any file but `.ts`, `.mts` and `.cts`: a `.tsx` or `.jsx` file never
  qualifies, because the stripper does not parse JSX;
- a file some importer loads through a query (`./x.ts?raw`, `?url`, any
  `?…`), which reads its text, not its runtime;
- a file holding a decorator, whose annotations `emitDecoratorMetadata`
  turns into `design:type` values: any `@` in its raw text refuses, a string
  or a JSDoc included;
- a changed test file, which runs as itself.

And for the whole plan: one computed `import()` or `require()` anywhere in
the graph whose argument holds a `?` or `#` (``import(`./${n}.ts?raw`)``)
could read any file as text, so no file is type-only; the plan names the
call under `typeOnlyOff`.

Not covered, by decision (FUT-3586): a computed `import()` or `require()`
that receives its query INDIRECTLY, through a loader helper
(`const load = (p) => import(p)`), a constant (``import(`./${n}.ts${RAW}`)``)
or an escape (`\x3f`), is not seen by the check above. Reading the call's
text cannot prove a value holds no query, and refusing every computed import
would switch the rule off in any repo that has one. When the rule was
accepted, no consumer had such an import (future-pay: 35 computed imports,
none with a query; every `?raw` read is a literal import or a literal glob).
A file loaded that way as text is the one way a type-only edit can skip a
test it changes, and the daily full suite still runs it.

Not covered: under `emitDecoratorMetadata`, a decorated class in ANOTHER file
that annotates with the edited type also emits it as metadata. A lane whose
build emits decorator metadata (tsc, or swc with `decoratorMetadata`; esbuild
and Vite never do) should not rely on this narrowing. A lane that runs
vitest's `typecheck` mode or other type tests is judged by the compiler, not
by this selection; do not narrow it with this action.

## Vite glob inputs

Literal [`import.meta.glob`](https://vite.dev/guide/features#glob-import) calls
are dependency sets, including their membership. The bounded subset accepts
relative `./`/`../` string patterns, arrays with relative `!` exclusions, `*`,
`?` and whole-segment `**`. Literal `eager`/`import` options and built-in
`query: '?raw'` / `'?url'` are supported. Matching is case-sensitive and
non-exhaustive; a simple TypeScript type argument is recognized too.

Matched source modules are followed transitively, even beyond graph roots.
JSON and raw/URL reads contribute their bytes; raw/URL edges do not execute a
matched source file's imports. Member addition, removal and rename select the
glob's readers and change their input hashes, including normally ignored
assets. These dependencies supplement ordinary source importers rather than
replacing them. Unrelated tests can still reuse identical inputs.

This is not full tinyglobby compatibility. Computed arguments/options, `base`,
case-insensitive or exhaustive matching, absolute/alias patterns, richer glob
syntax, unmodeled asset transforms, symlinks and unreadable inventories leave
the importer **blind and unskippable**. Filesystem matches are enumerated, so
an untracked/generated member also prevents a reusable hash. There is no
`opaqueImports` bypass or unchecked promise that an unknown import is safe.

`glob-imports.test.mjs` exercises the actual planner, hashes and skip-green
filter across multiple synthetic commits. It does not execute Vite or claim a
hosted consumer run; that remains a separate integration proof.

## Failing safe

Both failure directions are green, and they are not symmetric. Running too much
costs minutes. Running too little reports success on code no test touched, which
looks exactly like success on code every test touched. Uncertainty widens the affected module and its importers, or the full lane
when its inventory or selection context cannot be established:

| situation | result |
|---|---|
| config missing or unreadable | `full` — **refused on a pull request** (below) |
| unknown lane | `full` — refused on a pull request |
| the diff cannot be computed | `full`, with a positive shard count even when the test list is unknown — refused on a pull request |
| an import is unresolved/computed | run its owner and dependent tests; never reuse an unbounded closure |
| an import names a `.js`, `.jsx`, `.mjs` or `.cjs` file that is not on disk | its TypeScript source, when there is one (FUT-9417); otherwise unresolved, as above |
| a declaration cannot be bracketed | that file reports `*` (all exports) |
| a changed path matching no rule | **`unclassified` — the action exits 1** |

There is deliberately no `full` for an unrecognised path. It used to be the
answer, and on the first consuming repo it fired on **69% of commits**: the old
rule was a negative lookahead ("anything that is not a workspace `.ts` file"),
so a budget JSON, a migration, a docs fixture and a root script all bought the
entire suite — invisibly, because the run is green either way. Classification is
now exhaustive and an unknown path stops the plan job in red, where somebody
sees it and adds one rule.

Pair it with a full run on the default branch. Strict PR-time selection is only
sound when something unconditional runs afterwards.

**No pull request runs a lane's whole suite** (FUT-3870). When
`GITHUB_EVENT_NAME` is `pull_request`, a plan that would answer `full` (every
row above that says so) fails the job instead: `::error title=affected-plan
refused a whole-suite plan::<lane>: <why>`, exit 1, no outputs, so no lane boots.
A `narrowed` plan that lists every test of a lane holding more than one is
the whole suite under another name, and is refused the same way.
Fix the cause the message names (a config, a lane, a diff base); the whole
suite belongs to the default branch's scheduled run.

## Known risks

Each risk below is a way the selector can leave out a test that a change
needs. The backstop for all of them is the consumer's daily full suite, which
runs everything whatever the selection said. A miss reaches the default
branch and turns red the next morning, before a release.

1. **Type-only edits and an indirect computed query.**
   - Risk: a test reads a file's TEXT through a computed `import()` whose
     query arrives from outside the call: a helper, a constant, an escape. A
     type-only edit to that file skips the test.
   - Exposure today: future-pay has 35 computed imports and none carries a
     query. The owner accepted this risk (FUT-3586).
   - Mitigation: a literal `?…` import or glob refuses type-only, and so does
     a computed call whose text holds `?` or `#`.
   - Watch for: a new computed `import(`/`require(` near a `?raw` read.
2. **A test that reads a source with `fs`.**
   - Risk: `readFileSync` is not an import edge, so the file's edits never
     reach that test, type-only or not. The type-only rule also removes the
     accidental widening a type edit used to cause.
   - Exposure today: present before FUT-3586.
   - Mitigation: read sources through `?raw` imports or globs, which the
     graph sees.
   - Watch for: a `readFileSync` of a `.ts` file inside a test.
3. **Decorator metadata in another file.**
   - Risk: under `emitDecoratorMetadata`, a decorated class elsewhere that
     annotates with the edited type emits that type at runtime.
   - Exposure today: no consumer sets it, and vitest, Vite and esbuild never
     emit metadata.
   - Mitigation: any `@` in the edited file refuses type-only.
   - Watch for: a tsconfig gaining `emitDecoratorMetadata`, or a tsc- or
     swc-built test lane.
4. **Type-level tests.**
   - Risk: a vitest `typecheck` lane, `expectTypeOf` or `assertType` depends
     on types.
   - Exposure today: none configured in the known consumers.
   - Mitigation: Type Check runs on every PR.
   - Watch for: never narrow a lane that runs type tests.
5. **Lexer guesses.**
   - Risk: `scan` and `walkLiterals` use heuristics to decide regex against
     division and where literals end. A wrong guess can read a real change as
     no change.
   - Exposure today: FUT-4433 fixed `walkLiterals` inside `${…}` (postfix
     `++`/`--`, keyword-shaped and Unicode property names). `scan` keeps a
     known `++ /` weakness.
   - Mitigation: for type-only, Node's real parser (proof 3) must also agree.
   - Watch for: a selection that misses a literal edit. Add the shape to
     `template-substitution-literals.test.mjs`.
6. **A runner Node without `stripTypeScriptTypes`.**
   - Exposure today: Node 22.13 and later have it.
   - Mitigation: without it, the rule answers no and the plan stays wide.
   - Watch for: nothing; the failure mode is safe.

Two refusals cost speed but never a test:
- any `@` in a file, including a JSDoc tag or an e-mail in a string;
- `?.` or `??` on a computed import's line, which turns type-only off for
  the whole plan.

## Usage

```yaml
- uses: 12-apps/ci/.github/actions/fetch-base@v2

- id: plan
  uses: 12-apps/ci/.github/actions/affected-plan@v2
  with:
    lane: unit
    base: FETCH_HEAD
    artifact-name: affected-plan-unit
    # explain: 'false'   # per-file attribution is ON by default

- name: Run exactly what the plan chose
  if: steps.plan.outputs.mode != 'none'
  run: |
    if [ "${{ steps.plan.outputs.mode }}" = "full" ]; then
      pnpm test
    else
      jq -r '.tests[]' affected-plan.json | xargs pnpm vitest run
    fi
```

The plan is a **file**, not a count. A plan job that answers only "how many
shards?" while the lane re-derives its own selection is two implementations of
one decision, and they drift. Publish the plan, have the lane run `.tests` from
it, and there is exactly one selection per run.

## Why each test was selected (`explain`)

A narrowed lane is a claim, and until you can read the argument behind it you
cannot disagree with it. The plan has always recorded the walk — for every
selected test, the file that imported it, on which line, back to the change —
and for a long time it printed nothing but the filenames. So the widest
selections, the ones actually worth arguing with, were the least explicable.

`explain` (on by default; set `explain: 'false'` for a quiet log) prints both
views to the log and to the job summary:

```
[cost] apps/client/src/pages/account/compras/detalhe/index.tsx → 57 test file(s)
[cost] apps/client/src/lib/storefront-copy.en-US.ts → 39 test file(s)

[explain] apps/client/src/__tests__/checkout.test.tsx ← apps/client/src/App.tsx:44 ← apps/client/src/routes.tsx:10 ← apps/client/src/pages/account/compras/detalhe/index.tsx:104
[explain] apps/client/src/__tests__/account-settings.test.tsx → changed file — runs as itself
```

`[explain]` answers *why is THIS test running* — read it right to left: the
changed file, each hop that carried it, the test at the end. `[cost]` answers
*what is this diff costing me*, ordered by how many test files each changed file
dragged in.

The second one is the one that changes what you do. In the run above, two files
account for 96 of 118 selected tests, and both are barrels: `routes.tsx` (which
`App.tsx` imports, and nearly every client test mounts `App`) and a copy module
re-exported through one index. A lane that feels like it runs everything usually
has one or two of these, and no amount of selector tuning fixes them — splitting
the barrel does.

## Config — `.affected-plan.json`

```json
{
  "workspaces": ["apps/*", "packages/*"],
  "aliases": [{ "prefix": "@", "replacement": "<workspace>/src" }],
  "ignore": "\\.(md|png|svg)$|^\\.github/",
  "source": "\\.(ts|tsx|js|jsx|mjs|cjs)$",
  "sourceRoots": ["apps", "packages", "scripts"],
  "routes": [
    { "match": "^packages/[^/]+/prisma/.*\\.prisma$", "entry": ["packages/prisma/src/index.ts"] },
    { "match": "^pnpm-(lock|workspace)\\.(yaml)$", "command": "node scripts/plan-route.mjs" }
  ],
  "lanes": {
    "unit": {
      "roots": ["apps", "packages"],
      "test": "\\.(test|spec)\\.(ts|tsx)$",
      "exclude": "(^|/)tests/integration/"
    },
    "integration": {
      "roots": ["apps", "packages", "tests"],
      "test": "(^|/)tests/integration/.*\\.test\\.ts$"
    }
  }
}
```

| key | meaning |
|---|---|
| `workspaces` | package roots; globs expanded one level. Used for `exports` resolution |
| `aliases` | bundler aliases. `<workspace>` is replaced with the importing file's own workspace, so `@/x` resolves per app |
| `ignore` | paths that cannot change any verdict — docs, images, CI config |
| `source` / `sourceRoots` | what the graph traces directly. Stated positively, so anything else must be ignored or routed |
| `routes[].match` + `.entry` | a codegen INPUT, replaced by the source file carrying its whole effect, then traced normally. A Prisma schema is the motivating case: non-`.ts`, but its only runtime effect is the generated client's surface |
| `routes[].match` + `.command` | for an input whose entry cannot be named in a regex — a catalog bump's entry is whichever source imports the packages whose pins moved. Run once with every matching path, printing one entry per line; an entry may name the bindings a file imports, `file#<spec>:a,b` |
| `lanes.<name>.ignore` | added to the repo-wide `ignore` for this lane only — never subtracted. Prisma migrations are the case: they decide what integration runs against a real database and cannot reach a unit test, which mocks the client |
| `lanes.<name>.roots` | directories to build the graph over |
| `lanes.<name>.test` / `.exclude` | which files are this lane's tests |
| `lanes.<name>.distance` | drop the selected tests more than `maxSteps` import steps from the change, except the ones `keep` names ([below](#distance-cut-distance)). Absent: no cut |

A route whose command fails, or prints nothing, leaves its paths **unclassified**
rather than routed-to-nothing. A silent empty there would skip exactly the tests
the bump was supposed to reach, and report success doing it.

A package whose `exports` point at an unbuilt `dist/` falls back to `src/`,
which is what a test run actually resolves.

## Migrations and schema files — the `database` block

A migration and a `.prisma` file are not source. Routing them to the database
client entry is correct and useless: every database test loads that entry, so
any migration selected every one of them. Measured on a consumer: one backfill
of one column — `UPDATE clients SET comanda_cancel_answer_roles = …` — selected
256 of 282 integration files on seven shards. With this block, the same diff
selects 14 on one.

```json
"database": {
  "registry": "packages/prisma/prisma/domains.json",
  "schema": ["packages/prisma/prisma/schema"],
  "migrations": "^packages/[^/]+/prisma/migrations/[^/]+/migration\\.sql$",
  "schemaFiles": "^packages/[^/]+/prisma/(?:schema/)?[^/]+\\.prisma$",
  "global": ["packages/prisma/src/index.ts"],
  "schemaReaders": ["packages/prisma/scripts/prisma-partials.mjs"],
  "readerMarker": "[\"'`/]migrations[\"'`/]|MIGRATIONS_DIR",
  "carriers": ["tests/integration/**", "packages/prisma/prisma/pglite-template.ts"],
  "always": ["apps/web/tests/integration/migrations-replay.integration.test.ts"],
  "lanes": { "unit": "text", "integration": "effects" }
}
```

The router owns every path the two patterns match; a regex `route` that also
matches one is not consulted. For each path it asks what the change DOES:

1. **A migration** is parsed (`migration-domains/lib/sql.mjs`) into per-table
   effects — the whole table (`*`: new or deleted rows, a trigger, a NOT NULL
   column every INSERT must now supply), a set of columns (a backfill, a column
   added with a default, a constraint over them), or nothing observable (a
   comment, a non-unique index). A migration whose SQL is unchanged apart from
   comments changes nothing. What the parse cannot see — dynamic SQL, an index
   nobody created, a migration with no visible table (a trigger function) — its
   `-- @domains:` declaration covers: every declared-domain table the parse did
   not see counts as `*`, table by table. A migration with no valid declaration is left UNROUTED — so it
   is unclassified and the plan stops, the same verdict the gate gives it.

   A trigger is the whole table, except two: `AFTER UPDATE OF cols` is those
   columns, and an AFTER trigger whose function only NOTIFIES charges no
   column at all (FUT-5471). Its channels are routed instead: every source
   file naming one, attributed to the declarations holding the name, since a
   listener is what hears the write now. "Only notifies" is an allowlist read
   from the function's PL/pgSQL body, defined in the same migration or an
   earlier one: locals, branches, `SELECT … INTO` reads, `RETURN`, `PERFORM
   pg_notify('<literal>', …)`, and calls that only build a value (`to_jsonb`,
   `coalesce`, `format`, …), also in the trigger's `WHEN`. A write, a
   `RAISE`, `INTO STRICT`, a bare `SELECT`, a row lock, a loop, dynamic SQL,
   any other call, a computed channel, a BEFORE or INSTEAD OF trigger, or a
   body that notifies nothing keeps the whole table. So does `CREATE OR
   REPLACE TRIGGER` (it may replace a trigger that wrote), and a function
   named in another schema than the one defined (`audit.f` is not `f`). A
   later definition of a narrowed trigger's function, in this migration's
   successors, charges the trigger's table whole unless it only notifies too.
   Not covered: a listener
   is found only by the channel's LITERAL name, so one that builds it at run
   time (`` `store_${kind}_changed` ``, a constant assembled from parts) is
   not selected; and a notification that raises at run time (an 8000-byte payload, a column the
   function names and the table lacks) aborts the write; the replay suite in
   `always` and the daily full suite are the backstop.
2. **A schema file** is diffed block by block: changed models, and inside each
   the changed fields (`@@unique` names its fields; an `@@index`, like the
   `CREATE INDEX` it stands for, names none, FUT-5471; `@@map`/`@@id`, or an
   added or removed model, are the whole table). A `generator`/`datasource`
   change routes to `global`. Comment-only edits change nothing.
3. **Where code touches it.** A table is reached through its Prisma delegate
   (`prisma.order.findMany(`), raw SQL naming it, or a relation field in another
   model's `include`/nested write. A column is reached through its field name —
   and a field name that several models share, or a plain lower-case word
   (`status`, `name`), only counts in a declaration that ALSO touches the model.
4. **Which exports hold it.** Each hit is attributed to its top-level
   declaration and then to the exports that can see it, so the route is
   `file#a,b` and the walk starts at those symbols, not every export of a
   repository module holding one query against the table. A test file, a file
   that cannot be bracketed, or a hit at module level is seeded whole.
5. **Who reads the files themselves.** A file naming ONE migration directory
   runs when that migration changes. A file matching `readerMarker` reads the
   folder's TEXT and runs on any migration change — unless it is a `carrier`
   (glob), one that only replays the folder to build a database or spells its
   path: that database differs exactly where step 1 says. `migrationReaders`
   (literal paths) run on any migration change whatever they name — a discovery
   test that lists the folder but pins two known entries. `schemaReaders` run on
   any schema change.
6. **`always`** runs on any migration or schema change that alters SQL or a
   model, so a migration nothing else can observe still applies somewhere.

`lanes` says how each lane consumes it: `effects` (all of the above), `text`
(a lane that never opens a database — migrations reach only their text
readers; schema edits still reach the code naming changed fields) or `off`.

Routes may now answer with an object, `{ entries }`, which is classified even
when empty ("routed to nothing" is not "unclassified"), and an entry may name
symbols — `file#a,b` — seeding only those.

Any route, a command route included, may also name what a file IMPORTS:
`file#<spec>:a,b` says that the bindings `a,b` which `file` takes from `<spec>`
changed (FUT-4987). It is for a dependency bump: the importer's own exports did
not move, and only the engine can tell which of them see the binding. `<spec>`
is written as the import statement writes it, and the names are the package's,
not a local alias. The seed is what an ordinary hop would carry: the exports
that reach the binding, the re-exported name alone through `export { a } from`
and `export * from`, and every importer when the binding is read while the
module loads. A namespace, default or dynamic import, or a name the file does
not bind from `<spec>`, seeds the whole file, as a plain line does. The route
answers for the claim that nothing ELSE of the package changed for that file,
its load-time effects included; when it cannot tell, it prints the plain line.

### What the plan holds in memory

A plan asks the router twice: once for the changed database files (the
selection), once for every tracked one (the input hashes). Both read the same
source files, so both are handed one store, `databaseFacts()`: each file's
comment-stripped text, its words, its declarations. The first answer stays
reachable until the plan ends, so a second run that read for itself held a
second copy of every file — on a tree of 30,000 source files and 600
migrations that was 850 MB on top of 1.2 GB, and the plan died at a 2 GB heap
(FUT-9060). An import record kept in the graph is likewise a copy of its few
strings and not a view into its file's text, which would keep the whole text
alive for the graph's lifetime.

Neither changes an answer; `plan-memory.test.mjs` runs a plan over 200
migrations and 24 MB of source under a heap that fits the source once. A new
per-file fact belongs in that store, and a new record kept for the whole plan
must not be cut from a file's text without copying it. When a plan is short of
memory, measure it (`node --trace-gc`, a sampling heap profile) and remove
what it holds; the heap limit is not the fix.

## Seeded data — `keys` routes

An end-to-end suite provisions its world from modules no test imports — a
users table, a stores table, the provisioner itself — and its tests reach that
world by KEY: they sign in as `"jm-olivia@futurepay.test"`, they open
`"jornada-mesa-sai"`. The import graph cannot see that edge, so a selector
either reaches nothing from a seeder or runs everything for it. A consumer did
the second for every harness change: 102 commits in sixty days, each running
all 162 specs and every Gherkin feature, comments included.

A route with `keys` reads the diff of each matching file, both sides:

```json
{ "match": "^tests/e2e/helpers/[^/]+\\.(mjs|json)$",
  "keys": { "search": "^(apps/[^/]+/src/|tests/e2e/)", "logic": "records", "unnamed": "none" } }
```

- **only comments or whitespace moved** → routed to nothing;
- **a record changed** — the line opens, closes or sits in an object literal,
  a call's argument list or an array holding key-shaped strings (ids, slugs,
  e-mails; also `'…'` inside SQL strings) → its keys, and the property it is
  filed under (`mesaSai: {`). Files under `search` that name one are the
  entries, attributed to the declaration holding the hit (a test runs itself; a
  helper becomes `file#symbol`), and any NON-source file naming one — a
  `.feature` — is listed in the plan document's `keys` report for the caller;
- **a line that wires a sibling in** — an import from another file of the same
  route, or a call of a name imported from one → that sibling's records;
- **anything else is logic.** With `logic: "records"` (a seeder, whose effect
  is confined to the rows it seeds) that is every record the file and the files
  of the route importing it hold — `seedHistory(db, id)` is keyed by whoever
  passes `id` — or, with no keys anywhere in that chain, plain logic. A list of
  entries routes to them (a script a runner launches by path). By default the
  file is ordinary source, and the graph decides.

Two rules keep the analysis from failing SILENT. "Nothing observable" is
only ever the proven case — the executable text (comments stripped, strings
kept) is identical on both sides; a change the analysis cannot place is logic.
And the scan is its own (strings, `${…}` templates, regex literals): a line
inside a multi-line SQL string is code, and a scan that ends mid-literal makes
every change in the file logic. A record's keys are its OUTERMOST record's
below the table — a product line is observed through its store's slug — and a
key counts as named inside a longer id (`salao-mesa-e2e-salao-mesa-2`).

A record no searched file names is traced as source by default — a test may
read the whole table. `unnamed: "none"` routes it to nothing instead; set it
only where "no test imports this file" is itself checked, so a row nobody
names really is a row nobody observes.

A runner the graph cannot see through — a config that launches scripts by path
— is best made a ROOT of the lane: put it in the lane's `test` pattern and add
its file to `roots` (a root may be a single file). A plan that reaches it then
says so in `tests`, and the caller can treat that, and only that, as "every
test".

## Gherkin — the `gherkin` block

A step file is a list of `Given("…", fn)` calls, and the runner binds them by
glob across a whole project — so without help "a step file was reached" can
only mean "every feature of its project". The `gherkin` block makes the
DEFINITION the unit instead:

```jsonc
"lanes": {
  "e2e": {
    "gherkin": {
      "calls": ["Given", "When", "Then"],   // default adds "Step"
      "projects": [
        { "steps": "tests/e2e/steps/checkout", "features": "tests/e2e/features/checkout" }
      ]
    }
  }
}
```

- each top-level step call brackets as its own declaration, so the walk knows
  WHICH definitions can see a change — an edit inside one step body reaches
  that step, a change to an import (or to a helper in the same file) reaches
  the steps that use it;
- the plan's `gherkin.features` lists the features whose step lines match a
  reached definition (Cucumber expressions with every parameter type,
  alternation and optional text; regex literals; `new RegExp` over same-file
  top-level string constants — read statically, no install);
- nothing the reader cannot prove narrows. The runner refuses undefined and
  ambiguous steps, so every compiled line matches exactly one definition; a
  line no readable pattern matches — a pattern built at run time, one this
  reader got wrong, a feature it cannot read (a non-English `# language:`) —
  is an ORPHAN, and whenever anything in a project is reached, every feature
  holding an orphan runs with it;
- an edit that REMOVES a definition or changes a pattern widens to the whole
  file (whoever spoke the old pattern is now bound to nothing, and is an
  orphan); so do two definitions sharing a pattern; a deleted step file
  selects the features left bound to nothing;
- a step file that cannot be bracketed (a hook, any module-level statement)
  selects its whole project, and says why; a `gherkin` block with no
  `projects` plans the full suite rather than select nothing.

Fixtures reach definitions too: `export const { Given, When, Then } =
createBdd(test)` makes every definition depend on `test`, so a change to a
fixture — or to a world class a fixture constructs — reaches every definition
of its project. That is the honest answer, not a fallback.

The step files stay in `tests`; a caller selecting FEATURES reads
`gherkin.features` and `gherkin.steps` (per step file: how many definitions
were reached, and which features they select).

## The plan document

```jsonc
{
  "lane": "unit",
  "mode": "narrowed",
  "why": "125 test file(s) reach a changed symbol across 13 changed file(s)",
  "counts": { "changed": 13, "affectedFiles": 162, "selected": 125, "shardTotal": 4 },
  "affectedSymbols": { "apps/web/lib/wiring/endpoint.ts": ["wireReads"] },
  "tests": ["apps/web/lib/feature-flags/__tests__/host.test.ts"],
  "reasons": {
    "apps/web/lib/feature-flags/__tests__/host.test.ts": [
      { "importer": "…/host.test.ts", "imports": "…/dispatch.ts", "line": 12, "statement": "import { dispatchFeatureFlags } from \"../dispatch\";" }
    ]
  }
}
```

`affectedSymbols` and `reasons` are what make a narrowed lane reviewable: for
every selected file there is a chain of real import statements with line
numbers, and anyone can open those files and check.

## Reusable input coverage

`skipGreen.globals` declares inputs loaded outside test imports, such as runner
configuration and setup files. The global files **and their transitive
imports/routed reads** enter every per-test hash. A change to one seeds the
lane's tests even when no test imports that setup file. A blind global prevents
reuse. Database-owned paths retain domain-aware selection instead of widening
all tests merely because the consumer also lists migrations as hash globals.
On a pull request the globals are listed from the checkout (the merge commit)
and read at the pull request head. A global that is not a module, such as a
patch file, is also listed from the head: when `main` deletes or renames one
the head still has, its line stays in the globals section. A test with a route
to that file still gets a new hash: routes are read from the checkout.

Static runtime-read routes and database routes are hash dependencies as well as
selection declarations. Database hash routes are computed from the complete
current inventory, not just the current pull-request diff, so a later push
cannot reuse a migration reader's result after the migration is edited, renamed
or deleted. Unchanged bounded inputs remain reusable. SQL comment-only changes
retain their narrow behavior; quoted SQL values are not discarded as comments.

The `test-inputs-v2` format and green-manifest v2 retire earlier incomplete
proofs. Source/runtime identity is separately included in the workflow's key.
The caller must still declare runtime inputs that imports and database routing
cannot discover; non-hermetic tests belong in the always-run list.

### Selection globals and cache globals

`lanes.<lane>.selectionGlobals` optionally declares runner-wide **selection**
inputs separately from `skipGreen.globals` (cache invalidation). Omit it to
preserve the legacy behavior: all hash globals also select the lane. An explicit
`[]` selects through ordinary routes/source only. Null, a non-array, non-string
members or invalid regexes fail to a full plan with positive shards.

Both sets close over transitive imports and static runtime-input routes.
Selection globals also join the cache inputs: a runner-wide selection change
must never reuse a proof from before that change, even when absent from
`skipGreen.globals`. Hash-only inputs do not widen selection.
Unresolved selection globals widen the lane; unresolved hash globals prohibit
reuse without overriding a demonstrably targeted selection. Keep actual runner
configs/setup dependencies in selection globals, and provide complete routes
before removing datasets or manifests from them. Database-owned routing keeps
its existing precedence. This option does not enable skip-green enforcement.

Deploy the compatible engine first, wait for normal `v2` publication, then
verify a fresh consumer run's resolved engine revision before consumer merge.
Older engines ignore the new key and retain wider legacy selection.

### Deferred imports (`deferredImports`)

`lanes.<lane>.deferredImports` optionally names calls whose arrow argument
defers a dynamic import until a route renders, for example `["lazyRoute"]` for
`const HoursPage = lazyRoute(() => import("./hours"))`. Omitted or empty, every
dynamic import stays an ordinary value edge.

Without it, a test that mounts a whole app reaches every lazy page through the
route table, though it executes only the page its address renders. On one
consumer's admin SPA, 80% of a unit plan's tests arrived that way.

With it, the edge from a page to the call that loads it is not walked in the
ordinary propagation. A test that reaches the importer is selected for that page
only when it **names** it:

- a URL segment inside one of its string literals: the last segment of the
  import path (`./hours` → `/hours`), or a literal `path` segment on a
  `<Route>` whose `element` renders the lazy binding. A literal that is an API
  address (`/api/…`) does not count;
- or the lazy binding as a whole word.

A test that reaches a page only by clicking to it from another page is not
selected for it. Run the full suite on the default branch to cover that. Only
the page body is deferred: the route descriptor and the call site are ordinary
edges, so an edit to them selects as before.

An import passed straight to a call (`lazyRoute(import("./x"))`) loads eagerly
and is never deferred, and neither is a wrapper the lane does not name. The
plan's reasons mark each deferred hop: `(deferred — the test names …)`.

### Distance cut (`distance`)

```json
"integration": {
  "distance": { "maxSteps": 3, "fullReach": ["^packages/[^/]+/prisma/migrations/"], "keep": ["^tests/guards/"] }
}
```

Drops every selected test more than `maxSteps` import steps from the change. It
trades coverage for time: a dropped test can go red only in the full run on the
default branch, so set it only on a lane that has one.

**The distance** is the shortest number of import steps from any starting point,
along the edges the selection really followed. A changed file whose edit
has an effect is at 0 (a comment-only edit starts nothing), and so are an entry
a route names, a file whose imports cannot be resolved, a changed catalog and a
changed test. A test importing a changed file directly is at 1. A
deferred import is one step, then the importer's own edges, whether or not the
test names the page. It is not the length of the test's `reasons` chain, which
records the first way the test was found.

**Never cut:**

- a plan where any changed path matches a `fullReach` pattern. The patterns read
  the raw diff: ignored and deleted paths, and both sides of a rename;
- a pull request carrying the `whole-suite-label`, whatever its plan's size;
- a selected test whose path matches a `keep` pattern, at any distance. It is for
  a test that checks a whole registry, route table or tree, and so sits far from
  everything it guards. `keep` never adds a test the selection does not hold;
- a selected test that looks like a guard over the whole repository, with
  `keepGuards` ([below](#guards-nobody-listed-keepguards));
- a test whose distance is not known;
- a plan that is not `narrowed`.

The whole-suite refusal judges the selection before the cut, so a plan refused
without the setting is refused with it. When every test is dropped the plan is
`none`, with no shard.

#### Guards nobody listed (`keepGuards`)

```json
"distance": {
  "maxSteps": 3,
  "keepGuards": {
    "source": "\\breaddirSync\\s*\\(",
    "hubs": ["src/registry.generated.ts"],
    "hubSteps": 4,
    "except": ["tests/reads-its-own-folder.test.ts"]
  }
}
```

`keep` holds the guards somebody listed. `keepGuards` holds the ones nobody has:
a selected test is kept, at any distance, when its source (comments removed)
matches `source`, or when it imports one of `hubs` within `hubSteps` steps. A hub
is a file that imports every member of a kind, so a test near it can check them
all. `except` names, by exact path, the tests that somebody read and that guard
nothing; they are cut as usual. A path there that no longer exists has no effect.

The plan lists the tests kept only by this rule in `distance.guarded`; the key
is absent when there are none. The rule sees only what the test file itself does:
a test that walks the tree through a helper needs a `keep` pattern.

A bad setting fails the plan and exits 1: `maxSteps` missing or not a whole
number >= 0, `fullReach` or `keep` not an array of strings, a pattern that does not
compile, an unknown key (in `keepGuards` too), a `keepGuards` with no `source` or
with `hubs` and no `hubSteps`, or a `gherkin` block on the same lane (its caller runs
`gherkin.features`, which the cut does not reach).

The plan document records the cut, and the log and the job summary print it in
one line:

```jsonc
"counts": { "selected": 37, "dropped": 2 },
"distance": {
  "maxSteps": 3,
  "applied": true,            // false when nothing may be cut; `why` says what kept it
  "why": "2 of 39 selected test(s) are more than 3 import step(s) from the change",
  "dropped": { "tests/integration/far.test.ts": 4, "tests/integration/farther.test.ts": 6 }
}
```

`tests`, `reasons` and `inputs` hold the kept tests only; `counts.tests` and
`affectedSymbols` still describe the whole selection.

### Declared computed imports (`declaredImports`)

`lanes.<lane>.declaredImports` optionally declares what ONE computed
`import()` or `require()` loads (FUT-4564). Undeclared, a computed import is a
blind dependency: its file always runs, and every test whose closure reaches it
gets no input hash, so `skip-green` can never skip it. In future-pay, one retry
call (`packages/spa-shared/src/realtime/engine-import.ts:59`, `import(url)`,
the same `./engine` module under a cache-busted URL) left 889 of 955 planned
unit tests unhashable.

```json
"declaredImports": [
  { "file": "packages/spa-shared/src/realtime/engine-import.ts", "line": 59,
    "expression": "url", "targets": ["packages/spa-shared/src/realtime/engine.ts"] }
]
```

A declaration is explicit and narrow:

- **One call site.** It matches `file`, `line` AND `expression`: the call's
  argument text, with comments and whitespace dropped (`/* @vite-ignore */
  url` is `url`). Any other computed import, even in the same file, stays
  blind until it has its own entry.
- **Exact targets.** Repo paths the call may load, each an edge (`terminal` by
  default; `"terminal": false` also follows the target's imports).
- **Never stale.** The plan FAILS (`::error::… declaredImports problem(s)`)
  when a declaration matches no computed import at its `file:line`, names a
  missing target, or is malformed. A moved call site has to move its
  declaration in the same pull request; nothing answers for code the
  declaration was not written for.

**External call sites.** An entry may name `"external": "<package>"` instead
of `targets` when the call loads only files of an INSTALLED package, such as a
published package's own lazy chunks, which a clean checkout does not have:

```json
{ "file": "apps/admin/src/pages/kitchen/fluxos/__tests__/card-editor-harness.tsx",
  "line": 873, "expression": "path.join(dir, file)", "external": "@12-apps/ui" }
```

It adds no edge and leaves nothing blind. The package's bytes enter every hash
through the lockfile. So the plan refuses it unless the lane's
`skipGreen.globals` cover the repository's lockfile (otherwise a package bump
would move no hash), and unless the package is a dependency (any kind) of the
declaring file's own workspace `package.json`.

### Keyed catalogs (`keyedCatalogs`)

`lanes.<lane>.keyedCatalogs` optionally lists patterns (regex sources, OR-ed)
for files whose objects are read one key at a time, typically copy packs:
`export const EN_COPY = { tillAlreadyOpen: "…", operatorBusy: (n) => `…` }`,
plus the accessors that pick a locale's pack. Omitted or empty, nothing changes.

A pack is a module-scope object, so without this option any edit to it counts as
an initialization effect, and that effect crosses every runtime import. On one
consumer, rewording a single till refusal selected 385 of 646 integration tests.

With the option, an edit to a declared catalog travels as the set of keys it
changed (`lib/catalogs.mjs`):

1. The diff qualifies only when every difference is an entry of a top-level
   object literal whose old and new values are inert. Inert means a string, a
   template without substitutions, a number, an arrow function, or an array or
   object of those. An import, a function, a spread, a computed key or a
   substitution in the diff sends the file down the ordinary path. The plan's
   `affectedSymbols` lists the keys as `.key`.
2. A declared catalog that imports the pack and only spreads it (`...PACK`), or
   holds it under a key no `.` can read (`"pt-BR": PACK`), carries the same
   keys onward.
3. Any other importer is reached only through the declarations that read one of
   those keys from the binding: `copy.key`, `copy().key`, `const c = copy();
   c.key`, or `const { key } = copy()`. Any other use sends that file down the
   ordinary path: the pack passed to a function, spread, indexed, returned or
   re-exported.

By declaring a file as a catalog, the lane trusts that its exports pass keys
through unchanged. A locale accessor returns one of its packs; it does not
rename their keys. Every other step either proves its claim or widens.
