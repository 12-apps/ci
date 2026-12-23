/**
 * A routed entry that names IMPORTED bindings, `file#<spec>:a,b` (FUT-4987).
 *
 * A dependency bump changes some names of a published module. Its importers
 * have no edge to it (the package is external), so the route names what each
 * one binds and the engine seeds the hop. Every narrowing here has its
 * counterexample beside it: what cannot be followed by name is the whole file.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseEntry, selectAffected } from "../lib/select.mjs";

const LOCK = "pnpm-lock.yaml";

/** The plan for a bump whose route answers `entries` over `files`. */
function bump(files, entries, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "affected-bound-"));
  for (const [path, body] of Object.entries({ [LOCK]: "b\n", ...files })) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return selectAffected({
    repoRoot: root,
    roots: ["src"],
    workspaceDirs: [],
    changed: [LOCK],
    readBase: () => null,
    isTest: (f) => /\.test\.ts$/.test(f),
    isSource: (f) => /\.ts$/.test(f),
    routeOf: (f) => (f === LOCK ? entries : []),
    ...extra,
  });
}

/** `src/m.ts` with two exports, `moves` over the binding `a` and `stays` over `b`, a test on each. */
const twoReaders = (importLine, a = "a") => ({
  "src/m.ts": `${importLine}\nexport function moves() {\n  return ${a}();\n}\nexport function stays() {\n  return b();\n}\n`,
  "src/moves.test.ts": 'import { moves } from "./m";\nmoves();\n',
  "src/stays.test.ts": 'import { stays } from "./m";\nstays();\n',
});
const NAMED = 'import { a, b } from "@pkg/x/sub";';
const BOTH = ["src/moves.test.ts", "src/stays.test.ts"];

test("the three entry forms are read apart", () => {
  assert.deepEqual(parseEntry("src/m.ts"), { file: "src/m.ts", spec: null, names: null });
  assert.deepEqual(parseEntry("src/m.ts#a,b"), { file: "src/m.ts", spec: null, names: ["a", "b"] });
  assert.deepEqual(parseEntry("src/m.ts#@pkg/x/sub:a,b"), { file: "src/m.ts", spec: "@pkg/x/sub", names: ["a", "b"] });
  assert.deepEqual(parseEntry("src/m.ts##inner/x:a"), { file: "src/m.ts", spec: "#inner/x", names: ["a"] });
  assert.deepEqual(parseEntry("src/m.ts#node:fs:readFile"), { file: "src/m.ts", spec: "node:fs", names: ["readFile"] });
});

test("only the exports that use the changed binding are followed", () => {
  assert.deepEqual(bump(twoReaders(NAMED), ["src/m.ts#@pkg/x/sub:a"]).tests, ["src/moves.test.ts"]);
});

test("a plain entry still seeds the whole file, and own exports keep their meaning", () => {
  assert.deepEqual(bump(twoReaders(NAMED), ["src/m.ts"]).tests, BOTH);
  assert.deepEqual(bump(twoReaders(NAMED), ["src/m.ts#stays"]).tests, ["src/stays.test.ts"]);
});

test("an aliased binding is named by what the package calls it", () => {
  const files = twoReaders('import { a as renamed, b } from "@pkg/x/sub";', "renamed");
  assert.deepEqual(bump(files, ["src/m.ts#@pkg/x/sub:a"]).tests, ["src/moves.test.ts"]);
});

test("entries for one file add up", () => {
  const files = twoReaders('import { a } from "@pkg/x/sub";\nimport { b } from "@pkg/y";');
  assert.deepEqual(bump(files, ["src/m.ts#@pkg/x/sub:a", "src/m.ts#@pkg/y:b"]).tests, BOTH);
  assert.deepEqual(bump(files, ["src/m.ts#@pkg/x/sub:a", "src/m.ts"]).tests, BOTH);
  assert.deepEqual(bump(files, ["src/m.ts", "src/m.ts#@pkg/x/sub:a"]).tests, BOTH);
});

test("the same name from another module is not the changed one", () => {
  const files = twoReaders('import { a } from "@pkg/y";\nimport { b } from "@pkg/x/sub";');
  assert.deepEqual(bump(files, ["src/m.ts#@pkg/x/sub:b"]).tests, ["src/stays.test.ts"]);
});

test("a re-export hands on the changed name alone", () => {
  const readers = {
    "src/a.test.ts": 'import { a } from "./m";\na();\n',
    "src/b.test.ts": 'import { b } from "./m";\nb();\n',
  };
  for (const line of ['export { a, b } from "@pkg/x/sub";', 'export * from "@pkg/x/sub";'])
    assert.deepEqual(bump({ "src/m.ts": `${line}\n`, ...readers }, ["src/m.ts#@pkg/x/sub:a"]).tests, ["src/a.test.ts"], line);
});

test("a renamed re-export hands on the name it is exported as", () => {
  const files = {
    "src/m.ts": 'export { a as z, b } from "@pkg/x/sub";\n',
    "src/z.test.ts": 'import { z } from "./m";\nz();\n',
    "src/b.test.ts": 'import { b } from "./m";\nb();\n',
  };
  assert.deepEqual(bump(files, ["src/m.ts#@pkg/x/sub:a"]).tests, ["src/z.test.ts"]);
});

test("a binding no export can see seeds nothing, and is still reported", () => {
  const files = {
    "src/m.ts": 'import { a } from "@pkg/x/sub";\nexport function stays() {\n  return 1;\n}\n',
    "src/stays.test.ts": 'import { stays } from "./m";\nstays();\n',
  };
  const plan = bump(files, ["src/m.ts#@pkg/x/sub:a"]);
  assert.equal(plan.mode, "none");
  assert.deepEqual(plan.symbols, { "src/m.ts": [] });
  assert.match(plan.why, /a routed binding no export can see/);
});

test("a binding read while the module loads crosses every importer", () => {
  const files = {
    "src/m.ts": 'import { a } from "@pkg/x/sub";\nconst table = a();\nexport function stays() {\n  return 1;\n}\nexport { table };\n',
    "src/mid.ts": 'import { stays } from "./m";\nexport function other() {\n  return 2;\n}\nexport function s() {\n  return stays();\n}\n',
    "src/other.test.ts": 'import { other } from "./mid";\nother();\n',
  };
  assert.deepEqual(bump(files, ["src/m.ts#@pkg/x/sub:a"]).tests, ["src/other.test.ts"]);
});

for (const [what, line, entry] of [
  ["a namespace import", 'import * as ns from "@pkg/x/sub";\nconst a = () => ns.a();\nconst b = () => 1;', "a"],
  ["a default import", 'import a from "@pkg/x/sub";\nconst b = () => 1;', "default"],
  ["a dynamic import", 'const a = () => import("@pkg/x/sub");\nconst b = () => 1;', "a"],
  ["a name the file does not bind", NAMED, "gone"],
  ["one bound name and one that is not", NAMED, "a,gone"],
  ["a module the file does not import", 'import { a, b } from "@pkg/other";', "a"],
  ["a type-only import", 'import type { a } from "@pkg/x/sub";\nimport { b } from "@pkg/y";', "a"],
  ["an entry with no name", NAMED, ""],
])
  test(`${what} is the whole file`, () => {
    assert.deepEqual(bump(twoReaders(line), [`src/m.ts#@pkg/x/sub:${entry}`]).tests, BOTH);
  });

test("a namespace beside a named import of the same module is the whole file", () => {
  const files = twoReaders('import { a } from "@pkg/x/sub";\nimport * as ns from "@pkg/x/sub";\nconst b = () => Object.values(ns);');
  assert.deepEqual(bump(files, ["src/m.ts#@pkg/x/sub:a"]).tests, BOTH);
});

test("a type-only namespace beside a named import widens nothing", () => {
  const files = twoReaders('import { a, b } from "@pkg/x/sub";\nimport type * as T from "@pkg/x/sub";');
  assert.deepEqual(bump(files, ["src/m.ts#@pkg/x/sub:a"]).tests, ["src/moves.test.ts"]);
});

test("a file with no export to follow is the whole file", () => {
  const files = {
    "src/m.ts": 'import { a } from "@pkg/x/sub";\nfunction later() {\n  return a();\n}\n',
    "src/m.test.ts": 'import "./m";\n',
  };
  assert.deepEqual(bump(files, ["src/m.ts#@pkg/x/sub:a"]).tests, ["src/m.test.ts"]);
});

test("a routed test file runs, even when nothing in it uses the binding", () => {
  const files = { "src/a.test.ts": 'import { a } from "@pkg/x/sub";\nexport const unused = 1;\n' };
  assert.deepEqual(bump(files, ["src/a.test.ts#@pkg/x/sub:a"]).tests, ["src/a.test.ts"]);
});

test("a routed file that is gone does not stop the plan", () => {
  assert.equal(bump(twoReaders(NAMED), ["src/gone.ts#@pkg/x/sub:a"]).tests.length, 0);
});

/** The same change as a workspace module's: the binding `a` of `src/dep.ts` moved. */
const workspaceHop = (files) =>
  bump({ "src/dep.ts": "export function a() {\n  return 2;\n}\nexport function b() {\n  return 1;\n}\n", ...files }, [], {
    changed: ["src/dep.ts"],
    readBase: () => "export function a() {\n  return 1;\n}\nexport function b() {\n  return 1;\n}\n",
  }).tests;

const G = "export function g() {\n  return 1;\n}\n";
const READERS = {
  "src/f.test.ts": 'import { f } from "./m";\nf;\n',
  "src/g.test.ts": 'import { g } from "./m";\ng();\n',
};
for (const [what, code, tests] of [
  ["a re-export over several lines", 'export {\n  a as f,\n  b,\n} from "SPEC";\n', ["src/f.test.ts"]],
  ["a generator", 'import { a } from "SPEC";\nexport function* f() {\n  yield a();\n}\n', ["src/f.test.ts"]],
  ["an async generator", 'import { a } from "SPEC";\nexport async function *f() {\n  yield a();\n}\n', ["src/f.test.ts"]],
  ["an abstract class", 'import { a } from "SPEC";\nexport abstract class f {\n  m() {\n    return a();\n  }\n}\n', ["src/f.test.ts"]],
  ["a namespace, which runs at load", 'import { a } from "SPEC";\nexport namespace f {\n  export const q = () => a();\n}\n', ["src/f.test.ts", "src/g.test.ts"]],
  ["a const enum", 'import { a } from "SPEC";\nexport const enum f {\n  x = a,\n}\n', ["src/f.test.ts", "src/g.test.ts"]],
  ["an import and an export on one line", 'import { a } from "SPEC"; export const f = () => a();\n', ["src/f.test.ts", "src/g.test.ts"]],
  ["an export holding text that reads like an import", 'import { a } from "SPEC";\nexport const f = () => a("copy from \'x\'");\n', ["src/f.test.ts"]],
  ["an import by assignment", 'import { a } from "SPEC";\nimport z = require("z");\nexport const f = () => a();\n', ["src/f.test.ts", "src/g.test.ts"]],
  ["an export under a bare import", 'import { a } from "SPEC";\nimport "side-effect";\nexport const f = () => a();\n', ["src/f.test.ts"]],
  ["an export under two imports on one line", 'import { a } from "SPEC"; import { z } from "z";\nexport const f = () => a();\n', ["src/f.test.ts"]],
  ["an erased type list", 'import { a } from "SPEC";\ntype T = string;\nexport type { T };\nexport type {\n  T as U,\n};\nexport const f = () => a();\n', ["src/f.test.ts"]],
  ["an `export` alone on its line, with no semicolon after it", 'import { a } from "SPEC"\nG\nexport\nfunction f() {\n  return a()\n}\n', ["src/f.test.ts", "src/g.test.ts"]],
  ["an export list with no semicolon at the end", 'import { a } from "SPEC";\nG\nexport {\n  a as f\n}', ["src/f.test.ts"]],
])
  test(`${what} beside another export keeps the tests of what it exports`, () => {
    const module = (spec) => (code.includes("G\n") ? code.replace("G\n", G) : code + G).replace("SPEC", spec);
    assert.deepEqual(bump({ "src/m.ts": module("@pkg/x"), ...READERS }, ["src/m.ts#@pkg/x:a"]).tests, tests);
    assert.deepEqual(workspaceHop({ "src/m.ts": module("./dep"), ...READERS }), tests);
  });

test("a file whose imports cannot be read runs, even when no export sees the binding", () => {
  const files = {
    "src/m.ts": `import { a } from "@pkg/x";\n${G}`,
    "src/blind.test.ts": "const n = process.env.X;\nawait import(n);\n",
  };
  assert.deepEqual(bump(files, ["src/m.ts#@pkg/x:a"]).tests, ["src/blind.test.ts"]);
});

/** `m` is imported by `mid`, whose `uses` calls it and whose `other` does not. */
const twoHops = (code) => ({
  "src/m.ts": code,
  "src/mid.ts": 'import { f } from "./m";\nexport function uses() {\n  return f();\n}\nexport function other() {\n  return 2;\n}\n',
  "src/uses.test.ts": 'import { uses } from "./mid";\nuses();\n',
  "src/other.test.ts": 'import { other } from "./mid";\nother();\n',
});
for (const [what, code, names] of [
  ["a namespace", 'import * as ns from "@pkg/x";\nexport function f() {\n  return ns.a();\n}\n', "a"],
  ["a name the file does not bind", 'import { b } from "@pkg/x";\nexport function f() {\n  return b();\n}\n', "gone"],
])
  test(`${what} read inside a function crosses no more than the plain line`, () => {
    const plan = (entry) => bump(twoHops(code), [entry]).tests;
    assert.deepEqual(plan(`src/m.ts#@pkg/x:${names}`), ["src/uses.test.ts"]);
    assert.deepEqual(plan("src/m.ts"), ["src/uses.test.ts"]);
  });

test("a namespace read while the module loads crosses every importer", () => {
  const files = twoHops('import * as ns from "@pkg/x";\nconst k = ns.a();\nexport function f() {\n  return k;\n}\n');
  assert.deepEqual(bump(files, ["src/m.ts#@pkg/x:a"]).tests, ["src/other.test.ts", "src/uses.test.ts"]);
});

test("a load-time read is found whichever import statement comes first", () => {
  const lines = ['import { a } from "@pkg/x";', 'import { b } from "@pkg/x";'];
  for (const imports of [lines, [...lines].reverse()]) {
    const files = twoHops(`${imports.join("\n")}\nfunction later() {\n  return a();\n}\nconst table = b();\n`);
    // `mid` binds a name neither export reads: a bare import would reach both tests by itself.
    files["src/mid.ts"] = files["src/mid.ts"].replace("f()", "1") + "export const unread = () => f;\n";
    assert.deepEqual(bump(files, ["src/m.ts#@pkg/x:a,b"]).tests, ["src/other.test.ts", "src/uses.test.ts"]);
  }
});

test("the name `*` is no name: the whole file", () => {
  const files = { "src/m.ts": 'export * from "@pkg/x";\n', "src/a.test.ts": 'import { a } from "./m";\na();\n' };
  assert.deepEqual(bump(files, ["src/m.ts#@pkg/x:*"]).tests, ["src/a.test.ts"]);
});
